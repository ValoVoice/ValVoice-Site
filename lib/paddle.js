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

  const lastItem = pageData?.[pageData.length - 1];
  const lastId = lastItem?.id || lastItem?.event_id;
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
 * Lists Paddle Billing events from the last 90 days (paginated).
 * Official endpoint: GET /events
 * Required API permission: notification.read
 *
 * @param {object} [opts]
 * @param {string[]} [opts.eventTypes]
 * @param {string} [opts.from]
 * @param {string} [opts.to]
 * @param {string} [opts.filter]
 * @param {number} [opts.perPage=50]
 * @param {number} [opts.maxPages=10]
 * @returns {Promise<object[]>}
 */
async function listEvents(opts = {}) {
  const params = new URLSearchParams();
  if (Array.isArray(opts.eventTypes) && opts.eventTypes.length > 0) {
    params.set('event_type', opts.eventTypes.map((t) => String(t).trim()).filter(Boolean).join(','));
  }
  if (typeof opts.from === 'string' && opts.from.trim()) {
    params.set('from', opts.from.trim());
  }
  if (typeof opts.to === 'string' && opts.to.trim()) {
    params.set('to', opts.to.trim());
  }
  if (typeof opts.filter === 'string' && opts.filter.trim()) {
    params.set('filter', opts.filter.trim());
  }
  const perPage = typeof opts.perPage === 'number' && opts.perPage > 0 ? Math.min(opts.perPage, 200) : 50;
  params.set('per_page', String(perPage));
  const maxPages = typeof opts.maxPages === 'number' && opts.maxPages > 0 ? opts.maxPages : 10;
  return _paddlePaginate(`/events?${params.toString()}`, { maxPages });
}

const VALID_BALANCE_MOVEMENT_TYPES = new Set([
  'sale',
  'refund',
  'credit',
  'chargeback',
  'chargeback_reverse',
  'chargeback_warning',
  'chargeback_warning_reverse',
  'rebate',
  'swift_fee',
]);

function _validateReportFilters(type, filters) {
  if (!Array.isArray(filters)) {
    throw Object.assign(new Error('[Paddle] Report filters must be an array'), { status: 400 });
  }
  if (filters.length > 10) {
    throw Object.assign(new Error('[Paddle] Report filters cannot exceed 10 items'), { status: 400 });
  }
  if (type !== 'payout_reconciliation') {
    return filters;
  }

  for (const f of filters) {
    if (!f || typeof f !== 'object' || Array.isArray(f)) {
      throw Object.assign(new Error('[Paddle] Each report filter must be an object'), { status: 400 });
    }
    const { name, operator, value } = f;
    if (name === 'remittance_reference') {
      if (operator !== null) {
        throw Object.assign(
          new Error('[Paddle] remittance_reference report filter requires operator: null'),
          { status: 400 }
        );
      }
      if (!Array.isArray(value) || value.length !== 1 || typeof value[0] !== 'string' || !value[0].trim()) {
        throw Object.assign(
          new Error('[Paddle] remittance_reference report filter requires value: ["<remittance_reference>"]'),
          { status: 400 }
        );
      }
    } else if (name === 'balance_movement_type') {
      if (operator !== null) {
        throw Object.assign(
          new Error('[Paddle] balance_movement_type report filter requires operator: null'),
          { status: 400 }
        );
      }
      if (!Array.isArray(value) || value.length === 0 || !value.every((v) => VALID_BALANCE_MOVEMENT_TYPES.has(String(v)))) {
        throw Object.assign(
          new Error('[Paddle] balance_movement_type report filter requires an array of valid BalanceMovementType strings'),
          { status: 400 }
        );
      }
    } else if (name === 'transaction_updated_at' || name === 'balance_movement_date') {
      if (operator !== 'gte' && operator !== 'lt') {
        throw Object.assign(
          new Error(`[Paddle] ${name} report filter requires operator "gte" or "lt"`),
          { status: 400 }
        );
      }
      if (typeof value !== 'string' || !value.trim() || Number.isNaN(Date.parse(value))) {
        throw Object.assign(
          new Error(`[Paddle] ${name} report filter requires an RFC-3339 timestamp string`),
          { status: 400 }
        );
      }
    } else {
      throw Object.assign(
        new Error(`[Paddle] Unsupported payout_reconciliation filter name: ${name}`),
        { status: 400 }
      );
    }
  }
  return filters;
}

/**
 * Creates an asynchronous Paddle Billing report (e.g. 'payout_reconciliation').
 * Official endpoint: POST /reports
 * Required API permission: report.write
 *
 * @param {object} [opts]
 * @param {string} [opts.type='payout_reconciliation']
 * @param {Array<{name: string, operator: string|null, value: string|string[]}>} [opts.filters=[]]
 * @returns {Promise<object>}
 */
async function createReport(opts = {}) {
  const type = typeof opts.type === 'string' && opts.type.trim() ? opts.type.trim() : 'payout_reconciliation';
  const rawFilters = opts.filters === undefined ? [] : opts.filters;
  const filters = _validateReportFilters(type, rawFilters);
  const response = await _paddleRequest('POST', '/reports', { type, filters });
  if (!response?.data?.id) {
    throw new Error('[Paddle] Report creation response missing data.id');
  }
  return response.data;
}

/**
 * Retrieves status and metadata for an asynchronous Paddle report.
 * Official endpoint: GET /reports/{report_id}
 * Required API permission: report.read
 *
 * @param {string} reportId
 * @returns {Promise<object>}
 */
async function getReport(reportId) {
  if (!reportId || typeof reportId !== 'string' || !reportId.startsWith('rep_')) {
    throw Object.assign(new Error(`Invalid report ID format: ${reportId}`), { status: 400 });
  }
  const response = await _paddleRequest('GET', `/reports/${encodeURIComponent(reportId)}`);
  if (!response?.data?.id) {
    throw new Error(`[Paddle] No data returned for report ${reportId}`);
  }
  return response.data;
}

/**
 * Retrieves the short-lived download URL for a ready Paddle report.
 * Official endpoint: GET /reports/{report_id}/download-url
 * Required API permission: report.read
 *
 * @param {string} reportId
 * @returns {Promise<{url: string}>}
 */
async function getReportDownloadUrl(reportId) {
  if (!reportId || typeof reportId !== 'string' || !reportId.startsWith('rep_')) {
    throw Object.assign(new Error(`Invalid report ID format: ${reportId}`), { status: 400 });
  }
  const response = await _paddleRequest('GET', `/reports/${encodeURIComponent(reportId)}/download-url`);
  if (!response?.data?.url) {
    throw new Error(`[Paddle] Download URL response missing data.url for report ${reportId}`);
  }
  return response.data;
}

/**
 * Validates that a Paddle report download URL uses HTTPS on an allowed Paddle/storage host,
 * carries no embedded credentials or non-443 ports, and does not target literal/private IPs.
 * @param {string} rawUrl
 * @returns {URL}
 */
function _validateReportDownloadUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw Object.assign(new Error('[Paddle] Report download URL is required'), { status: 400 });
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw Object.assign(new Error('[Paddle] Invalid report download URL'), { status: 400 });
  }
  if (parsed.protocol !== 'https:') {
    throw Object.assign(new Error('[Paddle] Report download URL must use HTTPS'), { status: 400 });
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('[Paddle] Report download URL must not contain credentials'), { status: 400 });
  }
  if (parsed.port && parsed.port !== '443') {
    throw Object.assign(new Error('[Paddle] Report download URL must use standard HTTPS port 443'), { status: 400 });
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || /^[\d.]+$/.test(host) || host.includes(':') || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw Object.assign(new Error(`[Paddle] Disallowed report download host: ${host}`), { status: 400 });
  }
  const isAllowedHost = (
    host === 'reports.paddle.com' ||
    host === 'sandbox-reports.paddle.com' ||
    host === 'storage.googleapis.com' ||
    /^([a-z0-9-]+\.)*s3(?:[.-][a-z0-9-]+)?\.amazonaws\.com$/.test(host) ||
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.r2\.cloudflarestorage\.com$/.test(host)
  );
  if (!isAllowedHost) {
    throw Object.assign(new Error(`[Paddle] Unexpected report download host: ${host}`), { status: 400 });
  }
  return parsed;
}

const REPORT_REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

/**
 * Downloads the CSV payload from a temporary Paddle report download URL.
 * Supports bounded HTTPS redirects (validating every hop against SSRF rules) and
 * never sends PADDLE_API_KEY Authorization headers to any host.
 *
 * @param {string} downloadUrl
 * @param {object} [opts]
 * @param {number} [opts.maxBytes=10485760]
 * @param {number} [opts.maxRedirects=3]
 * @returns {Promise<string>}
 */
function downloadReportCsv(downloadUrl, opts = {}) {
  const maxBytes = typeof opts.maxBytes === 'number' && opts.maxBytes > 0 ? opts.maxBytes : 10 * 1024 * 1024;
  const maxRedirects = typeof opts.maxRedirects === 'number' && opts.maxRedirects >= 0
    ? Math.min(opts.maxRedirects, 5)
    : 3;

  function fetchHop(currentUrl, hopsRemaining) {
    return new Promise((resolve, reject) => {
      let parsed;
      try {
        parsed = _validateReportDownloadUrl(currentUrl);
      } catch (err) {
        return reject(err);
      }

      const req = https.request({
        hostname: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 443,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          'Accept': 'text/csv, text/plain, */*',
        },
        timeout: 15000,
      }, (res) => {
        if (REPORT_REDIRECT_STATUS_CODES.has(res.statusCode)) {
          if (typeof res.resume === 'function') res.resume();
          if (hopsRemaining <= 0) {
            return reject(Object.assign(
              new Error('[Paddle] Too many redirects while downloading report CSV'),
              { status: 502 }
            ));
          }
          const location = res.headers?.location;
          if (!location || typeof location !== 'string' || !location.trim()) {
            return reject(Object.assign(
              new Error(`[Paddle] Report CSV redirect (${res.statusCode}) missing Location header`),
              { status: 502 }
            ));
          }
          let nextUrl;
          try {
            nextUrl = new URL(location.trim(), parsed.toString()).toString();
          } catch {
            return reject(Object.assign(
              new Error('[Paddle] Invalid redirect Location URL on report CSV download'),
              { status: 400 }
            ));
          }
          return fetchHop(nextUrl, hopsRemaining - 1).then(resolve, reject);
        }

        if (res.statusCode < 200 || res.statusCode >= 300) {
          if (typeof res.resume === 'function') res.resume();
          const err = new Error(`[Paddle] Report CSV download returned HTTP ${res.statusCode}`);
          err.status = res.statusCode;
          err.isUpstreamError = true;
          err.upstreamService = 'paddle';
          return reject(err);
        }

        const chunks = [];
        let totalBytes = 0;
        res.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          totalBytes += buf.length;
          if (totalBytes > maxBytes) {
            req.destroy(Object.assign(new Error('[Paddle] Report CSV exceeded max byte limit'), { status: 502 }));
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          resolve(Buffer.concat(chunks).toString('utf8'));
        });
      });

      req.on('timeout', () => {
        const err = new Error('[Paddle] Report CSV download timeout');
        err.isTimeout = true;
        err.isUpstreamError = true;
        err.upstreamService = 'paddle';
        err.code = 'PADDLE_TIMEOUT';
        req.destroy(err);
      });
      req.on('error', (e) => {
        if (e?.isTimeout || e?.status) {
          reject(e);
          return;
        }
        const err = new Error(`[Paddle] Report CSV network error: ${e.message}`);
        err.isNetworkError = true;
        err.isUpstreamError = true;
        err.upstreamService = 'paddle';
        err.code = 'PADDLE_NETWORK_ERROR';
        reject(err);
      });
      req.end();
    });
  }

  return fetchHop(downloadUrl, maxRedirects);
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
          err.isUpstreamError = true;
          err.upstreamService = 'paddle';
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
      err.isUpstreamError = true;
      err.upstreamService = 'paddle';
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
      err.isUpstreamError = true;
      err.upstreamService = 'paddle';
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
  listEvents,
  createReport,
  getReport,
  getReportDownloadUrl,
  downloadReportCsv,
  resolvePriceId,
  getPaddleHost,
  PADDLE_SANDBOX_HOST,
  PADDLE_PRODUCTION_HOST,
};
