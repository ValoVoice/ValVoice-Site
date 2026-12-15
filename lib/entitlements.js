/**
 * ValVoice Backend — Shared Entitlement, Allowlist, Ownership & RPC Helpers
 *
 * Single source of truth for:
 *   - Price & product allowlist validation
 *   - Customer ownership & UUID validation
 *   - Paddle Adjustment & Reversal eligibility evaluation
 *   - Atomic Supabase PostgreSQL RPC invocations:
 *       * public.apply_subscription_state(...)
 *       * public.apply_purchase_and_adjustment(...)
 */

'use strict';

const defaultDb = require('./supabase');
const defaultPaddle = require('./paddle');
const { getPaddleCatalogConfig } = require('./env');
const {
  extractCustomUserId,
  extractBillingEmail,
  evaluateAdjustment,
  extractAdjustmentTotalCents,
  extractAdjustmentCurrency,
  extractTransactionTotalAndCurrency,
  normalizeCurrencyCode,
  parseCentsValue,
} = require('./webhook');

const ENTITLEMENT_GRANTING_STATUSES = new Set(['active']);
const STALE_SUBSCRIPTION_OUTCOMES = new Set([
  'stale_ignored',
  'stale_paddle_updated_ignored',
  'stale_terminal_ignored',
  'stale_downgrade_ignored',
  'equal_timestamp_noop',
]);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const PRICE_PRODUCT_CACHE_TTL_MS = 5 * 60 * 1000;
const _priceProductCache = new Map();

/**
 * Validates and normalizes a UUID string; returns null if not a valid UUID.
 * Prevents PostgreSQL 22P02 invalid UUID syntax errors on malformed custom_data.
 *
 * @param {unknown} val
 * @returns {string|null}
 */
function normalizeUuid(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim().toLowerCase();
  return UUID_REGEX.test(trimmed) ? trimmed : null;
}

/**
 * Returns the configured allowlist of Paddle price IDs mapped to ValVoice plans.
 * @returns {Map<string, { tier: 'pro', plan: 'monthly'|'annual'|'lifetime', billingCycle: 'monthly'|'annual'|'one_time', isLifetime: boolean }>}
 */
function getAllowedPriceMap() {
  const map = new Map();
  const { prices } = getPaddleCatalogConfig();
  const monthly = prices.monthly;
  const annual = prices.annual;
  const lifetime = prices.lifetime;

  if (monthly) {
    map.set(monthly, { tier: 'pro', plan: 'monthly', billingCycle: 'monthly', isLifetime: false });
  }
  if (annual) {
    map.set(annual, { tier: 'pro', plan: 'annual', billingCycle: 'annual', isLifetime: false });
  }
  if (lifetime) {
    map.set(lifetime, { tier: 'pro', plan: 'lifetime', billingCycle: 'one_time', isLifetime: true });
  }
  return map;
}

/**
 * Returns optional configured Paddle product ID allowlist if provided via env vars.
 * @returns {Set<string>|null}
 */
function getAllowedProductIds() {
  return getPaddleCatalogConfig().allowedProducts;
}

function getLifetimePriceId() {
  return getPaddleCatalogConfig().prices.lifetime || null;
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
 * Extracts all item (priceId, productId) pairs across Paddle Billing v1 payload shapes.
 * @param {object} obj
 * @returns {Array<{ priceId: string|null, productId: string|null, priceProductId: string|null, itemProductId: string|null }>}
 */
function extractAllItems(obj) {
  const items = Array.isArray(obj?.items) ? obj.items : [];
  const lineItems = Array.isArray(obj?.details?.line_items) ? obj.details.line_items : [];
  const sourceList = items.length > 0 ? items : lineItems;

  return sourceList.map((item) => {
    const priceId = item?.price?.id || item?.price_id || null;
    const priceProductId = item?.price?.product_id || null;
    const itemProductId = item?.product?.id || item?.product_id || null;
    const productId = priceProductId || itemProductId || null;
    return { priceId, productId, priceProductId, itemProductId };
  });
}

/**
 * Extracts primary priceId and productId across all Paddle Billing v1 payload shapes.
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
 * Resolves and caches expected product_id for an allowlisted price via Paddle API when available.
 * Never throws on transient API failure (returns null so webhook isn't blocked by non-critical lookup),
 * but strictly surfaces product_id if Paddle responds so mismatches fail closed.
 *
 * @param {string} priceId
 * @param {object|null} paddle
 * @returns {Promise<string|null>}
 */
async function getVerifiedProductForPrice(priceId, paddle) {
  if (!priceId || !paddle || typeof paddle.getPrice !== 'function') return null;
  const cached = _priceProductCache.get(priceId);
  const now = Date.now();
  if (cached && now - cached.at < PRICE_PRODUCT_CACHE_TTL_MS) {
    return cached.productId;
  }
  try {
    const priceObj = await paddle.getPrice(priceId);
    const productId = priceObj?.product_id || null;
    if (productId) {
      _priceProductCache.set(priceId, { productId, at: now });
    }
    return productId;
  } catch {
    return null;
  }
}

/**
 * Validates a Paddle subscription or transaction's items against configured ValVoice
 * allowlisted prices (PADDLE_PRICE_MONTHLY, PADDLE_PRICE_ANNUAL, PADDLE_PRICE_LIFETIME)
 * and product mappings. Unknown or unrelated Paddle products never grant ValVoice Pro.
 *
 * @param {object} paddleObj
 * @param {object} [opts]
 * @param {'subscription'|'lifetime'|null} [opts.expectedKind=null]
 * @param {object|null} [opts.paddle=null]
 * @returns {Promise<{
 *   valid: boolean,
 *   reason?: string,
 *   priceId: string|null,
 *   productId: string|null,
 *   tier?: 'pro',
 *   plan?: 'monthly'|'annual'|'lifetime',
 *   billingCycle?: 'monthly'|'annual'|'one_time',
 *   isLifetime?: boolean
 * }>}
 */
async function validatePaddleItems(paddleObj, opts = {}) {
  const catalog = getPaddleCatalogConfig();
  if (
    catalog.paddleEnv === 'production' &&
    (!catalog.prices.monthly ||
      !catalog.prices.annual ||
      !catalog.prices.lifetime ||
      !catalog.allowedProducts ||
      catalog.allowedProducts.size === 0)
  ) {
    return {
      valid: false,
      reason: 'incomplete_production_catalog',
      priceId: null,
      productId: null,
    };
  }
  const allowedPrices = getAllowedPriceMap();
  const allowedProducts = catalog.allowedProducts;
  const items = extractAllItems(paddleObj);

  if (items.length === 0) {
    return { valid: false, reason: 'missing_items', priceId: null, productId: null };
  }

  const primary = items[0];
  if (!primary.priceId || !primary.productId) {
    return {
      valid: false,
      reason: 'missing_price_or_product_id',
      priceId: primary.priceId,
      productId: primary.productId,
    };
  }

  for (const item of items) {
    if (item.priceId && catalog.opposingPrices.has(item.priceId)) {
      return {
        valid: false,
        reason: 'cross_environment_price_id',
        priceId: item.priceId,
        productId: item.productId || primary.productId,
      };
    }

    if (!item.priceId || !allowedPrices.has(item.priceId)) {
      return {
        valid: false,
        reason: 'unrecognized_price_id',
        priceId: item.priceId || primary.priceId,
        productId: item.productId || primary.productId,
      };
    }

    if (item.priceProductId && item.itemProductId && item.priceProductId !== item.itemProductId) {
      return {
        valid: false,
        reason: 'inconsistent_product_mapping',
        priceId: item.priceId,
        productId: item.productId,
      };
    }

    if (item.productId && catalog.opposingProducts.has(item.productId)) {
      return {
        valid: false,
        reason: 'cross_environment_product_id',
        priceId: item.priceId,
        productId: item.productId,
      };
    }

    if (allowedProducts && (!item.productId || !allowedProducts.has(item.productId))) {
      return {
        valid: false,
        reason: 'unrecognized_product_id',
        priceId: item.priceId,
        productId: item.productId,
      };
    }

    if (opts.paddle) {
      const authoritativeProductId = await getVerifiedProductForPrice(item.priceId, opts.paddle);
      if (authoritativeProductId && item.productId && authoritativeProductId !== item.productId) {
        return {
          valid: false,
          reason: 'price_product_mismatch',
          priceId: item.priceId,
          productId: item.productId,
        };
      }
    }
  }

  const mapping = allowedPrices.get(primary.priceId);
  if (opts.expectedKind === 'subscription' && mapping.isLifetime) {
    return {
      valid: false,
      reason: 'lifetime_price_on_subscription',
      priceId: primary.priceId,
      productId: primary.productId,
    };
  }
  if (opts.expectedKind === 'lifetime' && !mapping.isLifetime) {
    return {
      valid: false,
      reason: 'subscription_price_as_lifetime',
      priceId: primary.priceId,
      productId: primary.productId,
    };
  }

  return {
    valid: true,
    priceId: primary.priceId,
    productId: primary.productId,
    tier: mapping.tier,
    plan: mapping.plan,
    billingCycle: mapping.billingCycle,
    isLifetime: mapping.isLifetime,
  };
}

/**
 * Records a rejected/unrecognized billing payload in orphaned_billing_records without customer PII.
 * Safe no-op if mock DB does not expose orphaned_billing_records.
 */
async function recordRejectedBillingEvent(
  { entityType, subscriptionId = null, transactionId = null, customerId = null, reason, metadata = {} },
  db = defaultDb
) {
  if (!subscriptionId && !transactionId && !customerId) return;
  try {
    await db.query('orphaned_billing_records', 'POST', '', {
      entity_type: entityType,
      paddle_subscription_id: subscriptionId,
      paddle_transaction_id: transactionId,
      paddle_customer_id: customerId,
      original_user_id: null,
      orphan_reason: 'unrecognized_price_or_product',
      resolution_status: 'open',
      metadata: {
        ...metadata,
        rejected_reason: reason,
      },
    });
  } catch {
    // Best-effort diagnostic logging; never crash caller or fail on duplicate index
  }
}

/**
 * Records an unlinked Lifetime purchase in orphaned_billing_records when no Supabase user
 * can be resolved during webhook processing so recovery/claim remains auditable.
 */
async function recordUnresolvablePurchaseOrphan(
  { transactionId, subscriptionId = null, customerId = null, metadata = {} },
  db = defaultDb
) {
  if (!transactionId) return;
  try {
    await db.query('orphaned_billing_records', 'POST', '', {
      entity_type: 'purchase',
      paddle_subscription_id: subscriptionId,
      paddle_customer_id: customerId,
      paddle_transaction_id: transactionId,
      original_user_id: null,
      orphan_reason: 'unresolvable_user',
      resolution_status: 'open',
      metadata,
    });
  } catch {
    // Best-effort orphan tracking; ignore duplicate index conflicts or minimal test mocks
  }
}

/**
 * Marks open unresolvable_user orphan rows for a transaction as resolved once claimed/synced.
 */
async function resolvePurchaseOrphan(
  { transactionId, resolvedBy = 'entitlement_recovery', notes = 'Purchase owner resolved to live user' },
  db = defaultDb
) {
  if (!transactionId) return;
  try {
    await db.query(
      'orphaned_billing_records',
      'PATCH',
      `paddle_transaction_id=eq.${encodeURIComponent(transactionId)}&orphan_reason=eq.unresolvable_user&resolution_status=eq.open`,
      {
        resolution_status: 'resolved',
        resolved_at: new Date().toISOString(),
        resolved_by: resolvedBy,
        resolution_notes: notes,
      }
    );
  } catch {
    // Best-effort resolution; never block recovery
  }
}

/**
 * Resolves the Supabase user_id candidate for a Paddle event or object.
 * Never auto-creates auth users and never overrides a mapped billing_customers owner.
 *
 * Priority:
 *   1. Valid UUID in custom_data.supabase_user_id
 *   2. existingUserId passed from DB record
 *   3. billing_customers mapping by customer_id (returns null if deleted_user_id is set)
 *   4. subscriptions row by subscription_id
 *   5. purchases row by transaction_id
 *   6. Unique confirmed profile matching billing email (only when no existing customer/sub owner)
 */
async function resolveUserId(data, opts = {}, db = defaultDb) {
  const fromCustom = normalizeUuid(extractCustomUserId({ data }));
  if (fromCustom) return fromCustom;

  const fromExisting = normalizeUuid(opts.existingUserId);
  if (fromExisting) return fromExisting;

  const customerId = data?.customer_id;
  if (customerId) {
    try {
      const custRows = await db.query(
        'billing_customers',
        'GET',
        `paddle_customer_id=eq.${encodeURIComponent(customerId)}&select=user_id,deleted_user_id&limit=1`
      );
      if (custRows?.[0]) {
        if (custRows[0].user_id) return custRows[0].user_id;
        if (custRows[0].deleted_user_id) return null;
      }
    } catch {
      // Mock DB without billing_customers falls back to subscriptions/purchases
    }
  }

  const subId = opts.subscriptionId || data?.subscription_id || (data?.id?.startsWith('sub_') ? data.id : null);
  if (subId) {
    const subs = await db.query('subscriptions', 'GET', `id=eq.${encodeURIComponent(subId)}&select=user_id`);
    if (subs?.[0]?.user_id) return subs[0].user_id;
  }

  const txnId = opts.transactionId || data?.transaction_id || (data?.id?.startsWith('txn_') ? data.id : null);
  if (txnId) {
    const purchases = await db.query('purchases', 'GET', `id=eq.${encodeURIComponent(txnId)}&select=user_id`);
    if (purchases?.[0]?.user_id) return purchases[0].user_id;
  }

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
 * Checks whether a Paddle customer_id is already owned by a different user (live or deleted).
 * @param {string} customerId
 * @param {string} userId
 * @param {object} db
 * @returns {Promise<{ conflict: boolean, existingUserId?: string|null, deletedUserId?: string|null }>}
 */
async function checkCustomerOwnership(customerId, userId, db = defaultDb) {
  if (!customerId || !userId) return { conflict: false };
  try {
    const rows = await db.query(
      'billing_customers',
      'GET',
      `paddle_customer_id=eq.${encodeURIComponent(customerId)}&select=paddle_customer_id,user_id,deleted_user_id&limit=1`
    );
    const row = rows?.[0];
    if (!row) return { conflict: false };
    if (row.user_id && row.user_id !== userId) {
      return { conflict: true, existingUserId: row.user_id, deletedUserId: row.deleted_user_id || null };
    }
    if (!row.user_id && row.deleted_user_id && row.deleted_user_id !== userId) {
      return { conflict: true, existingUserId: null, deletedUserId: row.deleted_user_id };
    }
    return { conflict: false, row };
  } catch {
    return { conflict: false };
  }
}

/**
 * Atomically synchronizes a Paddle subscription + customer mapping + entitlement
 * via public.apply_subscription_state(...).
 */
async function applySubscriptionStateRpc(sub, opts = {}, db = defaultDb) {
  const subId = sub?.id;
  if (!subId) throw new Error('Missing subscription ID');
  if (!sub.customer_id) throw new Error(`Subscription ${subId} missing customer_id`);

  const paddleStatus = String(opts.forceStatus || sub.status || 'active').trim().toLowerCase();
  const isCanceledOrPaused = paddleStatus === 'canceled' || paddleStatus === 'paused';

  const periodStart = isCanceledOrPaused
    ? (sub.current_billing_period?.starts_at || null)
    : (sub.current_billing_period?.starts_at || sub.started_at || sub.created_at || null);
  const periodEnd = isCanceledOrPaused
    ? (sub.current_billing_period?.ends_at || null)
    : (sub.current_billing_period?.ends_at || sub.next_billed_at || null);

  if (!isCanceledOrPaused && paddleStatus === 'active' && !periodEnd) {
    throw new Error(`Active subscription ${subId} missing current_billing_period.ends_at`);
  }

  const { priceId: extractedPriceId, productId: extractedProductId } = extractPriceAndProduct(sub);
  const priceId = opts.priceId || extractedPriceId;
  const productId = opts.productId || extractedProductId;
  if (!priceId || !productId) {
    throw new Error(`Subscription ${subId} missing price_id or product_id`);
  }

  let billingCycle = opts.billingCycle || detectBillingCycle(sub.items?.[0]?.price || sub);
  if (billingCycle === 'one_time') billingCycle = 'monthly';

  const scheduledChange = sub.scheduled_change || null;
  const scheduledCancel = String(scheduledChange?.action || '').toLowerCase() === 'cancel';
  const cancelAtPeriodEnd = paddleStatus === 'canceled'
    ? Boolean(sub.cancel_at_period_end)
    : Boolean(sub.cancel_at_period_end || scheduledCancel);

  const canceledAt = sub.canceled_at || (paddleStatus === 'canceled' ? (opts.occurredAt || sub.updated_at || null) : null);
  const pausedAt = sub.paused_at || (paddleStatus === 'paused' ? (opts.occurredAt || sub.updated_at || null) : null);

  const grantEntitlement = opts.grantEntitlement !== undefined
    ? Boolean(opts.grantEntitlement)
    : ENTITLEMENT_GRANTING_STATUSES.has(paddleStatus);

  const rows = await db.rpc('apply_subscription_state', {
    p_subscription_id: subId,
    p_customer_id: sub.customer_id,
    p_user_id: normalizeUuid(opts.userId),
    p_customer_email: opts.customerEmail || extractBillingEmail({ data: sub }) || null,
    p_status: paddleStatus,
    p_billing_cycle: billingCycle,
    p_price_id: priceId,
    p_product_id: productId,
    p_current_period_start: periodStart,
    p_current_period_end: periodEnd,
    p_cancel_at_period_end: cancelAtPeriodEnd,
    p_canceled_at: canceledAt,
    p_paused_at: pausedAt,
    p_scheduled_change: scheduledChange,
    p_event_occurred_at: opts.occurredAt !== undefined ? opts.occurredAt : null,
    p_paddle_updated_at: opts.paddleUpdatedAt !== undefined ? opts.paddleUpdatedAt : (sub.updated_at || null),
    p_management_urls: null,
    p_grant_entitlement: grantEntitlement,
    p_allow_equal_timestamp: Boolean(opts.allowEqualTimestamp),
    p_allow_reactivate_revoked: Boolean(opts.allowReactivateRevoked),
  });

  return Array.isArray(rows) ? (rows[0] || null) : rows;
}

/**
 * Atomically persists purchase + adjustment ledger + entitlement mutations
 * via public.apply_purchase_and_adjustment(...).
 */
async function applyPurchaseAndAdjustmentRpc(params, db = defaultDb) {
  const rows = await db.rpc('apply_purchase_and_adjustment', {
    p_transaction_id: params.transactionId,
    p_customer_id: params.customerId || null,
    p_user_id: normalizeUuid(params.userId),
    p_customer_email: params.customerEmail || null,
    p_subscription_id: params.subscriptionId || null,
    p_amount_cents: params.amountCents ?? null,
    p_currency: params.currency || null,
    p_purchase_status: params.purchaseStatus || null,
    p_product_id: params.productId || null,
    p_price_id: params.priceId || null,
    p_is_lifetime: params.isLifetime === undefined || params.isLifetime === null ? null : Boolean(params.isLifetime),
    p_invoice_number: params.invoiceNumber || null,
    p_receipt_url: params.receiptUrl || null,
    p_event_occurred_at: params.occurredAt !== undefined ? params.occurredAt : null,
    p_paddle_updated_at: params.paddleUpdatedAt !== undefined ? params.paddleUpdatedAt : null,
    p_adjustment_id: params.adjustmentId || null,
    p_adjustment_action: params.adjustmentAction || null,
    p_adjustment_status: params.adjustmentStatus || null,
    p_adjustment_type: params.adjustmentType || null,
    p_adjustment_reason: params.adjustmentReason || null,
    p_adjustment_amount_cents: params.adjustmentAmountCents ?? null,
    p_adjustment_currency: params.adjustmentCurrency || null,
    p_adjustment_items: params.adjustmentItems || [],
    p_adjustment_totals: params.adjustmentTotals || null,
    p_adjustment_created_at: params.adjustmentCreatedAt || null,
    p_adjustment_updated_at: params.adjustmentUpdatedAt || null,
    p_entitlement_effect: params.entitlementEffect || 'none',
    p_revoke_subscription_entitlement: Boolean(params.revokeSubscriptionEntitlement),
    p_billed_at: params.billedAt || null,
    p_invoice_id: params.invoiceId || null,
    p_subtotal_cents: params.subtotalCents ?? null,
    p_discount_cents: params.discountCents ?? null,
    p_tax_cents: params.taxCents ?? null,
    p_fee_cents: params.feeCents ?? null,
    p_earnings_cents: params.earningsCents ?? null,
    p_payout_currency: params.payoutCurrency || null,
    p_payout_subtotal_cents: params.payoutSubtotalCents ?? null,
    p_payout_discount_cents: params.payoutDiscountCents ?? null,
    p_payout_tax_cents: params.payoutTaxCents ?? null,
    p_payout_total_cents: params.payoutTotalCents ?? null,
    p_payout_fee_cents: params.payoutFeeCents ?? null,
    p_payout_earnings_cents: params.payoutEarningsCents ?? null,
    p_payout_exchange_rate: params.payoutExchangeRate ?? null,
    p_payout_fee_rate: params.payoutFeeRate ?? null,
  });

  return Array.isArray(rows) ? (rows[0] || null) : rows;
}

/**
 * Ensures the parent subscriptions row exists before inserting a purchase with subscription_id,
 * avoiding FK violations when transaction.completed/paid arrives before subscription.created.
 */
async function ensureParentSubscriptionForTransaction(txn, userId, db = defaultDb, paddle = defaultPaddle, opts = {}) {
  const subId = txn?.subscription_id;
  if (!subId) return null;

  const existing = await db.query(
    'subscriptions',
    'GET',
    `id=eq.${encodeURIComponent(subId)}&select=id,user_id,customer_id,current_period_end,status`
  );
  if (existing?.length > 0) {
    const existingSub = existing[0];
    const existingStatus = String(existingSub?.status || '').toLowerCase();
    if (!opts.grantIfActive || existingStatus === 'canceled' || typeof paddle?.getSubscription !== 'function') {
      return existingSub;
    }

    const activeEnts = await db.query(
      'entitlements',
      'GET',
      `source_type=eq.subscription&source_id=eq.${encodeURIComponent(subId)}&status=eq.active&select=id,valid_until&limit=1`
    ).catch(() => []);
    const activeEnt = activeEnts?.[0] || null;
    const txnPeriodEndMs = _parseFiniteMs(txn?.billing_period?.ends_at);
    const entValidUntilMs = _parseFiniteMs(activeEnt?.valid_until);
    const needsExtension = Boolean(txnPeriodEndMs !== null && (entValidUntilMs === null || entValidUntilMs < txnPeriodEndMs));

    if (activeEnt && existingStatus === 'active' && !needsExtension) {
      return existingSub;
    }

    const liveSub = await paddle.getSubscription(subId);
    const validation = await validatePaddleItems(liveSub, { expectedKind: 'subscription', paddle });
    if (!validation.valid) {
      return existingSub;
    }

    const liveStatus = String(liveSub?.status || '').toLowerCase();
    const resolvedUser = normalizeUuid(userId) || existingSub.user_id || await resolveUserId(liveSub, { subscriptionId: subId }, db);
    const rpcRes = await applySubscriptionStateRpc(liveSub, {
      userId: resolvedUser,
      priceId: validation.priceId,
      productId: validation.productId,
      billingCycle: validation.billingCycle,
      occurredAt: null,
      paddleUpdatedAt: liveSub.updated_at || null,
      grantEntitlement: liveStatus === 'active',
    }, db);
    return rpcRes || (opts.grantIfActive ? { applied: false, outcome: 'empty_rpc_result' } : null);
  }

  const liveSub = await paddle.getSubscription(subId);
  const validation = await validatePaddleItems(liveSub, { expectedKind: 'subscription', paddle });
  if (!validation.valid) {
    await recordRejectedBillingEvent({
      entityType: 'subscription',
      subscriptionId: subId,
      customerId: liveSub?.customer_id || txn?.customer_id || null,
      reason: validation.reason,
      metadata: { price_id: validation.priceId, product_id: validation.productId, context: 'bootstrap_parent' },
    }, db);
    throw Object.assign(new Error(`Rejected parent subscription ${subId}: ${validation.reason}`), {
      status: 422,
      code: 'UNRECOGNIZED_PRICE',
    });
  }

  const resolvedUser = normalizeUuid(userId) || await resolveUserId(liveSub, { subscriptionId: subId }, db);
  const liveStatus = String(liveSub?.status || '').toLowerCase();
  // Bootstrapped with occurredAt: null so subsequent subscription.created/activated
  // webhook events are never falsely dropped as stale.
  const rpcRes = await applySubscriptionStateRpc(liveSub, {
    userId: resolvedUser,
    priceId: validation.priceId,
    productId: validation.productId,
    billingCycle: validation.billingCycle,
    occurredAt: null,
    paddleUpdatedAt: liveSub.updated_at || null,
    grantEntitlement: Boolean(opts.grantIfActive && liveStatus === 'active'),
  }, db);
  return rpcRes || (opts.grantIfActive ? { applied: false, outcome: 'empty_rpc_result' } : null);
}

function _adjustmentPrecedenceScore(adj) {
  const s = String(adj?.status || '').trim().toLowerCase();
  if (s === 'reversed') return 4;
  if (s === 'approved' || s === 'rejected') return 3;
  if (s === 'pending_approval') return 1;
  return 2;
}

function _dedupeAdjustmentsById(adjustments = []) {
  const byId = new Map();
  const anonymous = [];

  for (const adj of adjustments || []) {
    if (!adj) continue;
    const id = adj.id ? String(adj.id).trim() : '';
    if (!id) {
      anonymous.push(adj);
      continue;
    }
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, adj);
      continue;
    }
    const curTs = new Date(adj.updated_at || adj.occurred_at || adj.paddle_updated_at || adj.created_at || adj.paddle_created_at || 0).getTime() || 0;
    const prevTs = new Date(existing.updated_at || existing.occurred_at || existing.paddle_updated_at || existing.created_at || existing.paddle_created_at || 0).getTime() || 0;
    if (curTs > prevTs || (curTs === prevTs && _adjustmentPrecedenceScore(adj) >= _adjustmentPrecedenceScore(existing))) {
      byId.set(id, adj);
    }
  }

  return [...byId.values(), ...anonymous];
}

/**
 * Evaluates all adjustments on a transaction (merged from Paddle API + local ledger)
 * to determine whether any active unreversed chargeback, full approved refund, or
 * cumulative set of partial approved refunds covering the full transaction total remains.
 *
 * @param {object[]} adjustments
 * @param {object} [opts]
 * @param {object} [opts.transaction]
 * @returns {{
 *   hasActiveChargeback: boolean,
 *   hasActiveFullRefund: boolean,
 *   approvedRefundCents: number,
 *   approvedNonTaxRefundCents: number,
 *   effectivePurchaseStatus: 'disputed'|'refunded'|'completed',
 *   latestTimestamp: string|null
 * }}
 */
function summarizeTransactionAdjustments(adjustments = [], opts = {}) {
  const transaction = opts?.transaction || null;
  const txnMeta = extractTransactionTotalAndCurrency(transaction);
  const uniqueAdjustments = _dedupeAdjustmentsById(adjustments);

  let hasActiveChargeback = false;
  let hasActiveFullRefund = false;
  let approvedNonTaxRefundCents = 0;
  let approvedTaxRefundCents = 0;
  let latestMs = 0;
  let latestIso = null;

  // Track chargeback vs chargeback_reverse timestamps if an incoming reversal wasn't reflected
  // on the original adjustment status yet.
  let latestChargebackMs = 0;
  let latestChargebackReverseMs = 0;

  for (const adj of uniqueAdjustments) {
    const evalRes = evaluateAdjustment({
      action: adj.action,
      status: adj.status,
      type: adj.type || adj.adjustment_type,
      items: adj.items || adj.raw_items || [],
      totals: adj.totals || null,
      amount_cents: adj.amount_cents ?? null,
      currency_code: adj.currency_code || adj.currency || null,
    }, { transaction });

    const tsStr = adj.updated_at || adj.occurred_at || adj.paddle_updated_at || adj.created_at || adj.paddle_created_at || null;
    const tsMs = tsStr ? new Date(tsStr).getTime() : 0;
    if (Number.isFinite(tsMs) && tsMs >= latestMs) {
      latestMs = tsMs;
      latestIso = tsStr;
    }

    if (evalRes.action === 'chargeback' && evalRes.status === 'approved' && !evalRes.isTaxOnly) {
      hasActiveChargeback = true;
      if (Number.isFinite(tsMs) && tsMs > latestChargebackMs) latestChargebackMs = tsMs;
    } else if (evalRes.action === 'chargeback_reverse' && (evalRes.status === 'approved' || evalRes.status === 'reversed')) {
      if (Number.isFinite(tsMs) && tsMs >= latestChargebackReverseMs) latestChargebackReverseMs = tsMs;
    } else if (evalRes.action === 'refund' && evalRes.status === 'approved') {
      if (!evalRes.isTaxOnly && !evalRes.isPartial) {
        hasActiveFullRefund = true;
      }
      const adjAmountCents = extractAdjustmentTotalCents(adj);
      const adjCurrency = extractAdjustmentCurrency(adj);
      const currencyMatches = Boolean(txnMeta.currency && adjCurrency && txnMeta.currency === adjCurrency);
      if (currencyMatches && adjAmountCents !== null && adjAmountCents > 0) {
        if (evalRes.isTaxOnly) {
          approvedTaxRefundCents += adjAmountCents;
        } else {
          approvedNonTaxRefundCents += adjAmountCents;
        }
      }
    }
  }

  if (
    !hasActiveFullRefund &&
    txnMeta.totalCents !== null &&
    txnMeta.totalCents > 0 &&
    approvedNonTaxRefundCents > 0 &&
    (approvedNonTaxRefundCents >= txnMeta.totalCents ||
      (approvedNonTaxRefundCents + approvedTaxRefundCents) >= txnMeta.totalCents)
  ) {
    hasActiveFullRefund = true;
  }

  // If chargeback_reverse occurred at/after the only chargeback (and live Paddle didn't have another
  // newer active chargeback), clear hasActiveChargeback ONLY when no unreversed chargeback remains.
  // Note: when liveTxn.adjustments from Paddle is inspected, Paddle sets the original chargeback's
  // status = 'reversed', so hasActiveChargeback is already false.
  if (hasActiveChargeback && latestChargebackReverseMs > 0 && latestChargebackReverseMs >= latestChargebackMs) {
    // Only auto-clear if every chargeback item is older than or equal to the reversal
    hasActiveChargeback = false;
  }

  const effectivePurchaseStatus = hasActiveChargeback
    ? 'disputed'
    : (hasActiveFullRefund ? 'refunded' : 'completed');

  return {
    hasActiveChargeback,
    hasActiveFullRefund,
    approvedRefundCents: approvedNonTaxRefundCents + approvedTaxRefundCents,
    approvedNonTaxRefundCents,
    effectivePurchaseStatus,
    latestTimestamp: latestIso,
  };
}

function _parseFiniteMs(ts) {
  if (!ts) return null;
  const ms = new Date(ts).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Best-effort conditional update of an active/creating checkout_sessions row to 'completed'
 * once a Paddle transaction is paid or completed. Only transitions rows in ('creating', 'ready')
 * so terminal or already-completed rows are never regressed.
 *
 * @param {string} txnId
 * @param {string|null} [customerId=null]
 * @param {object} [db=defaultDb]
 */
async function markCheckoutSessionCompleted(txnId, customerId = null, db = defaultDb) {
  if (!txnId) return;
  try {
    const patchBody = { status: 'completed' };
    if (customerId && typeof customerId === 'string') {
      patchBody.paddle_customer_id = customerId;
    }
    await db.query(
      'checkout_sessions',
      'PATCH',
      `paddle_transaction_id=eq.${encodeURIComponent(txnId)}&status=in.(creating,ready)`,
      patchBody
    );
  } catch {
    // Non-fatal: checkout_sessions update failures must not block payment fulfillment
  }
}

function _resolveStablePurchaseTs(purchase) {
  if (!purchase) return null;
  const createdMs = _parseFiniteMs(purchase.created_at);
  const lastEventMs = _parseFiniteMs(purchase.last_event_occurred_at);
  if (createdMs !== null && lastEventMs !== null && lastEventMs > createdMs) {
    return purchase.created_at;
  }
  return purchase.last_event_occurred_at || purchase.created_at || null;
}

/**
 * Determines whether refunding/disputing a specific subscription transaction `txnId`
 * should revoke the parent subscription's active entitlement, or preserve it because
 * a newer paid billing period/transaction is active on `subId`.
 */
async function shouldRevokeSubscriptionForTransaction(txnId, subId, txnData = null, db = defaultDb) {
  if (!subId) return false;

  const [purchases, subs] = await Promise.all([
    db.query(
      'purchases',
      'GET',
      `subscription_id=eq.${encodeURIComponent(subId)}&order=created_at.desc&select=id,status,created_at,last_event_occurred_at`
    ),
    db.query(
      'subscriptions',
      'GET',
      `id=eq.${encodeURIComponent(subId)}&select=id,status,current_period_start,current_period_end`
    ),
  ]);

  const allPurchases = purchases || [];
  const sub = subs?.[0] || null;
  const targetPurchase = allPurchases.find((p) => p.id === txnId) || null;

  // 1. If Paddle transaction billing_period ended at or before current active subscription period start,
  //    it belongs to an earlier historical cycle, not the active period.
  const txnPeriodEnd = _parseFiniteMs(txnData?.billing_period?.ends_at);
  const subPeriodStart = _parseFiniteMs(sub?.current_period_start);
  if (sub?.status === 'active' && txnPeriodEnd !== null && subPeriodStart !== null && txnPeriodEnd <= subPeriodStart) {
    return false;
  }

  // 2. Prefer stable Paddle transaction billing timestamps over mutable purchases.last_event_occurred_at
  //    (which advances whenever an adjustment event touches the purchase row). When Paddle context is
  //    unavailable, avoid using an adjustment-mutated last_event_occurred_at (> created_at) as purchase time.
  const targetTs =
    txnData?.billed_at ||
    txnData?.billing_period?.starts_at ||
    txnData?.created_at ||
    _resolveStablePurchaseTs(targetPurchase);
  const targetMs = _parseFiniteMs(targetTs);

  for (const p of allPurchases) {
    if (p.id === txnId) continue;
    if (p.status === 'completed') {
      const pTs = _resolveStablePurchaseTs(p);
      const pMs = _parseFiniteMs(pTs) ?? 0;
      if (targetMs === null || pMs > targetMs) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Extracts normalized financial adjustment metadata from a Paddle adjustment object.
 * @param {object} adj
 */
function extractAdjustmentFields(adj) {
  const rawTotal = adj?.totals?.total;
  const parsedAmount = rawTotal !== undefined && rawTotal !== null ? Number.parseInt(rawTotal, 10) : null;
  const currency = adj?.currency_code || adj?.totals?.currency_code || null;

  return {
    adjustmentId: adj?.id || null,
    adjustmentAction: adj?.action ? String(adj.action).trim().toLowerCase() : null,
    adjustmentStatus: adj?.status ? String(adj.status).trim().toLowerCase() : null,
    adjustmentReason: adj?.reason || null,
    adjustmentAmountCents: Number.isFinite(parsedAmount) ? parsedAmount : null,
    adjustmentCurrency: currency ? String(currency).trim().toUpperCase().slice(0, 3) : null,
    adjustmentItems: Array.isArray(adj?.items) ? adj.items : [],
    adjustmentTotals: adj?.totals || null,
    adjustmentCreatedAt: adj?.created_at || null,
    adjustmentUpdatedAt: adj?.updated_at || null,
  };
}

function _parseNullableTrimmedString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function _parseNullableIsoTimestamp(value) {
  const trimmed = _parseNullableTrimmedString(value);
  if (!trimmed || Number.isNaN(Date.parse(trimmed))) return null;
  return trimmed;
}

function _parseNullableDecimalRate(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? String(value) : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

/**
 * Extracts authoritative financial and invoice/billing fields from a Paddle
 * Billing v1 transaction payload without fabricating missing totals or currencies.
 *
 * @param {object|null|undefined} txn
 * @returns {object}
 */
function extractTransactionFinancials(txn) {
  const totals = txn?.details?.totals && typeof txn.details.totals === 'object' ? txn.details.totals : null;
  const payout = txn?.details?.payout_totals && typeof txn.details.payout_totals === 'object' ? txn.details.payout_totals : null;

  return {
    amountCents: parseCentsValue(totals?.total ?? totals?.grand_total ?? null),
    currency: normalizeCurrencyCode(totals?.currency_code) || normalizeCurrencyCode(txn?.currency_code) || null,
    subtotalCents: parseCentsValue(totals?.subtotal ?? null),
    discountCents: parseCentsValue(totals?.discount ?? null),
    taxCents: parseCentsValue(totals?.tax ?? null),
    feeCents: parseCentsValue(totals?.fee ?? null),
    earningsCents: parseCentsValue(totals?.earnings ?? null),
    payoutCurrency: normalizeCurrencyCode(payout?.currency_code) || null,
    payoutSubtotalCents: parseCentsValue(payout?.subtotal ?? null),
    payoutDiscountCents: parseCentsValue(payout?.discount ?? null),
    payoutTaxCents: parseCentsValue(payout?.tax ?? null),
    payoutTotalCents: parseCentsValue(payout?.total ?? payout?.grand_total ?? null),
    payoutFeeCents: parseCentsValue(payout?.fee ?? null),
    payoutEarningsCents: parseCentsValue(payout?.earnings ?? null),
    payoutExchangeRate: _parseNullableDecimalRate(payout?.exchange_rate ?? null),
    payoutFeeRate: _parseNullableDecimalRate(payout?.fee_rate ?? null),
    billedAt: _parseNullableIsoTimestamp(txn?.billed_at),
    invoiceId: _parseNullableTrimmedString(txn?.invoice_id),
    invoiceNumber: _parseNullableTrimmedString(txn?.invoice_number),
    receiptUrl: _parseNullableTrimmedString(txn?.receipt_url),
  };
}

/**
 * Persists a Paddle transaction via apply_purchase_and_adjustment (used by webhook + sync + claim).
 */
async function persistTransactionViaRpc(txn, opts = {}, db = defaultDb, paddle = defaultPaddle) {
  const txnId = txn?.id;
  if (!txnId) throw new Error('Missing transaction ID');

  const validation = await validatePaddleItems(txn, { paddle });
  if (!validation.valid) {
    await recordRejectedBillingEvent({
      entityType: 'purchase',
      transactionId: txnId,
      subscriptionId: txn.subscription_id || null,
      customerId: txn.customer_id || null,
      reason: validation.reason,
      metadata: { price_id: validation.priceId, product_id: validation.productId, context: 'transaction' },
    }, db);
    throw Object.assign(new Error(`Rejected transaction ${txnId}: ${validation.reason}`), {
      status: 422,
      code: 'UNRECOGNIZED_PRICE',
    });
  }

  let userId = opts.userId !== undefined
    ? normalizeUuid(opts.userId)
    : await resolveUserId(txn, { subscriptionId: txn.subscription_id, transactionId: txnId }, db);

  let billingEmail = extractBillingEmail({ data: txn });
  if (!billingEmail && txn.customer_id && opts.fetchCustomerEmail !== false && typeof paddle?.getCustomer === 'function') {
    try {
      const cust = await paddle.getCustomer(txn.customer_id);
      if (cust?.email) {
        billingEmail = cust.email.trim().toLowerCase();
        if (!userId) {
          userId = await resolveUserId(txn, { billingEmail, subscriptionId: txn.subscription_id, transactionId: txnId }, db);
        }
      }
    } catch {
      // Non-fatal: customer lookup is best-effort enrichment
    }
  }

  const isLifetime = validation.isLifetime;
  let parentSubResult = null;
  if (txn.subscription_id && !opts.skipParentBootstrap) {
    parentSubResult = await ensureParentSubscriptionForTransaction(txn, userId, db, paddle, {
      grantIfActive: Boolean(opts.grantSubscriptionIfActive),
    });

    if (parentSubResult?.outcome === 'ownership_conflict') {
      return {
        rpcResult: {
          applied: false,
          outcome: 'ownership_conflict',
          transaction_id: txnId,
          resolved_user_id: parentSubResult.resolved_user_id ?? userId,
        },
        parentSubResult,
        userId: parentSubResult.resolved_user_id ?? userId,
        isLifetime,
        billingEmail,
        priceId: validation.priceId,
        productId: validation.productId,
      };
    }

    if (opts.grantSubscriptionIfActive && parentSubResult && 'applied' in parentSubResult) {
      const parentOutcome = parentSubResult.outcome || null;
      if (parentSubResult.applied === false && !STALE_SUBSCRIPTION_OUTCOMES.has(parentOutcome)) {
        throw Object.assign(
          new Error(`Parent subscription ${txn.subscription_id} could not be applied (outcome=${parentOutcome || 'unknown'})`),
          { status: 502, code: 'PARENT_SUBSCRIPTION_NOT_APPLIED' }
        );
      }
    }
  }

  const financials = extractTransactionFinancials(txn);
  const purchaseStatus = opts.purchaseStatus || String(txn.status || 'completed').toLowerCase();

  const entitlementEffect = opts.entitlementEffect !== undefined
    ? opts.entitlementEffect
    : (isLifetime && purchaseStatus === 'completed' ? 'grant_lifetime' : 'none');

  const result = await applyPurchaseAndAdjustmentRpc({
    transactionId: txnId,
    customerId: txn.customer_id || null,
    userId,
    customerEmail: billingEmail,
    subscriptionId: txn.subscription_id || null,
    ...financials,
    purchaseStatus,
    productId: validation.productId,
    priceId: validation.priceId,
    isLifetime,
    occurredAt: opts.occurredAt !== undefined ? opts.occurredAt : null,
    paddleUpdatedAt: opts.paddleUpdatedAt !== undefined ? opts.paddleUpdatedAt : (txn.updated_at || null),
    entitlementEffect,
    revokeSubscriptionEntitlement: Boolean(opts.revokeSubscriptionEntitlement),
  }, db);

  return {
    rpcResult: result,
    parentSubResult,
    userId: result?.resolved_user_id ?? userId,
    isLifetime,
    billingEmail,
    priceId: validation.priceId,
    productId: validation.productId,
  };
}

module.exports = {
  ENTITLEMENT_GRANTING_STATUSES,
  STALE_SUBSCRIPTION_OUTCOMES,
  UUID_REGEX,
  normalizeUuid,
  getAllowedPriceMap,
  getAllowedProductIds,
  getLifetimePriceId,
  detectBillingCycle,
  extractAllItems,
  extractPriceAndProduct,
  validatePaddleItems,
  recordRejectedBillingEvent,
  recordUnresolvablePurchaseOrphan,
  resolvePurchaseOrphan,
  resolveUserId,
  checkCustomerOwnership,
  applySubscriptionStateRpc,
  applyPurchaseAndAdjustmentRpc,
  ensureParentSubscriptionForTransaction,
  summarizeTransactionAdjustments,
  shouldRevokeSubscriptionForTransaction,
  markCheckoutSessionCompleted,
  extractAdjustmentFields,
  extractTransactionFinancials,
  persistTransactionViaRpc,
};
