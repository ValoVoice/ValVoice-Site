/**
 * POST /api/entitlements/claim
 *
 * Fallback: Claims an unlinked Paddle transaction for an authenticated user.
 * Four-condition security gate:
 *   1. Email match:  Verified user email === Paddle billing email.
 *   2. Unclaimed:    purchase.user_id IS NULL.
 *   3. Completed:    purchase.status = 'completed'.
 *   4. No duplicate: No active entitlement from this purchase/subscription exists.
 */

'use strict';

const { validateEnv } = require('../../lib/env');
const defaultDb = require('../../lib/supabase');
const defaultPaddle = require('../../lib/paddle');
const {
  upsertSubscriptionEntitlement,
  upsertLifetimeEntitlement,
  ensureParentSubscriptionForTransaction,
} = require('../../lib/entitlements');
const { json, handleMethodAndCors, extractBearerToken, readRawBody, withErrorHandling } = require('../../lib/http');

validateEnv();

const TXN_ID_REGEX = /^txn_[a-zA-Z0-9]+$/;

async function claimPurchase(req, res, deps = {}) {
  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;

  if (handleMethodAndCors(req, res, ['POST'])) return;

  const accessToken = extractBearerToken(req);
  if (!accessToken) {
    return json(res, 401, { error: 'Authorization header required' });
  }

  const user = await db.verifyUserToken(accessToken);

  const rawBody = await readRawBody(req, 4096);
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return json(res, 400, { error: 'Request body must be valid JSON' });
  }

  const { transaction_id } = body || {};
  if (!transaction_id || !TXN_ID_REGEX.test(transaction_id)) {
    return json(res, 400, { error: 'Invalid or missing transaction_id. Expected format: txn_...' });
  }

  const purchases = await db.query(
    'purchases',
    'GET',
    `id=eq.${encodeURIComponent(transaction_id)}&select=id,user_id,customer_email,status,is_lifetime,subscription_id`
  );
  const purchase = purchases?.[0];

  if (!purchase) {
    return json(res, 404, { error: 'Transaction not found. Please wait for payment confirmation or contact support.' });
  }

  // Condition 3: Payment integrity
  if (purchase.status !== 'completed') {
    return json(res, 403, {
      error: `Purchase is not in a claimable state (status: ${purchase.status}).`,
    });
  }

  // Condition 2: Unclaimed
  if (purchase.user_id !== null && purchase.user_id !== undefined) {
    if (purchase.user_id === user.id) {
      return json(res, 409, { error: 'This purchase is already attributed to your account.' });
    }
    return json(res, 403, { error: 'This purchase is already attributed to another account.' });
  }

  // Condition 1: Verified email match
  const userEmail = (user.email || '').trim().toLowerCase();
  const billingEmail = (purchase.customer_email || '').trim().toLowerCase();
  if (!userEmail || !billingEmail) {
    return json(res, 403, { error: 'Email verification required to claim this purchase.' });
  }
  if (userEmail !== billingEmail) {
    return json(res, 403, { error: 'The authenticated account email does not match the billing email for this purchase.' });
  }

  // Condition 4: No duplicate entitlement
  const sourceId = purchase.is_lifetime ? transaction_id : (purchase.subscription_id || transaction_id);
  const existingEntitlements = await db.query(
    'entitlements',
    'GET',
    `user_id=eq.${encodeURIComponent(user.id)}&source_id=in.(${encodeURIComponent(transaction_id)},${encodeURIComponent(sourceId)})&status=eq.active&select=id`
  );
  if (existingEntitlements?.length > 0) {
    return json(res, 409, { error: 'An active entitlement from this purchase already exists on your account.' });
  }

  // Atomically link purchase to user
  await db.query(
    'purchases',
    'PATCH',
    `id=eq.${encodeURIComponent(transaction_id)}&user_id=is.null`,
    { user_id: user.id }
  );

  const isLifetime = purchase.is_lifetime === true;

  if (isLifetime) {
    await upsertLifetimeEntitlement(user.id, transaction_id, db);
  } else if (purchase.subscription_id) {
    // Link subscription and derive authoritative valid_until (never grant infinite duration!)
    const sub = await ensureParentSubscriptionForTransaction(
      { subscription_id: purchase.subscription_id },
      user.id,
      db,
      paddle
    );
    await db.query(
      'subscriptions',
      'PATCH',
      `id=eq.${encodeURIComponent(purchase.subscription_id)}&user_id=is.null`,
      { user_id: user.id }
    );
    if (sub?.status === 'active' && sub?.current_period_end) {
      await upsertSubscriptionEntitlement(user.id, purchase.subscription_id, sub.current_period_end, false, db);
    }
  } else {
    return json(res, 422, { error: 'Purchase is missing subscription association. Please sync via /api/entitlements/sync.' });
  }

  await db.rpc('ensure_profile', { p_user_id: user.id });

  console.log(`[Claim] User ${user.id} claimed transaction ${transaction_id} (lifetime=${isLifetime})`);

  return json(res, 200, {
    claimed: true,
    tier: 'pro',
    is_lifetime: isLifetime,
  });
}

module.exports = withErrorHandling((req, res) => claimPurchase(req, res));
module.exports.claimPurchase = claimPurchase;
