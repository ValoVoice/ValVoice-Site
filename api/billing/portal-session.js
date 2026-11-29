/**
 * POST /api/billing/portal-session
 *
 * Creates an on-demand, ephemeral authenticated Paddle Customer Portal session
 * for an authenticated ValVoice user.
 *
 * Official Paddle Endpoint:
 *   POST /customers/{customer_id}/portal-sessions (requires `customer_portal_session.write`)
 *
 * Security Invariants:
 *   - Requires server-verified Supabase JWT.
 *   - Resolves Paddle customer_id & subscription ownership strictly from DB.
 *   - Never trusts client-provided customer_id or cross-account subscription_id.
 *   - Generates a fresh portal session on every request.
 *   - Matches returned deep links strictly by subscription ID (never assumes [0]).
 *   - Never stores portal URLs in Supabase, never caches them, never logs full URLs.
 */

'use strict';

const { validateEnv } = require('../../lib/env');
const defaultDb = require('../../lib/supabase');
const defaultPaddle = require('../../lib/paddle');
const {
  SUB_ID_REGEX,
  CTM_ID_REGEX,
  MANAGEABLE_SUB_STATUSES,
  resolveVerifiedBillingContext,
  extractMatchedPortalUrls,
  mapPaddleApiError,
} = require('../../lib/billing-management');
const { json, handleMethodAndCors, extractBearerToken, readRawBody, withErrorHandling } = require('../../lib/http');

validateEnv();

const VALID_ACTIONS = new Set(['overview', 'view', 'update_payment_method', 'cancel']);

async function createPortalSession(req, res, deps = {}) {
  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;

  if (handleMethodAndCors(req, res, ['POST'])) return;

  // 1. Authenticate caller via verified Supabase session JWT
  const accessToken = extractBearerToken(req);
  if (!accessToken) {
    return json(res, 401, { error: 'Authorization header required' });
  }

  const user = await db.verifyUserToken(accessToken);

  // 2. Parse optional request body cleanly
  let body = {};
  const rawBody = await readRawBody(req, 4096);
  if (rawBody && rawBody.trim().length > 0) {
    try {
      body = JSON.parse(rawBody) || {};
    } catch {
      return json(res, 400, { error: 'Request body must be valid JSON' });
    }
  }

  const requestedSubId = body.subscription_id !== undefined && body.subscription_id !== null && String(body.subscription_id).trim() !== ''
    ? String(body.subscription_id).trim()
    : null;
  const requestedAction = body.action ? String(body.action).trim().toLowerCase() : 'overview';
  const clientCustomerId = body.customer_id !== undefined && body.customer_id !== null && String(body.customer_id).trim() !== ''
    ? String(body.customer_id).trim()
    : null;

  if (requestedSubId && !SUB_ID_REGEX.test(requestedSubId)) {
    return json(res, 400, { error: 'Invalid subscription_id format. Expected sub_...' });
  }
  if (!VALID_ACTIONS.has(requestedAction)) {
    return json(res, 400, { error: `Invalid portal action. Must be one of: ${[...VALID_ACTIONS].join(', ')}` });
  }
  if (clientCustomerId && !CTM_ID_REGEX.test(clientCustomerId)) {
    return json(res, 400, { error: 'Invalid customer_id format' });
  }

  // 3. Resolve verified DB billing customer + subscription ownership (never trust browser customer_id)
  const ctx = await resolveVerifiedBillingContext(user.id, db);

  if (ctx.customerConflict) {
    return json(res, 403, {
      error: 'Billing customer ownership conflict detected. Please contact support.',
      code: 'CUSTOMER_OWNERSHIP_CONFLICT',
    });
  }

  if (!ctx.customerId) {
    return json(res, 404, {
      error: 'No Paddle billing profile was found for this account.',
      code: 'MISSING_BILLING_CUSTOMER',
    });
  }

  // Explicitly reject tampered client customer_id that does not match DB mapping
  if (clientCustomerId && clientCustomerId !== ctx.customerId) {
    return json(res, 403, {
      error: 'Customer ownership mismatch.',
      code: 'OWNERSHIP_MISMATCH',
    });
  }

  // 4. Verify subscription ownership if subscription_id was specified or select user's verified subscriptions
  let targetSub = null;
  if (requestedSubId) {
    targetSub = ctx.subscriptions.find((s) => s.id === requestedSubId) || null;
    if (!targetSub) {
      // Distinguish cross-account subscription vs missing subscription cleanly without leaking owner data
      const foreignSub = await db.query(
        'subscriptions',
        'GET',
        `id=eq.${encodeURIComponent(requestedSubId)}&select=id,user_id&limit=1`
      ).catch(() => []);
      if (foreignSub?.length > 0) {
        return json(res, 403, {
          error: 'You do not have permission to manage that subscription.',
          code: 'SUBSCRIPTION_OWNERSHIP_DENIED',
        });
      }
      return json(res, 404, {
        error: 'Subscription not found on your account.',
        code: 'SUBSCRIPTION_NOT_FOUND',
      });
    }

    const subStatus = String(targetSub.status || '').toLowerCase();
    if ((requestedAction === 'cancel' || requestedAction === 'update_payment_method') && subStatus === 'canceled') {
      return json(res, 409, {
        error: 'This subscription is already canceled and no longer supports payment method or cancellation portal actions.',
        code: 'SUBSCRIPTION_ALREADY_CANCELED',
      });
    }
    if (requestedAction === 'cancel' && subStatus === 'paused') {
      return json(res, 409, {
        error: 'Paused subscriptions cannot be canceled through the portal scheduler. Use Cancel Immediately on your Account page.',
        code: 'PAUSED_REQUIRES_IMMEDIATE_CANCEL',
      });
    }
  } else {
    targetSub = ctx.subscriptions.find((s) => MANAGEABLE_SUB_STATUSES.has(String(s.status || '').toLowerCase()))
      || ctx.subscriptions[0]
      || null;
  }

  // Pass verified non-canceled subscription IDs so Paddle generates all deep links without errors on terminal rows
  const verifiedSubIdsForPortal = requestedSubId
    ? (String(targetSub.status || '').toLowerCase() === 'canceled' && requestedAction === 'overview'
      ? []
      : [requestedSubId])
    : ctx.subscriptions
        .filter((s) => MANAGEABLE_SUB_STATUSES.has(String(s.status || '').toLowerCase()))
        .map((s) => s.id);

  // 5. Generate a fresh ephemeral Paddle Customer Portal session on demand (NEVER cached or persisted)
  let portalSession;
  try {
    portalSession = await paddle.createCustomerPortalSession(ctx.customerId, verifiedSubIdsForPortal);
  } catch (err) {
    // If Paddle rejects portal deep-link on a terminal/invalid subscription_ids list when requesting overview,
    // retry once with overview-only if no mutation was attempted
    if (err.status === 400 && requestedAction === 'overview' && verifiedSubIdsForPortal.length > 0) {
      try {
        portalSession = await paddle.createCustomerPortalSession(ctx.customerId, []);
      } catch (retryErr) {
        const mapped = mapPaddleApiError(retryErr, {
          operation: 'customer portal creation',
          requiredPermission: 'Customer Portal Session Write (customer_portal_session.write)',
        });
        return json(res, mapped.status, {
          error: mapped.error,
          code: mapped.code,
          ...(mapped.requiredPermission ? { required_permission: mapped.requiredPermission } : {}),
        });
      }
    } else {
      const mapped = mapPaddleApiError(err, {
        operation: 'customer portal creation',
        requiredPermission: 'Customer Portal Session Write (customer_portal_session.write)',
      });
      if (mapped.retryAfter) res.setHeader('Retry-After', String(mapped.retryAfter));
      return json(res, mapped.status, {
        error: mapped.error,
        code: mapped.code,
        ...(mapped.requiredPermission ? { required_permission: mapped.requiredPermission } : {}),
      });
    }
  }

  // 6. Select portal deep links strictly by matched subscription ID (never blindly take urls.subscriptions[0])
  const matched = extractMatchedPortalUrls(portalSession, targetSub?.id || null);

  let selectedUrl = matched.overview_url;
  if (matched.subscription) {
    if (requestedAction === 'update_payment_method') {
      selectedUrl = matched.subscription.update_payment_method_url || matched.subscription.view_url || matched.overview_url;
    } else if (requestedAction === 'cancel') {
      selectedUrl = matched.subscription.cancel_url || matched.subscription.view_url || matched.overview_url;
    } else if (requestedAction === 'view') {
      selectedUrl = matched.subscription.view_url || matched.overview_url;
    }
  } else if (requestedSubId && requestedAction !== 'overview' && !matched.overview_url) {
    return json(res, 502, {
      error: 'Payment provider did not return a matching portal link for this subscription.',
      code: 'PORTAL_URL_MISSING',
    });
  }

  if (!selectedUrl) {
    return json(res, 502, {
      error: 'Payment provider did not return a valid HTTPS customer portal link.',
      code: 'PORTAL_URL_MISSING',
    });
  }

  // Log ONLY safe non-sensitive IDs (NEVER log full portal URLs or temporary tokens)
  console.log(
    `[Portal] Issued ephemeral session ${portalSession.id || 'cpl_unknown'} user=${user.id} action=${requestedAction} subs=${verifiedSubIdsForPortal.length}`
  );

  return json(res, 200, {
    portal_session_id: portalSession.id || null,
    ephemeral: true,
    generated_at: new Date().toISOString(),
    action: requestedAction,
    subscription_id: targetSub?.id || null,
    redirect_url: selectedUrl,
    overview_url: matched.overview_url,
    subscription: matched.subscription,
  });
}

module.exports = withErrorHandling((req, res) => createPortalSession(req, res));
module.exports.createPortalSession = createPortalSession;
