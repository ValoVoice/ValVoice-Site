/**
 * POST /api/webhooks/paddle
 *
 * Receives and processes Paddle Sandbox webhook events durably and atomically.
 *
 * Security & Reliability Architecture:
 *   1. Raw body byte preservation + multi-h1 & secret-rotation HMAC-SHA256 verification.
 *   2. Constant-time comparison (crypto.timingSafeEqual) + 300s replay protection.
 *   3. Atomic claim/reclaim via public.reclaim_or_claim_webhook_event() DB RPC:
 *        - 'already_processed' -> HTTP 200 skipped_duplicate
 *        - 'in_progress'       -> HTTP 503 EVENT_IN_PROGRESS (Paddle retries)
 *        - 'claimed' / 'reclaimed_failed' / 'reclaimed_stale' -> execute handler
 *   4. Atomic transactional mutations via public.apply_subscription_state() and
 *      public.apply_purchase_and_adjustment() DB RPCs.
 *   5. Price/product allowlist verification on all subscriptions and transactions.
 */

'use strict';

const { validateEnv } = require('../../lib/env');
const defaultDb = require('../../lib/supabase');
const defaultPaddle = require('../../lib/paddle');
const {
  verifyPaddleWebhook,
  evaluateAdjustment,
  extractBillingEmail,
} = require('../../lib/webhook');
const {
  ENTITLEMENT_GRANTING_STATUSES,
  normalizeUuid,
  validatePaddleItems,
  recordRejectedBillingEvent,
  recordUnresolvablePurchaseOrphan,
  resolveUserId,
  applySubscriptionStateRpc,
  applyPurchaseAndAdjustmentRpc,
  summarizeTransactionAdjustments,
  shouldRevokeSubscriptionForTransaction,
  markCheckoutSessionCompleted,
  extractAdjustmentFields,
  persistTransactionViaRpc,
} = require('../../lib/entitlements');
const { readRawBodyBuffer, json, withErrorHandling } = require('../../lib/http');
const { extractPayoutEventFields, applyPayoutEventRpc } = require('../../lib/payouts');

validateEnv();

/** Processing lock older than 35s (exceeds Vercel 30s maxDuration) is safely reclaimable. */
const STALE_PROCESSING_SECONDS = 35;

async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed' });
  }

  const rawBodyBuf = await readRawBodyBuffer(req, 2_097_152);
  const { event, eventId, occurredAt } = verifyPaddleWebhook(
    rawBodyBuf,
    req.headers['paddle-signature']
  );

  const outcome = await processEvent(event, eventId, occurredAt);

  return json(res, 200, {
    received: true,
    event_id: eventId,
    status: outcome.status,
  });
}

module.exports = withErrorHandling(handler);

/**
 * Durable, retry-safe event processor backed by Phase 1 atomic RPCs.
 * Supports dependency injection for deterministic unit/integration testing.
 */
async function processEvent(event, eventId, occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const staleSeconds = typeof deps.staleProcessingSeconds === 'number'
    ? deps.staleProcessingSeconds
    : (typeof deps.staleProcessingMs === 'number'
      ? Math.max(1, Math.round(deps.staleProcessingMs / 1000))
      : STALE_PROCESSING_SECONDS);
  const eventType = event.event_type;

  const claimRows = await db.rpc('reclaim_or_claim_webhook_event', {
    p_event_id: eventId,
    p_event_type: eventType,
    p_payload: event,
    p_occurred_at: occurredAt,
    p_stale_after_seconds: staleSeconds,
  });
  const claim = Array.isArray(claimRows) ? claimRows[0] : claimRows;

  if (!claim || !claim.claim_outcome) {
    throw Object.assign(new Error(`Webhook event ${eventId} claim returned empty result`), { status: 500 });
  }

  if (claim.claim_outcome === 'already_processed') {
    console.log(`[Webhook] Skipping already-${claim.event_status || 'processed'} event ${eventId} (type=${eventType})`);
    return { status: 'skipped_duplicate' };
  }

  if (claim.claim_outcome === 'in_progress') {
    throw Object.assign(
      new Error(`Webhook event ${eventId} is currently processing`),
      { status: 503, code: 'EVENT_IN_PROGRESS' }
    );
  }

  if (!['claimed', 'reclaimed_failed', 'reclaimed_stale'].includes(claim.claim_outcome)) {
    throw Object.assign(new Error(`Unexpected claim outcome: ${claim.claim_outcome}`), { status: 500 });
  }

  const claimAttempts = claim.claim_attempts;
  const attemptFilter = claimAttempts
    ? `event_id=eq.${encodeURIComponent(eventId)}&status=eq.processing&attempts=eq.${encodeURIComponent(String(claimAttempts))}`
    : `event_id=eq.${encodeURIComponent(eventId)}&status=eq.processing`;

  console.log(`[Webhook] Processing event ${eventId} (type=${eventType}, outcome=${claim.claim_outcome}, attempt=${claimAttempts})`);

  try {
    const result = await dispatchEvent(event, eventType, occurredAt, { db, paddle, nowMs });
    const finalStatus = result?.ignored ? 'ignored' : 'processed';

    await db.query('webhook_events', 'PATCH', attemptFilter, {
      status: finalStatus,
      error_message: result?.diagnostic ? String(result.diagnostic).substring(0, 500) : null,
      processed_at: finalStatus === 'processed' ? new Date(nowMs).toISOString() : null,
    });

    console.log(`[Webhook] Event ${eventId} completed with status=${finalStatus}`);
    return { status: finalStatus, ...(result?.diagnostic ? { diagnostic: result.diagnostic } : {}) };
  } catch (err) {
    console.error(`[Webhook] Event processing failed for ${eventId}:`, err.message);
    try {
      await db.query('webhook_events', 'PATCH', attemptFilter, {
        status: 'failed',
        error_message: String(err.message || 'Unknown error').substring(0, 500),
      });
    } catch (patchErr) {
      console.error(`[Webhook] Failed to mark event ${eventId} as failed:`, patchErr.message);
    }
    throw err;
  }
}

/**
 * Routes a verified Paddle Billing v1 event to its handler.
 */
async function dispatchEvent(event, eventType, occurredAt, deps = {}) {
  switch (eventType) {
    case 'subscription.created':
    case 'subscription.imported':
    case 'subscription.trialing':
      return handleSubscriptionEvent(event, occurredAt, {
        ...deps,
        allowEqualTimestamp: false,
        allowReactivateRevoked: false,
      });

    case 'subscription.activated':
      return handleSubscriptionEvent(event, occurredAt, {
        ...deps,
        allowEqualTimestamp: true,
        allowReactivateRevoked: true,
      });

    case 'subscription.resumed':
      return handleSubscriptionEvent(event, occurredAt, {
        ...deps,
        allowEqualTimestamp: true,
        allowReactivateRevoked: true,
        verifyResumeWithPaddle: true,
      });

    case 'subscription.updated':
      return handleSubscriptionEvent(event, occurredAt, {
        ...deps,
        allowEqualTimestamp: true,
        allowReactivateRevoked: 'if_paused',
      });

    case 'subscription.canceled':
      return handleSubscriptionEvent(event, occurredAt, {
        ...deps,
        forceStatus: 'canceled',
        allowEqualTimestamp: true,
        allowReactivateRevoked: false,
      });

    case 'subscription.past_due':
      return handleSubscriptionEvent(event, occurredAt, {
        ...deps,
        forceStatus: 'past_due',
        allowEqualTimestamp: true,
        allowReactivateRevoked: false,
      });

    case 'subscription.paused':
      return handleSubscriptionEvent(event, occurredAt, {
        ...deps,
        forceStatus: 'paused',
        allowEqualTimestamp: true,
        allowReactivateRevoked: false,
      });

    case 'transaction.paid':
      return handleTransactionPaid(event, occurredAt, deps);

    case 'transaction.completed':
      return handleTransactionCompleted(event, occurredAt, deps);

    case 'transaction.payment_failed':
      return handleTransactionPaymentFailed(event, occurredAt, deps);

    case 'adjustment.created':
    case 'adjustment.updated':
      return handleAdjustmentEvent(event, occurredAt, deps);

    case 'payout.created':
    case 'payout.paid':
      return handlePayoutEvent(event, occurredAt, deps);

    default:
      console.log(`[Webhook] Ignoring unhandled event type: ${eventType}`);
      return { ignored: true };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Subscription Handlers (Atomic RPC)
// ─────────────────────────────────────────────────────────────────────────────

async function handleSubscriptionEvent(event, occurredAt, opts = {}) {
  const db = opts.db || defaultDb;
  const paddle = opts.paddle || defaultPaddle;
  let sub = event.data;
  const subId = sub?.id;
  if (!subId) throw new Error(`${event.event_type}: missing subscription ID`);
  if (!sub.customer_id) throw new Error(`${event.event_type}: missing customer_id for ${subId}`);

  // For subscription.resumed, confirm authoritative Paddle state supports resuming access if API available
  if (opts.verifyResumeWithPaddle && typeof paddle?.getSubscription === 'function') {
    const liveSub = await paddle.getSubscription(subId);
    if (liveSub && liveSub.id === subId) {
      sub = {
        ...sub,
        ...liveSub,
        custom_data: liveSub.custom_data || sub.custom_data,
      };
    }
  }

  const validation = await validatePaddleItems(sub, { expectedKind: 'subscription', paddle });
  if (!validation.valid) {
    await recordRejectedBillingEvent({
      entityType: 'subscription',
      subscriptionId: subId,
      customerId: sub.customer_id,
      reason: validation.reason,
      metadata: {
        event_type: event.event_type,
        price_id: validation.priceId,
        product_id: validation.productId,
      },
    }, db);
    console.warn(`[Webhook] Rejected ${event.event_type} for ${subId}: ${validation.reason}`);
    return { ignored: true, diagnostic: `rejected:${validation.reason}` };
  }

  const existingRows = await db.query(
    'subscriptions',
    'GET',
    `id=eq.${encodeURIComponent(subId)}&select=id,user_id,status,last_paddle_updated_at`
  );
  const stored = existingRows?.[0] || null;
  const effectiveStatus = String(opts.forceStatus || sub.status || 'active').trim().toLowerCase();

  // Never allow a delayed non-canceled webhook to reactivate an already canceled Paddle subscription.
  if (stored?.status === 'canceled' && effectiveStatus !== 'canceled') {
    console.log(`[Webhook] Ignoring non-canceled ${event.event_type} for already-canceled ${subId}`);
    return { ignored: true, diagnostic: 'stale_terminal_ignored' };
  }

  // Reject delayed webhooks older than the last authoritative Paddle subscription update timestamp
  // (protects state advanced via /api/subscriptions/cancel or /api/entitlements/sync where occurred_at is null).
  if (stored?.last_paddle_updated_at) {
    const storedUpdMs = Date.parse(stored.last_paddle_updated_at);
    const incomingUpdMs = sub.updated_at ? Date.parse(sub.updated_at) : Date.parse(occurredAt);
    if (Number.isFinite(storedUpdMs) && Number.isFinite(incomingUpdMs) && incomingUpdMs < storedUpdMs) {
      console.log(`[Webhook] Ignoring stale ${event.event_type} for ${subId} (incoming < stored last_paddle_updated_at)`);
      return { ignored: true, diagnostic: 'stale_paddle_updated_ignored' };
    }
  }

  let userId = await resolveUserId(sub, { existingUserId: stored?.user_id, subscriptionId: subId }, db);
  userId = normalizeUuid(userId);

  const allowReactivate = opts.allowReactivateRevoked === 'if_paused'
    ? (stored?.status === 'paused' && effectiveStatus === 'active')
    : Boolean(opts.allowReactivateRevoked && effectiveStatus === 'active');

  const rpcResult = await applySubscriptionStateRpc(sub, {
    forceStatus: effectiveStatus,
    userId,
    priceId: validation.priceId,
    productId: validation.productId,
    billingCycle: validation.billingCycle,
    occurredAt,
    paddleUpdatedAt: sub.updated_at || null,
    grantEntitlement: ENTITLEMENT_GRANTING_STATUSES.has(effectiveStatus),
    allowEqualTimestamp: Boolean(opts.allowEqualTimestamp),
    allowReactivateRevoked: allowReactivate,
  }, db);

  if (rpcResult?.outcome === 'ownership_conflict') {
    console.warn(`[Webhook] Ownership conflict blocked on ${event.event_type} for ${subId}`);
    return { ignored: false, diagnostic: 'ownership_conflict' };
  }

  return { ignored: false };
}

// ─────────────────────────────────────────────────────────────────────────────
// Transaction Handlers (Atomic RPC)
// ─────────────────────────────────────────────────────────────────────────────

async function handleTransactionPaid(event, occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;
  const txn = event.data;
  if (!txn?.id) throw new Error('transaction.paid: missing transaction ID');

  const validation = await validatePaddleItems(txn, { paddle });
  if (!validation.valid) {
    await recordRejectedBillingEvent({
      entityType: 'purchase',
      transactionId: txn.id,
      subscriptionId: txn.subscription_id || null,
      customerId: txn.customer_id || null,
      reason: validation.reason,
      metadata: { event_type: 'transaction.paid', price_id: validation.priceId, product_id: validation.productId },
    }, db);
    return { ignored: true, diagnostic: `rejected:${validation.reason}` };
  }

  // Paid is an interim state before transaction.completed: persist purchase as 'paid'
  // and NEVER grant Pro entitlement prematurely or mark checkout_sessions completed.
  const { rpcResult } = await persistTransactionViaRpc(txn, {
    purchaseStatus: 'paid',
    entitlementEffect: 'none',
    occurredAt,
    paddleUpdatedAt: txn.updated_at || null,
  }, db, paddle);

  if (rpcResult?.outcome === 'ownership_conflict') {
    console.warn(`[Webhook] Ownership conflict blocked on transaction.paid for ${txn.id}`);
    return { ignored: false, diagnostic: 'ownership_conflict' };
  }

  return { ignored: false };
}

async function handleTransactionCompleted(event, occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;
  const txn = event.data;
  if (!txn?.id) throw new Error('transaction.completed: missing transaction ID');

  const validation = await validatePaddleItems(txn, { paddle });
  if (!validation.valid) {
    await recordRejectedBillingEvent({
      entityType: 'purchase',
      transactionId: txn.id,
      subscriptionId: txn.subscription_id || null,
      customerId: txn.customer_id || null,
      reason: validation.reason,
      metadata: { event_type: 'transaction.completed', price_id: validation.priceId, product_id: validation.productId },
    }, db);
    return { ignored: true, diagnostic: `rejected:${validation.reason}` };
  }

  // Also check if out-of-order adjustments already arrived before transaction.completed.
  // Do not swallow query errors so transient DB failures propagate to retry handling.
  const preexistingAdjustments = (await db.query(
    'adjustments',
    'GET',
    `transaction_id=eq.${encodeURIComponent(txn.id)}&select=id,action,status,adjustment_type,amount_cents,currency,raw_items,totals,occurred_at,paddle_updated_at,paddle_created_at`
  )) || [];

  const adjSummary = summarizeTransactionAdjustments(preexistingAdjustments, { transaction: txn });
  const purchaseStatus = adjSummary.effectivePurchaseStatus;
  let entitlementEffect = 'none';
  let revokeSubEntitlement = false;

  if (purchaseStatus === 'refunded' || purchaseStatus === 'disputed') {
    entitlementEffect = 'revoke';
    if (txn.subscription_id) {
      revokeSubEntitlement = await shouldRevokeSubscriptionForTransaction(txn.id, txn.subscription_id, txn, db);
    }
  } else if (validation.isLifetime && purchaseStatus === 'completed') {
    entitlementEffect = 'grant_lifetime';
  }

  const { rpcResult, parentSubResult, userId, isLifetime, billingEmail, priceId, productId } = await persistTransactionViaRpc(txn, {
    purchaseStatus,
    entitlementEffect,
    revokeSubscriptionEntitlement: revokeSubEntitlement,
    grantSubscriptionIfActive: purchaseStatus === 'completed' && !validation.isLifetime && Boolean(txn.subscription_id),
    occurredAt,
    paddleUpdatedAt: txn.updated_at || null,
  }, db, paddle);

  if (rpcResult?.outcome === 'ownership_conflict') {
    console.warn(`[Webhook] Ownership conflict blocked on transaction.completed for ${txn.id}`);
    return { ignored: false, diagnostic: 'ownership_conflict' };
  }

  await markCheckoutSessionCompleted(txn.id, txn.customer_id || null, db);

  if (userId && isLifetime && purchaseStatus === 'completed') {
    console.log(`[Webhook] Lifetime entitlement granted to user ${userId} via transaction ${txn.id}`);
  } else if (userId) {
    console.log(`[Webhook] Purchase ${txn.id} recorded (status=${purchaseStatus}) for user ${userId}`);
  } else {
    console.log(`[Webhook] Transaction ${txn.id} recorded without user link (email: ${billingEmail ? 'present' : 'unknown'})`);
    if (isLifetime && purchaseStatus === 'completed') {
      await recordUnresolvablePurchaseOrphan({
        transactionId: txn.id,
        customerId: txn.customer_id || null,
        metadata: {
          event_type: 'transaction.completed',
          is_lifetime: true,
          price_id: priceId || validation.priceId,
          product_id: productId || validation.productId,
          purchase_status: purchaseStatus,
        },
      }, db);
      return { ignored: false, diagnostic: 'unresolvable_user' };
    }
  }

  if (parentSubResult?.orphaned) {
    return { ignored: false, diagnostic: 'orphaned_subscription' };
  }
  if (parentSubResult && 'applied' in parentSubResult && parentSubResult.applied === false && parentSubResult.outcome) {
    return { ignored: false, diagnostic: `parent_sub:${parentSubResult.outcome}` };
  }

  return { ignored: false };
}

async function handleTransactionPaymentFailed(event, occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;
  const txn = event.data;
  if (!txn?.id) throw new Error('transaction.payment_failed: missing transaction ID');

  const validation = await validatePaddleItems(txn, { paddle });
  if (!validation.valid) {
    await recordRejectedBillingEvent({
      entityType: 'purchase',
      transactionId: txn.id,
      subscriptionId: txn.subscription_id || null,
      customerId: txn.customer_id || null,
      reason: validation.reason,
      metadata: { event_type: 'transaction.payment_failed', price_id: validation.priceId, product_id: validation.productId },
    }, db);
    return { ignored: true, diagnostic: `rejected:${validation.reason}` };
  }

  // Record payment_failed purchase attempt without granting entitlement or extending subscription periods.
  const { rpcResult } = await persistTransactionViaRpc(txn, {
    purchaseStatus: 'payment_failed',
    entitlementEffect: 'none',
    occurredAt,
    paddleUpdatedAt: txn.updated_at || null,
  }, db, paddle);

  if (rpcResult?.outcome === 'ownership_conflict') {
    console.warn(`[Webhook] Ownership conflict blocked on transaction.payment_failed for ${txn.id}`);
    return { ignored: false, diagnostic: 'ownership_conflict' };
  }

  return { ignored: false };
}

// ─────────────────────────────────────────────────────────────────────────────
// Adjustment & Chargeback Handlers (Paddle Billing v1 adjustments only)
// ─────────────────────────────────────────────────────────────────────────────

async function _resolveTransactionPeriodContext(txnForContext, existingPurchase, txnId, paddle) {
  if (
    txnForContext &&
    txnForContext !== existingPurchase &&
    (txnForContext.billing_period || txnForContext.billed_at || txnForContext.created_at)
  ) {
    return txnForContext;
  }
  if (typeof paddle?.getTransaction === 'function') {
    try {
      return await paddle.getTransaction(txnId, { includeAdjustments: false });
    } catch {
      return txnForContext !== existingPurchase ? txnForContext : null;
    }
  }
  return txnForContext !== existingPurchase ? txnForContext : null;
}

async function handleAdjustmentEvent(event, occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;
  const data = event.data || {};
  const adjId = data.id;
  const txnId = data.transaction_id;

  if (!adjId || !txnId) {
    throw new Error(`${event.event_type}: missing adjustment id or transaction_id`);
  }

  const adjFields = extractAdjustmentFields(data);

  const purchases = await db.query(
    'purchases',
    'GET',
    `id=eq.${encodeURIComponent(txnId)}&select=id,user_id,customer_id,subscription_id,status,amount_cents,currency,is_lifetime,price_id,product_id,created_at,last_event_occurred_at`
  );
  const existingPurchase = purchases?.[0] || null;
  let txnForContext = existingPurchase;
  if ((!existingPurchase || !(existingPurchase.amount_cents > 0) || !existingPurchase.currency) && typeof paddle?.getTransaction === 'function') {
    try {
      txnForContext = await paddle.getTransaction(txnId, { includeAdjustments: true });
    } catch {
      txnForContext = existingPurchase;
    }
  }

  const subId = data.subscription_id || existingPurchase?.subscription_id || txnForContext?.subscription_id || null;
  const evaluation = evaluateAdjustment(event, { transaction: txnForContext });

  const userId = normalizeUuid(await resolveUserId(data, {
    existingUserId: existingPurchase?.user_id,
    subscriptionId: subId,
    transactionId: txnId,
    billingEmail: extractBillingEmail(event),
  }, db));

  let purchaseStatus = null;
  let entitlementEffect = 'none';
  let revokeSubEntitlement = false;

  if (evaluation.shouldRevoke) {
    purchaseStatus = evaluation.purchaseStatus;
    entitlementEffect = 'revoke';

    if (subId) {
      const txnForPeriodCheck = await _resolveTransactionPeriodContext(txnForContext, existingPurchase, txnId, paddle);
      revokeSubEntitlement = await shouldRevokeSubscriptionForTransaction(txnId, subId, txnForPeriodCheck, db);
    }
  } else if (evaluation.action === 'refund' && evaluation.status === 'approved' && !evaluation.isTaxOnly && !evaluation.shouldCheckReversal) {
    // Check whether multiple approved adjustments on this transaction collectively equal the full transaction total.
    const dbAdjs = (await db.query(
      'adjustments',
      'GET',
      `transaction_id=eq.${encodeURIComponent(txnId)}&select=id,action,status,adjustment_type,amount_cents,currency,raw_items,totals,occurred_at,paddle_updated_at,paddle_created_at`
    ).catch(() => [])) || [];

    const mergedById = new Map();
    for (const row of dbAdjs) {
      if (row?.id) mergedById.set(row.id, row);
    }
    if (Array.isArray(txnForContext?.adjustments)) {
      for (const row of txnForContext.adjustments) {
        if (row?.id) mergedById.set(row.id, row);
      }
    }
    mergedById.set(adjId, data);

    const cumulativeSummary = summarizeTransactionAdjustments([...mergedById.values()], {
      transaction: txnForContext,
    });
    if (cumulativeSummary.hasActiveFullRefund) {
      purchaseStatus = 'refunded';
      entitlementEffect = 'revoke';
      if (subId) {
        const txnForPeriodCheck = await _resolveTransactionPeriodContext(txnForContext, existingPurchase, txnId, paddle);
        revokeSubEntitlement = await shouldRevokeSubscriptionForTransaction(
          txnId,
          subId,
          txnForPeriodCheck,
          db
        );
      }
    }
  } else if (evaluation.shouldCheckReversal) {
    // Reversals MUST verify authoritative transaction + adjustment + subscription state from Paddle
    if (!paddle || typeof paddle.getTransaction !== 'function') {
      throw new Error(`${event.event_type}: Paddle getTransaction is required to verify reversal state`);
    }

    const liveTxn = await paddle.getTransaction(txnId, { includeAdjustments: true });
    const txnValidation = await validatePaddleItems(liveTxn, { paddle });
    if (!txnValidation.valid) {
      await recordRejectedBillingEvent({
        entityType: 'purchase',
        transactionId: txnId,
        subscriptionId: subId,
        customerId: data.customer_id || liveTxn.customer_id || null,
        reason: txnValidation.reason,
        metadata: { event_type: event.event_type, adjustment_id: adjId },
      }, db);
      return { ignored: true, diagnostic: `rejected:${txnValidation.reason}` };
    }

    // Gather authoritative adjustments from Paddle (plus fallback to listAdjustments if not embedded)
    let authoritativeAdjs = Array.isArray(liveTxn.adjustments) ? [...liveTxn.adjustments] : null;
    if (!authoritativeAdjs && typeof paddle.listAdjustments === 'function') {
      authoritativeAdjs = await paddle.listAdjustments({ transactionId: txnId });
    }
    const dbAdjs = (await db.query(
      'adjustments',
      'GET',
      `transaction_id=eq.${encodeURIComponent(txnId)}&select=id,action,status,adjustment_type,amount_cents,currency,raw_items,totals,occurred_at,paddle_updated_at,paddle_created_at`
    )) || [];

    // Merge authoritative adjustments with DB rows & incoming webhook payload (Paddle live wins by id)
    const mergedById = new Map();
    for (const row of dbAdjs) mergedById.set(row.id, row);
    for (const row of (authoritativeAdjs || [])) {
      if (row?.id) mergedById.set(row.id, row);
    }
    // Ensure incoming webhook state is represented if newer or absent in live response
    const existingLive = mergedById.get(adjId);
    const liveTs = existingLive?.updated_at ? new Date(existingLive.updated_at).getTime() : 0;
    const incomingTs = data.updated_at ? new Date(data.updated_at).getTime() : new Date(occurredAt).getTime();
    if (!existingLive || incomingTs >= liveTs) {
      mergedById.set(adjId, data);
    }

    const summary = summarizeTransactionAdjustments([...mergedById.values()], { transaction: liveTxn });
    const liveTxnStatus = String(liveTxn.status || '').toLowerCase();

    if (liveTxnStatus !== 'completed') {
      purchaseStatus = liveTxnStatus || null;
      entitlementEffect = 'none';
    } else if (summary.effectivePurchaseStatus !== 'completed') {
      // Another active chargeback or full refund still exists on this transaction
      purchaseStatus = summary.effectivePurchaseStatus;
      entitlementEffect = 'none';
    } else {
      purchaseStatus = 'completed';
      const resolvedSubId = liveTxn.subscription_id || subId;

      if (resolvedSubId) {
        if (typeof paddle.getSubscription !== 'function') {
          throw new Error(`${event.event_type}: Paddle getSubscription is required to verify subscription reversal eligibility`);
        }
        const liveSub = await paddle.getSubscription(resolvedSubId);
        const subValidation = await validatePaddleItems(liveSub, { expectedKind: 'subscription', paddle });
        if (!subValidation.valid) {
          entitlementEffect = 'none';
        } else {
          // Sync authoritative subscription state first (without reactivating revoked entitlement directly)
          await applySubscriptionStateRpc(liveSub, {
            userId,
            priceId: subValidation.priceId,
            productId: subValidation.productId,
            billingCycle: subValidation.billingCycle,
            occurredAt: null,
            paddleUpdatedAt: liveSub.updated_at || null,
            grantEntitlement: false,
            allowReactivateRevoked: false,
          }, db);

          const liveSubStatus = String(liveSub.status || '').toLowerCase();
          const livePeriodEnd = liveSub.current_billing_period?.ends_at || null;
          const isSubCurrentlyValid = liveSubStatus === 'active' && livePeriodEnd && new Date(livePeriodEnd).getTime() > depsNow(deps);

          entitlementEffect = isSubCurrentlyValid ? 'restore_from_reversal' : 'none';
        }
      } else {
        // Lifetime / one-time completed transaction with no remaining revoking adjustments
        entitlementEffect = txnValidation.isLifetime ? 'restore_from_reversal' : 'none';
      }
    }
  }

  console.log(
    `[Webhook] Adjustment ${adjId} (${event.event_type}) txn=${txnId} reason=${evaluation.reason} effect=${entitlementEffect}`
  );

  await applyPurchaseAndAdjustmentRpc({
    transactionId: txnId,
    customerId: data.customer_id || existingPurchase?.customer_id || null,
    userId,
    subscriptionId: subId,
    purchaseStatus,
    occurredAt,
    paddleUpdatedAt: data.updated_at || null,
    adjustmentId: adjId,
    adjustmentAction: evaluation.action,
    adjustmentStatus: evaluation.status,
    adjustmentType: evaluation.adjustmentType,
    adjustmentReason: adjFields.adjustmentReason,
    adjustmentAmountCents: adjFields.adjustmentAmountCents,
    adjustmentCurrency: adjFields.adjustmentCurrency,
    adjustmentItems: adjFields.adjustmentItems,
    adjustmentTotals: adjFields.adjustmentTotals,
    adjustmentCreatedAt: adjFields.adjustmentCreatedAt,
    adjustmentUpdatedAt: adjFields.adjustmentUpdatedAt,
    entitlementEffect,
    revokeSubscriptionEntitlement: revokeSubEntitlement,
  }, db);

  return { ignored: false };
}

async function handlePayoutEvent(event, occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const payoutFields = extractPayoutEventFields(event, occurredAt);
  const rpcResult = await applyPayoutEventRpc(payoutFields, db);

  if (rpcResult && rpcResult.applied === false && (
    rpcResult.outcome === 'stale_payout_event_ignored' ||
    rpcResult.outcome === 'stale_payout_regression_ignored'
  )) {
    console.log(`[Webhook] Ignored stale ${event.event_type} for ${payoutFields.payoutId}: ${rpcResult.outcome}`);
    return { ignored: true, diagnostic: rpcResult.outcome };
  }

  console.log(
    `[Webhook] Payout ${payoutFields.payoutId} (${event.event_type}) status=${payoutFields.status} amount=${payoutFields.amountCents} ${payoutFields.currency}`
  );
  return { ignored: false };
}

function depsNow(deps) {
  return typeof deps?.nowMs === 'number' ? deps.nowMs : Date.now();
}

module.exports.processEvent = processEvent;
module.exports.dispatchEvent = dispatchEvent;
module.exports.handleSubscriptionEvent = handleSubscriptionEvent;
module.exports.handleTransactionPaid = handleTransactionPaid;
module.exports.handleTransactionCompleted = handleTransactionCompleted;
module.exports.handleTransactionPaymentFailed = handleTransactionPaymentFailed;
module.exports.handleAdjustmentEvent = handleAdjustmentEvent;
module.exports.handlePayoutEvent = handlePayoutEvent;
module.exports.STALE_PROCESSING_SECONDS = STALE_PROCESSING_SECONDS;
module.exports.STALE_PROCESSING_MS = STALE_PROCESSING_SECONDS * 1000;
