/**
 * POST /api/entitlements/sync
 *
 * Force-reconciles a user's entitlement against the live Paddle Sandbox API.
 * Uses Phase 1/2 atomic RPCs:
 *   - public.check_sync_cooldown(...) (with burst rate limit + cooldown safeguards)
 *   - public.apply_subscription_state(...) (nullable periods, past_due protection, paddle_updated_at)
 *   - public.apply_purchase_and_adjustment(...) (inspects actual Paddle adjustments, never fictional status='refunded')
 *
 * Returns fresh signed Ed25519 token (exp capped to entitlement valid_until) +
 * authoritative account summary + optional server-verified transaction_verification status.
 */

'use strict';

const { validateEnv, env } = require('../../lib/env');
const defaultDb = require('../../lib/supabase');
const defaultPaddle = require('../../lib/paddle');
const { signEntitlementToken, decodeTokenClaims } = require('../../lib/token');
const { buildAccountSummary, fetchUserPurchases } = require('../../lib/account');
const { extractCustomUserId, evaluateAdjustment } = require('../../lib/webhook');
const {
  validatePaddleItems,
  recordRejectedBillingEvent,
  checkCustomerOwnership,
  applySubscriptionStateRpc,
  applyPurchaseAndAdjustmentRpc,
  ensureParentSubscriptionForTransaction,
  summarizeTransactionAdjustments,
  shouldRevokeSubscriptionForTransaction,
  markCheckoutSessionCompleted,
  extractAdjustmentFields,
  persistTransactionViaRpc,
  resolvePurchaseOrphan,
} = require('../../lib/entitlements');
const { json, handleMethodAndCors, extractBearerToken, readRawBody, withErrorHandling } = require('../../lib/http');

validateEnv();

const TXN_ID_REGEX = /^txn_[a-zA-Z0-9]+$/;

/** In-memory cooldown fallback when Phase 2 DB RPC is not present (e.g. unit mocks). */
const _fallbackSyncWindow = new Map();

function isRpcMissingError(err) {
  const code = err?.body?.code || err?.code;
  return err?.status === 404 || code === 'PGRST202' || /Could not find the function/i.test(err?.message || '');
}

async function checkSyncRateLimit(userId, hasTxnHint, db, nowMs) {
  try {
    const rows = await db.rpc('check_sync_cooldown', {
      p_user_id: userId,
      p_has_txn_hint: hasTxnHint,
      p_cooldown_seconds: 15,
      p_burst_window_seconds: 60,
      p_max_burst: 10,
    });
    const row = Array.isArray(rows) ? rows[0] : rows;
    if (row && typeof row.allowed === 'boolean') {
      return row;
    }
  } catch (err) {
    if (!isRpcMissingError(err)) throw err;
  }

  // Fallback in-memory cooldown when check_sync_cooldown RPC isn't available
  const entry = _fallbackSyncWindow.get(userId) || { windowStart: nowMs, count: 0, lastFullSyncAt: 0 };
  if (nowMs - entry.windowStart >= 60_000) {
    entry.windowStart = nowMs;
    entry.count = 1;
  } else {
    entry.count += 1;
  }

  if (entry.count > 10) {
    _fallbackSyncWindow.set(userId, entry);
    const retryAfter = Math.max(1, Math.ceil((entry.windowStart + 60_000 - nowMs) / 1000));
    return { allowed: false, run_full_paddle_sync: false, retry_after_seconds: retryAfter, reason: 'rate_limited' };
  }

  const fullDue = !entry.lastFullSyncAt || (nowMs - entry.lastFullSyncAt >= 15_000);
  if (fullDue) entry.lastFullSyncAt = nowMs;
  _fallbackSyncWindow.set(userId, entry);
  return { allowed: true, run_full_paddle_sync: fullDue, retry_after_seconds: 0, reason: fullDue ? 'ok' : 'cooldown_db_only' };
}

/**
 * Verifies that a Paddle record (transaction or subscription) genuinely belongs
 * to the authenticated Supabase user before reconciling it into their account.
 */
function isOwnedByUser(paddleObj, user, verifiedCustomerEmails = new Set()) {
  if (!paddleObj || !user?.id) return false;
  const customUid = extractCustomUserId({ data: paddleObj });
  if (customUid) {
    return customUid === user.id;
  }
  const isConfirmed = Boolean(user.email_confirmed_at || user.confirmed_at);
  const userEmail = (user.email || '').trim().toLowerCase();
  if (!isConfirmed || !userEmail) return false;

  const inlineEmail = (
    paddleObj.customer?.email ||
    paddleObj.billing_details?.email ||
    ''
  ).trim().toLowerCase();
  if (inlineEmail && inlineEmail === userEmail) return true;
  if (paddleObj.customer_id && verifiedCustomerEmails.has(paddleObj.customer_id)) return true;
  return false;
}

/**
 * Reconciles a single Paddle subscription object into DB + entitlements via apply_subscription_state RPC.
 */
async function reconcileLiveSubscription(liveSub, user, existingSub, db, paddle = defaultPaddle) {
  if (!liveSub?.id || !liveSub.customer_id) return false;

  const validation = await validatePaddleItems(liveSub, { expectedKind: 'subscription', paddle });
  if (!validation.valid) {
    await recordRejectedBillingEvent({
      entityType: 'subscription',
      subscriptionId: liveSub.id,
      customerId: liveSub.customer_id,
      reason: validation.reason,
      metadata: { source: 'sync', price_id: validation.priceId, product_id: validation.productId },
    }, db);
    return false;
  }

  const ownership = await checkCustomerOwnership(liveSub.customer_id, user.id, db);
  if (ownership.conflict) {
    return false;
  }

  const liveStatus = String(liveSub.status || '').toLowerCase();
  // Only reactivate a previously paused subscription during sync when Paddle confirms it is active
  // (SQL apply_subscription_state still blocks reactivation if latest purchase is refunded/disputed).
  const allowReactivatePaused = Boolean(existingSub?.status === 'paused' && liveStatus === 'active');

  const rpcRes = await applySubscriptionStateRpc(liveSub, {
    userId: user.id,
    customerEmail: user.email || null,
    priceId: validation.priceId,
    productId: validation.productId,
    billingCycle: validation.billingCycle,
    occurredAt: null, // Sync must NEVER overwrite last_event_occurred_at with wall-clock now()
    paddleUpdatedAt: liveSub.updated_at || null,
    grantEntitlement: liveStatus === 'active',
    allowEqualTimestamp: false,
    allowReactivateRevoked: allowReactivatePaused,
  }, db);

  return Boolean(rpcRes?.applied);
}

/**
 * Reconciles a single Paddle transaction object (including Paddle adjustments) into purchases + entitlements.
 */
async function reconcileLiveTransaction(liveTxn, user, verifiedCustomerEmails, db, paddle, seenSubs = null, seenTxns = null) {
  if (!liveTxn?.id) return { changed: false, status: 'invalid' };
  if (seenTxns && seenTxns.has(liveTxn.id)) {
    return { changed: false, status: seenTxns.get(liveTxn.id) };
  }

  if (!isOwnedByUser(liveTxn, user, verifiedCustomerEmails)) {
    return { changed: false, status: 'unauthorized' };
  }

  if (liveTxn.customer_id) {
    const custOwnership = await checkCustomerOwnership(liveTxn.customer_id, user.id, db);
    if (custOwnership.conflict) {
      return { changed: false, status: 'unauthorized' };
    }
  }

  const existingPurchases = await db.query(
    'purchases',
    'GET',
    `id=eq.${encodeURIComponent(liveTxn.id)}&select=id,user_id,status,subscription_id`
  );
  const existingPurchase = existingPurchases?.[0] || null;
  if (existingPurchase?.user_id && existingPurchase.user_id !== user.id) {
    return { changed: false, status: 'unauthorized' };
  }

  const validation = await validatePaddleItems(liveTxn, { paddle });
  if (!validation.valid) {
    await recordRejectedBillingEvent({
      entityType: 'purchase',
      transactionId: liveTxn.id,
      subscriptionId: liveTxn.subscription_id || null,
      customerId: liveTxn.customer_id || null,
      reason: validation.reason,
      metadata: { source: 'sync', price_id: validation.priceId, product_id: validation.productId },
    }, db);
    return { changed: false, status: 'unrecognized_product' };
  }

  const liveStatus = String(liveTxn.status || '').toLowerCase();

  // Interim 'paid' or failed states must NOT grant Pro entitlement or treat purchase as fulfilled
  if (liveStatus === 'paid' || liveStatus === 'payment_failed') {
    if (liveTxn.subscription_id && typeof paddle?.getSubscription === 'function') {
      try {
        await ensureParentSubscriptionForTransaction(liveTxn, user.id, db, paddle);
      } catch (e) {
        console.warn(`[Sync] Failed to bootstrap parent subscription ${liveTxn.subscription_id}:`, e.message);
      }
    }
    const { rpcResult } = await persistTransactionViaRpc(liveTxn, {
      userId: user.id,
      fetchCustomerEmail: false,
      purchaseStatus: liveStatus,
      entitlementEffect: 'none',
      occurredAt: null,
      paddleUpdatedAt: liveTxn.updated_at || null,
      skipParentBootstrap: true,
    }, db, paddle);
    if (rpcResult?.outcome === 'ownership_conflict') {
      console.warn(`[Sync] Ownership conflict blocked on ${liveStatus} transaction ${liveTxn.id}`);
      if (seenTxns) seenTxns.set(liveTxn.id, 'unauthorized');
      return { changed: false, status: 'unauthorized' };
    }
    if (seenTxns) seenTxns.set(liveTxn.id, liveStatus);
    return { changed: true, status: liveStatus, isLifetime: validation.isLifetime };
  }

  if (liveStatus !== 'completed') {
    if (seenTxns) seenTxns.set(liveTxn.id, liveStatus);
    return { changed: false, status: liveStatus, isLifetime: validation.isLifetime };
  }

  // Reconcile parent subscription for completed transactions
  if (liveTxn.subscription_id && (!seenSubs || !seenSubs.has(liveTxn.subscription_id))) {
    try {
      const liveSub = await paddle.getSubscription(liveTxn.subscription_id);
      if (isOwnedByUser(liveSub, user, verifiedCustomerEmails)) {
        if (seenSubs) seenSubs.add(liveTxn.subscription_id);
        await reconcileLiveSubscription(liveSub, user, null, db, paddle);
      }
    } catch (e) {
      console.warn(`[Sync] Failed to reconcile parent subscription ${liveTxn.subscription_id}:`, e.message);
    }
  }

  // Inspect actual Paddle adjustments (from embedded ?include=adjustments or listAdjustments fallback)
  let adjustments = Array.isArray(liveTxn.adjustments) ? liveTxn.adjustments : null;
  if (!adjustments && typeof paddle?.listAdjustments === 'function') {
    try {
      adjustments = await paddle.listAdjustments({ transactionId: liveTxn.id });
    } catch {
      adjustments = [];
    }
  }
  adjustments = adjustments || [];

  const sortedAdjustments = [...adjustments].sort((a, b) => {
    const aMs = new Date(a?.updated_at || a?.created_at || 0).getTime();
    const bMs = new Date(b?.updated_at || b?.created_at || 0).getTime();
    return aMs - bMs;
  });

  const adjSummary = summarizeTransactionAdjustments(sortedAdjustments, { transaction: liveTxn });
  const effectiveStatus = adjSummary.effectivePurchaseStatus; // 'completed' | 'refunded' | 'disputed'

  // Determine whether subscription entitlement should be revoked or restored
  let entitlementEffect = 'none';
  let revokeSubEntitlement = false;

  if (effectiveStatus === 'refunded' || effectiveStatus === 'disputed') {
    entitlementEffect = 'revoke';
    if (liveTxn.subscription_id) {
      revokeSubEntitlement = await shouldRevokeSubscriptionForTransaction(
        liveTxn.id,
        liveTxn.subscription_id,
        liveTxn,
        db
      );
    }
  } else if (
    existingPurchase &&
    (existingPurchase.status === 'refunded' || existingPurchase.status === 'disputed') &&
    sortedAdjustments.length > 0
  ) {
    // Previously revoked purchase now shows no active revoking adjustment in Paddle (e.g. reversal)
    if (validation.isLifetime) {
      entitlementEffect = 'restore_from_reversal';
    } else if (liveTxn.subscription_id) {
      const subRows = await db.query(
        'subscriptions',
        'GET',
        `id=eq.${encodeURIComponent(liveTxn.subscription_id)}&select=id,status,current_period_end`
      );
      const subRow = subRows?.[0];
      if (subRow?.status === 'active' && subRow.current_period_end && new Date(subRow.current_period_end).getTime() > Date.now()) {
        entitlementEffect = 'restore_from_reversal';
      }
    }
  } else if (validation.isLifetime) {
    entitlementEffect = 'grant_lifetime';
  }

  // First persist base purchase row
  const { rpcResult } = await persistTransactionViaRpc(liveTxn, {
    userId: user.id,
    fetchCustomerEmail: false,
    purchaseStatus: effectiveStatus,
    entitlementEffect: sortedAdjustments.length === 0 ? entitlementEffect : 'none',
    occurredAt: null,
    paddleUpdatedAt: liveTxn.updated_at || null,
    skipParentBootstrap: true,
  }, db, paddle);

  if (rpcResult?.outcome === 'ownership_conflict') {
    console.warn(`[Sync] Ownership conflict blocked on ${effectiveStatus} transaction ${liveTxn.id}`);
    if (seenTxns) seenTxns.set(liveTxn.id, 'unauthorized');
    return { changed: false, status: 'unauthorized' };
  }

  // Persist every Paddle adjustment idempotently and apply final entitlement effect on the last one
  for (let i = 0; i < sortedAdjustments.length; i += 1) {
    const adj = sortedAdjustments[i];
    if (!adj?.id) continue;
    const isLast = i === sortedAdjustments.length - 1;
    const evalAdj = evaluateAdjustment(adj, { transaction: liveTxn });
    const fields = extractAdjustmentFields(adj);

    await applyPurchaseAndAdjustmentRpc({
      transactionId: liveTxn.id,
      customerId: adj.customer_id || liveTxn.customer_id || null,
      userId: user.id,
      subscriptionId: adj.subscription_id || liveTxn.subscription_id || null,
      purchaseStatus: isLast ? effectiveStatus : null,
      occurredAt: null,
      paddleUpdatedAt: adj.updated_at || null,
      adjustmentId: adj.id,
      adjustmentAction: evalAdj.action,
      adjustmentStatus: evalAdj.status,
      adjustmentType: evalAdj.adjustmentType,
      adjustmentReason: fields.adjustmentReason,
      adjustmentAmountCents: fields.adjustmentAmountCents,
      adjustmentCurrency: fields.adjustmentCurrency,
      adjustmentItems: fields.adjustmentItems,
      adjustmentTotals: fields.adjustmentTotals,
      adjustmentCreatedAt: fields.adjustmentCreatedAt,
      adjustmentUpdatedAt: fields.adjustmentUpdatedAt,
      entitlementEffect: isLast ? entitlementEffect : 'none',
      revokeSubscriptionEntitlement: isLast ? revokeSubEntitlement : false,
    }, db);
  }

  await markCheckoutSessionCompleted(liveTxn.id, liveTxn.customer_id || null, db);
  if (validation.isLifetime && effectiveStatus === 'completed') {
    await resolvePurchaseOrphan({
      transactionId: liveTxn.id,
      resolvedBy: 'sync_endpoint',
      notes: 'Lifetime purchase reconciled to authenticated user',
    }, db);
  }

  if (seenTxns) seenTxns.set(liveTxn.id, effectiveStatus);
  return { changed: true, status: effectiveStatus, isLifetime: validation.isLifetime };
}

async function syncUserEntitlements(req, res, deps = {}) {
  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();

  if (handleMethodAndCors(req, res, ['POST'])) return;

  const accessToken = extractBearerToken(req);
  if (!accessToken) {
    return json(res, 401, { error: 'Authorization header required' });
  }

  const user = await db.verifyUserToken(accessToken);

  // Parse optional body { transaction_id }
  let rawTxnHint = null;
  let requestedTxnId = null;
  try {
    const raw = await readRawBody(req, 4096);
    if (raw && raw.trim().length > 0) {
      const parsed = JSON.parse(raw);
      if (parsed?.transaction_id !== undefined && parsed?.transaction_id !== null && String(parsed.transaction_id).trim() !== '') {
        rawTxnHint = String(parsed.transaction_id).trim();
        if (TXN_ID_REGEX.test(rawTxnHint)) {
          requestedTxnId = rawTxnHint;
        }
      }
    }
  } catch {
    // Ignore empty or non-JSON optional body on legacy callers
  }

  // Enforce burst rate-limit and sync cooldown unless explicitly bypassed in unit test
  let cooldownInfo = { allowed: true, run_full_paddle_sync: true, retry_after_seconds: 0, reason: 'ok' };
  if (!deps.bypassCooldown) {
    cooldownInfo = await checkSyncRateLimit(user.id, Boolean(requestedTxnId), db, nowMs);
    if (!cooldownInfo.allowed) {
      res.setHeader('Retry-After', String(cooldownInfo.retry_after_seconds || 10));
      return json(res, 429, {
        error: 'Too many sync requests. Please wait a moment before trying again.',
        code: 'RATE_LIMITED',
        retry_after_seconds: cooldownInfo.retry_after_seconds || 10,
      });
    }
  }

  await db.rpc('ensure_profile', { p_user_id: user.id });

  let synced = false;
  const verifiedCustomerEmails = new Set();
  const seenSubs = new Set();
  const seenTxns = new Map();
  let transactionVerification = null;

  // 1. If caller provided a transaction_id hint (e.g. from /checkout/success?txn=...),
  //    verify its real server-side Paddle status directly.
  if (rawTxnHint && !requestedTxnId) {
    transactionVerification = {
      transaction_id: rawTxnHint,
      status: 'invalid',
      found: false,
      owned: false,
    };
  } else if (requestedTxnId) {
    try {
      const liveTxn = await paddle.getTransaction(requestedTxnId, { includeAdjustments: true });
      if (liveTxn?.customer_id && typeof paddle.getCustomer === 'function') {
        try {
          const cust = await paddle.getCustomer(liveTxn.customer_id);
          const userEmail = (user.email || '').trim().toLowerCase();
          if (cust?.email && cust.email.trim().toLowerCase() === userEmail && (user.email_confirmed_at || user.confirmed_at)) {
            verifiedCustomerEmails.add(liveTxn.customer_id);
          }
        } catch {
          // Non-fatal
        }
      }
      const txnRes = await reconcileLiveTransaction(liveTxn, user, verifiedCustomerEmails, db, paddle, seenSubs, seenTxns);
      if (txnRes.changed) synced = true;
      transactionVerification = {
        transaction_id: liveTxn.id,
        status: txnRes.status,
        paddle_status: String(liveTxn.status || '').toLowerCase(),
        found: true,
        owned: txnRes.status !== 'unauthorized',
        is_lifetime: Boolean(txnRes.isLifetime),
        subscription_id: liveTxn.subscription_id || null,
      };
    } catch (e) {
      console.warn(`[Sync] Failed to reconcile transaction ${requestedTxnId}:`, e.message);
      transactionVerification = {
        transaction_id: requestedTxnId,
        status: e.status === 404 ? 'not_found' : 'lookup_failed',
        found: e.status === 404 ? false : null,
        owned: e.status === 404 ? false : null,
        error: e.status !== 404,
      };
    }
  }

  // 2. Reconcile known user subscriptions & lifetime purchases from DB (and mapped customer in Paddle)
  if (cooldownInfo.run_full_paddle_sync || !requestedTxnId) {
    const [subscriptions, lifetimePurchases, mappedCustomers] = await Promise.all([
      db.query(
        'subscriptions',
        'GET',
        `user_id=eq.${encodeURIComponent(user.id)}&status=in.(active,trialing,past_due,canceled,paused)&select=id,status,current_period_end,cancel_at_period_end,last_paddle_updated_at`
      ),
      db.query(
        'purchases',
        'GET',
        `user_id=eq.${encodeURIComponent(user.id)}&is_lifetime=eq.true&status=in.(completed,disputed)&select=id,status`
      ),
      db.query(
        'billing_customers',
        'GET',
        `user_id=eq.${encodeURIComponent(user.id)}&select=paddle_customer_id`
      ).catch(() => []),
    ]);

    for (const sub of (subscriptions || [])) {
      if (seenSubs.has(sub.id)) continue;
      try {
        const liveSub = await paddle.getSubscription(sub.id);
        seenSubs.add(sub.id);
        if (await reconcileLiveSubscription(liveSub, user, sub, db, paddle)) {
          synced = true;
        }
      } catch (e) {
        console.warn(`[Sync] Failed to fetch live subscription ${sub.id} from Paddle:`, e.message);
      }
    }

    for (const purchase of (lifetimePurchases || [])) {
      if (seenTxns.has(purchase.id)) continue;
      try {
        const liveTxn = await paddle.getTransaction(purchase.id, { includeAdjustments: true });
        const txnRes = await reconcileLiveTransaction(liveTxn, user, verifiedCustomerEmails, db, paddle, seenSubs, seenTxns);
        if (txnRes.changed) synced = true;
      } catch (e) {
        console.warn(`[Sync] Failed to verify lifetime purchase ${purchase.id} from Paddle:`, e.message);
      }
    }

    // 3. Mapped billing_customers reconciliation (fast paginated customer lookup avoids broad recent scan)
    if (cooldownInfo.run_full_paddle_sync) {
      for (const mc of (mappedCustomers || [])) {
        if (!mc?.paddle_customer_id) continue;
        try {
          if (typeof paddle.listSubscriptionsByCustomer === 'function') {
            const custSubs = await paddle.listSubscriptionsByCustomer(mc.paddle_customer_id);
            for (const liveSub of custSubs || []) {
              if (!seenSubs.has(liveSub.id) && isOwnedByUser(liveSub, user, verifiedCustomerEmails)) {
                seenSubs.add(liveSub.id);
                if (await reconcileLiveSubscription(liveSub, user, null, db, paddle)) synced = true;
              }
            }
          }
          if (typeof paddle.listTransactionsByCustomer === 'function') {
            const custTxns = await paddle.listTransactionsByCustomer(mc.paddle_customer_id, { includeAdjustments: true });
            for (const liveTxn of custTxns || []) {
              const txnRes = await reconcileLiveTransaction(liveTxn, user, verifiedCustomerEmails, db, paddle, seenSubs, seenTxns);
              if (txnRes.changed) synced = true;
            }
          }
        } catch (e) {
          console.warn(`[Sync] Mapped customer reconciliation failed for ${mc.paddle_customer_id}:`, e.message);
        }
      }

      // 4. Recovery pass when user has no active Pro entitlement OR no recorded purchases yet
      const [preCheckRows, existingUserPurchases] = await Promise.all([
        db.rpc('get_effective_entitlement', { p_user_id: user.id }),
        db.query('purchases', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&select=id&limit=1`),
      ]);
      const preCheck = Array.isArray(preCheckRows) ? preCheckRows[0] : preCheckRows;
      const needsRecovery = !preCheck || preCheck.tier === 'free' || !(existingUserPurchases?.length > 0);

      if (needsRecovery) {
        const confirmedEmail = (user.email_confirmed_at || user.confirmed_at) && user.email
          ? user.email.trim().toLowerCase()
          : null;

        if (confirmedEmail && typeof paddle.listCustomersByEmail === 'function') {
          try {
            const customers = await paddle.listCustomersByEmail(confirmedEmail);
            for (const cust of customers || []) {
              if (!cust?.id) continue;
              const ownership = await checkCustomerOwnership(cust.id, user.id, db);
              if (ownership.conflict) continue;

              verifiedCustomerEmails.add(cust.id);
              const custSubs = await paddle.listSubscriptionsByCustomer(cust.id);
              for (const liveSub of custSubs || []) {
                if (!seenSubs.has(liveSub.id) && isOwnedByUser(liveSub, user, verifiedCustomerEmails)) {
                  seenSubs.add(liveSub.id);
                  if (await reconcileLiveSubscription(liveSub, user, null, db, paddle)) synced = true;
                }
              }
              const custTxns = await paddle.listTransactionsByCustomer(cust.id, { includeAdjustments: true });
              for (const liveTxn of custTxns || []) {
                const txnRes = await reconcileLiveTransaction(liveTxn, user, verifiedCustomerEmails, db, paddle, seenSubs, seenTxns);
                if (txnRes.changed) synced = true;
              }
            }
          } catch (e) {
            console.warn(`[Sync] Customer-email recovery lookup failed:`, e.message);
          }
        }

        const [postCustomerRows, postPurchases] = await Promise.all([
          db.rpc('get_effective_entitlement', { p_user_id: user.id }),
          db.query('purchases', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&select=id&limit=1`),
        ]);
        const postCustomer = Array.isArray(postCustomerRows) ? postCustomerRows[0] : postCustomerRows;
        const stillNeedsRecovery = !postCustomer || postCustomer.tier === 'free' || !(postPurchases?.length > 0);

        if (stillNeedsRecovery && typeof paddle.listRecentSubscriptions === 'function') {
          try {
            const recentSubs = await paddle.listRecentSubscriptions(50);
            for (const liveSub of recentSubs || []) {
              if (!seenSubs.has(liveSub.id) && extractCustomUserId({ data: liveSub }) === user.id) {
                seenSubs.add(liveSub.id);
                if (await reconcileLiveSubscription(liveSub, user, null, db, paddle)) synced = true;
              }
            }
            const recentTxns = await paddle.listRecentCompletedTransactions(50);
            for (const liveTxn of recentTxns || []) {
              if (extractCustomUserId({ data: liveTxn }) === user.id) {
                const txnRes = await reconcileLiveTransaction(liveTxn, user, verifiedCustomerEmails, db, paddle, seenSubs, seenTxns);
                if (txnRes.changed) synced = true;
              }
            }
          } catch (e) {
            console.warn(`[Sync] Recent custom_data recovery lookup failed:`, e.message);
          }
        }
      }
    }
  }

  // 5. Expire any stale active subscription entitlements whose valid_until has already passed.
  //    Strictly scoped to source_type='subscription' — NEVER touches manual_grant entitlements.
  const nowIso = new Date(nowMs).toISOString();
  await db.query(
    'entitlements',
    'PATCH',
    `user_id=eq.${encodeURIComponent(user.id)}&source_type=eq.subscription&status=eq.active&is_lifetime=eq.false&valid_until=lte.${encodeURIComponent(nowIso)}`,
    { status: 'expired', last_verified_at: nowIso }
  );

  // 6. Resolve authoritative account state & sign fresh Ed25519 token
  const [entitlementRows, profiles, updatedSubs, updatedPurchases, updatedEnts, billingCustomers] = await Promise.all([
    db.rpc('get_effective_entitlement', { p_user_id: user.id }),
    db.query('profiles', 'GET', `id=eq.${encodeURIComponent(user.id)}&select=id,display_id,email,is_confirmed`),
    db.query('subscriptions', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&order=updated_at.desc&limit=25`),
    fetchUserPurchases(db, user.id, deps.purchaseQueryOpts),
    db.query('entitlements', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=10`),
    db.query('billing_customers', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&order=updated_at.desc&limit=5`).catch(() => []),
  ]);

  const entitlement = Array.isArray(entitlementRows) ? entitlementRows[0] : entitlementRows;
  const profile = profiles?.[0] || null;
  const displayId = profile?.display_id || 'VV-UNKNOWN';

  let tier = entitlement?.tier || 'free';
  let isLifetime = entitlement?.is_lifetime ?? false;
  let validUntil = entitlement?.valid_until || null;

  // Defense in depth: never issue a Pro token for an already-expired non-lifetime entitlement
  if (tier === 'pro' && !isLifetime && validUntil && new Date(validUntil).getTime() <= nowMs) {
    tier = 'free';
    validUntil = null;
  }

  const token = signEntitlementToken({
    userId: user.id,
    displayId,
    tier,
    isLifetime,
    validUntil,
  });

  const claims = decodeTokenClaims(token);
  const ttlSeconds = parseInt(env('ENTITLEMENT_TOKEN_TTL_SECONDS'), 10);
  const expiresAt = claims?.exp
    ? new Date(claims.exp * 1000).toISOString()
    : new Date(nowMs + ttlSeconds * 1000).toISOString();

  const account = buildAccountSummary({
    user,
    profile,
    effective: entitlement,
    subscriptions: updatedSubs,
    purchases: updatedPurchases,
    entitlements: updatedEnts,
    billingCustomers,
    now: new Date(nowMs),
  });

  return json(res, 200, {
    token,
    tier,
    is_lifetime: isLifetime,
    valid_until: validUntil,
    expires_at: expiresAt,
    display_id: displayId,
    synced,
    cooldown_active: !cooldownInfo.run_full_paddle_sync,
    ...(transactionVerification ? { transaction_verification: transactionVerification } : {}),
    account,
  });
}

module.exports = withErrorHandling((req, res) => syncUserEntitlements(req, res));
module.exports.syncUserEntitlements = syncUserEntitlements;
module.exports.reconcileLiveSubscription = reconcileLiveSubscription;
module.exports.reconcileLiveTransaction = reconcileLiveTransaction;
module.exports.isOwnedByUser = isOwnedByUser;
