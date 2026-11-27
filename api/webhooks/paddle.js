/**
 * POST /api/webhooks/paddle
 *
 * Receives and processes Paddle Sandbox webhook events durably.
 *
 * Security & Reliability Architecture:
 *   1. HMAC-SHA256 signature verification using raw body (never parsed body).
 *   2. Timing-safe comparison (crypto.timingSafeEqual).
 *   3. 300-second timestamp tolerance (serverless cold-start safe).
 *   4. Synchronous durable processing BEFORE HTTP 200 response so serverless
 *      containers never freeze mid-flight, and failures return 500 for Paddle retry.
 *   5. Atomic idempotency via public.claim_webhook_event() DB function, plus
 *      stale 'processing' lock recovery (>35s) and 503 on in-flight concurrency.
 */

'use strict';

const { validateEnv } = require('../../lib/env');
const defaultDb = require('../../lib/supabase');
const defaultPaddle = require('../../lib/paddle');
const {
  verifyPaddleWebhook,
  extractCustomUserId,
  extractBillingEmail,
  isStaleEvent,
  evaluateAdjustment,
} = require('../../lib/webhook');
const {
  ENTITLEMENT_GRANTING_STATUSES,
  detectBillingCycle,
  extractPriceAndProduct,
  resolveUserId,
  upsertSubscriptionEntitlement,
  upsertSubscriptionRecord,
  upsertPurchaseRecord,
  revokeEntitlementBySource,
} = require('../../lib/entitlements');
const { readRawBody, json, withErrorHandling } = require('../../lib/http');

validateEnv();

/** Processing lock older than 35s (exceeds Vercel 30s maxDuration) is safely reclaimable. */
const STALE_PROCESSING_MS = 35_000;

async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed' });
  }

  const rawBody = await readRawBody(req, 2_097_152);
  const { event, eventId, occurredAt } = verifyPaddleWebhook(
    rawBody,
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
 * Durable, retry-safe event processor.
 * Supports dependency injection for deterministic unit/integration testing.
 */
async function processEvent(event, eventId, occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const staleMs = typeof deps.staleProcessingMs === 'number' ? deps.staleProcessingMs : STALE_PROCESSING_MS;
  const eventType = event.event_type;

  // 1. Atomic idempotency claim — returns 'processing' or null
  let claimStatus = await db.rpc('claim_webhook_event', {
    p_event_id: eventId,
    p_event_type: eventType,
    p_payload: event,
    p_occurred_at: occurredAt,
  });

  if (!claimStatus) {
    // Inspect existing row: distinguish genuinely completed duplicates from
    // active in-flight executions or crashed/stale 'processing' locks.
    const existingRows = await db.query(
      'webhook_events',
      'GET',
      `event_id=eq.${encodeURIComponent(eventId)}&select=event_id,status,attempts,updated_at`
    );
    const existing = existingRows?.[0];

    if (!existing) {
      throw Object.assign(new Error(`Webhook event ${eventId} claim failed without record`), { status: 500 });
    }

    if (existing.status === 'processed' || existing.status === 'ignored') {
      console.log(`[Webhook] Skipping already-${existing.status} event ${eventId} (type=${eventType})`);
      return { status: 'skipped_duplicate' };
    }

    if (existing.status === 'processing') {
      const updatedMs = existing.updated_at ? new Date(existing.updated_at).getTime() : 0;
      const lockAgeMs = nowMs - updatedMs;

      if (lockAgeMs <= staleMs) {
        // Another worker is currently executing this event; return 503 so Paddle retries
        // instead of marking an unfinished/potentially failing delivery as Delivered.
        throw Object.assign(
          new Error(`Webhook event ${eventId} is currently processing (${lockAgeMs}ms old)`),
          { status: 503, code: 'EVENT_IN_PROGRESS' }
        );
      }

      // Stale lock recovery (e.g., previous invocation crashed or failed to patch status='failed')
      const staleCutoffIso = new Date(nowMs - staleMs).toISOString();
      const reclaimed = await db.query(
        'webhook_events',
        'PATCH',
        `event_id=eq.${encodeURIComponent(eventId)}&status=eq.processing&updated_at=lt.${encodeURIComponent(staleCutoffIso)}`,
        {
          status: 'processing',
          attempts: (existing.attempts || 1) + 1,
          error_message: null,
          updated_at: new Date(nowMs).toISOString(),
        },
        'return=representation'
      );

      if (!reclaimed || reclaimed.length === 0) {
        throw Object.assign(
          new Error(`Webhook event ${eventId} stale reclaim contested`),
          { status: 503, code: 'EVENT_IN_PROGRESS' }
        );
      }

      console.warn(`[Webhook] Reclaimed stale 'processing' event ${eventId} (age=${lockAgeMs}ms)`);
      claimStatus = 'processing';
    }
  }

  console.log(`[Webhook] Processing event ${eventId} (type=${eventType})`);

  try {
    const result = await dispatchEvent(event, eventType, occurredAt, { db, paddle });
    const finalStatus = result?.ignored ? 'ignored' : 'processed';

    await db.query('webhook_events', 'PATCH', `event_id=eq.${encodeURIComponent(eventId)}`, {
      status: finalStatus,
      error_message: null,
      processed_at: finalStatus === 'processed' ? new Date(nowMs).toISOString() : null,
    });

    console.log(`[Webhook] Event ${eventId} completed with status=${finalStatus}`);
    return { status: finalStatus };
  } catch (err) {
    console.error(`[Webhook] Event processing failed for ${eventId}:`, err.message);
    try {
      await db.query('webhook_events', 'PATCH', `event_id=eq.${encodeURIComponent(eventId)}`, {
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
 * Routes a verified Paddle event to its handler.
 */
async function dispatchEvent(event, eventType, occurredAt, deps = {}) {
  switch (eventType) {
    case 'subscription.activated':
    case 'subscription.created':
    case 'subscription.resumed':
      await handleSubscriptionActivated(event, occurredAt, deps);
      return { ignored: false };

    case 'subscription.updated':
      await handleSubscriptionUpdated(event, occurredAt, deps);
      return { ignored: false };

    case 'subscription.canceled':
      await handleSubscriptionCanceled(event, occurredAt, deps);
      return { ignored: false };

    case 'subscription.past_due':
      await handleSubscriptionPastDue(event, occurredAt, deps);
      return { ignored: false };

    case 'subscription.paused':
      await handleSubscriptionPaused(event, occurredAt, deps);
      return { ignored: false };

    case 'transaction.completed':
      await handleTransactionCompleted(event, occurredAt, deps);
      return { ignored: false };

    case 'transaction.refunded':
    case 'adjustment.created':
      await handleRefundOrAdjustment(event, occurredAt, deps);
      return { ignored: false };

    default:
      console.log(`[Webhook] Ignoring unknown event type: ${eventType}`);
      return { ignored: true };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Event Handlers
// ─────────────────────────────────────────────────────────────────────────────

async function handleSubscriptionActivated(event, occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const sub = event.data;
  const subId = sub?.id;
  if (!subId) throw new Error(`${event.event_type}: missing subscription ID`);

  const paddleStatus = (sub.status || '').toLowerCase();
  const periodEnd = sub.current_billing_period?.ends_at || sub.next_billed_at || null;
  if (!periodEnd) throw new Error(`${event.event_type}: missing current_billing_period.ends_at`);

  const existing = await db.query(
    'subscriptions',
    'GET',
    `id=eq.${encodeURIComponent(subId)}&select=last_event_occurred_at,status,user_id,cancel_at_period_end`
  );
  const stored = existing?.[0] || null;
  const userId = await resolveUserId(sub, { existingUserId: stored?.user_id, subscriptionId: subId }, db);

  if (stored?.last_event_occurred_at) {
    const incomingTime = new Date(occurredAt).getTime();
    const storedTime = new Date(stored.last_event_occurred_at).getTime();

    if (incomingTime < storedTime) {
      console.log(`[Webhook] Stale ${event.event_type} for ${subId} — ignoring (event=${occurredAt}, stored=${stored.last_event_occurred_at})`);
      return;
    }

    if (incomingTime === storedTime) {
      const storedStatus = (stored.status || '').toLowerCase();
      // Never downgrade an already active subscription to non-active on an equal timestamp
      if (storedStatus === 'active' && !ENTITLEMENT_GRANTING_STATUSES.has(paddleStatus)) {
        console.log(`[Webhook] Ignoring equal-timestamp non-active ${event.event_type} for active ${subId}`);
        return;
      }
      // If both are active at the exact same timestamp (common for subscription.created +
      // subscription.activated delivered concurrently), ensure entitlement exists idempotently.
      if (storedStatus === 'active' && ENTITLEMENT_GRANTING_STATUSES.has(paddleStatus)) {
        if (userId) {
          if (!stored.user_id) {
            await db.query('subscriptions', 'PATCH', `id=eq.${encodeURIComponent(subId)}`, { user_id: userId });
          }
          await upsertSubscriptionEntitlement(userId, subId, periodEnd, false, db);
        }
        return;
      }
    }
  }

  await upsertSubscriptionRecord(sub, {
    userId,
    occurredAt,
    grantEntitlement: ENTITLEMENT_GRANTING_STATUSES.has(paddleStatus),
  }, db);

  if (userId && ENTITLEMENT_GRANTING_STATUSES.has(paddleStatus)) {
    console.log(`[Webhook] Subscription ${subId} (${event.event_type}, status=${paddleStatus}) — entitlement active for user ${userId}`);
  } else if (userId) {
    console.log(`[Webhook] Subscription ${subId} (${event.event_type}, status=${paddleStatus}) — recorded without granting Pro`);
  } else {
    console.warn(`[Webhook] Subscription ${subId} recorded without user_id (awaiting user association)`);
  }
}

async function handleSubscriptionUpdated(event, occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const sub = event.data;
  const subId = sub?.id;
  if (!subId) throw new Error('subscription.updated: missing subscription ID');

  const existing = await db.query(
    'subscriptions',
    'GET',
    `id=eq.${encodeURIComponent(subId)}&select=last_event_occurred_at,user_id,current_period_end,cancel_at_period_end`
  );
  const stored = existing?.[0] || null;

  if (stored?.last_event_occurred_at && isStaleEvent(occurredAt, stored.last_event_occurred_at)) {
    console.log(`[Webhook] Stale subscription.updated for ${subId} — ignoring`);
    return;
  }

  const userId = await resolveUserId(sub, { existingUserId: stored?.user_id, subscriptionId: subId }, db);
  const periodEnd = sub.current_billing_period?.ends_at || stored?.current_period_end || null;
  const newStatus = (sub.status || 'active').toLowerCase();
  const scheduledCancel = sub.scheduled_change?.action === 'cancel';
  const cancelAtPeriodEnd = Boolean(sub.cancel_at_period_end || scheduledCancel || newStatus === 'canceled');

  if (!stored) {
    // Out-of-order subscription.updated before subscription.created
    if (periodEnd && sub.customer_id) {
      await upsertSubscriptionRecord(sub, {
        userId,
        occurredAt,
        grantEntitlement: newStatus === 'active',
      }, db);
      if (newStatus === 'paused' || newStatus === 'canceled') {
        if (userId && (newStatus === 'paused' || new Date(periodEnd) <= new Date(occurredAt))) {
          await revokeEntitlementBySource(userId, subId, db);
        }
      }
    }
    return;
  }

  const patch = {
    status: newStatus,
    current_period_start: sub.current_billing_period?.starts_at || undefined,
    current_period_end: periodEnd || undefined,
    cancel_at_period_end: cancelAtPeriodEnd,
    canceled_at: sub.canceled_at || (scheduledCancel ? occurredAt : null),
    last_event_occurred_at: occurredAt,
    management_urls: sub.management_urls || undefined,
  };
  if (userId && !stored.user_id) patch.user_id = userId;
  const { priceId } = extractPriceAndProduct(sub);
  if (priceId) {
    patch.price_id = priceId;
    const cycle = detectBillingCycle(sub.items?.[0]?.price || sub);
    if (cycle !== 'one_time') patch.billing_cycle = cycle;
  }

  // Strip undefined properties
  for (const k of Object.keys(patch)) {
    if (patch[k] === undefined) delete patch[k];
  }

  await db.query('subscriptions', 'PATCH', `id=eq.${encodeURIComponent(subId)}`, patch);

  if (newStatus === 'paused') {
    if (userId) await revokeEntitlementBySource(userId, subId, db);
    console.log(`[Webhook] Subscription ${subId} updated to paused — entitlement revoked`);
  } else if (newStatus === 'canceled') {
    const isPeriodEndRetention = Boolean(
      (sub.cancel_at_period_end || scheduledCancel || stored.cancel_at_period_end) &&
      periodEnd &&
      new Date(periodEnd) > new Date(occurredAt)
    );
    if (userId && !isPeriodEndRetention) {
      await revokeEntitlementBySource(userId, subId, db);
      console.log(`[Webhook] Subscription ${subId} canceled immediately — entitlement revoked`);
    } else if (userId && isPeriodEndRetention) {
      await upsertSubscriptionEntitlement(userId, subId, periodEnd, false, db);
      console.log(`[Webhook] Subscription ${subId} canceled at period end — access preserved until ${periodEnd}`);
    }
  } else if (userId && periodEnd && newStatus === 'active') {
    await upsertSubscriptionEntitlement(userId, subId, periodEnd, false, db);
  }
}

async function handleSubscriptionCanceled(event, occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const sub = event.data;
  const subId = sub?.id;
  if (!subId) throw new Error('subscription.canceled: missing subscription ID');

  const existing = await db.query(
    'subscriptions',
    'GET',
    `id=eq.${encodeURIComponent(subId)}&select=last_event_occurred_at,user_id,current_period_end,cancel_at_period_end`
  );
  const stored = existing?.[0] || null;

  if (stored?.last_event_occurred_at && isStaleEvent(occurredAt, stored.last_event_occurred_at)) {
    console.log(`[Webhook] Stale subscription.canceled for ${subId} — ignoring`);
    return;
  }

  const userId = await resolveUserId(sub, { existingUserId: stored?.user_id, subscriptionId: subId }, db);
  const currentPeriodEnd = sub.current_billing_period?.ends_at || stored?.current_period_end || null;
  const wasScheduledPeriodEnd = Boolean(
    sub.cancel_at_period_end === true ||
    sub.scheduled_change?.action === 'cancel' ||
    stored?.cancel_at_period_end === true
  );

  if (stored) {
    await db.query('subscriptions', 'PATCH', `id=eq.${encodeURIComponent(subId)}`, {
      status: 'canceled',
      cancel_at_period_end: wasScheduledPeriodEnd || Boolean(currentPeriodEnd && new Date(currentPeriodEnd) > new Date(occurredAt)),
      canceled_at: sub.canceled_at || occurredAt,
      last_event_occurred_at: occurredAt,
      ...(userId && !stored.user_id ? { user_id: userId } : {}),
    });
  } else if (currentPeriodEnd && sub.customer_id) {
    await upsertSubscriptionRecord({ ...sub, status: 'canceled' }, {
      userId,
      occurredAt,
      grantEntitlement: false,
    }, db);
  }

  // Immediate revocation if period already ended OR if this was an immediate cancellation
  // (i.e. not scheduled for period end and periodEnd wasn't explicitly preserved).
  const isPeriodEnded = !currentPeriodEnd || new Date(currentPeriodEnd) <= new Date(occurredAt);
  const isImmediateCancel = isPeriodEnded || !wasScheduledPeriodEnd;

  if (userId && isImmediateCancel) {
    await revokeEntitlementBySource(userId, subId, db);
    console.log(`[Webhook] Subscription ${subId} canceled immediately — entitlement revoked for user ${userId}`);
  } else if (userId) {
    console.log(`[Webhook] Subscription ${subId} canceled at period end — user ${userId} retains access until ${currentPeriodEnd}`);
  }
}

async function handleSubscriptionPastDue(event, occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const sub = event.data;
  const subId = sub?.id;
  if (!subId) throw new Error('subscription.past_due: missing subscription ID');

  const existing = await db.query(
    'subscriptions',
    'GET',
    `id=eq.${encodeURIComponent(subId)}&select=last_event_occurred_at,user_id`
  );
  const stored = existing?.[0] || null;
  if (stored?.last_event_occurred_at && isStaleEvent(occurredAt, stored.last_event_occurred_at)) {
    console.log(`[Webhook] Stale subscription.past_due for ${subId} — ignoring`);
    return;
  }

  if (stored) {
    await db.query('subscriptions', 'PATCH', `id=eq.${encodeURIComponent(subId)}`, {
      status: 'past_due',
      last_event_occurred_at: occurredAt,
    });
  } else if (sub.customer_id && sub.current_billing_period?.ends_at) {
    const userId = await resolveUserId(sub, { subscriptionId: subId }, db);
    await upsertSubscriptionRecord({ ...sub, status: 'past_due' }, {
      userId,
      occurredAt,
      grantEntitlement: false,
    }, db);
  }
  console.log(`[Webhook] Subscription ${subId} is past_due — retaining existing grace-period entitlement if any`);
}

async function handleSubscriptionPaused(event, occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const sub = event.data;
  const subId = sub?.id;
  if (!subId) throw new Error('subscription.paused: missing subscription ID');

  const existing = await db.query(
    'subscriptions',
    'GET',
    `id=eq.${encodeURIComponent(subId)}&select=last_event_occurred_at,user_id`
  );
  const stored = existing?.[0] || null;
  if (stored?.last_event_occurred_at && isStaleEvent(occurredAt, stored.last_event_occurred_at)) {
    console.log(`[Webhook] Stale subscription.paused for ${subId} — ignoring`);
    return;
  }

  const userId = await resolveUserId(sub, { existingUserId: stored?.user_id, subscriptionId: subId }, db);

  if (stored) {
    await db.query('subscriptions', 'PATCH', `id=eq.${encodeURIComponent(subId)}`, {
      status: 'paused',
      last_event_occurred_at: occurredAt,
    });
  }

  if (userId) {
    await revokeEntitlementBySource(userId, subId, db);
    console.log(`[Webhook] Subscription ${subId} paused — entitlement revoked for user ${userId}`);
  }
}

async function handleTransactionCompleted(event, _occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;
  const txn = event.data;
  if (!txn?.id) throw new Error('transaction.completed: missing transaction ID');

  const { userId, isLifetime, billingEmail } = await upsertPurchaseRecord(txn, {}, db, paddle);

  if (userId && isLifetime) {
    console.log(`[Webhook] Lifetime entitlement granted to user ${userId} via transaction ${txn.id}`);
  } else if (userId) {
    console.log(`[Webhook] Purchase ${txn.id} recorded for user ${userId}`);
  } else {
    console.log(`[Webhook] Transaction ${txn.id} recorded without user link (email: ${billingEmail || 'unknown'}) — awaiting claim`);
  }
}

async function handleRefundOrAdjustment(event, _occurredAt, deps = {}) {
  const db = deps.db || defaultDb;
  const data = event.data || {};
  const eventType = event.event_type;
  const txnId = data.transaction_id || data.id;

  if (!txnId) {
    console.warn(`[Webhook] ${eventType}: could not determine transaction ID`);
    return;
  }

  const evaluation = evaluateAdjustment(event);
  console.log(`[Webhook] Evaluated ${eventType} for txn=${txnId}: reason=${evaluation.reason}, shouldRevoke=${evaluation.shouldRevoke}, isActionable=${evaluation.isActionable}`);

  if (!evaluation.isActionable) return;

  if (evaluation.purchaseStatus) {
    await db.query('purchases', 'PATCH', `id=eq.${encodeURIComponent(txnId)}`, {
      status: evaluation.purchaseStatus,
    });
  }

  if (evaluation.shouldRevoke) {
    const purchases = await db.query(
      'purchases',
      'GET',
      `id=eq.${encodeURIComponent(txnId)}&select=user_id,subscription_id`
    );
    const subId = purchases?.[0]?.subscription_id || data.subscription_id || null;
    const userId = await resolveUserId(data, {
      existingUserId: purchases?.[0]?.user_id,
      subscriptionId: subId,
    }, db);

    if (userId) {
      await revokeEntitlementBySource(userId, txnId, db);
      if (subId) await revokeEntitlementBySource(userId, subId, db);
      console.log(`[Webhook] Entitlement revoked for user ${userId} (txn=${txnId}, reason=${evaluation.reason})`);
    }
  }
}

module.exports.processEvent = processEvent;
module.exports.dispatchEvent = dispatchEvent;
module.exports.handleSubscriptionActivated = handleSubscriptionActivated;
module.exports.handleSubscriptionUpdated = handleSubscriptionUpdated;
module.exports.handleSubscriptionCanceled = handleSubscriptionCanceled;
module.exports.handleSubscriptionPastDue = handleSubscriptionPastDue;
module.exports.handleSubscriptionPaused = handleSubscriptionPaused;
module.exports.handleTransactionCompleted = handleTransactionCompleted;
module.exports.handleRefundOrAdjustment = handleRefundOrAdjustment;
module.exports.detectBillingCycle = detectBillingCycle;
module.exports.STALE_PROCESSING_MS = STALE_PROCESSING_MS;
