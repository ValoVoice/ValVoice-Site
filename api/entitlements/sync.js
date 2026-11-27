/**
 * POST /api/entitlements/sync
 *
 * Force-reconciles a user's entitlement against the live Paddle Sandbox API.
 * Handles:
 *   - Refreshing existing DB subscriptions and lifetime purchases against Paddle.
 *   - Reconciling a specific transaction_id (e.g. from /checkout/success?_ptxn=...).
 *   - Recovering missed webhooks via verified Paddle customer/custom_data lookup.
 *   - Marking expired entitlements accurately and preserving cancel-at-period-end access.
 *
 * Returns fresh signed Ed25519 token + authoritative account summary.
 */

'use strict';

const { validateEnv, env } = require('../../lib/env');
const defaultDb = require('../../lib/supabase');
const defaultPaddle = require('../../lib/paddle');
const { signEntitlementToken } = require('../../lib/token');
const { buildAccountSummary } = require('../../lib/account');
const { extractCustomUserId } = require('../../lib/webhook');
const {
  getLifetimePriceId,
  extractPriceAndProduct,
  upsertSubscriptionRecord,
  upsertSubscriptionEntitlement,
  upsertPurchaseRecord,
  revokeEntitlementBySource,
} = require('../../lib/entitlements');
const { json, handleMethodAndCors, extractBearerToken, readRawBody, withErrorHandling } = require('../../lib/http');

validateEnv();

const TXN_ID_REGEX = /^txn_[a-zA-Z0-9]+$/;

/**
 * Verifies that a Paddle record (transaction or subscription) genuinely belongs
 * to the authenticated Supabase user before reconciling it into their account.
 */
function isOwnedByUser(paddleObj, user, verifiedCustomerEmails = new Set()) {
  if (!paddleObj || !user?.id) return false;
  const customUid = extractCustomUserId({ data: paddleObj });
  if (customUid) {
    return customUid === user.id;
  }
  // If custom_data was omitted, allow attribution ONLY if the verified Paddle customer
  // email strictly matches the authenticated user's confirmed email.
  const isConfirmed = Boolean(user.email_confirmed_at || user.confirmed_at);
  const userEmail = (user.email || '').trim().toLowerCase();
  if (!isConfirmed || !userEmail) return false;

  const inlineEmail = (
    paddleObj.customer?.email ||
    paddleObj.billing_details?.email ||
    ''
  ).trim().toLowerCase();
  if (inlineEmail && inlineEmail === userEmail) return true;
  if (paddleObj.customer_id && verifiedCustomerEmails.has(paddleObj.customer_id)) return true;
  return false;
}

/**
 * Reconciles a single Paddle subscription object into DB + entitlements.
 */
async function reconcileLiveSubscription(liveSub, user, existingSub, db) {
  const liveStatus = (liveSub.status || '').toLowerCase();
  const livePeriodEnd = liveSub.current_billing_period?.ends_at || existingSub?.current_period_end || null;
  const scheduledCancel = liveSub.scheduled_change?.action === 'cancel';
  const now = new Date();
  let changed = false;

  await upsertSubscriptionRecord(liveSub, {
    userId: user.id,
    occurredAt: new Date().toISOString(),
    grantEntitlement: false,
  }, db);

  const existingEnts = await db.query(
    'entitlements',
    'GET',
    `user_id=eq.${encodeURIComponent(user.id)}&source_id=eq.${encodeURIComponent(liveSub.id)}&select=id,status,valid_until`
  );
  const existingEnt = existingEnts?.[0] || null;

  if (liveStatus === 'active' || liveStatus === 'past_due') {
    if (livePeriodEnd && new Date(livePeriodEnd) > now) {
      // Never auto-reactivate an explicitly revoked (e.g., refunded/disputed) entitlement
      // unless no entitlement existed or it was only expired.
      if (existingEnt?.status !== 'revoked') {
        await upsertSubscriptionEntitlement(user.id, liveSub.id, livePeriodEnd, false, db);
        changed = true;
      }
    } else if (existingEnt?.status === 'active') {
      await db.query('entitlements', 'PATCH', `id=eq.${encodeURIComponent(existingEnt.id)}`, {
        status: 'expired',
        last_verified_at: now.toISOString(),
      });
      changed = true;
    }
  } else if (liveStatus === 'canceled') {
    const wasPeriodEndCancel = Boolean(
      scheduledCancel || liveSub.cancel_at_period_end || existingSub?.cancel_at_period_end
    );
    const hasTimeRemaining = Boolean(livePeriodEnd && new Date(livePeriodEnd) > now && wasPeriodEndCancel);

    if (hasTimeRemaining && existingEnt?.status !== 'revoked') {
      await upsertSubscriptionEntitlement(user.id, liveSub.id, livePeriodEnd, false, db);
      changed = true;
    } else if (existingEnt && existingEnt.status === 'active') {
      const nextStatus = livePeriodEnd && new Date(livePeriodEnd) <= now ? 'expired' : 'revoked';
      await db.query('entitlements', 'PATCH', `id=eq.${encodeURIComponent(existingEnt.id)}`, {
        status: nextStatus,
        last_verified_at: now.toISOString(),
      });
      changed = true;
    }
  } else if (liveStatus === 'paused') {
    if (existingEnt?.status === 'active') {
      await revokeEntitlementBySource(user.id, liveSub.id, db);
      changed = true;
    }
  }

  return changed;
}

/**
 * Reconciles a single Paddle transaction object into purchases + lifetime entitlement / parent sub.
 */
async function reconcileLiveTransaction(liveTxn, user, verifiedCustomerEmails, db, paddle, seenSubs = null) {
  if (!isOwnedByUser(liveTxn, user, verifiedCustomerEmails)) return false;

  // Ensure we don't steal a transaction already owned by a different user
  const existingPurchases = await db.query(
    'purchases',
    'GET',
    `id=eq.${encodeURIComponent(liveTxn.id)}&select=id,user_id,status`
  );
  if (existingPurchases?.[0]?.user_id && existingPurchases[0].user_id !== user.id) {
    return false;
  }

  const liveStatus = (liveTxn.status || '').toLowerCase();
  if (liveStatus !== 'completed' && liveStatus !== 'refunded') {
    return false;
  }

  let changed = false;

  if (liveTxn.subscription_id && liveStatus === 'completed' && (!seenSubs || !seenSubs.has(liveTxn.subscription_id))) {
    const liveSub = await paddle.getSubscription(liveTxn.subscription_id);
    if (isOwnedByUser(liveSub, user, verifiedCustomerEmails)) {
      if (seenSubs) seenSubs.add(liveTxn.subscription_id);
      const subChanged = await reconcileLiveSubscription(liveSub, user, null, db);
      if (subChanged) changed = true;
    }
  }

  const { isLifetime } = await upsertPurchaseRecord(liveTxn, {
    userId: user.id,
    fetchCustomerEmail: false,
  }, db, paddle);
  changed = true;

  if (liveStatus === 'refunded') {
    await revokeEntitlementBySource(user.id, liveTxn.id, db);
    if (liveTxn.subscription_id) {
      await revokeEntitlementBySource(user.id, liveTxn.subscription_id, db);
    }
  } else if (isLifetime && liveStatus === 'completed') {
    // upsertPurchaseRecord already grants lifetime entitlement idempotently
    changed = true;
  }

  return changed;
}

async function syncUserEntitlements(req, res, deps = {}) {
  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;

  if (handleMethodAndCors(req, res, ['POST'])) return;

  const accessToken = extractBearerToken(req);
  if (!accessToken) {
    return json(res, 401, { error: 'Authorization header required' });
  }

  const user = await db.verifyUserToken(accessToken);

  // Optional body { transaction_id }
  let requestedTxnId = null;
  try {
    const raw = await readRawBody(req, 4096);
    if (raw && raw.trim().length > 0) {
      const parsed = JSON.parse(raw);
      if (parsed?.transaction_id && TXN_ID_REGEX.test(String(parsed.transaction_id).trim())) {
        requestedTxnId = String(parsed.transaction_id).trim();
      }
    }
  } catch {
    // Ignore empty or non-JSON optional body on legacy callers
  }

  await db.rpc('ensure_profile', { p_user_id: user.id });

  let synced = false;
  const verifiedCustomerEmails = new Set();
  const seenSubs = new Set();

  // 1. If caller provided a transaction_id hint (e.g. from /checkout/success?_ptxn=...),
  //    verify and reconcile it directly from live Paddle API.
  if (requestedTxnId) {
    try {
      const liveTxn = await paddle.getTransaction(requestedTxnId);
      if (liveTxn?.customer_id && typeof paddle.getCustomer === 'function') {
        try {
          const cust = await paddle.getCustomer(liveTxn.customer_id);
          const userEmail = (user.email || '').trim().toLowerCase();
          if (cust?.email && cust.email.trim().toLowerCase() === userEmail && (user.email_confirmed_at || user.confirmed_at)) {
            verifiedCustomerEmails.add(liveTxn.customer_id);
          }
        } catch {
          // Non-fatal
        }
      }
      if (await reconcileLiveTransaction(liveTxn, user, verifiedCustomerEmails, db, paddle, seenSubs)) {
        synced = true;
      }
    } catch (e) {
      console.warn(`[Sync] Failed to reconcile transaction ${requestedTxnId}:`, e.message);
    }
  }

  // 2. Reconcile all known subscriptions for this user against live Paddle API
  const subscriptions = await db.query(
    'subscriptions',
    'GET',
    `user_id=eq.${encodeURIComponent(user.id)}&status=in.(active,trialing,past_due,canceled,paused)&select=id,status,current_period_end,cancel_at_period_end`
  );

  for (const sub of (subscriptions || [])) {
    if (seenSubs.has(sub.id)) continue;
    try {
      const liveSub = await paddle.getSubscription(sub.id);
      seenSubs.add(sub.id);
      if (await reconcileLiveSubscription(liveSub, user, sub, db)) {
        synced = true;
      }
    } catch (e) {
      console.warn(`[Sync] Failed to fetch live subscription ${sub.id} from Paddle:`, e.message);
    }
  }

  // 3. Reconcile lifetime purchases stored in DB
  const lifetimePurchases = await db.query(
    'purchases',
    'GET',
    `user_id=eq.${encodeURIComponent(user.id)}&is_lifetime=eq.true&status=eq.completed&select=id`
  );

  for (const purchase of (lifetimePurchases || [])) {
    try {
      const liveTxn = await paddle.getTransaction(purchase.id);
      if (await reconcileLiveTransaction(liveTxn, user, verifiedCustomerEmails, db, paddle, seenSubs)) {
        synced = true;
      }
    } catch (e) {
      console.warn(`[Sync] Failed to verify lifetime purchase ${purchase.id} from Paddle:`, e.message);
    }
  }

  // 4. Recovery pass: if user has no active Pro entitlement OR has no recorded purchases yet,
  //    query Paddle API by verified customer email AND by custom_data.supabase_user_id.
  const [preCheckRows, existingUserPurchases] = await Promise.all([
    db.rpc('get_effective_entitlement', { p_user_id: user.id }),
    db.query('purchases', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&select=id&limit=1`),
  ]);
  const preCheck = Array.isArray(preCheckRows) ? preCheckRows[0] : preCheckRows;
  const needsRecovery = !preCheck || preCheck.tier === 'free' || !(existingUserPurchases?.length > 0);

  if (needsRecovery) {
    const confirmedEmail = (user.email_confirmed_at || user.confirmed_at) && user.email
      ? user.email.trim().toLowerCase()
      : null;

    if (confirmedEmail && typeof paddle.listCustomersByEmail === 'function') {
      try {
        const customers = await paddle.listCustomersByEmail(confirmedEmail);
        for (const cust of customers) {
          verifiedCustomerEmails.add(cust.id);
          const custSubs = await paddle.listSubscriptionsByCustomer(cust.id);
          for (const liveSub of custSubs) {
            if (!seenSubs.has(liveSub.id) && isOwnedByUser(liveSub, user, verifiedCustomerEmails)) {
              seenSubs.add(liveSub.id);
              if (await reconcileLiveSubscription(liveSub, user, null, db)) synced = true;
            }
          }
          const custTxns = await paddle.listTransactionsByCustomer(cust.id);
          for (const liveTxn of custTxns) {
            if (await reconcileLiveTransaction(liveTxn, user, verifiedCustomerEmails, db, paddle, seenSubs)) {
              synced = true;
            }
          }
        }
      } catch (e) {
        console.warn(`[Sync] Customer-email recovery lookup failed:`, e.message);
      }
    }

    // Also match recent Paddle subscriptions/transactions by custom_data.supabase_user_id
    // in case checkout used a different billing email in Paddle.
    const [postCustomerRows, postPurchases] = await Promise.all([
      db.rpc('get_effective_entitlement', { p_user_id: user.id }),
      db.query('purchases', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&select=id&limit=1`),
    ]);
    const postCustomer = Array.isArray(postCustomerRows) ? postCustomerRows[0] : postCustomerRows;
    const stillNeedsRecovery = !postCustomer || postCustomer.tier === 'free' || !(postPurchases?.length > 0);

    if (stillNeedsRecovery && typeof paddle.listRecentSubscriptions === 'function') {
      try {
        const recentSubs = await paddle.listRecentSubscriptions(50);
        for (const liveSub of recentSubs) {
          if (!seenSubs.has(liveSub.id) && extractCustomUserId({ data: liveSub }) === user.id) {
            seenSubs.add(liveSub.id);
            if (await reconcileLiveSubscription(liveSub, user, null, db)) synced = true;
          }
        }
        const recentTxns = await paddle.listRecentCompletedTransactions(50);
        for (const liveTxn of recentTxns) {
          if (extractCustomUserId({ data: liveTxn }) === user.id) {
            if (await reconcileLiveTransaction(liveTxn, user, verifiedCustomerEmails, db, paddle, seenSubs)) synced = true;
          }
        }
      } catch (e) {
        console.warn(`[Sync] Recent custom_data recovery lookup failed:`, e.message);
      }
    }
  }

  // 5. Expire any stale active subscription entitlements whose valid_until has already passed
  const nowIso = new Date().toISOString();
  await db.query(
    'entitlements',
    'PATCH',
    `user_id=eq.${encodeURIComponent(user.id)}&status=eq.active&is_lifetime=eq.false&valid_until=lte.${encodeURIComponent(nowIso)}`,
    { status: 'expired', last_verified_at: nowIso }
  );

  // 6. Resolve authoritative account state & sign fresh Ed25519 token
  const [entitlementRows, profiles, updatedSubs, updatedPurchases, updatedEnts] = await Promise.all([
    db.rpc('get_effective_entitlement', { p_user_id: user.id }),
    db.query('profiles', 'GET', `id=eq.${encodeURIComponent(user.id)}&select=id,display_id,email,is_confirmed`),
    db.query('subscriptions', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&order=updated_at.desc&limit=5`),
    db.query('purchases', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=10`),
    db.query('entitlements', 'GET', `user_id=eq.${encodeURIComponent(user.id)}&order=created_at.desc&limit=10`),
  ]);

  const entitlement = Array.isArray(entitlementRows) ? entitlementRows[0] : entitlementRows;
  const profile = profiles?.[0] || null;
  const displayId = profile?.display_id || 'VV-UNKNOWN';

  const tier = entitlement?.tier || 'free';
  const isLifetime = entitlement?.is_lifetime ?? false;
  const validUntil = entitlement?.valid_until || null;

  const token = signEntitlementToken({
    userId: user.id,
    displayId,
    tier,
    isLifetime,
    validUntil,
  });

  const ttlSeconds = parseInt(env('ENTITLEMENT_TOKEN_TTL_SECONDS'), 10);
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();

  const account = buildAccountSummary({
    user,
    profile,
    effective: entitlement,
    subscriptions: updatedSubs,
    purchases: updatedPurchases,
    entitlements: updatedEnts,
  });

  return json(res, 200, {
    token,
    tier,
    is_lifetime: isLifetime,
    valid_until: validUntil,
    expires_at: expiresAt,
    display_id: displayId,
    synced,
    account,
  });
}

module.exports = withErrorHandling((req, res) => syncUserEntitlements(req, res));
module.exports.syncUserEntitlements = syncUserEntitlements;
module.exports.isOwnedByUser = isOwnedByUser;
