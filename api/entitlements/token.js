/**
 * GET /api/entitlements/token
 *
 * Issues a signed Ed25519 entitlement token for an authenticated user.
 *
 * Integrity Guarantees:
 *   - Supabase JWT is verified server-side.
 *   - Authoritative entitlement resolved via public.get_effective_entitlement().
 *   - Finite subscription tokens are capped to the earlier of ENTITLEMENT_TOKEN_TTL_SECONDS
 *     and the actual entitlement valid_until expiration.
 *   - last_verified_at PATCH is scoped strictly to (user_id, source_type, source_id)
 *     and awaited cleanly instead of fire-and-forget.
 */

'use strict';

const { validateEnv, env } = require('../../lib/env');
const defaultDb = require('../../lib/supabase');
const { signEntitlementToken, decodeTokenClaims } = require('../../lib/token');
const { json, handleMethodAndCors, extractBearerToken, withErrorHandling } = require('../../lib/http');

validateEnv();

async function issueEntitlementToken(req, res, deps = {}) {
  const db = deps.db || defaultDb;

  if (handleMethodAndCors(req, res, ['GET'])) return;

  // 1. Authenticate caller
  const accessToken = extractBearerToken(req);
  if (!accessToken) {
    return json(res, 401, { error: 'Authorization header required' });
  }

  const user = await db.verifyUserToken(accessToken);

  // 2. Ensure profile exists (safe, idempotent — handles first sign-in)
  await db.rpc('ensure_profile', { p_user_id: user.id });

  // 3. Fetch user's display_id from profiles
  const profiles = await db.query(
    'profiles',
    'GET',
    `id=eq.${encodeURIComponent(user.id)}&select=display_id,is_confirmed`
  );
  const profile = profiles?.[0];

  if (!profile) {
    return json(res, 404, { error: 'Profile not found — please sign in again' });
  }

  // 4. Resolve effective entitlement (lifetime > subscription > free)
  const entitlementRows = await db.rpc('get_effective_entitlement', { p_user_id: user.id });
  const entitlement = Array.isArray(entitlementRows) ? entitlementRows[0] : entitlementRows;

  let tier = entitlement?.tier || 'free';
  let isLifetime = entitlement?.is_lifetime ?? false;
  let validUntil = entitlement?.valid_until || null;

  // Defense in depth: never issue an offline Pro token for an expired finite entitlement
  if (tier === 'pro' && !isLifetime && validUntil && new Date(validUntil).getTime() <= Date.now()) {
    tier = 'free';
    validUntil = null;
  }

  // 5. Sign the entitlement token (finite subscriptions capped to valid_until)
  const token = signEntitlementToken({
    userId: user.id,
    displayId: profile.display_id,
    tier,
    isLifetime,
    validUntil,
  });

  const claims = decodeTokenClaims(token);
  const ttlSeconds = parseInt(env('ENTITLEMENT_TOKEN_TTL_SECONDS'), 10);
  const expiresAt = claims?.exp
    ? new Date(claims.exp * 1000).toISOString()
    : new Date(Date.now() + ttlSeconds * 1000).toISOString();

  // 6. Await scoped last_verified_at update on the exact active entitlement source
  if (tier === 'pro' && entitlement?.source_type && entitlement?.source_id) {
    try {
      await db.query(
        'entitlements',
        'PATCH',
        `user_id=eq.${encodeURIComponent(user.id)}&source_type=eq.${encodeURIComponent(entitlement.source_type)}&source_id=eq.${encodeURIComponent(entitlement.source_id)}&status=eq.active`,
        { last_verified_at: new Date().toISOString() }
      );
    } catch (e) {
      console.warn('[Token] Failed to update last_verified_at:', e.message);
    }
  }

  return json(res, 200, {
    token,
    tier,
    is_lifetime: isLifetime,
    valid_until: validUntil,
    expires_at: expiresAt,
    display_id: profile.display_id,
  });
}

module.exports = withErrorHandling((req, res) => issueEntitlementToken(req, res));
module.exports.issueEntitlementToken = issueEntitlementToken;
