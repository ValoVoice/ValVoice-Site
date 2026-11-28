/**
 * ValVoice Backend — Authoritative Account & Membership Summary Builder
 *
 * Computes membership tier, billing interval, renewal / access-end dates,
 * lifecycle states (active, canceled_at_period_end, past_due, expired, canceled,
 * paused, refunded, disputed, sync_pending, free), management availability,
 * and server-backed quota metadata strictly from verified database records.
 */

'use strict';

const { PRO_FEATURES, FREE_FEATURES } = require('./token');

const PLAN_LABELS = {
  free: 'Free Plan',
  pro_monthly: 'Pro Monthly',
  pro_annual: 'Pro Annual',
  lifetime: 'Lifetime Member',
};

const BADGE_LABELS = {
  free: 'FREE',
  pro_monthly: 'PRO',
  pro_annual: 'PRO',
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
  now = new Date(),
}) {
  const effectiveTier = (effective?.tier || 'free').toLowerCase();
  const isLifetime = Boolean(effective?.is_lifetime);
  const validUntil = effective?.valid_until || null;

  const sortedSubs = [...(subscriptions || [])].sort(
    (a, b) => new Date(b.updated_at || b.created_at || 0) - new Date(a.updated_at || a.created_at || 0)
  );
  const sortedPurchases = [...(purchases || [])].sort(
    (a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0)
  );
  const sortedEnts = [...(entitlements || [])].sort(
    (a, b) => new Date(b.updated_at || b.created_at || 0) - new Date(a.updated_at || a.created_at || 0)
  );

  const activeSub =
    sortedSubs.find(s => s.id === effective?.source_id) ||
    sortedSubs.find(s => ['active', 'past_due'].includes((s.status || '').toLowerCase())) ||
    sortedSubs[0] ||
    null;

  const latestPurchase = sortedPurchases[0] || null;
  const latestEnt = sortedEnts[0] || null;

  // Determine plan key, lifecycle status, dates, and management links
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
    } else if (cancelAtPeriodEnd) {
      status = 'canceled_at_period_end';
      accessEndDate = periodEnd;
    } else {
      status = 'active';
      renewalDate = periodEnd;
    }
  } else {
    // Free tier — inspect historical/pending records to explain state honestly
    const latestCompletedPurchase = sortedPurchases.find(p => p.status === 'completed') || null;
    const latestPaidPendingPurchase = sortedPurchases.find(p => p.status === 'paid') || null;
    const hasRelatedEntitlement = latestCompletedPurchase
      ? sortedEnts.some(
          e =>
            e.source_id === latestCompletedPurchase.id ||
            (latestCompletedPurchase.subscription_id && e.source_id === latestCompletedPurchase.subscription_id)
        )
      : false;

    const latestSubStatus = (activeSub?.status || '').toLowerCase();
    const latestSubEnd = activeSub?.current_period_end ? new Date(activeSub.current_period_end) : null;
    const latestEntEnd = latestEnt?.valid_until ? new Date(latestEnt.valid_until) : null;

    if (latestPurchase && (latestPurchase.status === 'refunded' || latestPurchase.status === 'disputed')) {
      status = latestPurchase.status;
      syncState = 'attention_required';
    } else if (latestPaidPendingPurchase || (latestCompletedPurchase && !hasRelatedEntitlement && (!activeSub || latestSubStatus === 'trialing'))) {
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
      endedAt = activeSub?.current_period_end || latestEnt?.valid_until || activeSub?.canceled_at || null;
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

  // Only expose management links if authoritative Paddle management_urls exist on a non-lifetime sub
  const rawMgmt = activeSub?.management_urls || null;
  const updateUrl = typeof rawMgmt?.update_payment_method === 'string' && rawMgmt.update_payment_method.startsWith('https://')
    ? rawMgmt.update_payment_method
    : null;
  const cancelUrl = typeof rawMgmt?.cancel === 'string' && rawMgmt.cancel.startsWith('https://')
    ? rawMgmt.cancel
    : null;
  const canManageSubscription = Boolean(
    effectiveTier === 'pro' && !isLifetime && activeSub && (updateUrl || cancelUrl)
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
          cancel_at_period_end: Boolean(activeSub.cancel_at_period_end),
          canceled_at: activeSub.canceled_at || null,
        }
      : null,
    management: {
      available: canManageSubscription,
      update_payment_method_url: canManageSubscription ? updateUrl : null,
      cancel_url: canManageSubscription ? cancelUrl : null,
    },
    latest_purchase: latestPurchase
      ? {
          id: latestPurchase.id,
          status: latestPurchase.status,
          amount_cents: latestPurchase.amount_cents,
          currency: latestPurchase.currency,
          is_lifetime: Boolean(latestPurchase.is_lifetime),
          invoice_number: latestPurchase.invoice_number || null,
          receipt_url: latestPurchase.receipt_url || null,
          created_at: latestPurchase.created_at || null,
        }
      : null,
    quota,
    sync_state: syncState,
  };
}

module.exports = {
  buildAccountSummary,
  PLAN_LABELS,
  BADGE_LABELS,
};
