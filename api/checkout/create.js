/**
 * POST /api/checkout/create
 *
 * Creates a Paddle Sandbox checkout transaction for an authenticated user.
 *
 * Integrity Guarantees:
 *   - Requires server-verified Supabase JWT.
 *   - Rejects duplicate checkouts when user already holds an active subscription
 *     or Lifetime license (checked atomically in DB + against Paddle customer).
 *   - Uses Paddle-supported `customer_id` via stable `public.billing_customers`
 *     mapping (never invalid inline `customer: { email }` construction).
 *   - Protects concurrent checkout requests via `public.claim_checkout_session`
 *     (and in-process fallback lock if DB RPC is unavailable).
 */

'use strict';

const { validateEnv, getPaddleEnvironment, getSandboxCardOnlyEmails } = require('../../lib/env');
const defaultDb = require('../../lib/supabase');
const defaultPaddle = require('../../lib/paddle');
const { checkCustomerOwnership } = require('../../lib/entitlements');
const { json, handleMethodAndCors, extractBearerToken, readRawBody, withErrorHandling } = require('../../lib/http');

/**
 * Resolves server-controlled Paddle.js checkout settings for a verified user.
 * Restricted strictly to confirmed allowlisted emails in Paddle Sandbox so
 * normal customers and production checkouts are never altered.
 *
 * @param {object} user
 * @returns {object|null}
 */
function resolveSandboxCheckoutSettings(user) {
  if (getPaddleEnvironment() !== 'sandbox') {
    return null;
  }
  const email = typeof user?.email === 'string' ? user.email.trim().toLowerCase() : '';
  const isConfirmed = Boolean(user?.email_confirmed_at || user?.confirmed_at);
  if (!email || !isConfirmed) {
    return null;
  }
  const allowlist = getSandboxCardOnlyEmails();
  if (!allowlist.has(email)) {
    return null;
  }
  return { allowedPaymentMethods: ['card'] };
}

function attachCheckoutSettings(payload, user) {
  const checkoutSettings = resolveSandboxCheckoutSettings(user);
  if (!checkoutSettings) {
    return payload;
  }
  return {
    ...payload,
    checkout_settings: checkoutSettings,
  };
}

validateEnv();

/** Allowed plan tiers for checkout. */
const VALID_TIERS = new Set(['monthly', 'annual', 'lifetime']);
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIVE_SUB_STATUSES = new Set(['active', 'trialing', 'past_due']);

/** In-process concurrency guard (supplements DB checkout_sessions lock). */
const _inFlightUsers = new Set();

function isRpcMissingError(err) {
  const code = err?.body?.code || err?.code;
  return err?.status === 404 || code === 'PGRST202' || /Could not find the function/i.test(err?.message || '');
}

/**
 * Checks whether a previously completed transaction's entitlement has genuinely ended
 * (refunded/disputed purchase or fully canceled subscription — never scheduled period-end
 * cancellation, webhook lag, or interim paid state).
 */
async function hasPreviousTransactionEntitlementEnded(liveTxn, txnId, userId, db) {
  const [purchaseRows, effRows] = await Promise.all([
    db.query(
      'purchases',
      'GET',
      `id=eq.${encodeURIComponent(txnId)}&select=id,status,subscription_id,is_lifetime`
    ).catch(() => []),
    db.rpc('get_effective_entitlement', { p_user_id: userId }).catch(() => []),
  ]);

  const purchase = purchaseRows?.[0] || null;
  const effective = Array.isArray(effRows) ? effRows[0] : effRows;

  // If the user still holds an active entitlement tied to this txn or its subscription, block re-checkout
  const subId = liveTxn?.subscription_id || purchase?.subscription_id || null;
  if (
    effective?.tier === 'pro' &&
    (effective.source_id === txnId || (subId && effective.source_id === subId))
  ) {
    return false;
  }

  if (!purchase || purchase.status === 'paid') {
    return false;
  }

  if (purchase.status === 'refunded' || purchase.status === 'disputed') {
    if (subId) {
      const subRows = await db.query(
        'subscriptions',
        'GET',
        `id=eq.${encodeURIComponent(subId)}&select=id,status`
      ).catch(() => []);
      const subStatus = String(subRows?.[0]?.status || '').toLowerCase();
      if (ACTIVE_SUB_STATUSES.has(subStatus) || subStatus === 'paused') {
        return false;
      }
    }
    return true;
  }

  if (subId) {
    const subRows = await db.query(
      'subscriptions',
      'GET',
      `id=eq.${encodeURIComponent(subId)}&select=id,status,cancel_at_period_end,scheduled_change`
    ).catch(() => []);
    const sub = subRows?.[0] || null;
    if (!sub) return false;
    // Only a truly terminal 'canceled' subscription allows starting a fresh checkout.
    // Active subscriptions with cancel_at_period_end / scheduled_change remain active until period end.
    return String(sub.status || '').toLowerCase() === 'canceled';
  }

  return false;
}

/**
 * Persists a newly created Paddle checkout transaction onto its checkout_sessions row.
 * Never marks an already-created payable transaction as 'failed' if DB persistence fails.
 */
async function persistReadyCheckoutSession(db, sessionId, customerId, transactionId, checkoutUrl) {
  try {
    await db.rpc('complete_checkout_session', {
      p_session_id: sessionId,
      p_status: 'ready',
      p_paddle_customer_id: customerId,
      p_paddle_transaction_id: transactionId,
      p_checkout_url: checkoutUrl,
    });
    return true;
  } catch (rpcErr) {
    console.warn(`[Checkout] complete_checkout_session('ready') failed for session ${sessionId}, attempting fallback PATCH:`, rpcErr.message);
    try {
      await db.query(
        'checkout_sessions',
        'PATCH',
        `id=eq.${encodeURIComponent(sessionId)}`,
        {
          status: 'ready',
          ...(customerId ? { paddle_customer_id: customerId } : {}),
          paddle_transaction_id: transactionId,
          checkout_url: checkoutUrl,
        }
      );
      return true;
    } catch (patchErr) {
      console.warn(`[Checkout] Fallback PATCH checkout_sessions failed for session ${sessionId}; preserving transaction ${transactionId}:`, patchErr.message);
      return false;
    }
  }
}

async function resolveOrCreatePaddleCustomer(user, existingCustomerId, db, paddle) {
  // 1. Reuse existing mapped customer_id from billing_customers
  if (existingCustomerId) {
    return existingCustomerId;
  }

  const mappedRows = await db.query(
    'billing_customers',
    'GET',
    `user_id=eq.${encodeURIComponent(user.id)}&select=paddle_customer_id&limit=1`
  ).catch(() => []);
  if (mappedRows?.[0]?.paddle_customer_id) {
    return mappedRows[0].paddle_customer_id;
  }

  // 2. Check legacy subscriptions/purchases for an existing customer_id
  const [subRows, purchRows] = await Promise.all([
    db.query('subscriptions', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&customer_id=not.is.null&select=customer_id&limit=1`),
    db.query('purchases', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&customer_id=not.is.null&select=customer_id&limit=1`),
  ]);
  const legacyCustId = subRows?.[0]?.customer_id || purchRows?.[0]?.customer_id || null;
  if (legacyCustId) {
    const ownership = await checkCustomerOwnership(legacyCustId, user.id, db);
    if (!ownership.conflict) {
      await _bindBillingCustomer(legacyCustId, user, db);
      return legacyCustId;
    }
  }

  const email = user.email ? user.email.trim().toLowerCase() : null;
  const isConfirmed = Boolean(user.email_confirmed_at || user.confirmed_at);

  // 3. Look up existing Paddle customer by confirmed email
  if (email && isConfirmed && typeof paddle.listCustomersByEmail === 'function') {
    const existingCustomers = await paddle.listCustomersByEmail(email);
    for (const cust of existingCustomers || []) {
      if (!cust?.id) continue;
      const ownership = await checkCustomerOwnership(cust.id, user.id, db);
      if (ownership.conflict) {
        throw Object.assign(
          new Error('This billing account belongs to a different ValVoice user. Please contact support.'),
          { status: 409, code: 'CUSTOMER_OWNERSHIP_CONFLICT' }
        );
      }
      await _bindBillingCustomer(cust.id, user, db);
      return cust.id;
    }
  }

  // 4. Create a new Paddle customer record (if email is available)
  if (!email || typeof paddle.createCustomer !== 'function') {
    return null;
  }

  try {
    const created = await paddle.createCustomer({
      email,
      customData: { supabase_user_id: user.id },
    });
    await _bindBillingCustomer(created.id, user, db);
    return created.id;
  } catch (err) {
    // Handle race / Paddle duplicate-email conflict cleanly by looking up the customer
    const errorCode = err?.paddleError?.error?.code || '';
    if (err.status === 409 || errorCode === 'customer_already_exists') {
      const retryList = await paddle.listCustomersByEmail(email);
      const found = retryList?.[0];
      if (found?.id) {
        const ownership = await checkCustomerOwnership(found.id, user.id, db);
        if (ownership.conflict) {
          throw Object.assign(
            new Error('This billing account belongs to a different ValVoice user. Please contact support.'),
            { status: 409, code: 'CUSTOMER_OWNERSHIP_CONFLICT' }
          );
        }
        await _bindBillingCustomer(found.id, user, db);
        return found.id;
      }
    }
    throw err;
  }
}

async function _bindBillingCustomer(paddleCustomerId, user, db) {
  try {
    await db.query('billing_customers', 'POST', '', {
      paddle_customer_id: paddleCustomerId,
      user_id: user.id,
      email: user.email ? user.email.trim().toLowerCase() : null,
    });
  } catch (err) {
    // Handle concurrent insert race: check if our user already bound a customer
    if (err.status === 409) {
      const existing = await db.query(
        'billing_customers',
        'GET',
        `user_id=eq.${encodeURIComponent(user.id)}&select=paddle_customer_id&limit=1`
      ).catch(() => []);
      if (existing?.[0]?.paddle_customer_id) return existing[0].paddle_customer_id;
    }
    // Non-fatal if mock DB lacks billing_customers table
  }
  return paddleCustomerId;
}

async function checkActiveEntitlementFallback(userId, db) {
  const [effRows, subs, lifePurchases] = await Promise.all([
    db.rpc('get_effective_entitlement', { p_user_id: userId }),
    db.query('subscriptions', 'GET', `user_id=eq.${encodeURIComponent(userId)}&status=in.(active,trialing,past_due)&select=id,status&limit=1`),
    db.query('purchases', 'GET', `user_id=eq.${encodeURIComponent(userId)}&is_lifetime=eq.true&status=eq.completed&select=id&limit=1`),
  ]);
  const eff = Array.isArray(effRows) ? effRows[0] : effRows;
  if ((eff?.tier === 'pro' && eff?.is_lifetime) || (lifePurchases?.length > 0)) {
    return { blocked: true, reason: 'already_lifetime' };
  }
  if ((subs?.length > 0) || (eff?.tier === 'pro' && eff?.source_type === 'subscription')) {
    return { blocked: true, reason: 'active_subscription_exists' };
  }
  return { blocked: false };
}

async function createCheckout(req, res, deps = {}) {
  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;

  if (handleMethodAndCors(req, res, ['POST'])) return;

  // 1. Authenticate the caller
  const accessToken = extractBearerToken(req);
  if (!accessToken) {
    return json(res, 401, { error: 'Authorization header required' });
  }

  const user = await db.verifyUserToken(accessToken);

  // 2. Parse and validate the request body
  const rawBody = await readRawBody(req, 4096);
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return json(res, 400, { error: 'Request body must be valid JSON' });
  }

  const { tier, installation_id } = body || {};

  if (!tier || !VALID_TIERS.has(tier)) {
    return json(res, 400, {
      error: `Invalid plan tier. Must be one of: ${[...VALID_TIERS].join(', ')}`,
    });
  }

  const installationId = installation_id && UUID_REGEX.test(installation_id)
    ? installation_id
    : null;

  // 3. Validate that the requested price_id is configured (early failure before Paddle call)
  paddle.resolvePriceId(tier);

  // 4. Acquire per-user checkout lock & verify no active subscription / Lifetime license exists
  if (_inFlightUsers.has(user.id)) {
    return json(res, 409, {
      error: 'A checkout request is already in progress. Please wait a moment and try again.',
      code: 'CHECKOUT_IN_PROGRESS',
    });
  }

  _inFlightUsers.add(user.id);
  let sessionId = null;
  let mappedCustomerId = null;
  let useSessionRpc = true;
  let transactionCreated = false;

  try {
    let claim = null;
    try {
      const claimRows = await db.rpc('claim_checkout_session', {
        p_user_id: user.id,
        p_tier: tier,
        p_stale_after_seconds: 30,
        p_reuse_ttl_seconds: 900,
      });
      claim = Array.isArray(claimRows) ? claimRows[0] : claimRows;
    } catch (err) {
      if (!isRpcMissingError(err)) throw err;
      useSessionRpc = false;
    }

    if (!useSessionRpc) {
      const fallbackCheck = await checkActiveEntitlementFallback(user.id, db);
      if (fallbackCheck.blocked) {
        return json(res, 409, {
          error: fallbackCheck.reason === 'already_lifetime'
            ? 'You already hold an active Lifetime license.'
            : 'You already have an active subscription. Manage your subscription from your Account page.',
          code: fallbackCheck.reason === 'already_lifetime' ? 'ALREADY_LIFETIME' : 'ACTIVE_SUBSCRIPTION_EXISTS',
        });
      }
      claim = { claim_outcome: 'claimed', session_id: null, paddle_customer_id: null };
    }

    if (claim?.claim_outcome === 'blocked') {
      const isLife = claim.reason === 'already_lifetime';
      return json(res, 409, {
        error: isLife
          ? 'You already hold an active Lifetime license.'
          : 'You already have an active subscription. Manage your subscription from your Account page.',
        code: isLife ? 'ALREADY_LIFETIME' : 'ACTIVE_SUBSCRIPTION_EXISTS',
      });
    }

    if (claim?.claim_outcome === 'in_progress') {
      return json(res, 409, {
        error: 'A checkout request is already in progress. Please wait a moment and try again.',
        code: 'CHECKOUT_IN_PROGRESS',
      });
    }

    if (claim?.claim_outcome === 'reuse_ready' && claim.paddle_transaction_id && claim.checkout_url) {
      let reusable = true;
      let txnNotFound = false;
      let liveStatus = '';
      let sessionFinalized = false;

      if (typeof paddle.getTransaction === 'function') {
        let liveTxn = null;
        try {
          liveTxn = await paddle.getTransaction(claim.paddle_transaction_id, { includeAdjustments: false });
        } catch (txnErr) {
          if (txnErr?.status === 404) {
            reusable = false;
            txnNotFound = true;
          } else {
            // Transient non-404 lookup failure: fail safely with a retryable 503 response
            // and never create a duplicate transaction when existing transaction state is unknown.
            res.setHeader('Retry-After', '5');
            return json(res, 503, {
              error: 'Unable to verify your existing checkout session right now. Please try again in a moment.',
              code: 'CHECKOUT_VERIFICATION_UNAVAILABLE',
              retryable: true,
            });
          }
        }

        liveStatus = String(liveTxn?.status || '').toLowerCase();
        if (liveStatus === 'paid') {
          // Interim 'paid' state: keep checkout_sessions as 'ready' (do not mark completed yet)
          // so repeated checkout clicks remain blocked with 409 and never create duplicates.
          return json(res, 409, {
            error: 'A recent checkout payment has already been received. Please check your Account page to sync your membership.',
            code: 'CHECKOUT_ALREADY_PAID',
          });
        }
        if (liveStatus === 'completed') {
          await db.rpc('complete_checkout_session', {
            p_session_id: claim.session_id,
            p_status: 'completed',
          }).catch(() => {});
          sessionFinalized = true;

          const ended = await hasPreviousTransactionEntitlementEnded(liveTxn, claim.paddle_transaction_id, user.id, db);

          if (!ended) {
            return json(res, 409, {
              error: 'A recent checkout payment has already been received. Please check your Account page to sync your membership.',
              code: 'CHECKOUT_ALREADY_PAID',
            });
          }

          reusable = false;
        } else if (liveStatus === 'canceled' || liveStatus === 'past_due' || liveStatus === 'billed') {
          reusable = false;
        }
      }

      if (reusable) {
        return json(res, 200, attachCheckoutSettings({
          checkout_url: claim.checkout_url,
          transaction_id: claim.paddle_transaction_id,
          tier,
          reused: true,
        }, user));
      }

      // Mark canceled/stale/billed transaction superseded/canceled (preserve 'completed' if already finalized)
      if (!sessionFinalized) {
        const retireStatus = (liveStatus === 'canceled' || txnNotFound) ? 'canceled' : 'superseded';
        await db.rpc('complete_checkout_session', {
          p_session_id: claim.session_id,
          p_status: retireStatus,
        }).catch(() => {});
      }

      const reclaimRows = await db.rpc('claim_checkout_session', {
        p_user_id: user.id,
        p_tier: tier,
        p_stale_after_seconds: 30,
        p_reuse_ttl_seconds: 900,
      });
      claim = Array.isArray(reclaimRows) ? reclaimRows[0] : reclaimRows;
      if (claim?.claim_outcome === 'blocked') {
        const isLife = claim.reason === 'already_lifetime';
        return json(res, 409, {
          error: isLife
            ? 'You already hold an active Lifetime license.'
            : 'You already have an active subscription. Manage your subscription from your Account page.',
          code: isLife ? 'ALREADY_LIFETIME' : 'ACTIVE_SUBSCRIPTION_EXISTS',
        });
      }
      if (claim?.claim_outcome !== 'claimed') {
        return json(res, 409, {
          error: 'Unable to start checkout right now. Please try again in a moment.',
          code: 'CHECKOUT_IN_PROGRESS',
        });
      }
    }

    sessionId = claim?.session_id || null;
    mappedCustomerId = claim?.paddle_customer_id || null;

    // 5. Resolve or create stable Paddle customer_id mapped to this Supabase user
    const customerId = await resolveOrCreatePaddleCustomer(user, mappedCustomerId, db, paddle);

    // 6. Verify against live Paddle customer subscriptions (prevents duplicate checkouts if webhook lagged)
    if (customerId && typeof paddle.listSubscriptionsByCustomer === 'function') {
      const liveSubs = await paddle.listSubscriptionsByCustomer(customerId);
      const hasLiveActiveSub = (liveSubs || []).some((s) =>
        ACTIVE_SUB_STATUSES.has(String(s?.status || '').toLowerCase())
      );
      if (hasLiveActiveSub) {
        if (useSessionRpc && sessionId) {
          await db.rpc('complete_checkout_session', {
            p_session_id: sessionId,
            p_status: 'failed',
            p_paddle_customer_id: customerId,
          }).catch(() => {});
        }
        return json(res, 409, {
          error: 'An active subscription already exists on your billing profile. Please click Sync Status on your Account page.',
          code: 'ACTIVE_SUBSCRIPTION_EXISTS',
        });
      }
    }

    // 7. Create Paddle checkout transaction using Paddle-supported customer_id
    const { checkoutUrl, transactionId } = await paddle.createCheckoutTransaction({
      tier,
      supabaseUserId: user.id,
      installationId,
      customerId,
    });
    transactionCreated = true;

    if (useSessionRpc && sessionId) {
      await persistReadyCheckoutSession(db, sessionId, customerId, transactionId, checkoutUrl);
    }

    console.log(`[Checkout] Created transaction ${transactionId} for user ${user.id} tier=${tier}`);

    return json(res, 200, attachCheckoutSettings({
      checkout_url: checkoutUrl,
      transaction_id: transactionId,
      tier,
    }, user));
  } catch (err) {
    if (useSessionRpc && sessionId && !transactionCreated) {
      await db.rpc('complete_checkout_session', {
        p_session_id: sessionId,
        p_status: 'failed',
      }).catch(() => {});
    }
    throw err;
  } finally {
    _inFlightUsers.delete(user.id);
  }
}

module.exports = withErrorHandling((req, res) => createCheckout(req, res));
module.exports.createCheckout = createCheckout;
