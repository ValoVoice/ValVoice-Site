/**
 * ValVoice Backend — Customer Portal & Subscription Ownership Helpers
 *
 * Shared security and ownership primitives for Phase 3 endpoints:
 *   - POST /api/billing/portal-session
 *   - POST /api/subscriptions/cancel
 *
 * Security Guarantees:
 *   - Never trusts client-supplied customer_id values.
 *   - Verifies both user_id ownership and billing_customers customer binding.
 *   - Never caches or logs temporary Paddle Customer Portal session URLs.
 *   - Maps Paddle API errors (401/403 permissions, 404, 429, timeout/network) cleanly.
 */

'use strict';

const defaultDb = require('./supabase');

const SUB_ID_REGEX = /^sub_[a-zA-Z0-9]+$/;
const CTM_ID_REGEX = /^ctm_[a-zA-Z0-9]+$/;
const MANAGEABLE_SUB_STATUSES = new Set(['active', 'trialing', 'past_due', 'paused']);

/**
 * Validates that a URL is a safe HTTPS Paddle portal URL.
 * @param {unknown} value
 * @returns {string|null}
 */
function sanitizePortalUrl(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('https://')) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? trimmed : null;
  } catch {
    return null;
  }
}

/**
 * Resolves the authoritative Paddle customer_id and verified owned subscriptions
 * for an authenticated Supabase user, strictly enforcing billing_customers ownership.
 *
 * @param {string} userId
 * @param {object} [db]
 * @returns {Promise<{
 *   customerId: string|null,
 *   customerConflict: boolean,
 *   subscriptions: object[],
 *   rejectedSubscriptions: object[]
 * }>}
 */
async function resolveVerifiedBillingContext(userId, db = defaultDb) {
  const [mappedCustomers, userSubs] = await Promise.all([
    db.query(
      'billing_customers',
      'GET',
      `user_id=eq.${encodeURIComponent(userId)}&select=paddle_customer_id,user_id,email,orphaned_at&limit=5`
    ).catch(() => []),
    db.query(
      'subscriptions',
      'GET',
      `user_id=eq.${encodeURIComponent(userId)}&order=updated_at.desc&select=id,user_id,customer_id,status,billing_cycle,price_id,product_id,current_period_start,current_period_end,cancel_at_period_end,canceled_at,paused_at,scheduled_change,updated_at&limit=25`
    ),
  ]);

  const activeMapping = (mappedCustomers || []).find((c) => c?.paddle_customer_id && !c.orphaned_at)
    || mappedCustomers?.[0]
    || null;

  let customerId = activeMapping?.paddle_customer_id || null;
  let customerConflict = false;

  // Fallback ONLY for legacy accounts lacking a billing_customers row: check if their subscription's
  // customer_id is free of conflicting ownership in billing_customers.
  if (!customerId && Array.isArray(userSubs) && userSubs.length > 0) {
    const candidateCustId = userSubs.find((s) => s?.customer_id && s.user_id === userId)?.customer_id || null;
    if (candidateCustId) {
      const custRows = await db.query(
        'billing_customers',
        'GET',
        `paddle_customer_id=eq.${encodeURIComponent(candidateCustId)}&select=paddle_customer_id,user_id,deleted_user_id&limit=1`
      ).catch(() => []);
      const existingOwner = custRows?.[0] || null;
      if (existingOwner?.user_id && existingOwner.user_id !== userId) {
        customerConflict = true;
      } else if (existingOwner?.deleted_user_id && existingOwner.deleted_user_id !== userId) {
        customerConflict = true;
      } else {
        customerId = candidateCustId;
      }
    }
  }

  const verifiedSubscriptions = [];
  const rejectedSubscriptions = [];

  for (const sub of userSubs || []) {
    if (!sub?.id) continue;
    if (sub.user_id && sub.user_id !== userId) {
      rejectedSubscriptions.push(sub);
      continue;
    }
    if (customerId && sub.customer_id && sub.customer_id !== customerId) {
      rejectedSubscriptions.push(sub);
      continue;
    }
    verifiedSubscriptions.push(sub);
  }

  return {
    customerId,
    customerConflict,
    subscriptions: verifiedSubscriptions,
    rejectedSubscriptions,
  };
}

/**
 * Matches returned Paddle Customer Portal subscription entries strictly by subscription ID.
 * Never assumes urls.subscriptions[0] belongs to the intended subscription.
 *
 * @param {object} portalSession
 * @param {string|null} targetSubscriptionId
 * @returns {{
 *   overview_url: string|null,
 *   subscription: {
 *     id: string,
 *     view_url: string|null,
 *     cancel_url: string|null,
 *     update_payment_method_url: string|null
 *   }|null
 * }}
 */
function extractMatchedPortalUrls(portalSession, targetSubscriptionId) {
  const overviewUrl = sanitizePortalUrl(portalSession?.urls?.general?.overview);
  const entries = Array.isArray(portalSession?.urls?.subscriptions) ? portalSession.urls.subscriptions : [];

  let matched = null;
  if (targetSubscriptionId) {
    const entry = entries.find((item) => item?.id === targetSubscriptionId) || null;
    if (entry) {
      matched = {
        id: entry.id,
        view_url: sanitizePortalUrl(entry.view_subscription),
        cancel_url: sanitizePortalUrl(entry.cancel_subscription),
        update_payment_method_url: sanitizePortalUrl(entry.update_subscription_payment_method),
      };
    }
  }

  return {
    overview_url: overviewUrl,
    subscription: matched,
  };
}

/**
 * Translates Paddle API failures cleanly for HTTP responses without leaking API secrets.
 *
 * @param {Error} err
 * @param {{ requiredPermission?: string, operation?: string }} [opts]
 * @returns {{ status: number, code: string, error: string, retryAfter?: number, requiredPermission?: string }}
 */
function mapPaddleApiError(err, opts = {}) {
  const op = opts.operation || 'billing operation';
  const perm = opts.requiredPermission || 'required Paddle API permission';

  if (err?.isTimeout || err?.code === 'PADDLE_TIMEOUT') {
    return {
      status: 504,
      code: 'PADDLE_TIMEOUT',
      error: `The payment provider timed out while performing ${op}. Please refresh status and try again.`,
    };
  }

  if (err?.isNetworkError || err?.code === 'PADDLE_NETWORK_ERROR') {
    return {
      status: 502,
      code: 'PADDLE_NETWORK_ERROR',
      error: `Unable to reach the payment provider for ${op}. Please try again shortly.`,
    };
  }

  if (err?.status === 401 || err?.status === 403) {
    return {
      status: 502,
      code: 'PADDLE_PERMISSION_DENIED',
      error: `Billing action unavailable because the server payment API key lacks the ${perm} permission.`,
      requiredPermission: perm,
    };
  }

  if (err?.status === 404) {
    return {
      status: 404,
      code: 'PADDLE_RESOURCE_NOT_FOUND',
      error: 'Matching billing record was not found at Paddle. Please click Sync Status to refresh your account.',
    };
  }

  if (err?.status === 429) {
    return {
      status: 429,
      code: 'PADDLE_RATE_LIMITED',
      error: 'Too many billing provider requests right now. Please wait a moment and try again.',
      retryAfter: err.retryAfter || 10,
    };
  }

  if (err?.paddleCode === 'subscription_locked_pending_changes') {
    return {
      status: 409,
      code: 'SUBSCRIPTION_LOCKED_PENDING_CHANGES',
      error: 'This subscription already has a pending scheduled change on Paddle. Please review or refresh subscription status.',
    };
  }

  return {
    status: 502,
    code: 'PADDLE_UPSTREAM_ERROR',
    error: `Unable to complete ${op} right now. Please try again in a moment.`,
  };
}

module.exports = {
  SUB_ID_REGEX,
  CTM_ID_REGEX,
  MANAGEABLE_SUB_STATUSES,
  sanitizePortalUrl,
  resolveVerifiedBillingContext,
  extractMatchedPortalUrls,
  mapPaddleApiError,
};
