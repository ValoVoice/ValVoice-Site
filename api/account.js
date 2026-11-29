/**
 * GET /api/account
 *
 * Returns authoritative authenticated account, membership, subscription,
 * management availability, and server-backed quota state.
 * Never trusts client-supplied plan flags.
 */

'use strict';

const { validateEnv } = require('../lib/env');
const defaultDb = require('../lib/supabase');
const { buildAccountSummary, fetchUserPurchases } = require('../lib/account');
const { json, handleMethodAndCors, extractBearerToken, withErrorHandling } = require('../lib/http');

validateEnv();

async function getAccount(req, res, deps = {}) {
  const db = deps.db || defaultDb;

  if (handleMethodAndCors(req, res, ['GET'])) return;

  const accessToken = extractBearerToken(req);
  if (!accessToken) {
    return json(res, 401, { error: 'Authorization header required' });
  }

  const user = await db.verifyUserToken(accessToken);

  await db.rpc('ensure_profile', { p_user_id: user.id });

  const [profiles, entitlementRows, subscriptions, purchases, entitlements, billingCustomers] = await Promise.all([
    db.query('profiles', 'GET', `id=eq.${encodeURIComponent(user.id)}&select=id,display_id,email,is_confirmed`),
    db.rpc('get_effective_entitlement', { p_user_id: user.id }),
    db.query('subscriptions', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&order=updated_at.desc&limit=25`),
    fetchUserPurchases(db, user.id, deps.purchaseQueryOpts),
    db.query('entitlements', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=10`),
    db.query('billing_customers', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&order=updated_at.desc&limit=5`).catch(() => []),
  ]);

  const profile = profiles?.[0] || null;
  if (!profile) {
    return json(res, 404, { error: 'Profile not found — please sign in again' });
  }

  const effective = Array.isArray(entitlementRows) ? entitlementRows[0] : entitlementRows;

  const summary = buildAccountSummary({
    user,
    profile,
    effective,
    subscriptions,
    purchases,
    entitlements,
    billingCustomers,
  });

  return json(res, 200, summary);
}

module.exports = withErrorHandling((req, res) => getAccount(req, res));
module.exports.getAccount = getAccount;
