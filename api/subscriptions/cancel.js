/**
 * POST /api/subscriptions/cancel
 *
 * Cancels an authenticated user's owned Paddle subscription via Paddle Billing API v1:
 *   POST /subscriptions/{subscription_id}/cancel (requires `subscription.write`)
 *
 * Supports two explicit modes:
 *   - effective_from: "next_billing_period" -> schedules cancellation at period end
 *   - effective_from: "immediately"         -> cancels immediately & revokes entitlement
 *
 * Security & Integrity Guarantees:
 *   - Authenticated Supabase session required.
 *   - Strict server-side ownership verification (billing_customers + subscriptions).
 *   - Never trusts client-provided customer_id.
 *   - Verifies live Paddle subscription status before mutating.
 *   - Enforces per-subscription concurrency lock.
 *   - Handles Paddle timeouts safely by reading GET /subscriptions/{id} instead of blind retries.
 *   - Synchronizes authoritative Paddle response via Phase 2 apply_subscription_state RPC.
 *   - Never reports success before Paddle confirms it or if DB sync fails.
 */

'use strict';

const { validateEnv } = require('../../lib/env');
const defaultDb = require('../../lib/supabase');
const defaultPaddle = require('../../lib/paddle');
const {
  ENTITLEMENT_GRANTING_STATUSES,
  validatePaddleItems,
  applySubscriptionStateRpc,
} = require('../../lib/entitlements');
const { buildAccountSummary, fetchUserPurchases } = require('../../lib/account');
const {
  SUB_ID_REGEX,
  CTM_ID_REGEX,
  MANAGEABLE_SUB_STATUSES,
  resolveVerifiedBillingContext,
  mapPaddleApiError,
} = require('../../lib/billing-management');
const { json, handleMethodAndCors, extractBearerToken, readRawBody, withErrorHandling } = require('../../lib/http');

validateEnv();

const VALID_EFFECTIVE_FROM = new Set(['next_billing_period', 'immediately']);
const _inFlightCancellations = new Set();

async function syncConfirmedSubscriptionState(liveSub, userId, db, paddle) {
  const validation = await validatePaddleItems(liveSub, { expectedKind: 'subscription', paddle });
  if (!validation.valid) {
    throw Object.assign(new Error(`Invalid subscription item on ${liveSub.id}: ${validation.reason}`), {
      status: 422,
      code: 'UNRECOGNIZED_PRICE',
    });
  }

  const effStatus = String(liveSub.status || '').trim().toLowerCase();
  return applySubscriptionStateRpc(liveSub, {
    forceStatus: effStatus,
    userId,
    priceId: validation.priceId,
    productId: validation.productId,
    billingCycle: validation.billingCycle,
    occurredAt: null, // Never overwrite last_event_occurred_at with wall-clock now()
    paddleUpdatedAt: liveSub.updated_at || null,
    grantEntitlement: ENTITLEMENT_GRANTING_STATUSES.has(effStatus),
    allowEqualTimestamp: true,
    allowReactivateRevoked: false,
    managementUrls: null, // Never store ephemeral portal tokens in DB
  }, db);
}

async function loadAuthoritativeAccountSummary(user, db, purchaseQueryOpts) {
  const [profiles, entitlementRows, billingCustomers, subscriptions, purchases, entitlements] = await Promise.all([
    db.query('profiles', 'GET', `id=eq.${encodeURIComponent(user.id)}&select=id,display_id,email,is_confirmed`),
    db.rpc('get_effective_entitlement', { p_user_id: user.id }),
    db.query('billing_customers', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&select=paddle_customer_id,user_id,orphaned_at`).catch(() => []),
    db.query('subscriptions', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&order=updated_at.desc&limit=10`),
    fetchUserPurchases(db, user.id, purchaseQueryOpts),
    db.query('entitlements', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=10`),
  ]);

  const effective = Array.isArray(entitlementRows) ? entitlementRows[0] : entitlementRows;
  return buildAccountSummary({
    user,
    profile: profiles?.[0] || null,
    effective,
    billingCustomers,
    subscriptions,
    purchases,
    entitlements,
  });
}

async function respondIdempotentCancel(res, liveSub, { user, targetSubId, effectiveFrom, mode, db, paddle, purchaseQueryOpts }) {
  const isAlreadyCanceled = mode === 'canceled';
  try {
    await syncConfirmedSubscriptionState(liveSub, user.id, db, paddle);
  } catch {
    return json(res, 502, {
      error: isAlreadyCanceled
        ? 'Subscription is canceled on Paddle, but local account synchronization failed. Please click Sync Status.'
        : 'Subscription cancellation is already scheduled on Paddle, but local database synchronization failed.',
      code: 'DB_SYNC_FAILED_AFTER_PADDLE_CANCEL',
      paddle_canceled: true,
    });
  }
  const account = await loadAuthoritativeAccountSummary(user, db, purchaseQueryOpts);
  if (isAlreadyCanceled) {
    return json(res, 200, {
      canceled: true,
      idempotent: true,
      already_canceled: true,
      effective_from: effectiveFrom,
      subscription_id: targetSubId,
      status: 'canceled',
      account,
    });
  }
  return json(res, 200, {
    canceled: true,
    idempotent: true,
    already_scheduled: true,
    effective_from: 'next_billing_period',
    subscription_id: targetSubId,
    status: String(liveSub?.status || '').toLowerCase(),
    scheduled_change: liveSub.scheduled_change,
    account,
  });
}

async function cancelUserSubscription(req, res, deps = {}) {
  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;

  if (handleMethodAndCors(req, res, ['POST'])) return;

  // 1. Authenticate caller via Supabase JWT
  const accessToken = extractBearerToken(req);
  if (!accessToken) {
    return json(res, 401, { error: 'Authorization header required' });
  }

  const user = await db.verifyUserToken(accessToken);

  // 2. Parse & validate request body strictly
  const rawBody = await readRawBody(req, 4096);
  let body;
  try {
    body = JSON.parse(rawBody || '{}');
  } catch {
    return json(res, 400, { error: 'Request body must be valid JSON' });
  }

  const effectiveFrom = body?.effective_from ? String(body.effective_from).trim() : null;
  if (!effectiveFrom || !VALID_EFFECTIVE_FROM.has(effectiveFrom)) {
    return json(res, 400, {
      error: 'effective_from must be "next_billing_period" or "immediately"',
      code: 'INVALID_EFFECTIVE_FROM',
    });
  }

  const requestedSubId = body?.subscription_id !== undefined && body?.subscription_id !== null && String(body.subscription_id).trim() !== ''
    ? String(body.subscription_id).trim()
    : null;
  if (requestedSubId && !SUB_ID_REGEX.test(requestedSubId)) {
    return json(res, 400, { error: 'Invalid subscription_id format. Expected sub_...' });
  }

  const clientCustomerId = body?.customer_id !== undefined && body?.customer_id !== null && String(body.customer_id).trim() !== ''
    ? String(body.customer_id).trim()
    : null;
  if (clientCustomerId && !CTM_ID_REGEX.test(clientCustomerId)) {
    return json(res, 400, { error: 'Invalid customer_id format' });
  }

  // 3. Server-side ownership verification (never trust client customer_id or subscription_id)
  const ctx = await resolveVerifiedBillingContext(user.id, db);
  if (ctx.customerConflict) {
    return json(res, 403, {
      error: 'Billing customer ownership conflict detected. Please contact support.',
      code: 'CUSTOMER_OWNERSHIP_CONFLICT',
    });
  }
  if (clientCustomerId && ctx.customerId && clientCustomerId !== ctx.customerId) {
    return json(res, 403, {
      error: 'Customer ownership mismatch.',
      code: 'OWNERSHIP_MISMATCH',
    });
  }

  let localSub = null;
  if (requestedSubId) {
    localSub = ctx.subscriptions.find((s) => s.id === requestedSubId) || null;
    if (!localSub) {
      const anySub = await db.query(
        'subscriptions',
        'GET',
        `id=eq.${encodeURIComponent(requestedSubId)}&select=id,user_id&limit=1`
      ).catch(() => []);
      if (anySub?.length > 0) {
        return json(res, 403, {
          error: 'You do not have permission to cancel that subscription.',
          code: 'SUBSCRIPTION_OWNERSHIP_DENIED',
        });
      }
      return json(res, 404, {
        error: 'Subscription not found on your account.',
        code: 'SUBSCRIPTION_NOT_FOUND',
      });
    }
  } else {
    const manageable = ctx.subscriptions.filter((s) => MANAGEABLE_SUB_STATUSES.has(String(s.status || '').toLowerCase()));
    if (manageable.length > 1) {
      return json(res, 400, {
        error: 'Multiple active subscriptions exist; specify subscription_id.',
        code: 'SUBSCRIPTION_ID_REQUIRED',
      });
    }
    localSub = manageable[0] || ctx.subscriptions[0] || null;
    if (!localSub) {
      return json(res, 404, {
        error: 'No subscription was found on your account.',
        code: 'SUBSCRIPTION_NOT_FOUND',
      });
    }
  }

  const targetSubId = localSub.id;

  // 4. Prevent concurrent cancellation mutations on the same subscription
  if (_inFlightCancellations.has(targetSubId)) {
    return json(res, 409, {
      error: 'A cancellation request is already in progress for this subscription. Please wait a moment.',
      code: 'CANCELLATION_IN_PROGRESS',
    });
  }

  _inFlightCancellations.add(targetSubId);
  try {
    // 5. Inspect live authoritative Paddle subscription state BEFORE mutating
    let liveSub;
    try {
      liveSub = await paddle.getSubscription(targetSubId);
    } catch (err) {
      const mapped = mapPaddleApiError(err, {
        operation: 'subscription lookup',
        requiredPermission: 'Subscription Read (subscription.read)',
      });
      if (mapped.retryAfter) res.setHeader('Retry-After', String(mapped.retryAfter));
      return json(res, mapped.status, {
        error: mapped.error,
        code: mapped.code,
        ...(mapped.requiredPermission ? { required_permission: mapped.requiredPermission } : {}),
      });
    }

    if (ctx.customerId && liveSub?.customer_id && liveSub.customer_id !== ctx.customerId) {
      return json(res, 403, {
        error: 'Paddle subscription customer mismatch.',
        code: 'OWNERSHIP_MISMATCH',
      });
    }

    const liveStatus = String(liveSub?.status || '').toLowerCase();
    const scheduledAction = String(liveSub?.scheduled_change?.action || '').toLowerCase();

    // 5a. Already canceled -> idempotently synchronize DB and return 200
    if (liveStatus === 'canceled') {
      return respondIdempotentCancel(res, liveSub, {
        user,
        targetSubId,
        effectiveFrom,
        mode: 'canceled',
        db,
        paddle,
        purchaseQueryOpts: deps.purchaseQueryOpts,
      });
    }

    // 5b. Paused subscription -> Paddle requires immediate cancellation (cannot schedule next_billing_period)
    if (liveStatus === 'paused' && effectiveFrom === 'next_billing_period') {
      return json(res, 409, {
        error: 'Paused subscriptions have no active billing period and can only be canceled immediately.',
        code: 'PAUSED_REQUIRES_IMMEDIATE_CANCEL',
      });
    }

    // 5c. Already scheduled for cancellation at period end -> idempotent when requesting next_billing_period
    if (scheduledAction === 'cancel' && effectiveFrom === 'next_billing_period') {
      return respondIdempotentCancel(res, liveSub, {
        user,
        targetSubId,
        effectiveFrom,
        mode: 'scheduled',
        db,
        paddle,
        purchaseQueryOpts: deps.purchaseQueryOpts,
      });
    }

    // 6. Execute authoritative Paddle cancellation (never claim success until Paddle confirms)
    let updatedSub = null;
    let recoveredAfterTimeout = false;

    try {
      updatedSub = await paddle.cancelSubscription(targetSubId, effectiveFrom);
    } catch (cancelErr) {
      const isPendingChangeLock = cancelErr?.paddleCode === 'subscription_locked_pending_changes';
      const isAlreadyCanceledCode =
        cancelErr?.paddleCode === 'subscription_canceled_already' ||
        cancelErr?.paddleCode === 'subscription_already_canceled';
      const isGenericConflict =
        !isPendingChangeLock &&
        !isAlreadyCanceledCode &&
        (cancelErr?.status === 400 || cancelErr?.status === 409);

      // Reconcile recognized pending-change locks, already-canceled codes, or concurrent 400/409 conflicts
      // by fetching the latest Paddle subscription once (never blindly clearing unrelated scheduled changes).
      if (isPendingChangeLock || isAlreadyCanceledCode || isGenericConflict) {
        let latestSub = null;
        try {
          latestSub = await paddle.getSubscription(targetSubId);
        } catch {
          latestSub = null;
        }

        if (latestSub) {
          const latestStatus = String(latestSub.status || '').toLowerCase();
          const latestSchedAction = String(latestSub.scheduled_change?.action || '').toLowerCase();

          if (latestStatus === 'canceled') {
            return respondIdempotentCancel(res, latestSub, {
              user,
              targetSubId,
              effectiveFrom,
              mode: 'canceled',
              db,
              paddle,
              purchaseQueryOpts: deps.purchaseQueryOpts,
            });
          }

          if (effectiveFrom === 'next_billing_period' && latestSchedAction === 'cancel') {
            return respondIdempotentCancel(res, latestSub, {
              user,
              targetSubId,
              effectiveFrom,
              mode: 'scheduled',
              db,
              paddle,
              purchaseQueryOpts: deps.purchaseQueryOpts,
            });
          }

          // Only clear a pending cancellation scheduled_change on an explicit subscription_locked_pending_changes
          // when escalating to immediate cancellation; never clear unrelated pause/resume scheduled changes.
          if (
            isPendingChangeLock &&
            effectiveFrom === 'immediately' &&
            latestSchedAction === 'cancel' &&
            typeof paddle.updateSubscription === 'function'
          ) {
            try {
              await paddle.updateSubscription(targetSubId, { scheduled_change: null });
              updatedSub = await paddle.cancelSubscription(targetSubId, 'immediately');
            } catch (escalationErr) {
              cancelErr = escalationErr;
            }
          }
        }
      }

      if (!updatedSub) {
        // Timeout or uncertain network error AFTER sending mutation: NEVER retry blindly — inspect live state first
        if (cancelErr?.isTimeout || cancelErr?.isNetworkError) {
          try {
            const postCheck = await paddle.getSubscription(targetSubId);
            const postStatus = String(postCheck?.status || '').toLowerCase();
            const postSchedAction = String(postCheck?.scheduled_change?.action || '').toLowerCase();
            const confirmedInPaddle =
              (effectiveFrom === 'immediately' && postStatus === 'canceled') ||
              (effectiveFrom === 'next_billing_period' && (postSchedAction === 'cancel' || postStatus === 'canceled'));

            if (confirmedInPaddle) {
              updatedSub = postCheck;
              recoveredAfterTimeout = true;
            }
          } catch {
            // Fall through to mapped timeout/network error cleanly without mutating DB
          }
        }

        if (!updatedSub) {
          const mapped = mapPaddleApiError(cancelErr, {
            operation: 'subscription cancellation',
            requiredPermission: 'Subscription Write (subscription.write)',
          });
          if (mapped.retryAfter) res.setHeader('Retry-After', String(mapped.retryAfter));
          return json(res, mapped.status, {
            error: mapped.error,
            code: mapped.code,
            ...(mapped.requiredPermission ? { required_permission: mapped.requiredPermission } : {}),
          });
        }
      }
    }

    // 7. Synchronize confirmed Paddle state atomically via Phase 2 RPC
    try {
      await syncConfirmedSubscriptionState(updatedSub, user.id, db, paddle);
    } catch (syncErr) {
      console.error(`[Cancel] DB sync failed after Paddle confirmed cancellation for ${targetSubId}:`, syncErr.message);
      return json(res, 502, {
        error: 'Paddle confirmed the cancellation, but saving the updated membership state failed. Please click Sync Status to refresh.',
        code: 'DB_SYNC_FAILED_AFTER_PADDLE_CANCEL',
        paddle_canceled: true,
        subscription_id: targetSubId,
        paddle_status: updatedSub.status,
        scheduled_change: updatedSub.scheduled_change || null,
      });
    }

    const account = await loadAuthoritativeAccountSummary(user, db, deps.purchaseQueryOpts);
    const updatedStatus = String(updatedSub.status || '').toLowerCase();

    console.log(
      `[Cancel] Subscription ${targetSubId} user=${user.id} mode=${effectiveFrom} status=${updatedStatus} recovered=${recoveredAfterTimeout}`
    );

    return json(res, 200, {
      canceled: true,
      idempotent: false,
      recovered_after_timeout: recoveredAfterTimeout,
      effective_from: effectiveFrom,
      subscription_id: targetSubId,
      status: updatedStatus,
      scheduled_change: updatedSub.scheduled_change || null,
      canceled_at: updatedSub.canceled_at || null,
      account,
    });
  } finally {
    _inFlightCancellations.delete(targetSubId);
  }
}

module.exports = withErrorHandling((req, res) => cancelUserSubscription(req, res));
module.exports.cancelUserSubscription = cancelUserSubscription;
