/**
 * POST /api/entitlements/claim
 *
 * Fallback: Claims an unlinked Paddle transaction for an authenticated user.
 * Security gates:
 *   1. Email confirmation: Authenticated user's email must be confirmed.
 *   2. Authoritative status: Transaction must be 'completed' (never paid/draft/ready/canceled/refunded/disputed)
 *      with no active full refund or chargeback adjustment.
 *   3. Price allowlist: Transaction price/product must belong to ValVoice allowlist.
 *   4. Ownership & Email match: Unclaimed (or no cross-account conflict on billing_customers)
 *      and verified user email === Paddle billing email.
 *   5. No duplicate entitlement, and atomic DB mutation via Phase 1 RPCs.
 *   6. Never returns a misleading tier='pro' response when no active Pro entitlement exists.
 */

'use strict';

const { validateEnv } = require('../../lib/env');
const defaultDb = require('../../lib/supabase');
const defaultPaddle = require('../../lib/paddle');
const { extractBillingEmail, normalizeCurrencyCode } = require('../../lib/webhook');
const {
  validatePaddleItems,
  checkCustomerOwnership,
  applySubscriptionStateRpc,
  applyPurchaseAndAdjustmentRpc,
  extractTransactionFinancials,
  summarizeTransactionAdjustments,
  resolvePurchaseOrphan,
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

  // Gate 1: Verify email confirmation before claim operations
  const isEmailConfirmed = Boolean(user.email_confirmed_at || user.confirmed_at);
  const userEmail = (user.email || '').trim().toLowerCase();
  if (!isEmailConfirmed || !userEmail) {
    return json(res, 403, { error: 'Confirmed email verification is required before claiming a purchase.' });
  }

  const rawBody = await readRawBody(req, 4096);
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return json(res, 400, { error: 'Request body must be valid JSON' });
  }

  const { transaction_id } = body || {};
  if (!transaction_id || !TXN_ID_REGEX.test(String(transaction_id).trim())) {
    return json(res, 400, { error: 'Invalid or missing transaction_id. Expected format: txn_...' });
  }
  const txnId = String(transaction_id).trim();

  const purchases = await db.query(
    'purchases',
    'GET',
    `id=eq.${encodeURIComponent(txnId)}&select=id,user_id,customer_id,customer_email,status,is_lifetime,subscription_id,price_id,product_id,amount_cents,currency,invoice_number,receipt_url`
  );
  const purchase = purchases?.[0] || null;

  // Fetch authoritative transaction from Paddle when available
  let liveTxn = null;
  if (typeof paddle?.getTransaction === 'function') {
    try {
      liveTxn = await paddle.getTransaction(txnId, { includeAdjustments: true });
    } catch (err) {
      if (!purchase) {
        if (err.status === 404) {
          return json(res, 404, { error: 'Transaction not found. Please wait for payment confirmation or contact support.' });
        }
        throw err;
      }
    }
  }

  if (!purchase && !liveTxn) {
    return json(res, 404, { error: 'Transaction not found. Please wait for payment confirmation or contact support.' });
  }

  // Gate 2: Authoritative payment & adjustment status check
  const localStatus = (purchase?.status || '').toLowerCase();
  const liveStatus = (liveTxn?.status || localStatus || '').toLowerCase();
  if (liveStatus !== 'completed' || (purchase && localStatus !== 'completed')) {
    return json(res, 403, {
      error: `Purchase is not in a claimable completed state (status: ${purchase && localStatus !== 'completed' ? localStatus : liveStatus || 'unknown'}).`,
    });
  }

  // Inspect adjustments from Paddle and local adjustments table
  const dbAdjs = await db.query(
    'adjustments',
    'GET',
    `transaction_id=eq.${encodeURIComponent(txnId)}&select=id,action,status,adjustment_type,amount_cents,currency,raw_items,totals,occurred_at`
  ).catch(() => []);
  const combinedAdjs = [
    ...(dbAdjs || []),
    ...(Array.isArray(liveTxn?.adjustments) ? liveTxn.adjustments : []),
  ];
  const adjSummary = summarizeTransactionAdjustments(combinedAdjs, { transaction: liveTxn || purchase });
  if (adjSummary.effectivePurchaseStatus !== 'completed') {
    return json(res, 403, {
      error: `Purchase is not in a claimable state (status: ${adjSummary.effectivePurchaseStatus}).`,
    });
  }

  // Gate 3: Validate price/product allowlist
  const itemValidation = liveTxn
    ? await validatePaddleItems(liveTxn, { paddle })
    : await validatePaddleItems({
        items: [{
          price: {
            id: purchase.price_id,
            product_id: purchase.product_id,
          },
        }],
      }, { paddle });

  if (!itemValidation.valid) {
    return json(res, 403, {
      error: 'This transaction does not correspond to an eligible ValVoice plan.',
      code: 'UNRECOGNIZED_PRICE',
    });
  }

  // Gate 4: Ownership check on purchase and billing_customers
  if (purchase?.user_id !== null && purchase?.user_id !== undefined) {
    if (purchase.user_id === user.id) {
      return json(res, 409, { error: 'This purchase is already attributed to your account.' });
    }
    return json(res, 403, { error: 'This purchase is already attributed to another account.' });
  }

  const customerId = purchase?.customer_id || liveTxn?.customer_id || null;
  if (customerId) {
    const custOwnership = await checkCustomerOwnership(customerId, user.id, db);
    if (custOwnership.conflict) {
      return json(res, 403, { error: 'This purchase belongs to another billing account.' });
    }
  }

  // Gate 5: Billing email match
  let billingEmail = (purchase?.customer_email || extractBillingEmail({ data: liveTxn }) || '').trim().toLowerCase();
  if (!billingEmail && customerId && typeof paddle?.getCustomer === 'function') {
    try {
      const cust = await paddle.getCustomer(customerId);
      if (cust?.email) billingEmail = cust.email.trim().toLowerCase();
    } catch {
      // Non-fatal
    }
  }

  if (!billingEmail) {
    return json(res, 403, { error: 'Billing email verification required to claim this purchase.' });
  }
  if (userEmail !== billingEmail) {
    return json(res, 403, { error: 'The authenticated account email does not match the billing email for this purchase.' });
  }

  const isLifetime = itemValidation.isLifetime;
  const subId = purchase?.subscription_id || liveTxn?.subscription_id || null;

  if (!isLifetime && !subId) {
    return json(res, 422, { error: 'Purchase is missing subscription association. Please sync via /api/entitlements/sync.' });
  }

  // Gate 6: Check duplicate entitlement
  const sourceId = isLifetime ? txnId : subId;
  const existingEntitlements = await db.query(
    'entitlements',
    'GET',
    `user_id=eq.${encodeURIComponent(user.id)}&source_id=in.(${encodeURIComponent(txnId)},${encodeURIComponent(sourceId)})&status=eq.active&select=id`
  );
  if (existingEntitlements?.length > 0) {
    return json(res, 409, { error: 'An active entitlement from this purchase already exists on your account.' });
  }

  // 7. Atomically synchronize subscription (if applicable) + purchase + entitlement via RPCs
  if (subId) {
    const liveSub = await paddle.getSubscription(subId);
    const subValidation = await validatePaddleItems(liveSub, { expectedKind: 'subscription', paddle });
    if (!subValidation.valid) {
      return json(res, 403, { error: 'Subscription does not match an eligible ValVoice plan.' });
    }
    const subResult = await applySubscriptionStateRpc(liveSub, {
      userId: user.id,
      customerEmail: billingEmail,
      priceId: subValidation.priceId,
      productId: subValidation.productId,
      billingCycle: subValidation.billingCycle,
      occurredAt: null,
      paddleUpdatedAt: liveSub.updated_at || null,
      grantEntitlement: String(liveSub.status || '').toLowerCase() === 'active',
      allowEqualTimestamp: false,
      allowReactivateRevoked: false,
    }, db);

    if (subResult?.outcome === 'ownership_conflict') {
      return json(res, 403, { error: 'This subscription is already attributed to another account.' });
    }
  }

  const financials = extractTransactionFinancials(liveTxn);

  const purchaseResult = await applyPurchaseAndAdjustmentRpc({
    transactionId: txnId,
    customerId,
    userId: user.id,
    customerEmail: billingEmail,
    subscriptionId: subId,
    ...financials,
    amountCents: financials.amountCents ?? purchase?.amount_cents ?? null,
    currency: financials.currency || normalizeCurrencyCode(purchase?.currency) || null,
    purchaseStatus: 'completed',
    productId: itemValidation.productId,
    priceId: itemValidation.priceId,
    isLifetime,
    invoiceNumber: financials.invoiceNumber || purchase?.invoice_number || null,
    receiptUrl: financials.receiptUrl || purchase?.receipt_url || null,
    occurredAt: null,
    paddleUpdatedAt: liveTxn?.updated_at || null,
    entitlementEffect: isLifetime ? 'grant_lifetime' : 'none',
  }, db);

  if (purchaseResult?.outcome === 'ownership_conflict') {
    return json(res, 403, { error: 'This purchase is already attributed to another account.' });
  }

  if (isLifetime) {
    await resolvePurchaseOrphan({
      transactionId: txnId,
      resolvedBy: 'claim_endpoint',
      notes: 'Lifetime purchase claimed by confirmed user',
    }, db);
  }

  await db.rpc('ensure_profile', { p_user_id: user.id });

  // 8. Query authoritative effective entitlement so response never lies about Pro status
  const effRows = await db.rpc('get_effective_entitlement', { p_user_id: user.id });
  const effective = Array.isArray(effRows) ? effRows[0] : effRows;
  const effectiveTier = effective?.tier || 'free';
  const effectiveLifetime = Boolean(effective?.is_lifetime);

  console.log(`[Claim] User ${user.id} claimed transaction ${txnId} (effectiveTier=${effectiveTier}, lifetime=${effectiveLifetime})`);

  return json(res, 200, {
    claimed: true,
    tier: effectiveTier,
    is_lifetime: effectiveLifetime,
    valid_until: effective?.valid_until || null,
  });
}

module.exports = withErrorHandling((req, res) => claimPurchase(req, res));
module.exports.claimPurchase = claimPurchase;
