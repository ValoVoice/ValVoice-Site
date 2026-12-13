/**
 * ValVoice — Phase 7 Live-Compatible Billing Architecture Tests
 *
 * Strictly uses synthetic test credentials (zero real keys/tokens/secrets).
 * Verifies:
 *   1. Sandbox credential & config validation (preserved default)
 *   2. Production credential & config validation (live-compatible)
 *   3. Unknown/missing environment & secret redaction invariants
 *   4. Cross-environment API key rejection & outbound host guard
 *   5. Client token prefix validation across server, /api/config, and js/valvoice-checkout.js
 *   6. Price & product allowlist separation across Sandbox and Live (no pri_ env-guessing)
 *   7. Webhook secret sanity, rotation, and environment collision rejection
 *   8. Preserved Ed25519 token issuer and checkout/entitlement compatibility
 */

'use strict';

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { publicKey: TEST_PUB, privateKey: TEST_PRIV } = crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const SANDBOX_WEBHOOK_SECRET = 'pdl_ntfset_synthetic_sandbox_secret_00000001';
const SANDBOX_ROTATION_SECRET = 'pdl_ntfset_synthetic_sandbox_secret_00000002';
const LIVE_WEBHOOK_SECRET = 'pdl_ntfset_synthetic_live_secret_000000000001';

const LIVE_ROTATION_SECRET = 'pdl_ntfset_synthetic_live_secret_000000000002';

const SANDBOX_PRICES = {
  monthly: 'pri_01synthetic_sandbox_monthly',
  annual: 'pri_01synthetic_sandbox_annual',
  lifetime: 'pri_01synthetic_sandbox_lifetime',
};
const LIVE_PRICES = {
  monthly: 'pri_01synthetic_live_monthly',
  annual: 'pri_01synthetic_live_annual',
  lifetime: 'pri_01synthetic_live_lifetime',
};

const SANDBOX_PRODUCTS = 'pro_01synthetic_sandbox_pro,pro_01synthetic_sandbox_lifetime';
const LIVE_PRODUCTS = 'pro_01synthetic_live_pro,pro_01synthetic_live_lifetime';

const BASE_SANDBOX_ENV = {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_ANON_KEY: 'synthetic_anon_key',
  SUPABASE_SERVICE_ROLE_KEY: 'synthetic_service_role_secret_do_not_expose',
  PADDLE_ENVIRONMENT: 'sandbox',
  PADDLE_API_KEY: 'pdl_sdbx_synthetic_api_key_do_not_expose',
  PADDLE_CLIENT_TOKEN: 'test_synthetic_sandbox_client_token',
  PADDLE_WEBHOOK_SECRET_KEY: SANDBOX_WEBHOOK_SECRET,
  PADDLE_PRICE_MONTHLY: SANDBOX_PRICES.monthly,
  PADDLE_PRICE_ANNUAL: SANDBOX_PRICES.annual,
  PADDLE_PRICE_LIFETIME: SANDBOX_PRICES.lifetime,
  ED25519_PRIVATE_KEY_PEM: TEST_PRIV,
  ED25519_PUBLIC_KEY_PEM: TEST_PUB,
  ENTITLEMENT_TOKEN_TTL_SECONDS: '604800',
};

const FULL_LIVE_OVERRIDES = {
  VERCEL_ENV: 'production',
  PADDLE_ENVIRONMENT: 'production',
  PADDLE_API_KEY: 'pdl_live_synthetic_api_key_do_not_expose',
  PADDLE_CLIENT_TOKEN: 'live_synthetic_client_token',
  PADDLE_WEBHOOK_SECRET_KEY: LIVE_WEBHOOK_SECRET,
  PADDLE_LIVE_WEBHOOK_SECRET_KEY: LIVE_WEBHOOK_SECRET,
  PADDLE_LIVE_PRICE_MONTHLY: LIVE_PRICES.monthly,
  PADDLE_LIVE_PRICE_ANNUAL: LIVE_PRICES.annual,
  PADDLE_LIVE_PRICE_LIFETIME: LIVE_PRICES.lifetime,
  PADDLE_LIVE_ALLOWED_PRODUCT_IDS: LIVE_PRODUCTS,
};

const ALL_MANAGED_ENV_KEYS = [
  ...Object.keys(BASE_SANDBOX_ENV),
  'PADDLE_SANDBOX_API_KEY',
  'PADDLE_LIVE_API_KEY',
  'PADDLE_SANDBOX_WEBHOOK_SECRET_KEY',
  'PADDLE_WEBHOOK_SECRET_KEY_SANDBOX',
  'PADDLE_SANDBOX_WEBHOOK_SECRET_KEY_PREVIOUS',
  'PADDLE_SANDBOX_WEBHOOK_SECRET_KEY_OLD',
  'PADDLE_SANDBOX_WEBHOOK_SECRET_KEYS',
  'PADDLE_LIVE_WEBHOOK_SECRET_KEY',
  'PADDLE_WEBHOOK_SECRET_KEY_LIVE',
  'PADDLE_LIVE_WEBHOOK_SECRET_KEY_PREVIOUS',
  'PADDLE_LIVE_WEBHOOK_SECRET_KEY_OLD',
  'PADDLE_LIVE_WEBHOOK_SECRET_KEYS',
  'PADDLE_WEBHOOK_SECRET_KEY_PREVIOUS',
  'PADDLE_WEBHOOK_SECRET_KEY_OLD',
  'PADDLE_WEBHOOK_SECRET_KEYS',
  'PADDLE_SANDBOX_PRICE_MONTHLY',
  'PADDLE_SANDBOX_PRICE_ANNUAL',
  'PADDLE_SANDBOX_PRICE_LIFETIME',
  'PADDLE_LIVE_PRICE_MONTHLY',
  'PADDLE_LIVE_PRICE_ANNUAL',
  'PADDLE_LIVE_PRICE_LIFETIME',
  'PADDLE_ALLOWED_PRODUCT_IDS',
  'PADDLE_PRODUCT_ID',
  'PADDLE_PRODUCT_PRO',
  'PADDLE_PRODUCT_MONTHLY',
  'PADDLE_PRODUCT_ANNUAL',
  'PADDLE_PRODUCT_LIFETIME',
  'PADDLE_SANDBOX_ALLOWED_PRODUCT_IDS',
  'PADDLE_LIVE_ALLOWED_PRODUCT_IDS',
  'PADDLE_SANDBOX_CARD_ONLY_EMAILS',
  'VERCEL_ENV',
  'VERCEL_TARGET_ENV',
];

function applyEnv(overrides = {}) {
  for (const k of ALL_MANAGED_ENV_KEYS) {
    delete process.env[k];
  }
  Object.assign(process.env, BASE_SANDBOX_ENV, overrides);
}

applyEnv();

const envLib = require('../lib/env');
const paddleLib = require('../lib/paddle');
const webhookLib = require('../lib/webhook');
const entitlementsLib = require('../lib/entitlements');
const tokenLib = require('../lib/token');
const configHandler = require('../api/config');

function invokeConfigHandler(method = 'GET') {
  return new Promise((resolve) => {
    const headers = {};
    let body = '';
    const req = { method };
    const res = {
      statusCode: 200,
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      end(chunk) {
        if (chunk) body += chunk;
        let parsed = null;
        try { parsed = JSON.parse(body); } catch { parsed = body; }
        resolve({ status: res.statusCode, headers, body: parsed, rawBody: body });
      },
    };
    configHandler(req, res);
  });
}

function buildPaddleSignature(rawBody, secret, ts = Math.floor(Date.now() / 1000)) {
  const h1 = crypto.createHmac('sha256', secret).update(`${ts}:${rawBody}`, 'utf8').digest('hex');
  return `ts=${ts};h1=${h1}`;
}

function runCheckoutModuleInBrowserVm({
  configResponse,
  checkoutResponse = { transaction_id: 'txn_mock_123' },
  paddleLoaded = true,
  hasEnvironmentApi = true,
}) {
  const checkoutPath = path.join(__dirname, '..', 'js', 'valvoice-checkout.js');
  const checkoutSrc = fs.readFileSync(checkoutPath, 'utf-8');

  const domById = new Map();
  const appendedNodes = [];
  const paddleCalls = [];
  const fetchCalls = [];
  let paddleEnvSetValue = null;
  let paddleInitConfig = null;
  let authenticated = true;

  function makeEl(id, tag = 'div') {
    const el = {
      id,
      tagName: tag.toUpperCase(),
      textContent: '',
      className: '',
      disabled: false,
      style: {},
      classList: {
        _set: new Set(),
        add(c) { this._set.add(c); },
        remove(c) { this._set.delete(c); },
        contains(c) { return this._set.has(c); },
      },
      appendChild(child) {
        appendedNodes.push(child);
        if (!this.textContent) this.textContent = child.textContent || '';
        else this.textContent += child.textContent || '';
      },
    };
    if (id) domById.set(id, el);
    return el;
  }

  const sandbox = {
    console: { log: () => {}, warn: () => {}, error: () => {} },
    setTimeout: () => 1,
    clearTimeout: () => {},
    encodeURIComponent,
    document: {
      readyState: 'loading',
      addEventListener: () => {},
      getElementById: (id) => domById.get(id) || null,
      createElement: (tag) => makeEl(null, tag),
      body: {
        appendChild(node) {
          appendedNodes.push(node);
          if (node.id) domById.set(node.id, node);
        },
      },
    },
    fetch: async (url, opts) => {
      fetchCalls.push({ url, opts });
      return {
        ok: true,
        status: 200,
        json: async () => checkoutResponse,
      };
    },
    window: {
      location: { href: '' },
      ValVoiceAuth: {
        init: async () => configResponse,
        isAuthenticated: () => authenticated,
        getAccessToken: () => 'mock_supabase_jwt',
        showModal: () => {},
      },
    },
  };

  sandbox.ValVoiceAuth = sandbox.window.ValVoiceAuth;

  if (paddleLoaded) {
    sandbox.window.Paddle = {
      Environment: hasEnvironmentApi
        ? {
            set(envName) {
              paddleEnvSetValue = envName;
              paddleCalls.push({ fn: 'Environment.set', arg: envName });
            },
          }
        : {},
      Initialize(cfg) {
        paddleInitConfig = cfg;
        paddleCalls.push({ fn: 'Initialize', token: cfg?.token });
      },
      Checkout: {
        open(opts) {
          paddleCalls.push({ fn: 'Checkout.open', opts });
        },
      },
    };
    sandbox.Paddle = sandbox.window.Paddle;
  }

  vm.runInNewContext(checkoutSrc, sandbox);

  return {
    checkout: sandbox.window.ValVoiceCheckout,
    getState: () => ({
      paddleEnvSetValue,
      paddleInitConfig,
      paddleCalls: [...paddleCalls],
      fetchCalls: [...fetchCalls],
      toastText: domById.get('checkout-toast')?.textContent || '',
      appendedNodes,
    }),
    setAuthenticated: (v) => { authenticated = v; },
  };
}

describe('Phase 7 — Live-Compatible Billing Architecture (Sandbox Locked)', () => {
  let savedEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
    applyEnv();
    envLib._resetForTest();
  });

  afterEach(() => {
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    Object.assign(process.env, savedEnv);
    envLib._resetForTest();
  });

  test('1. Sandbox credentials validate and preserve Sandbox host and price mapping', () => {
    applyEnv({ PADDLE_ENVIRONMENT: '  Sandbox  ' });
    envLib._resetForTest();

    assert.doesNotThrow(() => envLib.validateEnv());
    assert.equal(envLib.getPaddleEnvironment(), 'sandbox');
    assert.equal(paddleLib.getPaddleHost(), paddleLib.PADDLE_SANDBOX_HOST);
    assert.equal(paddleLib.getPaddleHost(), 'sandbox-api.paddle.com');
    assert.equal(paddleLib.resolvePriceId('monthly'), SANDBOX_PRICES.monthly);
    assert.equal(paddleLib.resolvePriceId('annual'), SANDBOX_PRICES.annual);
    assert.equal(paddleLib.resolvePriceId('lifetime'), SANDBOX_PRICES.lifetime);
  });

  test('2. Production requires explicit Live catalog and webhook config and rejects generic fallback', () => {
    // Missing explicit PADDLE_LIVE_WEBHOOK_SECRET_KEY / PADDLE_LIVE_PRICE_* fails closed even if generic vars exist
    applyEnv({
      VERCEL_ENV: 'production',
      PADDLE_ENVIRONMENT: 'production',
      PADDLE_API_KEY: 'pdl_live_synthetic_api_key_do_not_expose',
      PADDLE_CLIENT_TOKEN: 'live_synthetic_client_token',
      PADDLE_WEBHOOK_SECRET_KEY: LIVE_WEBHOOK_SECRET,
      PADDLE_PRICE_MONTHLY: LIVE_PRICES.monthly,
      PADDLE_PRICE_ANNUAL: LIVE_PRICES.annual,
      PADDLE_PRICE_LIFETIME: LIVE_PRICES.lifetime,
      PADDLE_ALLOWED_PRODUCT_IDS: LIVE_PRODUCTS,
    });
    envLib._resetForTest();
    assert.throws(() => envLib.validateEnv(), /Environment configuration error/);

    // Explicit PADDLE_LIVE_PRICE_* & PADDLE_LIVE_WEBHOOK_SECRET_KEY WITHOUT PADDLE_LIVE_ALLOWED_PRODUCT_IDS fails closed
    applyEnv({
      ...FULL_LIVE_OVERRIDES,
      PADDLE_LIVE_ALLOWED_PRODUCT_IDS: '',
    });
    envLib._resetForTest();
    assert.throws(() => envLib.validateEnv(), /Explicit Live product allowlist/);

    // Complete explicit Live configuration validates cleanly
    applyEnv(FULL_LIVE_OVERRIDES);
    envLib._resetForTest();

    assert.doesNotThrow(() => envLib.validateEnv());
    assert.equal(envLib.getPaddleEnvironment(), 'production');
    assert.equal(paddleLib.getPaddleHost(), paddleLib.PADDLE_PRODUCTION_HOST);
    assert.equal(paddleLib.getPaddleHost(), 'api.paddle.com');
    assert.equal(paddleLib.resolvePriceId('monthly'), LIVE_PRICES.monthly);
    assert.equal(paddleLib.resolvePriceId('annual'), LIVE_PRICES.annual);
    assert.equal(paddleLib.resolvePriceId('lifetime'), LIVE_PRICES.lifetime);
  });

  test('3. Unknown/missing environment fails closed and redacts secret values', () => {
    for (const badEnv of ['', '   ', 'staging', 'live', 'dev', 'prod']) {
      applyEnv({ PADDLE_ENVIRONMENT: badEnv });
      envLib._resetForTest();
      assert.throws(() => envLib.validateEnv(), /PADDLE_ENVIRONMENT/);
    }

    // Secret values never leak into validation errors
    applyEnv({
      VERCEL_ENV: 'production',
      PADDLE_ENVIRONMENT: 'production',
      PADDLE_API_KEY: 'pdl_sdbx_ultra_secret_should_never_leak',
      PADDLE_CLIENT_TOKEN: 'test_client_tok_should_not_leak',
    });
    envLib._resetForTest();
    assert.throws(
      () => envLib.validateEnv(),
      (err) => {
        assert.ok(!err.message.includes('pdl_sdbx_ultra_secret_should_never_leak'));
        assert.ok(!err.message.includes(BASE_SANDBOX_ENV.SUPABASE_SERVICE_ROLE_KEY));
        return true;
      }
    );

    // Missing sensitive vars remain redacted in validateEnv() error messages
    applyEnv();
    delete process.env.PADDLE_API_KEY;
    delete process.env.PADDLE_WEBHOOK_SECRET_KEY;
    envLib._resetForTest();
    assert.throws(
      () => envLib.validateEnv(),
      (err) => err.message.includes('sensitive variable(s) missing (names redacted)') &&
        !err.message.includes('PADDLE_API_KEY') &&
        !err.message.includes('PADDLE_WEBHOOK_SECRET_KEY')
    );
  });

  test('4. Rejects cross-environment API keys and enforces host/prefix guard on outbound requests', async () => {
    // Production API key in sandbox env
    applyEnv({
      PADDLE_ENVIRONMENT: 'sandbox',
      PADDLE_API_KEY: 'pdl_live_wrong_env_key',
    });
    envLib._resetForTest();
    assert.throws(() => envLib.validateEnv(), /PADDLE_API_KEY prefix is invalid/);

    // Sandbox API key in production env
    applyEnv({
      ...FULL_LIVE_OVERRIDES,
      PADDLE_API_KEY: 'pdl_sdbx_wrong_env_key',
    });
    envLib._resetForTest();
    assert.throws(() => envLib.validateEnv(), /PADDLE_API_KEY prefix is invalid/);

    // Arbitrary legacy / non-Paddle key rejected
    applyEnv({
      PADDLE_ENVIRONMENT: 'sandbox',
      PADDLE_API_KEY: 'test-paddle-api-key',
    });
    envLib._resetForTest();
    assert.throws(() => envLib.validateEnv(), /PADDLE_API_KEY prefix is invalid/);

    // Defense-in-depth inside _paddleRequest rejects runtime key/host divergence before https.request
    applyEnv();
    envLib._resetForTest();
    envLib.validateEnv();
    process.env.PADDLE_API_KEY = 'pdl_live_tampered_after_startup';
    await assert.rejects(
      () => paddleLib.getSubscription('sub_test_guard'),
      (err) => err.status === 500 && /Credential\/host mismatch/.test(err.message)
    );
  });

  test('5a. Client token prefix validation enforced on server and /api/config without token leakage', async () => {
    // Server validateEnv rejects live_ token in sandbox and test_ token in production
    applyEnv({ PADDLE_ENVIRONMENT: 'sandbox', PADDLE_CLIENT_TOKEN: 'live_wrong_prefix' });
    envLib._resetForTest();
    assert.throws(
      () => envLib.validateEnv(),
      (err) => /PADDLE_CLIENT_TOKEN/.test(err.message) && !err.message.includes('live_wrong_prefix')
    );

    applyEnv({
      ...FULL_LIVE_OVERRIDES,
      PADDLE_CLIENT_TOKEN: 'test_wrong_prefix',
    });
    envLib._resetForTest();
    assert.throws(
      () => envLib.validateEnv(),
      (err) => /PADDLE_CLIENT_TOKEN/.test(err.message) && !err.message.includes('test_wrong_prefix')
    );

    // /api/config accepts valid sandbox config
    applyEnv({ PADDLE_ENVIRONMENT: '  Sandbox ', PADDLE_CLIENT_TOKEN: '  test_public_sbx_tok  ' });
    let res = await invokeConfigHandler('GET');
    assert.equal(res.status, 200);
    assert.equal(res.body.paddleEnvironment, 'sandbox');
    assert.equal(res.body.paddleClientToken, 'test_public_sbx_tok');

    // /api/config accepts valid production config
    applyEnv({ VERCEL_ENV: 'production', PADDLE_ENVIRONMENT: 'production', PADDLE_CLIENT_TOKEN: 'live_public_prod_tok' });
    res = await invokeConfigHandler('GET');
    assert.equal(res.status, 200);
    assert.equal(res.body.paddleEnvironment, 'production');
    assert.equal(res.body.paddleClientToken, 'live_public_prod_tok');

    // /api/config fails closed with 500 on mismatched token/env or unknown env without leaking token
    applyEnv({ PADDLE_ENVIRONMENT: 'sandbox', PADDLE_CLIENT_TOKEN: 'live_secret_mismatch_tok' });
    res = await invokeConfigHandler('GET');
    assert.equal(res.status, 500);
    assert.equal(res.body.error, 'Server configuration invalid');
    assert.ok(!res.rawBody.includes('live_secret_mismatch_tok'));

    applyEnv({ PADDLE_ENVIRONMENT: 'live', PADDLE_CLIENT_TOKEN: 'live_tok_bad_env_name' });
    res = await invokeConfigHandler('GET');
    assert.equal(res.status, 500);
    assert.equal(res.body.error, 'Server configuration invalid');
  });

  test('5b. Frontend js/valvoice-checkout.js initializes Sandbox & Live accurately and fails closed on mismatch', async () => {
    // Sandbox mode
    const sbxVm = runCheckoutModuleInBrowserVm({
      configResponse: { paddleEnvironment: 'sandbox', paddleClientToken: 'test_frontend_sbx_123' },
    });
    await sbxVm.checkout.init();
    assert.deepEqual(sbxVm.getState().paddleCalls, [
      { fn: 'Environment.set', arg: 'sandbox' },
      { fn: 'Initialize', token: 'test_frontend_sbx_123' },
    ]);

    // Production mode
    const liveVm = runCheckoutModuleInBrowserVm({
      configResponse: { paddleEnvironment: 'production', paddleClientToken: 'live_frontend_prod_123' },
    });
    await liveVm.checkout.init();
    assert.deepEqual(liveVm.getState().paddleCalls, [
      { fn: 'Environment.set', arg: 'production' },
      { fn: 'Initialize', token: 'live_frontend_prod_123' },
    ]);

    // Mismatched / invalid combinations never initialize Paddle and never fall back silently
    const badConfigs = [
      { paddleEnvironment: 'sandbox', paddleClientToken: 'live_wrong_prefix' },
      { paddleEnvironment: 'production', paddleClientToken: 'test_wrong_prefix' },
      { paddleEnvironment: 'staging', paddleClientToken: 'test_valid_prefix' },
      { paddleEnvironment: undefined, paddleClientToken: 'test_valid_prefix' },
      { paddleEnvironment: 'sandbox', paddleClientToken: '' },
      { paddleEnvironment: 'sandbox', paddleClientToken: 'test_' },
    ];

    for (const badConfig of badConfigs) {
      const badVm = runCheckoutModuleInBrowserVm({ configResponse: badConfig });
      await assert.rejects(() => badVm.checkout.init(), /checkout disabled/);
      await badVm.checkout.startCheckout('monthly');
      const state = badVm.getState();
      assert.equal(state.paddleCalls.length, 0, 'Must never call Paddle.Environment.set or Paddle.Initialize on bad config');
      assert.equal(state.fetchCalls.length, 0, 'Must never call /api/checkout/create on bad config');
      assert.match(state.toastText, /checkout disabled/);
    }
  });

  test('6. Separates price and product allowlists by environment without assuming pri_ encodes env', async () => {
    // Configure both sandbox and live catalogs explicitly in env
    applyEnv({
      PADDLE_ENVIRONMENT: 'sandbox',
      PADDLE_SANDBOX_PRICE_MONTHLY: SANDBOX_PRICES.monthly,
      PADDLE_SANDBOX_PRICE_ANNUAL: SANDBOX_PRICES.annual,
      PADDLE_SANDBOX_PRICE_LIFETIME: SANDBOX_PRICES.lifetime,
      PADDLE_SANDBOX_ALLOWED_PRODUCT_IDS: SANDBOX_PRODUCTS,
      PADDLE_LIVE_PRICE_MONTHLY: LIVE_PRICES.monthly,
      PADDLE_LIVE_PRICE_ANNUAL: LIVE_PRICES.annual,
      PADDLE_LIVE_PRICE_LIFETIME: LIVE_PRICES.lifetime,
      PADDLE_LIVE_ALLOWED_PRODUCT_IDS: LIVE_PRODUCTS,
    });
    envLib._resetForTest();
    assert.doesNotThrow(() => envLib.validateEnv());

    // Accepts sandbox price & product in sandbox
    const okSandbox = await entitlementsLib.validatePaddleItems({
      items: [{ price: { id: SANDBOX_PRICES.monthly, product_id: 'pro_01synthetic_sandbox_pro' } }],
    });
    assert.equal(okSandbox.valid, true);
    assert.equal(okSandbox.plan, 'monthly');

    // Rejects live price in sandbox even though it starts with pri_
    const livePriceInSbx = await entitlementsLib.validatePaddleItems({
      items: [{ price: { id: LIVE_PRICES.monthly, product_id: 'pro_01synthetic_sandbox_pro' } }],
    });
    assert.equal(livePriceInSbx.valid, false);
    assert.equal(livePriceInSbx.reason, 'cross_environment_price_id');

    // Rejects live product paired with sandbox price in sandbox
    const liveProdInSbx = await entitlementsLib.validatePaddleItems({
      items: [{ price: { id: SANDBOX_PRICES.monthly, product_id: 'pro_01synthetic_live_pro' } }],
    });
    assert.equal(liveProdInSbx.valid, false);
    assert.equal(liveProdInSbx.reason, 'cross_environment_product_id');

    // Switch to production -> accepts live catalog & rejects sandbox price/product (both explicit & stale generic)
    applyEnv({
      ...FULL_LIVE_OVERRIDES,
      PADDLE_PRICE_MONTHLY: SANDBOX_PRICES.monthly,
      PADDLE_ALLOWED_PRODUCT_IDS: SANDBOX_PRODUCTS,
      PADDLE_SANDBOX_PRICE_MONTHLY: SANDBOX_PRICES.monthly,
      PADDLE_SANDBOX_PRICE_ANNUAL: SANDBOX_PRICES.annual,
      PADDLE_SANDBOX_PRICE_LIFETIME: SANDBOX_PRICES.lifetime,
      PADDLE_SANDBOX_ALLOWED_PRODUCT_IDS: SANDBOX_PRODUCTS,
      PADDLE_SANDBOX_WEBHOOK_SECRET_KEY: SANDBOX_WEBHOOK_SECRET,
      PADDLE_WEBHOOK_SECRET_KEY: SANDBOX_WEBHOOK_SECRET,
    });
    envLib._resetForTest();
    assert.doesNotThrow(() => envLib.validateEnv());
    assert.equal(paddleLib.resolvePriceId('monthly'), LIVE_PRICES.monthly);

    const okLive = await entitlementsLib.validatePaddleItems({
      items: [{ price: { id: LIVE_PRICES.lifetime, product_id: 'pro_01synthetic_live_lifetime' } }],
    });
    assert.equal(okLive.valid, true);
    assert.equal(okLive.isLifetime, true);

    const sbxPriceInLive = await entitlementsLib.validatePaddleItems({
      items: [{ price: { id: SANDBOX_PRICES.monthly, product_id: 'pro_01synthetic_live_pro' } }],
    });
    assert.equal(sbxPriceInLive.valid, false);
    assert.equal(sbxPriceInLive.reason, 'cross_environment_price_id');

    const sbxProdInLive = await entitlementsLib.validatePaddleItems({
      items: [{ price: { id: LIVE_PRICES.monthly, product_id: 'pro_01synthetic_sandbox_pro' } }],
    });
    assert.equal(sbxProdInLive.valid, false);
    assert.equal(sbxProdInLive.reason, 'cross_environment_product_id');

    // validatePaddleItems fails closed in production even without calling validateEnv() first if Live catalog is incomplete
    applyEnv({
      VERCEL_ENV: 'production',
      PADDLE_ENVIRONMENT: 'production',
      PADDLE_API_KEY: 'pdl_live_synthetic_api_key_do_not_expose',
      PADDLE_CLIENT_TOKEN: 'live_synthetic_client_token',
      PADDLE_PRICE_MONTHLY: SANDBOX_PRICES.monthly,
      PADDLE_ALLOWED_PRODUCT_IDS: SANDBOX_PRODUCTS,
    });
    const incompleteLive = await entitlementsLib.validatePaddleItems({
      items: [{ price: { id: SANDBOX_PRICES.monthly, product_id: 'pro_01synthetic_sandbox_pro' } }],
    });
    assert.equal(incompleteLive.valid, false);
    assert.equal(incompleteLive.reason, 'incomplete_production_catalog');

    // Active price colliding with opposing env fails validateEnv() cleanly
    applyEnv({
      PADDLE_ENVIRONMENT: 'sandbox',
      PADDLE_PRICE_MONTHLY: LIVE_PRICES.monthly,
      PADDLE_LIVE_PRICE_MONTHLY: LIVE_PRICES.monthly,
    });
    envLib._resetForTest();
    assert.throws(() => envLib.validateEnv(), /collides with opposing environment catalog/);

    // Duplicate price IDs across tiers rejected
    applyEnv({
      PADDLE_PRICE_MONTHLY: SANDBOX_PRICES.monthly,
      PADDLE_PRICE_ANNUAL: SANDBOX_PRICES.monthly,
    });
    envLib._resetForTest();
    assert.throws(() => envLib.validateEnv(), /must be distinct across monthly, annual, and lifetime/);
  });

  test('7. Rejects webhook secret collisions, ambiguity, pasted keys, and cross-env webhook signatures', () => {
    // Rejects webhook secret colliding with opposing env
    applyEnv({
      PADDLE_ENVIRONMENT: 'sandbox',
      PADDLE_WEBHOOK_SECRET_KEY: LIVE_WEBHOOK_SECRET,
      PADDLE_LIVE_WEBHOOK_SECRET_KEY: LIVE_WEBHOOK_SECRET,
    });
    envLib._resetForTest();
    assert.throws(() => envLib.validateEnv(), /collides with opposing environment webhook secret/);

    // Rejects ambiguous undeclared generic webhook secret conflicting with Live secret in production
    applyEnv({
      ...FULL_LIVE_OVERRIDES,
      PADDLE_WEBHOOK_SECRET_KEY: 'pdl_ntfset_undeclared_mystery_secret_0001',
    });
    envLib._resetForTest();
    assert.throws(() => envLib.validateEnv(), /Ambiguous webhook secret configuration/);

    // Leftover generic PADDLE_WEBHOOK_SECRET_KEY_PREVIOUS never validates in production and triggers ambiguity check
    applyEnv({
      ...FULL_LIVE_OVERRIDES,
      PADDLE_WEBHOOK_SECRET_KEY_PREVIOUS: SANDBOX_ROTATION_SECRET,
    });
    envLib._resetForTest();
    assert.throws(() => envLib.validateEnv(), /Ambiguous webhook secret configuration/);

    // Rejects getWebhookSecrets() call at runtime if rotation secret matches opposing env
    applyEnv({
      PADDLE_ENVIRONMENT: 'sandbox',
      PADDLE_WEBHOOK_SECRET_KEY: SANDBOX_WEBHOOK_SECRET,
      PADDLE_LIVE_WEBHOOK_SECRET_KEY: LIVE_WEBHOOK_SECRET,
    });
    envLib._resetForTest();
    envLib.validateEnv();
    process.env.PADDLE_WEBHOOK_SECRET_KEY_PREVIOUS = LIVE_WEBHOOK_SECRET;
    assert.throws(
      () => webhookLib.getWebhookSecrets(),
      (err) => err.status === 500 && err.code === 'WEBHOOK_ENVIRONMENT_MISMATCH'
    );

    // Rejects accidentally pasted API keys or client tokens in PADDLE_WEBHOOK_SECRET_KEY
    for (const pasted of ['pdl_sdbx_accidentally_pasted', 'pdl_live_accidentally_pasted', 'test_accidentally_pasted', 'live_accidentally_pasted']) {
      applyEnv({ PADDLE_WEBHOOK_SECRET_KEY: pasted });
      envLib._resetForTest();
      assert.throws(() => envLib.validateEnv(), /must be a webhook secret, not an API key or client token/);
    }

    // Valid pdl_ntfset_ signature succeeds in Sandbox with rotation, opposing Live signature fails 403
    applyEnv({
      PADDLE_ENVIRONMENT: 'sandbox',
      PADDLE_WEBHOOK_SECRET_KEY: SANDBOX_WEBHOOK_SECRET,
      PADDLE_WEBHOOK_SECRET_KEY_PREVIOUS: SANDBOX_ROTATION_SECRET,
      PADDLE_LIVE_WEBHOOK_SECRET_KEY: LIVE_WEBHOOK_SECRET,
    });
    envLib._resetForTest();
    const rawBody = JSON.stringify({
      event_id: 'evt_phase7_verify_1',
      event_type: 'subscription.activated',
      occurred_at: new Date().toISOString(),
      data: { id: 'sub_1' },
    });

    const sigPrimarySbx = buildPaddleSignature(rawBody, SANDBOX_WEBHOOK_SECRET);
    assert.equal(webhookLib.verifyPaddleWebhook(rawBody, sigPrimarySbx).valid, true);

    const sigRotatedSbx = buildPaddleSignature(rawBody, SANDBOX_ROTATION_SECRET);
    assert.equal(webhookLib.verifyPaddleWebhook(rawBody, sigRotatedSbx).valid, true);

    const sigLiveInSbx = buildPaddleSignature(rawBody, LIVE_WEBHOOK_SECRET);
    assert.throws(
      () => webhookLib.verifyPaddleWebhook(rawBody, sigLiveInSbx),
      (err) => err.status === 403 && err.code === 'INVALID_SIGNATURE'
    );

    // In Production mode, Live & Live-rotation secrets pass while Sandbox-signed event fails 403
    applyEnv({
      ...FULL_LIVE_OVERRIDES,
      PADDLE_SANDBOX_WEBHOOK_SECRET_KEY: SANDBOX_WEBHOOK_SECRET,
      PADDLE_WEBHOOK_SECRET_KEY: SANDBOX_WEBHOOK_SECRET,
      PADDLE_LIVE_WEBHOOK_SECRET_KEY_PREVIOUS: LIVE_ROTATION_SECRET,
    });
    envLib._resetForTest();
    assert.equal(webhookLib.verifyPaddleWebhook(rawBody, sigLiveInSbx).valid, true);
    const sigRotatedLive = buildPaddleSignature(rawBody, LIVE_ROTATION_SECRET);
    assert.equal(webhookLib.verifyPaddleWebhook(rawBody, sigRotatedLive).valid, true);
    assert.throws(
      () => webhookLib.verifyPaddleWebhook(rawBody, sigPrimarySbx),
      (err) => err.status === 403 && err.code === 'INVALID_SIGNATURE'
    );
  });

  test('8. Preserves TOKEN_ISSUER and Ed25519 entitlement signing in both environments', () => {
    assert.equal(tokenLib.TOKEN_ISSUER, 'https://valvoice.vercel.app');

    for (const envOverrides of [
      { PADDLE_ENVIRONMENT: 'sandbox' },
      FULL_LIVE_OVERRIDES,
    ]) {
      applyEnv(envOverrides);
      envLib._resetForTest();
      const signedToken = tokenLib.signEntitlementToken({
        userId: '11111111-1111-4111-8111-111111111111',
        tier: 'pro',
        isLifetime: false,
        validUntil: new Date(Date.now() + 30 * 86400 * 1000).toISOString(),
        displayId: 'VV-TEST',
      });
      const verified = tokenLib.verifyEntitlementToken(signedToken);
      assert.equal(verified.valid, true);
      assert.equal(verified.claims.iss, 'https://valvoice.vercel.app');
      assert.equal(verified.claims.tier, 'pro');
    }
  });

  test('9. PADDLE_SANDBOX_CARD_ONLY_EMAILS validates cleanly in Sandbox and fails closed in Production', () => {
    // Sandbox accepts valid normalized CSV list
    applyEnv({
      PADDLE_ENVIRONMENT: 'sandbox',
      PADDLE_SANDBOX_CARD_ONLY_EMAILS: ' TestUser+Decline@Gmail.com , second@example.com ',
    });
    envLib._resetForTest();
    assert.doesNotThrow(() => envLib.validateEnv());
    assert.deepEqual(
      [...envLib.getSandboxCardOnlyEmails()],
      ['testuser+decline@gmail.com', 'second@example.com']
    );

    // Sandbox rejects malformed email entries
    applyEnv({
      PADDLE_ENVIRONMENT: 'sandbox',
      PADDLE_SANDBOX_CARD_ONLY_EMAILS: 'not-an-email',
    });
    envLib._resetForTest();
    assert.throws(() => envLib.validateEnv(), /PADDLE_SANDBOX_CARD_ONLY_EMAILS/);

    // Production fails closed if PADDLE_SANDBOX_CARD_ONLY_EMAILS is configured
    applyEnv({
      ...FULL_LIVE_OVERRIDES,
      PADDLE_SANDBOX_CARD_ONLY_EMAILS: 'testuser+decline@gmail.com',
    });
    envLib._resetForTest();
    assert.throws(
      () => envLib.validateEnv(),
      /PADDLE_SANDBOX_CARD_ONLY_EMAILS.*production/i
    );
    assert.equal(envLib.getSandboxCardOnlyEmails().size, 0);

    // Valid production config always returns empty card-only set
    applyEnv(FULL_LIVE_OVERRIDES);
    envLib._resetForTest();
    assert.doesNotThrow(() => envLib.validateEnv());
    assert.equal(envLib.getSandboxCardOnlyEmails().size, 0);
  });

  test('10. Frontend valvoice-checkout.js forwards server allowedPaymentMethods only when provided', async () => {
    const clone = (v) => JSON.parse(JSON.stringify(v));

    // Normal checkout without checkout_settings preserves default Paddle payment methods (including UPI)
    const defaultVm = runCheckoutModuleInBrowserVm({
      configResponse: { paddleEnvironment: 'sandbox', paddleClientToken: 'test_frontend_sbx_123' },
      checkoutResponse: { transaction_id: 'txn_default_1', tier: 'lifetime' },
    });
    await defaultVm.checkout.init();
    await defaultVm.checkout.startCheckout('lifetime');
    const defaultOpen = defaultVm.getState().paddleCalls.find((c) => c.fn === 'Checkout.open');
    assert.deepEqual(clone(defaultOpen.opts), { transactionId: 'txn_default_1' });
    assert.equal('settings' in defaultOpen.opts, false);

    // Server-provided card-only checkout_settings is forwarded safely to Paddle.Checkout.open
    const cardOnlyVm = runCheckoutModuleInBrowserVm({
      configResponse: { paddleEnvironment: 'sandbox', paddleClientToken: 'test_frontend_sbx_123' },
      checkoutResponse: {
        transaction_id: 'txn_card_only_1',
        tier: 'lifetime',
        checkout_settings: { allowedPaymentMethods: ['card'] },
      },
    });
    await cardOnlyVm.checkout.init();
    await cardOnlyVm.checkout.startCheckout('lifetime');
    const cardOnlyOpen = cardOnlyVm.getState().paddleCalls.find((c) => c.fn === 'Checkout.open');
    assert.deepEqual(clone(cardOnlyOpen.opts), {
      transactionId: 'txn_card_only_1',
      settings: { allowedPaymentMethods: ['card'] },
    });

    // Empty or malformed checkout_settings.allowedPaymentMethods is ignored cleanly
    const malformedVm = runCheckoutModuleInBrowserVm({
      configResponse: { paddleEnvironment: 'sandbox', paddleClientToken: 'test_frontend_sbx_123' },
      checkoutResponse: {
        transaction_id: 'txn_malformed_1',
        tier: 'lifetime',
        checkout_settings: { allowedPaymentMethods: ['', 123] },
      },
    });
    await malformedVm.checkout.init();
    await malformedVm.checkout.startCheckout('lifetime');
    const malformedOpen = malformedVm.getState().paddleCalls.find((c) => c.fn === 'Checkout.open');
    assert.deepEqual(clone(malformedOpen.opts), { transactionId: 'txn_malformed_1' });
  });

  test('11. Enforces Vercel deployment isolation: only VERCEL_ENV=production allows Live while Sandbox remains valid everywhere', async () => {
    // Preview, Development, unset, empty, and unrecognized VERCEL_ENV must reject PADDLE_ENVIRONMENT=production
    // and never expose live_ client tokens via /api/config
    const nonProdCases = [
      { label: 'preview', vercelEnv: 'preview' },
      { label: 'development', vercelEnv: 'development' },
      { label: 'mixed-case preview', vercelEnv: '  Preview  ' },
      { label: 'uppercase development', vercelEnv: 'DEVELOPMENT' },
      { label: 'unset', vercelEnv: undefined },
      { label: 'empty string', vercelEnv: '' },
      { label: 'whitespace-only', vercelEnv: '   ' },
      { label: 'unrecognized staging', vercelEnv: 'staging' },
      { label: 'unrecognized local', vercelEnv: 'local' },
    ];

    for (const { label, vercelEnv } of nonProdCases) {
      // Full Live credentials configured when VERCEL_ENV !== 'production' must fail closed
      applyEnv({
        ...FULL_LIVE_OVERRIDES,
        VERCEL_ENV: vercelEnv,
      });
      if (vercelEnv === undefined) {
        delete process.env.VERCEL_ENV;
      }
      envLib._resetForTest();
      assert.throws(
        () => envLib.validateEnv(),
        (err) =>
          /VERCEL_ENV/i.test(err.message) &&
          !err.message.includes('pdl_live_') &&
          !err.message.includes('live_synthetic_client_token'),
        `validateEnv must reject Live when VERCEL_ENV is ${label}`
      );
      assert.throws(() => paddleLib.getPaddleHost(), /VERCEL_ENV/i);

      const cfgRes = await invokeConfigHandler('GET');
      assert.equal(cfgRes.status, 500, `/api/config must return 500 for Live when VERCEL_ENV is ${label}`);
      assert.equal(cfgRes.body.error, 'Server configuration invalid');
      assert.ok(!cfgRes.rawBody.includes('live_synthetic_client_token'));
      assert.ok(!cfgRes.rawBody.includes('paddleClientToken'));

      // Partial Live config (missing PADDLE_LIVE_*) also fails closed with VERCEL_ENV check
      applyEnv({
        PADDLE_ENVIRONMENT: 'production',
        VERCEL_ENV: vercelEnv,
      });
      if (vercelEnv === undefined) {
        delete process.env.VERCEL_ENV;
      }
      envLib._resetForTest();
      assert.throws(() => envLib.validateEnv(), /VERCEL_ENV/i);
    }

    // Sandbox remains valid across Production, Preview, Development, unset, and empty VERCEL_ENV
    for (const vercelEnv of ['production', 'preview', 'development', undefined, '', '   ']) {
      applyEnv({
        PADDLE_ENVIRONMENT: 'sandbox',
        VERCEL_ENV: vercelEnv,
      });
      if (vercelEnv === undefined) {
        delete process.env.VERCEL_ENV;
      }
      envLib._resetForTest();
      assert.doesNotThrow(() => envLib.validateEnv());
      assert.equal(envLib.getPaddleEnvironment(), 'sandbox');
      assert.equal(paddleLib.getPaddleHost(), paddleLib.PADDLE_SANDBOX_HOST);

      const sbxCfg = await invokeConfigHandler('GET');
      assert.equal(sbxCfg.status, 200);
      assert.equal(sbxCfg.body.paddleEnvironment, 'sandbox');
      assert.equal(sbxCfg.body.paddleClientToken, BASE_SANDBOX_ENV.PADDLE_CLIENT_TOKEN);

      // Existing Sandbox prefix & opposing-key collision checks still enforce isolation
      applyEnv({
        PADDLE_ENVIRONMENT: 'sandbox',
        VERCEL_ENV: vercelEnv,
        PADDLE_API_KEY: 'pdl_live_wrong_env_key',
      });
      if (vercelEnv === undefined) {
        delete process.env.VERCEL_ENV;
      }
      envLib._resetForTest();
      assert.throws(() => envLib.validateEnv(), /PADDLE_API_KEY prefix is invalid/);
    }

    // Production + fully valid Live configuration remains valid (even when VERCEL_TARGET_ENV uses a custom target)
    applyEnv({
      ...FULL_LIVE_OVERRIDES,
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'custom-prod-target',
    });
    envLib._resetForTest();
    assert.doesNotThrow(() => envLib.validateEnv());
    assert.equal(envLib.getPaddleEnvironment(), 'production');
    assert.equal(paddleLib.getPaddleHost(), paddleLib.PADDLE_PRODUCTION_HOST);

    const liveProdCfg = await invokeConfigHandler('GET');
    assert.equal(liveProdCfg.status, 200);
    assert.equal(liveProdCfg.body.paddleEnvironment, 'production');
    assert.equal(liveProdCfg.body.paddleClientToken, FULL_LIVE_OVERRIDES.PADDLE_CLIENT_TOKEN);
    assert.equal(
      liveProdCfg.headers['cache-control'],
      'public, max-age=0, s-maxage=60, must-revalidate',
      '/api/config must force browser revalidation across Sandbox->Live cutover'
    );
  });

  test('12. buildAccountSummary reports sync_pending when completed purchase lacks entitlement despite active subscription row', () => {
    const { buildAccountSummary } = require('../lib/account');
    const now = new Date('2026-12-14T00:00:00Z');
    const future = '2027-01-14T00:00:00Z';

    const summary = buildAccountSummary({
      user: { id: '550e8400-e29b-41d4-a716-446655440000', email: 'player@example.com', email_confirmed_at: '2026-12-01T00:00:00Z' },
      profile: { id: '550e8400-e29b-41d4-a716-446655440000', display_id: 'VV-TEST01', is_confirmed: true },
      effective: { tier: 'free', is_lifetime: false, valid_until: null },
      subscriptions: [{ id: 'sub_pending_ent_1', status: 'active', billing_cycle: 'monthly', current_period_end: future }],
      purchases: [{ id: 'txn_pending_ent_1', subscription_id: 'sub_pending_ent_1', status: 'completed', amount_cents: 300, currency: 'USD' }],
      entitlements: [],
      now,
    });

    assert.equal(summary.entitlement.tier, 'free');
    assert.equal(summary.entitlement.status, 'sync_pending');
    assert.equal(summary.sync_state, 'sync_pending');
  });

  test('13. transaction.completed activates active subscription entitlement if subscription.activated is missed while leaving occurredAt null', async () => {
    applyEnv(BASE_SANDBOX_ENV);
    envLib._resetForTest();
    const webhookHandler = require('../api/webhooks/paddle');
    const USER_UUID = '550e8400-e29b-41d4-a716-446655440000';
    const SUB_ID = 'sub_live_delay_1';
    const TXN_ID = 'txn_live_delay_1';
    const CTM_ID = 'ctm_live_delay_1';
    const FUTURE_END = '2027-01-14T00:00:00Z';

    const state = {
      webhookEvents: new Map(),
      subscriptions: new Map(),
      purchases: new Map(),
      entitlements: new Map(),
    };
    const db = {
      async rpc(fn, params) {
        if (fn === 'reclaim_or_claim_webhook_event') {
          if (state.webhookEvents.has(params.p_event_id)) {
            return [{ claim_outcome: 'already_processed', event_status: state.webhookEvents.get(params.p_event_id).status, claim_attempts: 1 }];
          }
          state.webhookEvents.set(params.p_event_id, { event_id: params.p_event_id, status: 'processing', attempts: 1 });
          return [{ claim_outcome: 'claimed', event_status: 'processing', claim_attempts: 1 }];
        }
        if (fn === 'apply_subscription_state') {
          state.subscriptions.set(params.p_subscription_id, {
            id: params.p_subscription_id,
            user_id: params.p_user_id,
            customer_id: params.p_customer_id,
            status: params.p_status,
            current_period_end: params.p_current_period_end,
            last_event_occurred_at: params.p_event_occurred_at,
          });
          if (params.p_status === 'active' && params.p_grant_entitlement && params.p_user_id) {
            state.entitlements.set(`subscription:${params.p_subscription_id}`, {
              user_id: params.p_user_id,
              source_type: 'subscription',
              source_id: params.p_subscription_id,
              status: 'active',
              valid_until: params.p_current_period_end,
            });
          }
          return [{ applied: true, outcome: 'applied', subscription_id: params.p_subscription_id, resolved_user_id: params.p_user_id, subscription_status: params.p_status }];
        }
        if (fn === 'apply_purchase_and_adjustment') {
          state.purchases.set(params.p_transaction_id, {
            id: params.p_transaction_id,
            subscription_id: params.p_subscription_id,
            status: params.p_purchase_status,
            user_id: params.p_user_id,
          });
          return [{ applied: true, outcome: 'applied', transaction_id: params.p_transaction_id, resolved_user_id: params.p_user_id, purchase_status: params.p_purchase_status }];
        }
        throw new Error(`Unexpected RPC ${fn}`);
      },
      async query(table, method, queryStr = '', body = null) {
        if (method === 'PATCH' && table === 'webhook_events') {
          const m = queryStr.match(/event_id=eq\.([^&]+)/);
          if (m && state.webhookEvents.has(decodeURIComponent(m[1]))) {
            Object.assign(state.webhookEvents.get(decodeURIComponent(m[1])), body);
          }
          return [];
        }
        if (method === 'GET' && table === 'subscriptions') {
          const row = state.subscriptions.get(SUB_ID);
          return row ? [row] : [];
        }
        if (method === 'GET' && table === 'entitlements') {
          const row = state.entitlements.get(`subscription:${SUB_ID}`);
          return row ? [row] : [];
        }
        return [];
      },
    };

    const SANDBOX_PROD = SANDBOX_PRODUCTS.split(',')[0];
    const liveSubObj = {
      id: SUB_ID,
      customer_id: CTM_ID,
      status: 'active',
      updated_at: '2026-12-14T00:00:05Z',
      current_billing_period: { starts_at: '2026-12-14T00:00:00Z', ends_at: FUTURE_END },
      items: [{ price: { id: SANDBOX_PRICES.monthly, product_id: SANDBOX_PROD, billing_cycle: { interval: 'month' } } }],
      custom_data: { supabase_user_id: USER_UUID },
    };
    const paddle = {
      getPrice: async () => ({ id: SANDBOX_PRICES.monthly, product_id: SANDBOX_PROD }),
      getSubscription: async () => liveSubObj,
      getCustomer: async () => ({ id: CTM_ID, email: 'player@example.com' }),
    };

    try {
      // Interim transaction.paid must NOT grant entitlement prematurely
      const paidRes = await webhookHandler.processEvent({
        event_id: 'evt_paid_interim',
        event_type: 'transaction.paid',
        occurred_at: '2026-12-14T00:00:02Z',
        data: {
          id: TXN_ID,
          customer_id: CTM_ID,
          subscription_id: SUB_ID,
          status: 'paid',
          items: [{ price: { id: SANDBOX_PRICES.monthly, product_id: SANDBOX_PROD } }],
          details: { totals: { total: '300', currency_code: 'USD' } },
          custom_data: { supabase_user_id: USER_UUID },
        },
      }, 'evt_paid_interim', '2026-12-14T00:00:02Z', { db, paddle });
      assert.equal(paidRes.status, 'processed');
      assert.equal(state.entitlements.size, 0, 'transaction.paid must not grant subscription entitlement early');

      // Completed transaction arrives (e.g., subscription.activated dropped/delayed): activates entitlement cleanly
      const completedRes = await webhookHandler.processEvent({
        event_id: 'evt_completed_first',
        event_type: 'transaction.completed',
        occurred_at: '2026-12-14T00:00:06Z',
        data: {
          id: TXN_ID,
          customer_id: CTM_ID,
          subscription_id: SUB_ID,
          status: 'completed',
          billing_period: { starts_at: '2026-12-14T00:00:00Z', ends_at: FUTURE_END },
          items: [{ price: { id: SANDBOX_PRICES.monthly, product_id: SANDBOX_PROD } }],
          details: { totals: { total: '300', currency_code: 'USD' } },
          custom_data: { supabase_user_id: USER_UUID },
        },
      }, 'evt_completed_first', '2026-12-14T00:00:06Z', { db, paddle });
      assert.equal(completedRes.status, 'processed');
      assert.equal(state.entitlements.size, 1);
      assert.equal(state.entitlements.get(`subscription:${SUB_ID}`).status, 'active');
      assert.equal(state.subscriptions.get(SUB_ID).last_event_occurred_at, null);
    } finally {
      applyEnv();
      envLib._resetForTest();
    }
  });

  test('14. vercel.json blocks public /lib/* static exposure via pre-filesystem proxy & sets baseline security headers', async () => {
    const raw = fs.readFileSync(path.join(__dirname, '..', 'vercel.json'), 'utf8');
    const cfg = JSON.parse(raw);

    assert.ok(cfg.proxy && typeof cfg.proxy === 'object', 'vercel.json must configure proxy middleware');
    assert.equal(cfg.proxy.entrypoint, 'api/_block-lib.js');
    assert.ok(
      path.basename(cfg.proxy.entrypoint).startsWith('_') && cfg.proxy.entrypoint.startsWith('api/'),
      'proxy entrypoint must live under api/_* so it is never publicly served',
    );
    assert.deepEqual(cfg.proxy.matcher, ['/lib', '/lib/:path*']);

    const { pathToFileURL } = require('node:url');
    const mod = await import(pathToFileURL(path.join(__dirname, '..', 'api', '_block-lib.js')).href);
    assert.equal(typeof mod.default, 'function');

    for (const blockedPath of [
      '/lib',
      '/lib/',
      '/lib/env.js',
      '/lib/payouts.js',
      '/lib/account.js',
      '/lib/does-not-exist',
      '/lib/nested/deep/module.js',
    ]) {
      const res = mod.default(new Request(`https://valvoice.app${blockedPath}`));
      assert.equal(res.status, 404, `Expected HTTP 404 for ${blockedPath}`);
      assert.equal(await res.text(), 'Not Found');
    }

    const libRewrite = (cfg.rewrites || []).find(
      (r) => r && r.source === '/lib/:path*' && r.destination === '/404',
    );
    assert.ok(libRewrite, 'vercel.json must retain /lib/:path* fallback rewrite to /404');

    const rootHeadersBlock = (cfg.headers || []).find((h) => h && h.source === '/(.*)');
    assert.ok(rootHeadersBlock, 'vercel.json must declare a /(.*) headers rule');
    const headerMap = new Map(
      (rootHeadersBlock.headers || []).map((entry) => [entry.key, entry.value]),
    );
    assert.equal(headerMap.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(headerMap.get('X-Frame-Options'), 'DENY');
    assert.equal(headerMap.get('Referrer-Policy'), 'strict-origin-when-cross-origin');
    assert.equal(
      headerMap.get('Permissions-Policy'),
      'camera=(), microphone=(), geolocation=()',
    );
  });

  test('15. account summary enforces https:// on latest_purchase.receipt_url', () => {
    const accountLib = require('../lib/account');
    assert.equal(
      accountLib.sanitizeHttpsUrl('https://my.paddle.com/receipt/abc123'),
      'https://my.paddle.com/receipt/abc123',
    );
    assert.equal(accountLib.sanitizeHttpsUrl('  https://my.paddle.com/receipt/xyz  '), 'https://my.paddle.com/receipt/xyz');
    assert.equal(accountLib.sanitizeHttpsUrl('javascript:alert(1)'), null);
    assert.equal(accountLib.sanitizeHttpsUrl('data:text/html,<script>alert(1)</script>'), null);
    assert.equal(accountLib.sanitizeHttpsUrl('http://my.paddle.com/receipt/insecure'), null);
    assert.equal(accountLib.sanitizeHttpsUrl('not-a-url'), null);
    assert.equal(accountLib.sanitizeHttpsUrl(null), null);

    const baseUser = { id: '33333333-3333-4333-8333-333333333333', email: 'buyer@example.com' };
    const summaryUnsafe = accountLib.buildAccountSummary({
      user: baseUser,
      entitlements: [],
      subscriptions: [],
      purchases: [
        {
          id: 'txn_unsafe',
          status: 'completed',
          amount_cents: 300,
          currency: 'USD',
          is_lifetime: false,
          receipt_url: 'javascript:alert(document.domain)',
          created_at: '2026-12-14T00:00:00Z',
        },
      ],
    });
    assert.equal(summaryUnsafe.latest_purchase.receipt_url, null);

    const summarySafe = accountLib.buildAccountSummary({
      user: baseUser,
      entitlements: [],
      subscriptions: [],
      purchases: [
        {
          id: 'txn_safe',
          status: 'completed',
          amount_cents: 300,
          currency: 'USD',
          is_lifetime: false,
          receipt_url: 'https://my.paddle.com/receipt/ok',
          created_at: '2026-12-14T00:00:00Z',
        },
      ],
    });
    assert.equal(summarySafe.latest_purchase.receipt_url, 'https://my.paddle.com/receipt/ok');
  });
});
