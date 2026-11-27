/**
 * ValVoice Backend — Shared Entitlement & Billing Fulfillment Helpers
 *
 * Single source of truth for subscription/purchase persistence and
 * entitlement mutations used by:
 *   - POST /api/webhooks/paddle
 *   - POST /api/entitlements/sync
 *   - POST /api/entitlements/claim
 *
 * Guarantees:
 *   - No duplicate entitlement rows per (user_id, source_type, source_id)
 *   - Foreign-key safe purchase inserts (ensures parent subscription row first)
 *   - Consistent user resolution across custom_data, customer_id, and verified email
 *   - Strict payment/subscription state checks before granting Pro access
 */

'use strict';

const defaultDb = require('./supabase');
const defaultPaddle = require('./paddle');
const { extractCustomUserId, extractBillingEmail } = require('./webhook');

const ENTITLEMENT_GRANTING_STATUSES = new Set(['active']);

function getLifetimePriceId() {
  return process.env.PADDLE_PRICE_LIFETIME?.trim() || null;
}

/**
 * Detects billing cycle from a Paddle price or subscription object.
 * @param {object|null} priceOrSub
 * @returns {'monthly'|'annual'|'one_time'}
 */
function detectBillingCycle(priceOrSub) {
  if (!priceOrSub) return 'monthly';
  const interval =
    priceOrSub.billing_cycle?.interval ||
    priceOrSub.trial_period?.interval ||
    priceOrSub.items?.[0]?.price?.billing_cycle?.interval ||
    priceOrSub.items?.[0]?.price?.trial_period?.interval;
  if (!interval) return 'one_time';
  if (interval === 'year') return 'annual';
  return 'monthly';
}

/**
 * Extracts priceId and productId across all Paddle Billing v1 payload shapes.
 * @param {object} obj
 * @returns {{ priceId: string|null, productId: string|null }}
 */
function extractPriceAndProduct(obj) {
  const item = obj?.items?.[0] || {};
  const lineItem = obj?.details?.line_items?.[0] || {};
  const priceId = item.price?.id || item.price_id || lineItem.price_id || null;
  const productId = item.price?.product_id || item.product?.id || lineItem.product?.id || lineItem.product_id || null;
  return { priceId, productId };
}

/**
 * Resolves the Supabase user_id for a Paddle event or object.
 * Priority:
 *   1. custom_data.supabase_user_id
 *   2. existingUserId passed from DB record
 *   3. existing subscriptions row by subscriptionId or customer_id
 *   4. existing purchases row by customer_id
 *   5. confirmed profile matching billing email
 */
async function resolveUserId(data, opts = {}, db = defaultDb) {
  const fromCustom = extractCustomUserId({ data });
  if (fromCustom) return fromCustom;

  if (opts.existingUserId) return opts.existingUserId;

  const subId = opts.subscriptionId || data?.subscription_id || (data?.id?.startsWith('sub_') ? data.id : null);
  if (subId) {
    const subs = await db.query('subscriptions', 'GET', `id=eq.${encodeURIComponent(subId)}&select=user_id`);
    if (subs?.[0]?.user_id) return subs[0].user_id;
  }

  const customerId = data?.customer_id;
  if (customerId) {
    const subsByCust = await db.query(
      'subscriptions',
      'GET',
      `customer_id=eq.${encodeURIComponent(customerId)}&user_id=not.is.null&select=user_id&limit=1`
    );
    if (subsByCust?.[0]?.user_id) return subsByCust[0].user_id;

    const purchByCust = await db.query(
      'purchases',
      'GET',
      `customer_id=eq.${encodeURIComponent(customerId)}&user_id=not.is.null&select=user_id&limit=1`
    );
    if (purchByCust?.[0]?.user_id) return purchByCust[0].user_id;
  }

  const email = opts.billingEmail || extractBillingEmail({ data });
  if (email) {
    const profiles = await db.query(
      'profiles',
      'GET',
      `email=eq.${encodeURIComponent(email)}&is_confirmed=eq.true&select=id&limit=2`
    );
    if (profiles?.length === 1 && profiles[0].id) {
      return profiles[0].id;
    }
  }

  return null;
}

/**
 * Upserts a single entitlement row per (user_id, source_type, source_id),
 * deduplicating any concurrently inserted duplicates deterministically.
 */
async function upsertEntitlement({ userId, sourceType, sourceId, status, isLifetime, validUntil }, db = defaultDb) {
  const nowIso = new Date().toISOString();
  const filter = `user_id=eq.${encodeURIComponent(userId)}&source_type=eq.${encodeURIComponent(sourceType)}&source_id=eq.${encodeURIComponent(sourceId)}`;

  const existing = await db.query('entitlements', 'GET', `${filter}&order=created_at.asc,id.asc&select=id,status`);

  if (existing?.length > 0) {
    const primaryId = existing[0].id;
    await db.query('entitlements', 'PATCH', `id=eq.${encodeURIComponent(primaryId)}`, {
      status,
      is_lifetime: Boolean(isLifetime),
      valid_until: isLifetime ? null : (validUntil || null),
      last_verified_at: nowIso,
    });
    if (existing.length > 1) {
      const dupIds = existing.slice(1).map(r => r.id);
      await db.query('entitlements', 'DELETE', `id=in.(${dupIds.map(encodeURIComponent).join(',')})`);
    }
    return { id: primaryId, created: false };
  }

  const inserted = await db.query('entitlements', 'POST', '', {
    user_id: userId,
    tier: 'pro',
    source_type: sourceType,
    source_id: sourceId,
    status,
    is_lifetime: Boolean(isLifetime),
    valid_from: nowIso,
    valid_until: isLifetime ? null : (validUntil || null),
    last_verified_at: nowIso,
  }, 'return=representation');

  // Re-verify to collapse any concurrent inserts from racing webhook invocations
  const after = await db.query('entitlements', 'GET', `${filter}&order=created_at.asc,id.asc&select=id`);
  if (after?.length > 1) {
    const dupIds = after.slice(1).map(r => r.id);
    await db.query('entitlements', 'DELETE', `id=in.(${dupIds.map(encodeURIComponent).join(',')})`);
    return { id: after[0].id, created: true };
  }

  return { id: after?.[0]?.id || inserted?.[0]?.id || null, created: true };
}

async function upsertSubscriptionEntitlement(userId, subId, validUntil, _isLifetime = false, db = defaultDb) {
  return upsertEntitlement({
    userId,
    sourceType: 'subscription',
    sourceId: subId,
    status: 'active',
    isLifetime: false,
    validUntil,
  }, db);
}

async function upsertLifetimeEntitlement(userId, purchaseId, db = defaultDb) {
  return upsertEntitlement({
    userId,
    sourceType: 'lifetime',
    sourceId: purchaseId,
    status: 'active',
    isLifetime: true,
    validUntil: null,
  }, db);
}

async function revokeEntitlementBySource(userId, sourceId, db = defaultDb) {
  await db.query(
    'entitlements',
    'PATCH',
    `user_id=eq.${encodeURIComponent(userId)}&source_id=eq.${encodeURIComponent(sourceId)}`,
    { status: 'revoked', last_verified_at: new Date().toISOString() }
  );
}

/**
 * Upserts a subscription record from Paddle subscription payload.
 * @param {object} sub               Paddle subscription object.
 * @param {object} opts
 * @param {string|null} [opts.userId]
 * @param {string|null} [opts.occurredAt]  Pass null when bootstrapping FK parent from txn.
 * @param {boolean} [opts.grantEntitlement=true]
 */
async function upsertSubscriptionRecord(sub, opts = {}, db = defaultDb) {
  const subId = sub?.id;
  if (!subId) throw new Error('Missing subscription ID');

  const paddleStatus = (sub.status || '').toLowerCase();
  const periodStart = sub.current_billing_period?.starts_at || sub.started_at || sub.created_at || new Date().toISOString();
  const periodEnd = sub.current_billing_period?.ends_at || sub.next_billed_at || null;
  if (!periodEnd) {
    throw new Error(`Subscription ${subId} missing current_billing_period.ends_at`);
  }

  const { priceId, productId } = extractPriceAndProduct(sub);
  if (!priceId || !productId) {
    throw new Error(`Subscription ${subId} missing price_id or product_id`);
  }

  const billingCycle = detectBillingCycle(sub.items?.[0]?.price || sub);
  const scheduledCancel = sub.scheduled_change?.action === 'cancel';
  const cancelAtPeriodEnd = Boolean(sub.cancel_at_period_end || scheduledCancel || paddleStatus === 'canceled');
  const canceledAt = sub.canceled_at || (paddleStatus === 'canceled' ? (opts.occurredAt || new Date().toISOString()) : null);
  const recordedStatus = paddleStatus || 'active';

  const row = {
    id: subId,
    user_id: opts.userId || null,
    customer_id: sub.customer_id,
    status: recordedStatus,
    plan_tier: 'pro',
    billing_cycle: billingCycle === 'one_time' ? 'monthly' : billingCycle,
    price_id: priceId,
    product_id: productId,
    current_period_start: periodStart,
    current_period_end: periodEnd,
    cancel_at_period_end: cancelAtPeriodEnd,
    canceled_at: canceledAt,
    management_urls: sub.management_urls || null,
  };
  if (opts.occurredAt !== undefined) {
    row.last_event_occurred_at = opts.occurredAt;
  }

  await db.query('subscriptions', 'POST', '', row, 'resolution=merge-duplicates');

  if (opts.grantEntitlement !== false && opts.userId) {
    if (ENTITLEMENT_GRANTING_STATUSES.has(recordedStatus)) {
      await upsertSubscriptionEntitlement(opts.userId, subId, periodEnd, false, db);
    }
  }

  return row;
}

/**
 * Ensures the parent subscriptions row exists before inserting a purchase with subscription_id,
 * avoiding FK violation 23503 when transaction.completed arrives before subscription.created.
 */
async function ensureParentSubscriptionForTransaction(txn, userId, db = defaultDb, paddle = defaultPaddle) {
  const subId = txn?.subscription_id;
  if (!subId) return null;

  const existing = await db.query('subscriptions', 'GET', `id=eq.${encodeURIComponent(subId)}&select=id,user_id,current_period_end,status`);
  if (existing?.length > 0) {
    return existing[0];
  }

  const liveSub = await paddle.getSubscription(subId);
  const resolvedUser = userId || await resolveUserId(liveSub, { subscriptionId: subId }, db);
  // Bootstrapped with last_event_occurred_at: null so subsequent subscription.created/activated
  // webhook events are never falsely dropped as stale.
  return upsertSubscriptionRecord(liveSub, {
    userId: resolvedUser,
    occurredAt: null,
    grantEntitlement: false,
  }, db);
}

/**
 * Upserts a purchase record and grants lifetime entitlement when applicable.
 */
async function upsertPurchaseRecord(txn, opts = {}, db = defaultDb, paddle = defaultPaddle) {
  const txnId = txn?.id;
  if (!txnId) throw new Error('Missing transaction ID');

  let userId = opts.userId !== undefined
    ? opts.userId
    : await resolveUserId(txn, { subscriptionId: txn.subscription_id }, db);

  let billingEmail = extractBillingEmail({ data: txn });
  if (!billingEmail && txn.customer_id && opts.fetchCustomerEmail !== false && typeof paddle?.getCustomer === 'function') {
    try {
      const cust = await paddle.getCustomer(txn.customer_id);
      if (cust?.email) {
        billingEmail = cust.email.trim().toLowerCase();
        if (!userId) {
          userId = await resolveUserId(txn, { billingEmail, subscriptionId: txn.subscription_id }, db);
        }
      }
    } catch {
      // Non-fatal: customer lookup is best-effort enrichment
    }
  }

  if (txn.subscription_id) {
    await ensureParentSubscriptionForTransaction(txn, userId, db, paddle);
  }

  const { priceId, productId } = extractPriceAndProduct(txn);
  if (!priceId || !productId) {
    throw new Error(`Transaction ${txnId} missing price_id or product_id`);
  }

  const lifetimePriceId = getLifetimePriceId();
  const isLifetime = Boolean(lifetimePriceId && priceId === lifetimePriceId);
  const totalAmount = txn.details?.totals?.total ?? 0;
  const currency = (txn.details?.totals?.currency_code || txn.currency_code || 'USD').toUpperCase().slice(0, 3);
  const normalizedStatus = (txn.status || 'completed').toLowerCase();
  const purchaseStatus = normalizedStatus === 'refunded' ? 'refunded' : 'completed';

  const row = {
    id: txnId,
    user_id: userId || null,
    customer_id: txn.customer_id,
    customer_email: billingEmail,
    subscription_id: txn.subscription_id || null,
    amount_cents: parseInt(totalAmount, 10) || 0,
    currency,
    status: purchaseStatus,
    product_id: productId,
    price_id: priceId,
    is_lifetime: isLifetime,
    invoice_number: txn.invoice_number || null,
    receipt_url: txn.receipt_url || null,
  };

  await db.query('purchases', 'POST', '', row, 'resolution=merge-duplicates');

  if (userId && isLifetime && purchaseStatus === 'completed') {
    await upsertLifetimeEntitlement(userId, txnId, db);
  }

  return { row, userId, isLifetime, billingEmail };
}

module.exports = {
  ENTITLEMENT_GRANTING_STATUSES,
  getLifetimePriceId,
  detectBillingCycle,
  extractPriceAndProduct,
  resolveUserId,
  upsertEntitlement,
  upsertSubscriptionEntitlement,
  upsertLifetimeEntitlement,
  revokeEntitlementBySource,
  upsertSubscriptionRecord,
  ensureParentSubscriptionForTransaction,
  upsertPurchaseRecord,
};
