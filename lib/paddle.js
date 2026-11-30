/**
 * ValVoice Backend — Paddle Billing API Client
 *
 * Provides typed wrappers for Paddle Billing API v1 operations required
 * for ValVoice: creating checkout transactions, fetching subscriptions
 * and transactions, and listing customer records for server-side reconciliation.
 *
 * Supports explicit `sandbox` (`sandbox-api.paddle.com`) and `production`
 * (`api.paddle.com`) modes guarded by strict validation in lib/env.js.
 * https://developer.paddle.com/api-reference/overview
 */

'use strict';

const https = require('https');
const { env, validateEnv, getPaddleEnvironment, getPaddleCatalogConfig, PADDLE_ENV_SPECS } = require('./env');

/** Paddle Sandbox API base hostname */
const PADDLE_SANDBOX_HOST = PADDLE_ENV_SPECS.sandbox.apiHost;
/** Paddle Production API base hostname */
const PADDLE_PRODUCTION_HOST = PADDLE_ENV_SPECS.production.apiHost;

/** Map of tier names to environment variable keys holding price IDs */
const TIER_TO_PRICE_ENV = {
  monthly: 'PADDLE_PRICE_MONTHLY',
  annual: 'PADDLE_PRICE_ANNUAL',
  lifetime: 'PADDLE_PRICE_LIFETIME',
};

/**
 * Returns the Paddle API hostname for the validated active environment.
 * @returns {string}
 */
function getPaddleHost() {
  const paddleEnv = getPaddleEnvironment();
  return PADDLE_ENV_SPECS[paddleEnv].apiHost;
}

/**
 * Resolves a Paddle price_id from a tier name using the active environment catalog.
 * Rejects unknown tiers — never trusts client-supplied price IDs.
 *
 * @param {'monthly'|'annual'|'lifetime'} tier
 * @returns {string} Paddle price_id (e.g. 'pri_01...')
 * @throws {Error} If tier is unrecognised or misconfigured.
 */
function resolvePriceId(tier) {
  const envKey = TIER_TO_PRICE_ENV[tier];
  if (!envKey) {
    throw Object.assign(
      new Error(`Unknown plan tier: "${tier}". Must be one of: ${Object.keys(TIER_TO_PRICE_ENV).join(', ')}`),
      { status: 400 }
    );
  }
  validateEnv();
  const catalog = getPaddleCatalogConfig();
  const priceId = catalog.prices[tier];
  if (!priceId || !priceId.startsWith('pri_') || catalog.opposingPrices.has(priceId)) {
    throw Object.assign(
      new Error(`Invalid Paddle price_id configuration for tier "${tier}" in environment "${catalog.paddleEnv}"`),
      { status: 500 }
    );
  }
  return priceId;
}

/**
 * Creates a Paddle Customer record.
 *
 * @param {object} opts
 * @param {string} opts.email
 * @param {object} [opts.customData]
 * @returns {Promise<object>}
 */
async function createCustomer({ email, customData = null }) {
  if (!email || typeof email !== 'string') {
    throw Object.assign(new Error('Customer email is required to create Paddle customer'), { status: 400 });
  }
  const payload = {
    email: email.trim().toLowerCase(),
  };
  if (customData && typeof customData === 'object') {
    payload.custom_data = customData;
  }
  const response = await _paddleRequest('POST', '/customers', payload);
  if (!response?.data?.id) {
    throw new Error('[Paddle] Customer creation response missing data.id');
  }
  return response.data;
}

/**
 * Creates a Paddle Checkout Transaction (Sandbox).
 * Binds the authenticated user's Supabase UUID in custom_data and uses
 * Paddle-supported customer_id (never invalid inline customer object).
 *
 * @param {object} opts
 * @param {'monthly'|'annual'|'lifetime'} opts.tier
 * @param {string} opts.supabaseUserId  Supabase auth.users.id UUID.
 * @param {string} [opts.installationId] Client installation UUID (optional — for analytics only).
 * @param {string} [opts.customerId]    Existing/mapped Paddle customer_id (ctm_...).
 * @returns {Promise<{checkoutUrl: string, transactionId: string, customerId: string|null}>}
 */
async function createCheckoutTransaction({ tier, supabaseUserId, installationId, customerId }) {
  const priceId = resolvePriceId(tier);

  const payload = {
    items: [{ price_id: priceId, quantity: 1 }],
    custom_data: {
      supabase_user_id: supabaseUserId,
      installation_id: installationId || null,
      tier,
    },
    checkout: {
      url: 'https://valvoice.app/checkout/success',
    },
  };

  if (customerId && typeof customerId === 'string' && customerId.startsWith('ctm_')) {
    payload.customer_id = customerId;
  }

  const response = await _paddleRequest('POST', '/transactions', payload);

  const data = response?.data;
  if (!data?.id) {
    throw new Error('[Paddle] Transaction creation response missing data.id');
  }

  const checkoutUrl = data.checkout?.url;
  if (!checkoutUrl) {
    throw new Error('[Paddle] Transaction creation response missing checkout.url');
  }

  return {
    checkoutUrl,
    transactionId: data.id,
    customerId: data.customer_id || payload.customer_id || null,
  };
}

/**
 * Fetches a subscription from Paddle by ID.
 * Used for server-side reconciliation — never trust client-supplied status.
 *
 * @param {string} subscriptionId  Paddle subscription ID (sub_...)
 * @returns {Promise<object>}      Paddle subscription data object.
 */
async function getSubscription(subscriptionId) {
  if (!subscriptionId || !subscriptionId.startsWith('sub_')) {
    throw Object.assign(new Error(`Invalid subscription ID format: ${subscriptionId}`), { status: 400 });
  }
  const response = await _paddleRequest('GET', `/subscriptions/${encodeURIComponent(subscriptionId)}`);
  if (!response?.data) {
    throw new Error(`[Paddle] No data returned for subscription ${subscriptionId}`);
  }
  return response.data;
}

/**
 * Fetches a transaction from Paddle by ID.
 * Used for server-side reconciliation. Supports embedding adjustments.
 *
 * @param {string} transactionId  Paddle transaction ID (txn_...)
 * @param {object} [opts]
 * @param {boolean} [opts.includeAdjustments=true]
 * @returns {Promise<object>}     Paddle transaction data object.
 */
async function getTransaction(transactionId, opts = {}) {
  if (!transactionId || !transactionId.startsWith('txn_')) {
    throw Object.assign(new Error(`Invalid transaction ID format: ${transactionId}`), { status: 400 });
  }
  const includeAdj = opts.includeAdjustments !== false;
  const query = includeAdj ? '?include=adjustments,adjustments_totals' : '';
  const response = await _paddleRequest('GET', `/transactions/${encodeURIComponent(transactionId)}${query}`);
  if (!response?.data) {
    throw new Error(`[Paddle] No data returned for transaction ${transactionId}`);
  }
  return response.data;
}

/**
 * Fetches a Paddle Price object by ID (used to verify price -> product mapping).
 * @param {string} priceId
 * @returns {Promise<object>}
 */
async function getPrice(priceId) {
  if (!priceId || !priceId.startsWith('pri_')) {
    throw Object.assign(new Error(`Invalid price ID format: ${priceId}`), { status: 400 });
  }
  const response = await _paddleRequest('GET', `/prices/${encodeURIComponent(priceId)}`);
  if (!response?.data) {
    throw new Error(`[Paddle] No data returned for price ${priceId}`);
  }
  return response.data;
}

/**
 * Fetches a customer from Paddle by ID.
 * @param {string} customerId
 * @returns {Promise<object>}
 */
async function getCustomer(customerId) {
  if (!customerId || !customerId.startsWith('ctm_')) {
    throw Object.assign(new Error(`Invalid customer ID format: ${customerId}`), { status: 400 });
  }
  const response = await _paddleRequest('GET', `/customers/${encodeURIComponent(customerId)}`);
  if (!response?.data) {
    throw new Error(`[Paddle] No data returned for customer ${customerId}`);
  }
  return response.data;
}

/**
 * Resolves the next relative request path from Paddle's cursor pagination metadata,
 * verifying host integrity against the active Paddle API hostname.
 *
 * @param {string|null} nextUrl
 * @param {string} fallbackBasePath
 * @param {object[]} pageData
 * @returns {string|null}
 */
function _resolveNextPagePath(nextUrl, fallbackBasePath, pageData) {
  const expectedHost = getPaddleHost();
  if (typeof nextUrl === 'string' && nextUrl.trim()) {
    try {
      const parsed = new URL(nextUrl);
      if (parsed.hostname === expectedHost && parsed.protocol === 'https:') {
        return `${parsed.pathname}${parsed.search}`;
      }
    } catch {
      if (nextUrl.startsWith('/') && !nextUrl.startsWith('//')) {
        return nextUrl;
      }
    }
  }

  const lastId = pageData?.[pageData.length - 1]?.id;
  if (!lastId) return null;
  const sep = fallbackBasePath.includes('?') ? '&' : '?';
  const cleanBase = fallbackBasePath.replace(/([?&])after=[^&]*&?/g, '$1').replace(/[?&]$/, '');
  return `${cleanBase}${cleanBase.includes('?') ? '&' : sep}after=${encodeURIComponent(lastId)}`;
}

/**
 * Fetches all pages up to maxPages for a Paddle Billing list endpoint.
 * Handles cursor pagination via meta.pagination.has_more + meta.pagination.next / after.
 *
 * @param {string} initialPath
 * @param {object} [opts]
 * @param {number} [opts.maxPages=20]
 * @returns {Promise<object[]>}
 */
async function _paddlePaginate(initialPath, opts = {}) {
  const maxPages = typeof opts.maxPages === 'number' && opts.maxPages > 0 ? opts.maxPages : 20;
  const results = [];
  const seenCursors = new Set();
  let nextPath = initialPath;
  let page = 0;

  while (nextPath && page < maxPages) {
    if (seenCursors.has(nextPath)) break;
    seenCursors.add(nextPath);
    page += 1;

    const response = await _paddleRequest('GET', nextPath);
    const items = Array.isArray(response?.data) ? response.data : [];
    results.push(...items);

    const pagination = response?.meta?.pagination;
    if (!pagination?.has_more || items.length === 0) {
      break;
    }

    nextPath = _resolveNextPagePath(pagination.next, initialPath, items);
  }

  return results;
}

/**
 * Lists Paddle customers matching an email address.
 * @param {string} email
 * @returns {Promise<object[]>}
 */
async function listCustomersByEmail(email) {
  if (!email || typeof email !== 'string') return [];
  return _paddlePaginate(`/customers?email=${encodeURIComponent(email.trim().toLowerCase())}&per_page=50`, { maxPages: 5 });
}

/**
 * Lists all Paddle subscriptions for a given customer_id (paginated beyond 50).
 * @param {string} customerId
 * @returns {Promise<object[]>}
 */
async function listSubscriptionsByCustomer(customerId) {
  if (!customerId) return [];
  return _paddlePaginate(`/subscriptions?customer_id=${encodeURIComponent(customerId)}&per_page=50`);
}

/**
 * Lists all Paddle transactions for a given customer_id (paginated beyond 50),
 * embedding adjustments and adjustment totals for refund/dispute reconciliation.
 * @param {string} customerId
 * @param {object} [opts]
 * @returns {Promise<object[]>}
 */
async function listTransactionsByCustomer(customerId, opts = {}) {
  if (!customerId) return [];
  const includeAdj = opts.includeAdjustments !== false;
  const includeParam = includeAdj ? '&include=adjustments,adjustments_totals' : '';
  return _paddlePaginate(`/transactions?customer_id=${encodeURIComponent(customerId)}&per_page=50${includeParam}`);
}

/**
 * Lists Paddle adjustments filtered by transaction_id or subscription_id.
 * @param {object} [filters]
 * @param {string} [filters.transactionId]
 * @param {string} [filters.subscriptionId]
 * @returns {Promise<object[]>}
 */
async function listAdjustments(filters = {}) {
  const params = new URLSearchParams();
  if (filters.transactionId) params.set('transaction_id', filters.transactionId);
  if (filters.subscriptionId) params.set('subscription_id', filters.subscriptionId);
  params.set('per_page', '50');
  return _paddlePaginate(`/adjustments?${params.toString()}`);
}

/**
 * Lists recent subscriptions (paginated) for custom_data matching when customer email differs.
 * @param {number} [perPage=50]
 * @param {number} [maxPages=10]
 * @returns {Promise<object[]>}
 */
async function listRecentSubscriptions(perPage = 50, maxPages = 10) {
  return _paddlePaginate(`/subscriptions?per_page=${perPage}`, { maxPages });
}

/**
 * Lists recent completed transactions (paginated, newest first) for custom_data matching.
 * @param {number} [perPage=50]
 * @param {number} [maxPages=10]
 * @returns {Promise<object[]>}
 */
async function listRecentCompletedTransactions(perPage = 50, maxPages = 10) {
  return _paddlePaginate(
    `/transactions?status=completed&per_page=${perPage}&order_by=created_at[DESC]&include=adjustments,adjustments_totals`,
    { maxPages }
  );
}

/**
 * Creates an ephemeral authenticated Paddle Customer Portal Session.
 *
 * Official endpoint: POST /customers/{customer_id}/portal-sessions
 * Required API permission: customer_portal_session.write
 * Security: Returned URLs contain temporary auth tokens (`token=pga_...`).
 *           Never cache, persist in DB, or log full URLs.
 *
 * @param {string} customerId
 * @param {string[]} [subscriptionIds=[]]
 * @returns {Promise<object>}
 */
async function createCustomerPortalSession(customerId, subscriptionIds = []) {
  if (!customerId || typeof customerId !== 'string' || !customerId.startsWith('ctm_')) {
    throw Object.assign(new Error(`Invalid customer ID format: ${customerId}`), { status: 400 });
  }
  const cleanSubIds = Array.isArray(subscriptionIds)
    ? [...new Set(subscriptionIds.filter((id) => typeof id === 'string' && id.startsWith('sub_')))].slice(0, 25)
    : [];
  const payload = cleanSubIds.length > 0 ? { subscription_ids: cleanSubIds } : {};
  const response = await _paddleRequest('POST', `/customers/${encodeURIComponent(customerId)}/portal-sessions`, payload);
  if (!response?.data?.urls) {
    throw new Error('[Paddle] Portal session creation response missing data.urls');
  }
  return response.data;
}

/**
 * Cancels a Paddle subscription immediately or at the end of the current billing period.
 *
 * Official endpoint: POST /subscriptions/{subscription_id}/cancel
 * Required API permission: subscription.write
 *
 * @param {string} subscriptionId
 * @param {'next_billing_period'|'immediately'} [effectiveFrom='next_billing_period']
 * @returns {Promise<object>}
 */
async function cancelSubscription(subscriptionId, effectiveFrom = 'next_billing_period') {
  if (!subscriptionId || typeof subscriptionId !== 'string' || !subscriptionId.startsWith('sub_')) {
    throw Object.assign(new Error(`Invalid subscription ID format: ${subscriptionId}`), { status: 400 });
  }
  if (effectiveFrom !== 'next_billing_period' && effectiveFrom !== 'immediately') {
    throw Object.assign(new Error(`Invalid effective_from value: ${effectiveFrom}`), { status: 400 });
  }
  const response = await _paddleRequest('POST', `/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
    effective_from: effectiveFrom,
  });
  if (!response?.data?.id) {
    throw new Error(`[Paddle] Subscription cancel response missing data.id for ${subscriptionId}`);
  }
  return response.data;
}

/**
 * Updates a Paddle subscription (e.g. clearing a pending scheduled_change before immediate cancel).
 *
 * Official endpoint: PATCH /subscriptions/{subscription_id}
 * Required API permission: subscription.write
 *
 * @param {string} subscriptionId
 * @param {object} patchBody
 * @returns {Promise<object>}
 */
async function updateSubscription(subscriptionId, patchBody) {
  if (!subscriptionId || typeof subscriptionId !== 'string' || !subscriptionId.startsWith('sub_')) {
    throw Object.assign(new Error(`Invalid subscription ID format: ${subscriptionId}`), { status: 400 });
  }
  const response = await _paddleRequest('PATCH', `/subscriptions/${encodeURIComponent(subscriptionId)}`, patchBody || {});
  if (!response?.data?.id) {
    throw new Error(`[Paddle] Subscription update response missing data.id for ${subscriptionId}`);
  }
  return response.data;
}

/**
 * Internal HTTPS request helper for Paddle API.
 * @private
 */
function _paddleRequest(method, path, body = null) {
  return new Promise((resolve, reject) => {
    const paddleEnv = getPaddleEnvironment();
    const spec = PADDLE_ENV_SPECS[paddleEnv];
    const apiKey = env('PADDLE_API_KEY');
    const host = getPaddleHost();

    if (host !== spec.apiHost || !apiKey.startsWith(spec.apiKeyPrefix)) {
      return reject(Object.assign(
        new Error(`[Paddle] Credential/host mismatch for environment "${paddleEnv}"`),
        { status: 500 }
      ));
    }
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
      return reject(Object.assign(
        new Error('[Paddle] Invalid relative request path'),
        { status: 400 }
      ));
    }

    const headers = {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    };

    const bodyStr = body !== null ? JSON.stringify(body) : null;
    if (bodyStr) headers['Content-Length'] = Buffer.byteLength(bodyStr);

    const options = {
      hostname: host,
      port: 443,
      path,
      method,
      headers,
      timeout: 10000,
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(data ? JSON.parse(data) : null);
          } catch {
            resolve(data);
          }
        } else {
          let errBody;
          try { errBody = JSON.parse(data); } catch { errBody = { raw: data.substring(0, 500) }; }
          const err = new Error(`[Paddle] HTTP ${res.statusCode} on ${method} ${path}: ${errBody?.error?.detail || errBody?.raw || 'Unknown error'}`);
          err.status = res.statusCode;
          err.paddleError = errBody;
          err.paddleCode = errBody?.error?.code || null;
          const retryHeader = res.headers?.['retry-after'];
          if (retryHeader !== undefined) {
            const parsedRetry = Number.parseInt(retryHeader, 10);
            if (Number.isFinite(parsedRetry) && parsedRetry > 0) err.retryAfter = parsedRetry;
          }
          reject(err);
        }
      });
    });

    req.on('timeout', () => {
      const err = new Error(`[Paddle] Request timeout: ${method} ${path}`);
      err.isTimeout = true;
      err.code = 'PADDLE_TIMEOUT';
      req.destroy(err);
    });
    req.on('error', (e) => {
      if (e?.isTimeout) {
        reject(e);
        return;
      }
      const err = new Error(`[Paddle] Network error on ${method} ${path}: ${e.message}`);
      err.isNetworkError = true;
      err.code = 'PADDLE_NETWORK_ERROR';
      reject(err);
    });

    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

module.exports = {
  createCustomer,
  createCheckoutTransaction,
  createCustomerPortalSession,
  cancelSubscription,
  updateSubscription,
  getSubscription,
  getTransaction,
  getPrice,
  getCustomer,
  listCustomersByEmail,
  listSubscriptionsByCustomer,
  listTransactionsByCustomer,
  listAdjustments,
  listRecentSubscriptions,
  listRecentCompletedTransactions,
  resolvePriceId,
  getPaddleHost,
  PADDLE_SANDBOX_HOST,
  PADDLE_PRODUCTION_HOST,
};
