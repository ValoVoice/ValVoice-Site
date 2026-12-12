/**
 * ValVoice Backend — Environment Variable Validation
 *
 * Validates that all required environment variables are present, well-formed,
 * and consistent with the explicitly selected Paddle environment
 * (`sandbox` or `production`). Never logs secret values.
 */

'use strict';

/** Supported Paddle environments and their strict credential/host specs. */
const PADDLE_ENV_SPECS = Object.freeze({
  sandbox: Object.freeze({
    env: 'sandbox',
    apiKeyPrefix: 'pdl_sdbx_',
    clientTokenPrefix: 'test_',
    apiHost: 'sandbox-api.paddle.com',
  }),
  production: Object.freeze({
    env: 'production',
    apiKeyPrefix: 'pdl_live_',
    clientTokenPrefix: 'live_',
    apiHost: 'api.paddle.com',
  }),
});

const TIER_PRICE_ENV_KEYS = Object.freeze({
  monthly: Object.freeze({ generic: 'PADDLE_PRICE_MONTHLY', sandbox: 'PADDLE_SANDBOX_PRICE_MONTHLY', production: 'PADDLE_LIVE_PRICE_MONTHLY' }),
  annual: Object.freeze({ generic: 'PADDLE_PRICE_ANNUAL', sandbox: 'PADDLE_SANDBOX_PRICE_ANNUAL', production: 'PADDLE_LIVE_PRICE_ANNUAL' }),
  lifetime: Object.freeze({ generic: 'PADDLE_PRICE_LIFETIME', sandbox: 'PADDLE_SANDBOX_PRICE_LIFETIME', production: 'PADDLE_LIVE_PRICE_LIFETIME' }),
});

const GENERIC_PRODUCT_ENV_KEYS = Object.freeze([
  'PADDLE_ALLOWED_PRODUCT_IDS',
  'PADDLE_PRODUCT_ID',
  'PADDLE_PRODUCT_PRO',
  'PADDLE_PRODUCT_MONTHLY',
  'PADDLE_PRODUCT_ANNUAL',
  'PADDLE_PRODUCT_LIFETIME',
]);

const SCOPED_PRODUCT_ENV_KEYS = Object.freeze({
  sandbox: Object.freeze([
    'PADDLE_SANDBOX_ALLOWED_PRODUCT_IDS',
    'PADDLE_SANDBOX_PRODUCT_ID',
    'PADDLE_SANDBOX_PRODUCT_PRO',
    'PADDLE_SANDBOX_PRODUCT_MONTHLY',
    'PADDLE_SANDBOX_PRODUCT_ANNUAL',
    'PADDLE_SANDBOX_PRODUCT_LIFETIME',
  ]),
  production: Object.freeze([
    'PADDLE_LIVE_ALLOWED_PRODUCT_IDS',
    'PADDLE_LIVE_PRODUCT_ID',
    'PADDLE_LIVE_PRODUCT_PRO',
    'PADDLE_LIVE_PRODUCT_MONTHLY',
    'PADDLE_LIVE_PRODUCT_ANNUAL',
    'PADDLE_LIVE_PRODUCT_LIFETIME',
  ]),
});

const WEBHOOK_ROTATION_ENV_KEYS = Object.freeze([
  'PADDLE_WEBHOOK_SECRET_KEY_PREVIOUS',
  'PADDLE_WEBHOOK_SECRET_KEY_OLD',
  'PADDLE_WEBHOOK_SECRET_KEYS',
]);

const SCOPED_WEBHOOK_ROTATION_ENV_KEYS = Object.freeze({
  sandbox: Object.freeze([
    'PADDLE_SANDBOX_WEBHOOK_SECRET_KEY_PREVIOUS',
    'PADDLE_SANDBOX_WEBHOOK_SECRET_KEY_OLD',
    'PADDLE_SANDBOX_WEBHOOK_SECRET_KEYS',
  ]),
  production: Object.freeze([
    'PADDLE_LIVE_WEBHOOK_SECRET_KEY_PREVIOUS',
    'PADDLE_LIVE_WEBHOOK_SECRET_KEY_OLD',
    'PADDLE_LIVE_WEBHOOK_SECRET_KEYS',
  ]),
});

const SCOPED_WEBHOOK_ENV_KEYS = Object.freeze({
  sandbox: Object.freeze(['PADDLE_SANDBOX_WEBHOOK_SECRET_KEY', 'PADDLE_WEBHOOK_SECRET_KEY_SANDBOX']),
  production: Object.freeze(['PADDLE_LIVE_WEBHOOK_SECRET_KEY', 'PADDLE_WEBHOOK_SECRET_KEY_LIVE']),
});

/** All environment variables required for backend operation. */
const REQUIRED_ENV = [
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'PADDLE_API_KEY',
  'PADDLE_CLIENT_TOKEN',
  'PADDLE_WEBHOOK_SECRET_KEY',
  'PADDLE_ENVIRONMENT',
  'PADDLE_PRICE_MONTHLY',
  'PADDLE_PRICE_ANNUAL',
  'PADDLE_PRICE_LIFETIME',
  'ED25519_PRIVATE_KEY_PEM',
  'ED25519_PUBLIC_KEY_PEM',
  'ENTITLEMENT_TOKEN_TTL_SECONDS',
];

/** Variables that must not be exposed in error messages (even their existence). */
const SENSITIVE_VARS = new Set([
  'SUPABASE_SERVICE_ROLE_KEY',
  'PADDLE_API_KEY',
  'PADDLE_SANDBOX_API_KEY',
  'PADDLE_LIVE_API_KEY',
  'PADDLE_WEBHOOK_SECRET_KEY',
  'PADDLE_WEBHOOK_SECRET_KEY_PREVIOUS',
  'PADDLE_WEBHOOK_SECRET_KEY_OLD',
  'PADDLE_WEBHOOK_SECRET_KEYS',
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
  'ED25519_PRIVATE_KEY_PEM',
]);

let _validated = false;

/**
 * Ensures Paddle Live ("production") is only activated in explicit Vercel
 * Production deployments (VERCEL_ENV === "production"). Fails closed when
 * VERCEL_ENV is preview, development, unset, empty, or any non-production value.
 * Sandbox remains allowed in all environments, and legitimate Production
 * deployments using custom VERCEL_TARGET_ENV values remain permitted.
 *
 * @param {'sandbox'|'production'} paddleEnv
 */
function assertPaddleEnvironmentAllowedForDeployment(paddleEnv) {
  if (paddleEnv !== 'production') return;

  const vercelEnv = typeof process.env.VERCEL_ENV === 'string'
    ? process.env.VERCEL_ENV.trim().toLowerCase()
    : '';
  if (vercelEnv !== 'production') {
    const label = vercelEnv ? `"${vercelEnv}"` : 'unset/empty';
    throw new Error(
      `[ValVoice] PADDLE_ENVIRONMENT="production" requires VERCEL_ENV="production" (VERCEL_ENV is ${label})`
    );
  }
}

/**
 * Normalizes and validates a Paddle environment name.
 * Only explicit 'sandbox' or 'production' values are accepted, and Live
 * ('production') is rejected on non-production Vercel deployments.
 *
 * @param {string|undefined|null} rawEnv
 * @returns {'sandbox'|'production'}
 */
function normalizePaddleEnvironment(rawEnv) {
  const normalized = typeof rawEnv === 'string' ? rawEnv.trim().toLowerCase() : '';
  if (normalized !== 'sandbox' && normalized !== 'production') {
    throw new Error('[ValVoice] PADDLE_ENVIRONMENT must be "sandbox" or "production"');
  }
  assertPaddleEnvironmentAllowedForDeployment(normalized);
  return normalized;
}

/**
 * Validates that a Paddle client token matches the required environment prefix.
 *
 * @param {string|undefined|null} clientToken
 * @param {'sandbox'|'production'} paddleEnv
 * @returns {string}
 */
function validatePaddleClientToken(clientToken, paddleEnv) {
  const normalizedEnv = normalizePaddleEnvironment(paddleEnv);
  const spec = PADDLE_ENV_SPECS[normalizedEnv];
  const token = typeof clientToken === 'string' ? clientToken.trim() : '';

  if (
    !token ||
    !token.startsWith(spec.clientTokenPrefix) ||
    token.length <= spec.clientTokenPrefix.length ||
    /\s/.test(token)
  ) {
    throw new Error(
      `[ValVoice] PADDLE_CLIENT_TOKEN is invalid for PADDLE_ENVIRONMENT="${normalizedEnv}" (expected ${spec.clientTokenPrefix}... prefix)`
    );
  }
  return token;
}

/**
 * Splits a comma-separated list of non-empty trimmed values.
 *
 * @param {Array<string|undefined|null>} values
 * @returns {string[]}
 */
function _collectCsvEnvValues(values) {
  const out = [];
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    for (const part of trimmed.split(',')) {
      const cleaned = part.trim();
      if (cleaned) out.push(cleaned);
    }
  }
  return [...new Set(out)];
}

/**
 * Reads price and product allowlist configuration for the specified environment,
 * plus any explicitly configured opposing-environment IDs for cross-env isolation.
 * Production mode requires an explicit Live catalog (PADDLE_LIVE_PRICE_* and
 * PADDLE_LIVE_ALLOWED_PRODUCT_IDS / PADDLE_LIVE_PRODUCT_*) and never falls
 * back silently to generic PADDLE_PRICE_* or generic product allowlists.
 *
 * @param {'sandbox'|'production'|null} [targetEnv]
 * @returns {{
 *   paddleEnv: 'sandbox'|'production',
 *   prices: { monthly: string, annual: string, lifetime: string },
 *   allowedProducts: Set<string>|null,
 *   opposingPrices: Set<string>,
 *   opposingProducts: Set<string>,
 *   hasPartialScopedPrices: boolean,
 *   ambiguousCatalogReasons: string[]
 * }}
 */
function _readPaddleCatalogConfig(targetEnv = null) {
  const paddleEnv = normalizePaddleEnvironment(
    targetEnv !== null && targetEnv !== undefined ? targetEnv : process.env.PADDLE_ENVIRONMENT
  );
  const opposingEnv = paddleEnv === 'production' ? 'sandbox' : 'production';

  const prices = {};
  const opposingPrices = new Set();
  const ambiguousCatalogReasons = [];
  let scopedPriceCount = 0;

  for (const [tier, keys] of Object.entries(TIER_PRICE_ENV_KEYS)) {
    const scopedActive = process.env[keys[paddleEnv]]?.trim() || '';
    const generic = process.env[keys.generic]?.trim() || '';
    const scopedOpposing = process.env[keys[opposingEnv]]?.trim() || '';

    if (scopedActive) scopedPriceCount += 1;

    if (paddleEnv === 'production') {
      // Production NEVER falls back to generic PADDLE_PRICE_*
      prices[tier] = scopedActive || '';
      if (scopedOpposing) {
        opposingPrices.add(scopedOpposing);
      }
      // Treat differing leftover generic PADDLE_PRICE_* as opposing so stale Sandbox IDs are rejected
      if (generic && generic !== scopedActive) {
        opposingPrices.add(generic);
      }
    } else {
      prices[tier] = scopedActive || generic || '';
      if (scopedOpposing) {
        opposingPrices.add(scopedOpposing);
      }
      if (scopedActive && generic && generic !== scopedActive) {
        if (!scopedOpposing || generic !== scopedOpposing) {
          ambiguousCatalogReasons.push(
            `Generic ${keys.generic} conflicts with ${keys.sandbox} in sandbox environment`
          );
        } else {
          opposingPrices.add(generic);
        }
      }
    }
  }

  const hasPartialScopedPrices = scopedPriceCount > 0 && scopedPriceCount < Object.keys(TIER_PRICE_ENV_KEYS).length;

  const scopedActiveProducts = _collectCsvEnvValues(
    SCOPED_PRODUCT_ENV_KEYS[paddleEnv].map((k) => process.env[k])
  );
  const genericProducts = _collectCsvEnvValues(
    GENERIC_PRODUCT_ENV_KEYS.map((k) => process.env[k])
  );
  const opposingProductList = _collectCsvEnvValues(
    SCOPED_PRODUCT_ENV_KEYS[opposingEnv].map((k) => process.env[k])
  );
  const opposingProducts = new Set(opposingProductList);

  let activeProductsList;
  if (paddleEnv === 'production') {
    // Production NEVER falls back to generic product vars or null open allowlist
    activeProductsList = scopedActiveProducts;
    const activeProductSet = new Set(activeProductsList);
    for (const genProd of genericProducts) {
      if (!activeProductSet.has(genProd)) {
        opposingProducts.add(genProd);
      }
    }
  } else {
    activeProductsList = scopedActiveProducts.length > 0 ? scopedActiveProducts : genericProducts;
    if (scopedActiveProducts.length > 0 && genericProducts.length > 0) {
      const activeSet = new Set(scopedActiveProducts);
      for (const genProd of genericProducts) {
        if (!activeSet.has(genProd)) {
          if (!opposingProducts.has(genProd)) {
            ambiguousCatalogReasons.push(
              'Generic PADDLE_PRODUCT_* / PADDLE_ALLOWED_PRODUCT_IDS conflicts with Sandbox product allowlist'
            );
          } else {
            opposingProducts.add(genProd);
          }
        }
      }
    }
  }

  return {
    paddleEnv,
    prices,
    allowedProducts: activeProductsList.length > 0 ? new Set(activeProductsList) : null,
    opposingPrices,
    opposingProducts,
    hasPartialScopedPrices,
    ambiguousCatalogReasons,
  };
}

/**
 * Collects configured webhook secrets strictly bound to PADDLE_ENVIRONMENT along with
 * opposing-environment secrets and ambiguity diagnostics.
 * Production mode requires explicit PADDLE_LIVE_WEBHOOK_SECRET_KEY / PADDLE_WEBHOOK_SECRET_KEY_LIVE
 * and never falls back to generic PADDLE_WEBHOOK_SECRET_KEY or generic rotation keys.
 *
 * @param {'sandbox'|'production'} paddleEnv
 * @returns {{ activeSecrets: string[], opposingSecrets: Set<string>, ambiguous: boolean }}
 */
function _readWebhookSecretsForEnv(paddleEnv) {
  const opposingEnv = paddleEnv === 'production' ? 'sandbox' : 'production';
  const scopedPrimary = _collectCsvEnvValues(
    SCOPED_WEBHOOK_ENV_KEYS[paddleEnv].map((k) => process.env[k])
  );
  const scopedRotation = _collectCsvEnvValues(
    SCOPED_WEBHOOK_ROTATION_ENV_KEYS[paddleEnv].map((k) => process.env[k])
  );
  const genericPrimary = _collectCsvEnvValues([process.env.PADDLE_WEBHOOK_SECRET_KEY]);
  const genericRotation = _collectCsvEnvValues(
    WEBHOOK_ROTATION_ENV_KEYS.map((k) => process.env[k])
  );
  const opposingSecrets = new Set(
    _collectCsvEnvValues([
      ...SCOPED_WEBHOOK_ENV_KEYS[opposingEnv].map((k) => process.env[k]),
      ...SCOPED_WEBHOOK_ROTATION_ENV_KEYS[opposingEnv].map((k) => process.env[k]),
    ])
  );

  let activeSecrets;
  let ambiguous = false;

  if (paddleEnv === 'production') {
    activeSecrets = _collectCsvEnvValues([...scopedPrimary, ...scopedRotation]);
    const activeSet = new Set(activeSecrets);
    // Reject undeclared generic secrets when they match neither active Live nor declared Sandbox secrets
    for (const s of [...genericPrimary, ...genericRotation]) {
      if (!activeSet.has(s) && !opposingSecrets.has(s)) {
        ambiguous = true;
      }
    }
  } else if (scopedPrimary.length > 0) {
    activeSecrets = _collectCsvEnvValues([...scopedPrimary, ...scopedRotation]);
    const activeSet = new Set(activeSecrets);
    for (const s of [...genericPrimary, ...genericRotation]) {
      if (!activeSet.has(s) && !opposingSecrets.has(s)) {
        ambiguous = true;
      }
    }
  } else {
    activeSecrets = _collectCsvEnvValues([...genericPrimary, ...genericRotation, ...scopedRotation]);
  }

  return { activeSecrets, opposingSecrets, ambiguous };
}

/**
 * Resolves the effective required value for REQUIRED_ENV checks.
 * Production mode enforces explicit PADDLE_LIVE_* price/webhook keys and never
 * treats generic PADDLE_PRICE_* or PADDLE_WEBHOOK_SECRET_KEY as sufficient.
 *
 * @param {string} key
 * @param {'sandbox'|'production'|null} paddleEnv
 * @returns {string|undefined}
 */
function _resolveRequiredPresence(key, paddleEnv) {
  if (paddleEnv === 'production') {
    for (const tierKeys of Object.values(TIER_PRICE_ENV_KEYS)) {
      if (tierKeys.generic === key) {
        return process.env[tierKeys.production];
      }
    }
    if (key === 'PADDLE_WEBHOOK_SECRET_KEY') {
      for (const scopedKey of SCOPED_WEBHOOK_ENV_KEYS.production) {
        if (typeof process.env[scopedKey] === 'string' && process.env[scopedKey].trim() !== '') {
          return process.env[scopedKey];
        }
      }
      return undefined;
    }
    return process.env[key];
  }

  const direct = process.env[key];
  if (typeof direct === 'string' && direct.trim() !== '') {
    return direct;
  }
  if (!paddleEnv) return direct;

  for (const tierKeys of Object.values(TIER_PRICE_ENV_KEYS)) {
    if (tierKeys.generic === key) {
      return process.env[tierKeys[paddleEnv]];
    }
  }
  if (key === 'PADDLE_WEBHOOK_SECRET_KEY') {
    for (const scopedKey of SCOPED_WEBHOOK_ENV_KEYS[paddleEnv]) {
      if (typeof process.env[scopedKey] === 'string' && process.env[scopedKey].trim() !== '') {
        return process.env[scopedKey];
      }
    }
  }
  return direct;
}

/**
 * Validates active webhook secret formatting and opposing-environment isolation.
 * Never logs or exposes any secret values in error messages.
 *
 * @param {string[]} activeSecrets
 * @param {'sandbox'|'production'} paddleEnv
 * @param {object} [opts]
 * @param {string} [opts.apiKey]
 * @param {string} [opts.clientToken]
 * @param {Set<string>} [opts.opposingSecrets]
 * @param {boolean} [opts.ambiguous]
 */
function validateWebhookSecrets(activeSecrets, paddleEnv, opts = {}) {
  if (opts.ambiguous) {
    throw new Error(
      `[ValVoice] Ambiguous webhook secret configuration for PADDLE_ENVIRONMENT="${paddleEnv}": generic webhook secret conflicts with environment-specific secrets`
    );
  }
  if (!Array.isArray(activeSecrets) || activeSecrets.length === 0) {
    throw new Error('[ValVoice] PADDLE_WEBHOOK_SECRET_KEY contains no usable webhook secret');
  }
  const opposingSecrets = opts.opposingSecrets instanceof Set ? opts.opposingSecrets : new Set();

  for (const secret of activeSecrets) {
    if (typeof secret !== 'string' || secret.length < 16 || /\s/.test(secret)) {
      throw new Error('[ValVoice] PADDLE_WEBHOOK_SECRET_KEY contains a malformed secret (minimum length 16, no whitespace)');
    }
    if (
      secret.startsWith('pdl_sdbx_') ||
      secret.startsWith('pdl_live_') ||
      secret.startsWith('test_') ||
      secret.startsWith('live_')
    ) {
      throw new Error('[ValVoice] PADDLE_WEBHOOK_SECRET_KEY must be a webhook secret, not an API key or client token');
    }
    if ((opts.apiKey && secret === opts.apiKey) || (opts.clientToken && secret === opts.clientToken)) {
      throw new Error('[ValVoice] PADDLE_WEBHOOK_SECRET_KEY must not reuse API key or client token');
    }
    if (opposingSecrets.has(secret)) {
      throw new Error(
        `[ValVoice] PADDLE_WEBHOOK_SECRET_KEY collides with opposing environment webhook secret for PADDLE_ENVIRONMENT="${paddleEnv}"`
      );
    }
  }
}

/**
 * Validates all required environment variables are present, well-formed,
 * and strictly aligned with PADDLE_ENVIRONMENT ('sandbox' | 'production').
 * Safe to call multiple times — only validates once per process lifetime.
 * @throws {Error} If any required variable is missing, invalid, or mismatched.
 */
function validateEnv() {
  if (_validated) return;

  const rawEnv = typeof process.env.PADDLE_ENVIRONMENT === 'string'
    ? process.env.PADDLE_ENVIRONMENT.trim().toLowerCase()
    : '';
  const knownEnv = rawEnv === 'sandbox' || rawEnv === 'production' ? rawEnv : null;
  if (knownEnv) {
    assertPaddleEnvironmentAllowedForDeployment(knownEnv);
  }

  const missing = REQUIRED_ENV.filter(key => {
    const val = _resolveRequiredPresence(key, knownEnv);
    return val === undefined || val.trim() === '';
  });

  if (missing.length > 0) {
    const safeMissing = missing.filter(k => !SENSITIVE_VARS.has(k));
    const sensitiveMissing = missing.filter(k => SENSITIVE_VARS.has(k));
    const parts = [];
    if (safeMissing.length) parts.push(`Missing: ${safeMissing.join(', ')}`);
    if (sensitiveMissing.length) parts.push(`${sensitiveMissing.length} sensitive variable(s) missing (names redacted)`);
    throw new Error(`[ValVoice] Environment configuration error. ${parts.join('. ')}`);
  }

  // Validate PADDLE_ENVIRONMENT is strictly 'sandbox' or 'production'
  const paddleEnv = normalizePaddleEnvironment(process.env.PADDLE_ENVIRONMENT);
  const spec = PADDLE_ENV_SPECS[paddleEnv];

  // Validate PADDLE_API_KEY prefix against selected environment (never log key material)
  const apiKey = process.env.PADDLE_API_KEY.trim();
  if (
    !apiKey.startsWith(spec.apiKeyPrefix) ||
    apiKey.length <= spec.apiKeyPrefix.length ||
    /\s/.test(apiKey)
  ) {
    throw new Error(
      `[ValVoice] PADDLE_API_KEY prefix is invalid for PADDLE_ENVIRONMENT="${paddleEnv}" (expected ${spec.apiKeyPrefix}... prefix)`
    );
  }
  const opposingApiKeyEnv = paddleEnv === 'production' ? 'PADDLE_SANDBOX_API_KEY' : 'PADDLE_LIVE_API_KEY';
  const opposingApiKey = process.env[opposingApiKeyEnv]?.trim();
  if (opposingApiKey && opposingApiKey === apiKey) {
    throw new Error(
      `[ValVoice] PADDLE_API_KEY collides with ${opposingApiKeyEnv} for PADDLE_ENVIRONMENT="${paddleEnv}"`
    );
  }

  // Validate PADDLE_CLIENT_TOKEN prefix against selected environment
  const clientToken = validatePaddleClientToken(process.env.PADDLE_CLIENT_TOKEN, paddleEnv);

  // Validate PADDLE_WEBHOOK_SECRET_KEY (and optional rotation/opposing secrets)
  const { activeSecrets, opposingSecrets, ambiguous } = _readWebhookSecretsForEnv(paddleEnv);
  validateWebhookSecrets(activeSecrets, paddleEnv, { apiKey, clientToken, opposingSecrets, ambiguous });

  // Validate Paddle price IDs & product allowlist isolation without inferring env from pri_ strings
  const catalog = _readPaddleCatalogConfig(paddleEnv);
  if (catalog.hasPartialScopedPrices) {
    throw new Error(
      `[ValVoice] Partial environment-specific price configuration detected for PADDLE_ENVIRONMENT="${paddleEnv}"; all tiers (monthly, annual, lifetime) must be set explicitly`
    );
  }
  if (catalog.ambiguousCatalogReasons.length > 0) {
    throw new Error(`[ValVoice] Ambiguous Paddle catalog configuration: ${catalog.ambiguousCatalogReasons[0]}`);
  }
  if (paddleEnv === 'production' && (!catalog.allowedProducts || catalog.allowedProducts.size === 0)) {
    throw new Error(
      '[ValVoice] Explicit Live product allowlist (PADDLE_LIVE_ALLOWED_PRODUCT_IDS or PADDLE_LIVE_PRODUCT_*) is required when PADDLE_ENVIRONMENT="production"'
    );
  }

  const activePriceValues = [];
  for (const [tier, priceId] of Object.entries(catalog.prices)) {
    if (!priceId || !priceId.startsWith('pri_') || priceId.length <= 4 || /\s/.test(priceId)) {
      throw new Error(`[ValVoice] Invalid Paddle price ID for tier "${tier}" (expected pri_... format)`);
    }
    if (catalog.opposingPrices.has(priceId)) {
      throw new Error(
        `[ValVoice] Active Paddle price ID for tier "${tier}" collides with opposing environment catalog for PADDLE_ENVIRONMENT="${paddleEnv}"`
      );
    }
    activePriceValues.push(priceId);
  }
  if (new Set(activePriceValues).size !== activePriceValues.length) {
    throw new Error('[ValVoice] Active Paddle price IDs must be distinct across monthly, annual, and lifetime tiers');
  }

  if (catalog.allowedProducts) {
    for (const productId of catalog.allowedProducts) {
      if (!productId.startsWith('pro_') || productId.length <= 4 || /\s/.test(productId)) {
        throw new Error('[ValVoice] Invalid Paddle product ID in allowlist (expected pro_... format)');
      }
      if (catalog.opposingProducts.has(productId)) {
        throw new Error(
          `[ValVoice] Active Paddle product ID collides with opposing environment catalog for PADDLE_ENVIRONMENT="${paddleEnv}"`
        );
      }
    }
  }

  // Validate TTL is a positive integer >= 3600
  const ttlRaw = process.env.ENTITLEMENT_TOKEN_TTL_SECONDS.trim();
  const ttl = Number.parseInt(ttlRaw, 10);
  if (!/^\d+$/.test(ttlRaw) || Number.isNaN(ttl) || ttl < 3600) {
    throw new Error('[ValVoice] ENTITLEMENT_TOKEN_TTL_SECONDS must be a positive integer >= 3600 (1 hour)');
  }

  // Optional Sandbox-only email allowlist to force card-only Paddle.js checkout
  const cardOnlyRaw = process.env.PADDLE_SANDBOX_CARD_ONLY_EMAILS;
  if (typeof cardOnlyRaw === 'string' && cardOnlyRaw.trim()) {
    if (paddleEnv === 'production') {
      throw new Error(
        '[ValVoice] PADDLE_SANDBOX_CARD_ONLY_EMAILS is forbidden in PADDLE_ENVIRONMENT="production"'
      );
    }
    for (const entry of cardOnlyRaw.split(',')) {
      const normalized = entry.trim().toLowerCase();
      if (!normalized) continue;
      if (/\s/.test(normalized) || !normalized.includes('@')) {
        throw new Error('[ValVoice] Invalid email entry in PADDLE_SANDBOX_CARD_ONLY_EMAILS');
      }
    }
  }

  _validated = true;
}

/**
 * Returns a validated environment variable value.
 * @param {string} key
 * @returns {string}
 */
function env(key) {
  validateEnv();
  return process.env[key].trim();
}

/**
 * Returns the validated active Paddle environment ('sandbox' or 'production').
 * @returns {'sandbox'|'production'}
 */
function getPaddleEnvironment() {
  validateEnv();
  return normalizePaddleEnvironment(process.env.PADDLE_ENVIRONMENT);
}

/**
 * Returns the current Paddle catalog configuration (price IDs, product allowlist,
 * and any explicitly configured opposing-environment IDs for cross-env rejection).
 * Reads current process.env dynamically so runtime test overrides take effect cleanly.
 *
 * @returns {{
 *   paddleEnv: 'sandbox'|'production',
 *   prices: { monthly: string, annual: string, lifetime: string },
 *   allowedProducts: Set<string>|null,
 *   opposingPrices: Set<string>,
 *   opposingProducts: Set<string>
 * }}
 */
function getPaddleCatalogConfig() {
  return _readPaddleCatalogConfig(process.env.PADDLE_ENVIRONMENT);
}

function readWebhookSecretsForEnv(targetEnv = null) {
  const paddleEnv = normalizePaddleEnvironment(
    targetEnv !== null && targetEnv !== undefined ? targetEnv : process.env.PADDLE_ENVIRONMENT
  );
  return _readWebhookSecretsForEnv(paddleEnv);
}

/**
 * Returns the normalized lowercase set of emails restricted to card-only
 * checkout in Paddle Sandbox. Always returns an empty Set in production.
 *
 * @returns {Set<string>}
 */
function getSandboxCardOnlyEmails() {
  if (normalizePaddleEnvironment(process.env.PADDLE_ENVIRONMENT) !== 'sandbox') {
    return new Set();
  }
  const raw = process.env.PADDLE_SANDBOX_CARD_ONLY_EMAILS;
  if (typeof raw !== 'string' || !raw.trim()) {
    return new Set();
  }
  const emails = new Set();
  for (const entry of raw.split(',')) {
    const normalized = entry.trim().toLowerCase();
    if (normalized && !/\s/.test(normalized) && normalized.includes('@')) {
      emails.add(normalized);
    }
  }
  return emails;
}

/**
 * Resets validation state for testing only.
 * @internal
 */
function _resetForTest() {
  _validated = false;
}

module.exports = {
  validateEnv,
  env,
  getPaddleEnvironment,
  getPaddleCatalogConfig,
  getSandboxCardOnlyEmails,
  normalizePaddleEnvironment,
  validatePaddleClientToken,
  validateWebhookSecrets,
  readWebhookSecretsForEnv,
  PADDLE_ENV_SPECS,
  _resetForTest,
};
