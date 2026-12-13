/**
 * ValVoice Backend — Paddle Webhook Signature Verification & Adjustment Evaluation
 *
 * Implements the full Paddle webhook security protocol:
 *   1. HMAC-SHA256 signature verification using raw request body bytes.
 *   2. Multi-signature (multiple h1) & secret-rotation verification.
 *   3. Constant-time comparison (crypto.timingSafeEqual).
 *   4. Replay attack prevention via strict timestamp tolerance.
 *
 * Paddle Webhook Signature Format:
 *   Paddle-Signature: ts=<unix_timestamp>;h1=<hex_hmac_sha256>[;h1=<hex_hmac_sha256>...]
 *
 * The HMAC is computed over: "<ts>:" + <raw_body_bytes>
 *
 * Reference: https://developer.paddle.com/webhooks/signature-verification
 */

'use strict';

const crypto = require('crypto');
const {
  env,
  getPaddleEnvironment,
  readWebhookSecretsForEnv,
  validateWebhookSecrets,
} = require('./env');

/**
 * Timestamp tolerance in seconds for replay-attack prevention.
 * 300 seconds (5 minutes) — appropriate for serverless cold starts.
 */
const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;

const HEX_DIGITS_REGEX = /^[0-9a-f]+$/i;
const STRICT_INT_REGEX = /^\d+$/;

/**
 * Collects all configured webhook secrets (primary + optional rotation secrets).
 * Never logs or exposes secret values.
 *
 * @param {object} [options]
 * @param {string[]|string} [options.secrets]
 * @returns {string[]}
 */
function getWebhookSecrets(options = {}) {
  const candidates = [];

  if (options && options.secrets !== undefined) {
    const list = Array.isArray(options.secrets) ? options.secrets : String(options.secrets).split(',');
    for (const s of list) {
      const trimmed = typeof s === 'string' ? s.trim() : '';
      if (trimmed) candidates.push(trimmed);
    }
    return [...new Set(candidates)];
  }

  const paddleEnv = getPaddleEnvironment();
  const { activeSecrets, opposingSecrets, ambiguous } = readWebhookSecretsForEnv(paddleEnv);
  const apiKey = env('PADDLE_API_KEY');
  const clientToken = env('PADDLE_CLIENT_TOKEN');
  try {
    validateWebhookSecrets(activeSecrets, paddleEnv, { apiKey, clientToken, opposingSecrets, ambiguous });
  } catch (err) {
    err.status = err.status || 500;
    if (err.message.includes('opposing environment') || err.message.includes('Ambiguous webhook secret')) {
      err.code = 'WEBHOOK_ENVIRONMENT_MISMATCH';
    }
    throw err;
  }
  return activeSecrets;
}

/**
 * Parses a Paddle-Signature header into timestamp and every supplied h1 value.
 * Supports multiple h1 segments issued during Paddle webhook secret rotation.
 *
 * @param {string|string[]} signatureHeader
 * @returns {{ ts: string, h1List: string[] }}
 */
function parsePaddleSignatureHeader(signatureHeader) {
  if (!signatureHeader) {
    throw Object.assign(new Error('Missing Paddle-Signature header'), { status: 401 });
  }

  if (Array.isArray(signatureHeader)) {
    if (signatureHeader.length !== 1) {
      throw Object.assign(new Error('Malformed Paddle-Signature header: duplicate header values'), { status: 401 });
    }
    signatureHeader = signatureHeader[0];
  }

  if (typeof signatureHeader !== 'string' || signatureHeader.trim() === '') {
    throw Object.assign(new Error('Missing Paddle-Signature header'), { status: 401 });
  }

  const tsValues = [];
  const h1List = [];

  for (const segment of signatureHeader.split(';')) {
    const trimmedSeg = segment.trim();
    if (!trimmedSeg) continue;
    const eqIdx = trimmedSeg.indexOf('=');
    if (eqIdx <= 0) {
      throw Object.assign(new Error('Malformed Paddle-Signature header segment'), { status: 401 });
    }
    const key = trimmedSeg.slice(0, eqIdx).trim();
    const value = trimmedSeg.slice(eqIdx + 1).trim();
    if (!value) {
      throw Object.assign(new Error('Malformed Paddle-Signature header: empty value'), { status: 401 });
    }
    if (key === 'ts') {
      tsValues.push(value);
    } else if (key === 'h1') {
      h1List.push(value);
    }
  }

  if (tsValues.length === 0 || h1List.length === 0) {
    throw Object.assign(
      new Error('Malformed Paddle-Signature header: expected ts=...;h1=...'),
      { status: 401 }
    );
  }

  if (tsValues.length > 1 && new Set(tsValues).size > 1) {
    throw Object.assign(
      new Error('Malformed Paddle-Signature header: conflicting ts values'),
      { status: 401 }
    );
  }

  return { ts: tsValues[0], h1List };
}

/**
 * Verifies a Paddle webhook request's HMAC-SHA256 signature.
 *
 * @param {Buffer|string} rawBody          Raw, unparsed request body bytes or string.
 * @param {string|string[]} signatureHeader Value of the 'Paddle-Signature' header.
 * @param {object} [options]               Optional overrides (secrets, nowSeconds) for testing.
 * @returns {{ valid: boolean, event: object, eventId: string, occurredAt: string }}
 * @throws {Error} with .status set to 401, 400, or 403 on verification failure.
 */
function verifyPaddleWebhook(rawBody, signatureHeader, options = {}) {
  // 1. Parse header (supports multiple h1 values during secret rotation)
  const { ts, h1List } = parsePaddleSignatureHeader(signatureHeader);

  // 2. Strict timestamp validation — replay attack prevention
  if (!STRICT_INT_REGEX.test(ts)) {
    throw Object.assign(new Error('Paddle-Signature ts value is not a valid integer'), { status: 400 });
  }

  const tsInt = Number.parseInt(ts, 10);
  if (!Number.isSafeInteger(tsInt) || tsInt <= 0) {
    throw Object.assign(new Error('Paddle-Signature ts value is not a valid integer'), { status: 400 });
  }

  const nowSeconds = typeof options.nowSeconds === 'number'
    ? options.nowSeconds
    : Math.floor(Date.now() / 1000);
  const ageDelta = Math.abs(nowSeconds - tsInt);

  if (ageDelta > WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS) {
    throw Object.assign(
      new Error(`Webhook timestamp is outside tolerance window. Age: ${ageDelta}s, Tolerance: ${WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS}s`),
      { status: 400, code: 'WEBHOOK_REPLAY' }
    );
  }

  // 3. Preserve exact raw request body bytes for HMAC computation
  let rawBodyBuf;
  if (Buffer.isBuffer(rawBody)) {
    rawBodyBuf = rawBody;
  } else if (typeof rawBody === 'string') {
    rawBodyBuf = Buffer.from(rawBody, 'utf8');
  } else {
    throw Object.assign(new Error('Webhook raw body must be a Buffer or string'), { status: 400 });
  }

  const secrets = getWebhookSecrets(options);
  if (secrets.length === 0) {
    throw Object.assign(new Error('Webhook verification secret is not configured'), { status: 500 });
  }

  const prefixBuf = Buffer.from(`${ts}:`, 'utf8');
  const signingPayload = Buffer.concat([prefixBuf, rawBodyBuf]);
  const expectedDigests = secrets.map((secret) =>
    crypto.createHmac('sha256', secret).update(signingPayload).digest()
  );

  // 4. Constant-time comparison across all supplied h1 signatures and all configured secrets
  const expectedLen = expectedDigests[0].length; // 32 bytes for SHA-256
  const validSizedCandidates = [];
  let sawValidHex = false;
  let sawLengthMismatch = false;

  for (const h1 of h1List) {
    if (!HEX_DIGITS_REGEX.test(h1) || h1.length % 2 !== 0) {
      continue;
    }
    sawValidHex = true;
    const receivedBuf = Buffer.from(h1, 'hex');
    if (receivedBuf.length !== expectedLen) {
      sawLengthMismatch = true;
      continue;
    }
    validSizedCandidates.push(receivedBuf);
  }

  if (!sawValidHex) {
    throw Object.assign(new Error('Paddle-Signature h1 is not valid hex'), { status: 400 });
  }

  if (validSizedCandidates.length === 0 && sawLengthMismatch) {
    throw Object.assign(new Error('Paddle-Signature h1 length mismatch'), { status: 403 });
  }

  let matched = false;
  for (const expectedBuf of expectedDigests) {
    for (const receivedBuf of validSizedCandidates) {
      if (crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
        matched = true;
      }
    }
  }

  if (!matched) {
    throw Object.assign(new Error('Paddle webhook signature verification failed'), { status: 403, code: 'INVALID_SIGNATURE' });
  }

  // 5. Parse the verified event payload
  let event;
  try {
    event = JSON.parse(rawBodyBuf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('Webhook body is not valid JSON (after signature passed)'), { status: 400 });
  }

  // 6. Extract and validate event metadata
  const eventId = event?.event_id;
  const occurredAt = event?.occurred_at;

  if (!eventId || typeof eventId !== 'string' || eventId.trim() === '') {
    throw Object.assign(new Error('Webhook event missing event_id field'), { status: 400 });
  }

  if (!occurredAt || typeof occurredAt !== 'string' || Number.isNaN(new Date(occurredAt).getTime())) {
    throw Object.assign(new Error('Webhook event missing or invalid occurred_at field'), { status: 400 });
  }

  return { valid: true, event, eventId: eventId.trim(), occurredAt: occurredAt.trim() };
}

/**
 * Extracts supabase_user_id from Paddle event custom_data.
 * Never trusts this value alone — it must be cross-referenced with
 * the Paddle billing record for payment ownership verification.
 *
 * @param {object} event  Verified Paddle event object.
 * @returns {string|null} Supabase user UUID, or null if not embedded.
 */
function extractCustomUserId(event) {
  const customData = event?.data?.custom_data;
  if (!customData || typeof customData !== 'object') return null;
  const userId = customData.supabase_user_id;
  if (!userId || typeof userId !== 'string' || userId.trim() === '') return null;
  return userId.trim();
}

/**
 * Extracts the Paddle billing email from an event.
 * Used as a fallback for unlinked purchase claims.
 * Value is from Paddle's trusted data, not from client input.
 *
 * @param {object} event  Verified Paddle event object.
 * @returns {string|null}
 */
function extractBillingEmail(event) {
  // For transactions: data.customer.email or data.billing_details.email
  const email =
    event?.data?.customer?.email ||
    event?.data?.billing_details?.email ||
    event?.data?.address?.contact?.email ||
    null;
  return email && typeof email === 'string' ? email.trim().toLowerCase() : null;
}

/**
 * Checks whether an incoming webhook event is stale based on occurred_at comparison.
 * Returns true if stale (should be dropped/ignored), false if newer (should be applied).
 *
 * @param {string|Date} incomingOccurredAt
 * @param {string|Date|null} storedOccurredAt
 * @returns {boolean}
 */
function isStaleEvent(incomingOccurredAt, storedOccurredAt) {
  if (!storedOccurredAt) return false;
  return new Date(incomingOccurredAt) <= new Date(storedOccurredAt);
}

function normalizeCurrencyCode(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim().toUpperCase();
  return /^[A-Z]{3}$/.test(trimmed) ? trimmed : null;
}

function parseCentsValue(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.round(value) : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      return Number.isSafeInteger(parsed) ? parsed : null;
    }
  }
  return null;
}

function extractAdjustmentItems(data) {
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.raw_items)) return data.raw_items;
  return [];
}

function extractAdjustmentCurrency(eventOrData) {
  const data = eventOrData?.data && eventOrData?.event_type ? eventOrData.data : (eventOrData || {});
  return (
    normalizeCurrencyCode(data?.totals?.currency_code) ||
    normalizeCurrencyCode(data?.currency_code) ||
    normalizeCurrencyCode(data?.currency) ||
    null
  );
}

function extractAdjustmentTotalCents(eventOrData) {
  const data = eventOrData?.data && eventOrData?.event_type ? eventOrData.data : (eventOrData || {});
  const topTotal = parseCentsValue(data?.totals?.total);
  if (topTotal !== null) return Math.abs(topTotal);

  const storedTotal = parseCentsValue(data?.amount_cents);
  if (storedTotal !== null) return Math.abs(storedTotal);

  const items = extractAdjustmentItems(data);
  if (items.length === 0) return null;

  let itemSum = 0;
  let sawAmount = false;
  for (const item of items) {
    const rawAmt = parseCentsValue(item?.totals?.total ?? item?.amount);
    if (rawAmt !== null) {
      itemSum += Math.abs(rawAmt);
      sawAmount = true;
    }
  }
  return sawAmount ? itemSum : null;
}

function extractTransactionTotalAndCurrency(transaction) {
  if (!transaction || typeof transaction !== 'object') {
    return { totalCents: null, currency: null };
  }
  const rawTotal =
    transaction?.details?.totals?.total ??
    transaction?.details?.totals?.grand_total ??
    transaction?.amount_cents ??
    transaction?.amountCents ??
    transaction?.totalCents ??
    null;
  const parsed = parseCentsValue(rawTotal);
  const totalCents = parsed !== null ? Math.abs(parsed) : null;
  const currency =
    normalizeCurrencyCode(transaction?.details?.totals?.currency_code) ||
    normalizeCurrencyCode(transaction?.currency_code) ||
    normalizeCurrencyCode(transaction?.currency) ||
    null;

  return { totalCents, currency };
}

function _classifyAdjustmentNature(data, transaction = null) {
  const topLevelType = data?.type ? String(data.type).trim().toLowerCase() : null;
  const items = extractAdjustmentItems(data);
  const itemTypes = items
    .map((item) => (item?.type ? String(item.type).trim().toLowerCase() : null))
    .filter((t) => t && ['full', 'partial', 'tax', 'proration'].includes(t));
  const nonTaxItemTypes = itemTypes.filter((t) => t !== 'tax');

  const isTaxOnly = itemTypes.length > 0
    ? itemTypes.every((t) => t === 'tax')
    : topLevelType === 'tax';

  const adjTotalCents = extractAdjustmentTotalCents(data);
  const adjCurrency = extractAdjustmentCurrency(data);
  const txnMeta = extractTransactionTotalAndCurrency(transaction);
  const currenciesConfirmedEqual = Boolean(txnMeta.currency && adjCurrency && txnMeta.currency === adjCurrency);
  const hasComparableTotals = Boolean(
    currenciesConfirmedEqual &&
    txnMeta.totalCents !== null &&
    txnMeta.totalCents > 0 &&
    adjTotalCents !== null &&
    adjTotalCents > 0
  );
  const coversFullTxnTotal = Boolean(hasComparableTotals && adjTotalCents >= txnMeta.totalCents);
  const strictlyLessThanTxnTotal = Boolean(hasComparableTotals && adjTotalCents < txnMeta.totalCents);

  let isPartial = false;
  if (!isTaxOnly) {
    if (coversFullTxnTotal) {
      isPartial = false;
    } else if (strictlyLessThanTxnTotal) {
      isPartial = true;
    } else if (nonTaxItemTypes.length > 0) {
      // Never let Paddle's itemized container top-level type ('partial') mask full-item adjustments.
      isPartial = !nonTaxItemTypes.every((t) => t === 'full');
    } else {
      isPartial = topLevelType === 'partial' || topLevelType === 'proration';
    }
  }

  let adjustmentType = 'unknown';
  if (itemTypes.length > 0) {
    if (nonTaxItemTypes.length === 0) {
      adjustmentType = 'tax';
    } else if (coversFullTxnTotal) {
      adjustmentType = 'full';
    } else if (strictlyLessThanTxnTotal && nonTaxItemTypes.every((t) => t === 'full')) {
      adjustmentType = 'partial';
    } else {
      const uniqueNonTax = new Set(nonTaxItemTypes);
      adjustmentType = uniqueNonTax.size === 1 ? nonTaxItemTypes[0] : 'mixed';
    }
  } else if (coversFullTxnTotal) {
    adjustmentType = 'full';
  } else if (strictlyLessThanTxnTotal && topLevelType === 'full') {
    adjustmentType = 'partial';
  } else if (topLevelType && ['full', 'partial', 'tax', 'proration', 'mixed'].includes(topLevelType)) {
    adjustmentType = topLevelType;
  }

  return {
    topLevelType,
    itemTypes,
    nonTaxItemTypes,
    isTaxOnly,
    isPartial,
    adjustmentType,
    adjTotalCents,
    adjCurrency,
    coversFullTxnTotal,
    strictlyLessThanTxnTotal,
  };
}

/**
 * Resolves normalized adjustment_type for persistence in public.adjustments.
 * Prioritizes item-level types and authoritative transaction totals so Paddle
 * Dashboard full refunds (which emit top-level type='partial' with items[].type='full')
 * are accurately classified as 'full' rather than 'partial'.
 *
 * @param {object} data
 * @param {object} [opts]
 * @param {object} [opts.transaction]
 * @returns {'full'|'partial'|'tax'|'proration'|'mixed'|'unknown'}
 */
function resolveAdjustmentType(data, opts = {}) {
  return _classifyAdjustmentNature(data, opts?.transaction || null).adjustmentType;
}

/**
 * Evaluates a Paddle Billing v1 adjustment payload (adjustment.created / adjustment.updated).
 * Distinguishes top-level itemized container `type` ('partial') from item-level types
 * (`items[].type`) and authoritative transaction totals.
 *
 * Business Rules:
 *   1. Pending refunds (pending_approval) must NOT revoke entitlements.
 *   2. Rejected refunds (rejected) must NOT revoke entitlements.
 *   3. Partial refunds must NOT revoke subscription or Lifetime entitlements.
 *   4. Tax-only adjustments must NOT revoke entitlements.
 *   5. Chargeback warnings / warning reversals / credits / credit reversals must NOT revoke entitlements.
 *   6. Formal approved chargebacks mark 'disputed' and revoke affected entitlement.
 *   7. Full approved refunds mark 'refunded' and revoke affected entitlement.
 *   8. Reversals (chargeback_reverse, or status === 'reversed' on chargeback/refund) trigger
 *      authoritative eligibility recalculation instead of blind restoration.
 *
 * @param {object} eventOrData  Verified Paddle event object or adjustment object.
 * @param {object} [opts]
 * @param {object} [opts.transaction]  Authoritative transaction or purchase row for total/currency comparison.
 * @returns {{
 *   shouldRevoke: boolean,
 *   shouldCheckReversal: boolean,
 *   purchaseStatus: 'refunded' | 'disputed' | null,
 *   reason: string,
 *   isActionable: boolean,
 *   action: string,
 *   status: string,
 *   adjustmentType: string,
 *   isTaxOnly: boolean,
 *   isPartial: boolean
 * }}
 */
function evaluateAdjustment(eventOrData, opts = {}) {
  const data = eventOrData?.data && eventOrData?.event_type ? eventOrData.data : (eventOrData || {});
  const action = String(data.action || 'unknown').trim().toLowerCase();
  const status = String(data.status || 'unknown').trim().toLowerCase();
  const {
    adjustmentType,
    isTaxOnly,
    isPartial,
  } = _classifyAdjustmentNature(data, opts?.transaction || null);

  const base = {
    action,
    status,
    adjustmentType,
    isTaxOnly,
    isPartial,
  };

  // 1. Chargeback warnings and warning reversals — pre-dispute alerts; never revoke
  if (action === 'chargeback_warning' || action === 'chargeback_warning_reverse') {
    return {
      ...base,
      shouldRevoke: false,
      shouldCheckReversal: false,
      purchaseStatus: null,
      reason: action === 'chargeback_warning' ? 'chargeback_warning_pre_dispute' : 'chargeback_warning_reversed',
      isActionable: false,
    };
  }

  // 2. Account credits and credit reversals — never revoke paid entitlement
  if (action === 'credit' || action === 'credit_reverse') {
    return {
      ...base,
      shouldRevoke: false,
      shouldCheckReversal: false,
      purchaseStatus: null,
      reason: `${action}_adjustment`,
      isActionable: false,
    };
  }

  // 3. Explicit chargeback reversal action
  if (action === 'chargeback_reverse') {
    if (status === 'pending_approval' || status === 'rejected') {
      return {
        ...base,
        shouldRevoke: false,
        shouldCheckReversal: false,
        purchaseStatus: null,
        reason: `chargeback_reverse_${status}`,
        isActionable: false,
      };
    }
    return {
      ...base,
      shouldRevoke: false,
      shouldCheckReversal: true,
      purchaseStatus: null,
      reason: 'chargeback_reversed',
      isActionable: true,
    };
  }

  // 4. Pending approval — never revoke prematurely
  if (status === 'pending_approval') {
    return {
      ...base,
      shouldRevoke: false,
      shouldCheckReversal: false,
      purchaseStatus: null,
      reason: `${action}_pending_approval`,
      isActionable: false,
    };
  }

  // 5. Rejected adjustment — never revoke
  if (status === 'rejected') {
    return {
      ...base,
      shouldRevoke: false,
      shouldCheckReversal: false,
      purchaseStatus: null,
      reason: `${action}_rejected`,
      isActionable: false,
    };
  }

  // 6. Reversed original adjustment (adjustment.updated with status='reversed')
  if (status === 'reversed') {
    if (action === 'chargeback' || action === 'refund') {
      return {
        ...base,
        shouldRevoke: false,
        shouldCheckReversal: true,
        purchaseStatus: null,
        reason: `${action}_reversed`,
        isActionable: true,
      };
    }
    return {
      ...base,
      shouldRevoke: false,
      shouldCheckReversal: false,
      purchaseStatus: null,
      reason: `${action}_reversed_noop`,
      isActionable: false,
    };
  }

  // 7. Tax-only adjustment — never revoke
  if (isTaxOnly) {
    return {
      ...base,
      shouldRevoke: false,
      shouldCheckReversal: false,
      purchaseStatus: null,
      reason: 'tax_adjustment',
      isActionable: false,
    };
  }

  // 8. Formal approved chargeback — mark 'disputed' and revoke affected entitlement
  if (action === 'chargeback' && status === 'approved') {
    return {
      ...base,
      shouldRevoke: true,
      shouldCheckReversal: false,
      purchaseStatus: 'disputed',
      reason: 'chargeback_filed',
      isActionable: true,
    };
  }

  // 9. Partial refund — goodwill/partial rebate; do not revoke software license
  if (action === 'refund' && isPartial) {
    return {
      ...base,
      shouldRevoke: false,
      shouldCheckReversal: false,
      purchaseStatus: null,
      reason: 'partial_refund_goodwill',
      isActionable: false,
    };
  }

  // 10. Full approved refund — mark 'refunded' and revoke affected entitlement
  if (action === 'refund' && status === 'approved') {
    return {
      ...base,
      shouldRevoke: true,
      shouldCheckReversal: false,
      purchaseStatus: 'refunded',
      reason: 'full_refund_approved',
      isActionable: true,
    };
  }

  return {
    ...base,
    shouldRevoke: false,
    shouldCheckReversal: false,
    purchaseStatus: null,
    reason: `unhandled_${action}_${status}_${adjustmentType}`,
    isActionable: false,
  };
}

module.exports = {
  verifyPaddleWebhook,
  parsePaddleSignatureHeader,
  getWebhookSecrets,
  extractCustomUserId,
  extractBillingEmail,
  isStaleEvent,
  normalizeCurrencyCode,
  parseCentsValue,
  extractAdjustmentCurrency,
  extractAdjustmentTotalCents,
  extractTransactionTotalAndCurrency,
  resolveAdjustmentType,
  evaluateAdjustment,
  WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS,
};
