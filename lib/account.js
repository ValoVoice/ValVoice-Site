/**
 * ValVoice Backend — Authoritative Account & Membership Summary Builder
 *
 * Computes membership tier, billing interval, renewal / access-end dates,
 * lifecycle states (active, canceled_at_period_end, past_due, expired, canceled,
 * paused, refunded, disputed, sync_pending, free), ephemeral portal capability,
 * and server-backed quota metadata strictly from verified database records.
 *
 * Phase 3 Invariants:
 *   - Never trusts or relies on stored Paddle `management_urls` in DB.
 *   - Separates `entitlement` tier/access from subscription `management.available`
 *     (so Lifetime + separately active recurring subscription users can still manage
 *     their recurring subscription cleanly).
 *   - Enforces user_id and billing_customers ownership filtering defensively.
 */

'use strict';

const { PRO_FEATURES, FREE_FEATURES } = require('./token');

const MANAGEABLE_SUB_STATUSES = new Set(['active', 'trialing', 'past_due', 'paused']);
const DEFAULT_PURCHASE_PAGE_SIZE = 100;
const MAX_PURCHASE_PAGES = 25;

/**
 * Accepts only syntactically valid HTTPS URLs (rejecting javascript:, data:, http:, etc.)
 * and returns the normalized href string, or null otherwise.
 *
 * @param {unknown} rawUrl
 * @returns {string|null}
 */
function sanitizeHttpsUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Parses a timestamp string or Date into epoch milliseconds, returning null for missing
 * or malformed values (rejecting booleans, numbers, blank strings, and pure numbers).
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function parseValidTimestampMs(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed || /^-?\d+(\.\d+)?$/.test(trimmed)) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * Resolves the authoritative chronological timestamp for a purchase row using:
 *   1. last_event_occurred_at
 *   2. last_paddle_updated_at
 *   3. created_at
 *
 * Invalid or missing timestamps are skipped safely. Note that `last_event_occurred_at`
 * and `last_paddle_updated_at` can advance if later adjustment events update the row;
 * `public.purchases` does not currently persist a separate immutable `billed_at` column.
 *
 * @param {object|null|undefined} purchase
 * @returns {string|null}
 */
function resolvePurchaseTimestamp(purchase) {
  if (!purchase || typeof purchase !== 'object') return null;
  const candidates = [
    purchase.last_event_occurred_at,
    purchase.last_paddle_updated_at,
    purchase.created_at,
  ];
  for (const candidate of candidates) {
    const ms = parseValidTimestampMs(candidate);
    if (ms !== null) {
      return candidate instanceof Date ? candidate.toISOString() : candidate.trim();
    }
  }
  return null;
}

function getPurchaseSortMs(purchase) {
  const resolved = resolvePurchaseTimestamp(purchase);
  if (!resolved) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(resolved);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/**
 * Fetches all purchase rows for a user across deterministic pages ordered by
 * `created_at.desc,id.desc` so application-side timestamp resolution and sorting
 * never lose transactions recovered after newer rows or delayed webhooks.
 *
 * @param {object} db
 * @param {string} userId
 * @param {{ pageSize?: number, maxPages?: number }} [opts]
 * @returns {Promise<object[]>}
 */
async function fetchUserPurchases(db, userId, opts = {}) {
  const pageSize = Math.max(1, Math.min(Number(opts.pageSize) || DEFAULT_PURCHASE_PAGE_SIZE, 1000));
  const maxPages = Math.max(1, Number(opts.maxPages) || MAX_PURCHASE_PAGES);
  const encodedUserId = encodeURIComponent(userId);
  const rows = [];
  const seenIds = new Set();

  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const offset = pageIndex * pageSize;
    const page = await db.query(
      'purchases',
      'GET',
      `user_id=eq.${encodedUserId}&order=created_at.desc,id.desc&limit=${pageSize}&offset=${offset}`
    );
    if (!Array.isArray(page) || page.length === 0) break;

    let addedCount = 0;
    for (const row of page) {
      if (!row) continue;
      if (row.id !== undefined && row.id !== null) {
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
      }
      rows.push(row);
      addedCount += 1;
    }

    if (page.length < pageSize || addedCount === 0) break;
  }

  return rows;
}

const PLAN_LABELS = {
  free: 'Free Plan',
  pro_monthly: 'Pro Monthly',
  pro_annual: 'Pro Annual',
  pro_manual: 'Pro Membership (Manual Grant)',
  lifetime: 'Lifetime Member',
};

const BADGE_LABELS = {
  free: 'FREE',
  pro_monthly: 'PRO',
  pro_annual: 'PRO',
  pro_manual: 'PRO',
  lifetime: 'LIFETIME',
};

/**
 * Formats an account summary from authoritative database records.
 *
 * @param {object} params
 * @param {object} params.user                  Verified Supabase auth user.
 * @param {object|null} params.profile          Row from public.profiles.
 * @param {object|null} params.effective        Row from public.get_effective_entitlement().
 * @param {object[]} [params.subscriptions]     Rows from public.subscriptions (newest first).
 * @param {object[]} [params.purchases]         Rows from public.purchases (newest first).
 * @param {object[]} [params.entitlements]      Rows from public.entitlements (newest first).
 * @param {object[]} [params.billingCustomers]  Rows from public.billing_customers (newest first).
 * @param {Date} [params.now]                   Reference timestamp (injectable for tests).
 * @returns {object}
 */
function buildAccountSummary({
  user,
  profile,
  effective,
  subscriptions = [],
  purchases = [],
  entitlements = [],
  billingCustomers = [],
  now = new Date(),
}) {
  const userId = user?.id || profile?.id || null;
  const effectiveTier = (effective?.tier || 'free').toLowerCase();
  const isLifetime = Boolean(effective?.is_lifetime);
  const isManualGrant = effective?.source_type === 'manual_grant';
  const validUntil = effective?.valid_until || null;

  // Defensive user_id ownership filtering in case callers pass broader query results
  const ownedCustomers = (billingCustomers || []).filter(
    (c) => c && (!userId || !c.user_id || c.user_id === userId)
  );
  const activeCustomer =
    ownedCustomers.find((c) => c?.paddle_customer_id && !c.orphaned_at) ||
    ownedCustomers.find((c) => c?.paddle_customer_id) ||
    null;

  const ownedSubs = (subscriptions || []).filter((s) => {
    if (!s) return false;
    if (userId && s.user_id && s.user_id !== userId) return false;
    if (activeCustomer?.paddle_customer_id && s.customer_id && s.customer_id !== activeCustomer.paddle_customer_id) {
      return false;
    }
    return true;
  });
  const ownedPurchases = (purchases || []).filter(
    (p) => p && (!userId || !p.user_id || p.user_id === userId)
  );
  const ownedEnts = (entitlements || []).filter(
    (e) => e && (!userId || !e.user_id || e.user_id === userId)
  );

  const sortedSubs = [...ownedSubs].sort(
    (a, b) => new Date(b.updated_at || b.created_at || 0) - new Date(a.updated_at || a.created_at || 0)
  );
  const sortedPurchases = [...ownedPurchases].sort((a, b) => {
    const bMs = getPurchaseSortMs(b);
    const aMs = getPurchaseSortMs(a);
    if (bMs !== aMs) return bMs > aMs ? 1 : -1;
    return 0;
  });
  const sortedEnts = [...ownedEnts].sort(
    (a, b) => new Date(b.updated_at || b.created_at || 0) - new Date(a.updated_at || a.created_at || 0)
  );

  const manageableSubs = sortedSubs.filter((s) =>
    MANAGEABLE_SUB_STATUSES.has(String(s.status || '').toLowerCase())
  );

  const manageableSub =
    manageableSubs.find((s) => s.id === effective?.source_id) ||
    manageableSubs.find((s) => String(s.status || '').toLowerCase() === 'active') ||
    manageableSubs.find((s) => String(s.status || '').toLowerCase() === 'past_due') ||
    manageableSubs.find((s) => String(s.status || '').toLowerCase() === 'paused') ||
    manageableSubs[0] ||
    null;

  const activeSub =
    manageableSub ||
    sortedSubs.find((s) => s.id === effective?.source_id) ||
    sortedSubs[0] ||
    null;

  const latestPurchase = sortedPurchases[0] || null;
  const latestEnt = sortedEnts[0] || null;

  // Separate whether user has an active/manageable recurring subscription alongside Lifetime
  const hasSeparatelyActiveSub = Boolean(isLifetime && manageableSub);

  // Determine plan key, lifecycle status, and dates
  let plan = 'free';
  let status = 'active';
  let billingInterval = 'none';
  let renewalDate = null;
  let accessEndDate = null;
  let cancelAtPeriodEnd = false;
  let syncState = 'free';
  let previousPlan = null;
  let endedAt = null;

  if (effectiveTier === 'pro' && isLifetime) {
    plan = 'lifetime';
    status = 'active';
    billingInterval = 'one_time';
    syncState = 'active';
  } else if (effectiveTier === 'pro') {
    if (isManualGrant && !manageableSub) {
      plan = 'pro_manual';
      status = 'active';
      billingInterval = 'manual';
      renewalDate = validUntil || null;
      syncState = 'active';
    } else {
      const cycle = (activeSub?.billing_cycle || 'monthly').toLowerCase();
      plan = cycle === 'annual' ? 'pro_annual' : 'pro_monthly';
      billingInterval = cycle === 'annual' ? 'annual' : 'monthly';
      syncState = 'active';

      const subStatus = (activeSub?.status || 'active').toLowerCase();
      const scheduledCancel = String(activeSub?.scheduled_change?.action || '').toLowerCase() === 'cancel';
      cancelAtPeriodEnd = Boolean(scheduledCancel || activeSub?.cancel_at_period_end || subStatus === 'canceled');
      const periodEnd = activeSub?.current_period_end || validUntil || null;

      if (subStatus === 'past_due') {
        status = 'past_due';
        // Never present an unpaid renewal cycle end date as active paid coverage; prefer confirmed validUntil
        renewalDate = validUntil || periodEnd;
        syncState = 'attention_required';
      } else if (subStatus === 'paused') {
        status = 'paused';
        accessEndDate = validUntil || periodEnd;
        syncState = 'attention_required';
      } else if (cancelAtPeriodEnd) {
        status = 'canceled_at_period_end';
        accessEndDate = activeSub?.scheduled_change?.effective_at || periodEnd;
      } else {
        status = 'active';
        renewalDate = periodEnd;
      }
    }
  } else {
    // Free tier — inspect historical/pending records to explain state honestly
    const latestCompletedPurchase = sortedPurchases.find((p) => p.status === 'completed') || null;
    const latestPaidPendingPurchase = sortedPurchases.find((p) => p.status === 'paid') || null;
    const hasRelatedEntitlement = latestCompletedPurchase
      ? sortedEnts.some(
          (e) =>
            e.source_id === latestCompletedPurchase.id ||
            (latestCompletedPurchase.subscription_id && e.source_id === latestCompletedPurchase.subscription_id)
        )
      : false;

    const latestSubStatus = (activeSub?.status || '').toLowerCase();
    const latestSubEnd = activeSub?.current_period_end ? new Date(activeSub.current_period_end) : null;
    const latestEntEnd = latestEnt?.valid_until ? new Date(latestEnt.valid_until) : null;

    const hasPendingSubEntitlement =
      !activeSub ||
      latestSubStatus === 'trialing' ||
      (latestSubStatus === 'active' && (!latestSubEnd || latestSubEnd > now));

    if (latestPurchase && (latestPurchase.status === 'refunded' || latestPurchase.status === 'disputed')) {
      status = latestPurchase.status;
      syncState = 'attention_required';
    } else if (
      latestPaidPendingPurchase ||
      (latestCompletedPurchase && !hasRelatedEntitlement && hasPendingSubEntitlement)
    ) {
      status = 'sync_pending';
      syncState = 'sync_pending';
    } else if (latestSubStatus === 'paused') {
      status = 'paused';
      previousPlan = activeSub?.billing_cycle === 'annual' ? 'pro_annual' : 'pro_monthly';
      endedAt = activeSub?.paused_at || activeSub?.current_period_end || latestEnt?.valid_until || null;
      syncState = 'attention_required';
    } else if (latestSubStatus === 'canceled') {
      status = 'canceled';
      previousPlan = activeSub?.billing_cycle === 'annual' ? 'pro_annual' : 'pro_monthly';
      endedAt = activeSub?.canceled_at || activeSub?.current_period_end || latestEnt?.valid_until || null;
      syncState = 'free';
    } else if (latestSubStatus === 'past_due') {
      status = 'past_due';
      previousPlan = activeSub?.billing_cycle === 'annual' ? 'pro_annual' : 'pro_monthly';
      endedAt = latestEnt?.valid_until || activeSub?.current_period_end || null;
      syncState = 'attention_required';
    } else if (
      (latestSubEnd && latestSubEnd <= now) ||
      (latestEnt && !latestEnt.is_lifetime && (latestEnt.status === 'expired' || (latestEntEnd && latestEntEnd <= now)))
    ) {
      status = 'expired';
      previousPlan = activeSub?.billing_cycle === 'annual' ? 'pro_annual' : 'pro_monthly';
      endedAt = activeSub?.current_period_end || latestEnt?.valid_until || null;
      syncState = 'free';
    } else if (latestEnt?.status === 'revoked') {
      status = 'revoked';
      syncState = 'attention_required';
    } else {
      status = 'active';
      syncState = 'free';
    }
  }

  // Ephemeral portal capability: completely decoupled from stored management_urls and from !isLifetime.
  // Never exposes or caches static Paddle portal URLs.
  const subForMgmt = manageableSub;
  const mgmtSubStatus = subForMgmt ? String(subForMgmt.status || '').toLowerCase() : null;
  const mgmtScheduledCancel = Boolean(
    subForMgmt &&
      (String(subForMgmt.scheduled_change?.action || '').toLowerCase() === 'cancel' || subForMgmt.cancel_at_period_end)
  );
  const mgmtScheduledEffectiveAt = mgmtScheduledCancel
    ? (subForMgmt?.scheduled_change?.effective_at || subForMgmt?.current_period_end || null)
    : null;
  const hasCustomerOrSub = Boolean(
    activeCustomer?.paddle_customer_id || activeSub?.customer_id || subForMgmt?.customer_id
  );

  // Authoritative server-backed quota info (never invent numeric usage limits!)
  const quota = effectiveTier === 'pro'
    ? {
        unlimited: true,
        tracked_on_server: true,
        weekly_limit: null,
        used: null,
        remaining: null,
        note: 'Unlimited weekly narration active.',
      }
    : {
        unlimited: false,
        tracked_on_server: false,
        weekly_limit: null,
        used: null,
        remaining: null,
        note: 'Weekly usage is tracked locally in the ValVoice desktop app; live server-side usage counts are not yet synced.',
      };

  return {
    authenticated: true,
    user: {
      id: user.id,
      email: user.email || profile?.email || null,
      display_id: profile?.display_id || 'VV-UNKNOWN',
      email_confirmed: Boolean(profile?.is_confirmed || user.email_confirmed_at || user.confirmed_at),
    },
    entitlement: {
      tier: effectiveTier,
      plan,
      plan_label: PLAN_LABELS[plan],
      badge_label: BADGE_LABELS[plan],
      status,
      is_lifetime: isLifetime,
      is_manual_grant: isManualGrant,
      has_separately_active_subscription: hasSeparatelyActiveSub,
      billing_interval: billingInterval,
      valid_until: validUntil,
      renewal_date: renewalDate,
      access_end_date: accessEndDate,
      cancel_at_period_end: cancelAtPeriodEnd,
      previous_plan: previousPlan,
      ended_at: endedAt,
      features: effectiveTier === 'pro' ? PRO_FEATURES : FREE_FEATURES,
    },
    subscription: activeSub
      ? {
          id: activeSub.id,
          status: activeSub.status,
          billing_cycle: activeSub.billing_cycle,
          current_period_start: activeSub.current_period_start || null,
          current_period_end: activeSub.current_period_end || null,
          cancel_at_period_end: Boolean(
            activeSub.cancel_at_period_end ||
              String(activeSub.scheduled_change?.action || '').toLowerCase() === 'cancel'
          ),
          scheduled_change: activeSub.scheduled_change || null,
          scheduled_effective_at:
            activeSub.scheduled_change?.effective_at ||
            (activeSub.cancel_at_period_end ? activeSub.current_period_end : null) ||
            null,
          paused_at: activeSub.paused_at || null,
          canceled_at: activeSub.canceled_at || null,
        }
      : null,
    management: {
      available: Boolean(subForMgmt),
      portal_available: hasCustomerOrSub,
      uses_portal_session_api: true,
      subscription_id: subForMgmt?.id || null,
      subscription_status: mgmtSubStatus,
      scheduled_cancellation: mgmtScheduledCancel,
      scheduled_effective_at: mgmtScheduledEffectiveAt,
      can_update_payment_method: Boolean(subForMgmt && MANAGEABLE_SUB_STATUSES.has(mgmtSubStatus)),
      can_cancel_at_period_end: Boolean(
        subForMgmt && ['active', 'trialing', 'past_due'].includes(mgmtSubStatus) && !mgmtScheduledCancel
      ),
      can_cancel_immediately: Boolean(subForMgmt && MANAGEABLE_SUB_STATUSES.has(mgmtSubStatus)),
      manageable_subscriptions: manageableSubs.map((s) => {
        const sc = String(s.scheduled_change?.action || '').toLowerCase() === 'cancel' || Boolean(s.cancel_at_period_end);
        return {
          id: s.id,
          status: String(s.status || '').toLowerCase(),
          billing_cycle: s.billing_cycle || null,
          current_period_end: s.current_period_end || null,
          scheduled_cancellation: sc,
          scheduled_effective_at: s.scheduled_change?.effective_at || (sc ? s.current_period_end : null) || null,
        };
      }),
      // Ephemeral Customer Portal links are never persisted in DB or returned by GET /api/account
      update_payment_method_url: null,
      cancel_url: null,
    },
    latest_purchase: latestPurchase
      ? {
          id: latestPurchase.id,
          status: latestPurchase.status,
          amount_cents: latestPurchase.amount_cents,
          currency: latestPurchase.currency,
          is_lifetime: Boolean(latestPurchase.is_lifetime),
          invoice_number: latestPurchase.invoice_number || null,
          receipt_url: sanitizeHttpsUrl(latestPurchase.receipt_url),
          transaction_at: resolvePurchaseTimestamp(latestPurchase),
          occurred_at:
            parseValidTimestampMs(latestPurchase.last_event_occurred_at) !== null
              ? (latestPurchase.last_event_occurred_at instanceof Date
                  ? latestPurchase.last_event_occurred_at.toISOString()
                  : latestPurchase.last_event_occurred_at.trim())
              : null,
          created_at: latestPurchase.created_at || null,
        }
      : null,
    quota,
    sync_state: syncState,
  };
}

module.exports = {
  buildAccountSummary,
  parseValidTimestampMs,
  resolvePurchaseTimestamp,
  sanitizeHttpsUrl,
  fetchUserPurchases,
  PLAN_LABELS,
  BADGE_LABELS,
  MANAGEABLE_SUB_STATUSES,
};
