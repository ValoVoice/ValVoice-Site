/**
 * ValVoice Backend — Stage 3 Payout Tracking & Reconciliation
 *
 * Handles:
 *   1. Paddle `payout.created` / `payout.paid` webhook & Events API extraction
 *      and atomic persistence via `public.apply_payout_event(...)`.
 *   2. Asynchronous Paddle `payout_reconciliation` report creation, polling,
 *      download-URL retrieval, and RFC-4180 CSV parsing.
 *   3. Atomic ingestion into `public.payout_movements` + payout total reconciliation
 *      via `public.reconcile_payout_movements(...)`.
 *   4. Cross-checking transaction movements against Stage 2 `public.purchase_financials`
 *      and `public.purchases` without fabricating missing values or misattributing
 *      account-level fees/rebates (`swift_fee`, `rebate`) to individual purchases.
 *   5. Durable `public.reconciliation_runs` orchestration.
 */

'use strict';

const crypto = require('crypto');
const defaultDb = require('./supabase');
const defaultPaddle = require('./paddle');
const { normalizeCurrencyCode, parseCentsValue } = require('./webhook');

const PAYOUT_EVENT_TYPES = Object.freeze(['payout.created', 'payout.paid']);
const VALID_PAYOUT_STATUSES = new Set(['unpaid', 'paid']);
const VALID_REPORT_STATUSES = new Set(['pending', 'ready', 'failed', 'expired']);
const ACCOUNT_LEVEL_MOVEMENT_TYPES = new Set(['swift_fee', 'rebate']);
const ADJUSTMENT_MOVEMENT_TYPES = new Set([
  'refund',
  'credit',
  'chargeback',
  'chargeback_reverse',
  'chargeback_warning',
  'chargeback_warning_reverse',
]);
const CSV_MONETARY_UNIT_MODES = Object.freeze(['minor_units', 'major_decimal']);
// Verified from genuine Paddle Sandbox payout_reconciliation CSV
// (`payout_reconciliation-149919-2026-12-13-18-26-20.csv`, 10 real rows):
// monetary columns are unquoted major-unit decimals (e.g., 15.00, 1389.35, 2, 184.6, -12.33).
const VERIFIED_PAYOUT_CSV_UNIT_MODE = 'major_decimal';
const EVENT_RETENTION_DAYS = 89; // Paddle GET /events retains 90 days
const EVENT_WATERMARK_OVERLAP_MS = 60 * 60 * 1000; // 1h overlap for eventual consistency

// Explicit Paddle Billing decimal places (verified against Paddle Supported Currencies;
// overrides ICU defaults such as HUF=0 vs Paddle HUF=2).
const CURRENCY_DECIMAL_PLACES = Object.freeze({
  // Zero-decimal currencies
  BIF: 0, CLP: 0, DJF: 0, GNF: 0, ISK: 0, JPY: 0, KMF: 0, KRW: 0,
  PYG: 0, RWF: 0, UGX: 0, VND: 0, VUV: 0, XAF: 0, XOF: 0, XPF: 0,
  // Three-decimal currencies
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
  // Explicitly verified Paddle 2-decimal currencies (including HUF)
  ARS: 2, AUD: 2, BRL: 2, CAD: 2, CHF: 2, CNY: 2, COP: 2, CZK: 2,
  DKK: 2, EUR: 2, GBP: 2, HKD: 2, HUF: 2, ILS: 2, INR: 2, MXN: 2,
  NOK: 2, NZD: 2, PEN: 2, PLN: 2, RUB: 2, SEK: 2, SGD: 2, THB: 2,
  TRY: 2, TWD: 2, UAH: 2, USD: 2, ZAR: 2,
});

function getCurrencyDecimalPlaces(currencyCode) {
  const code = normalizeCurrencyCode(currencyCode);
  if (!code) return 2;
  if (Object.prototype.hasOwnProperty.call(CURRENCY_DECIMAL_PLACES, code)) {
    return CURRENCY_DECIMAL_PLACES[code];
  }
  try {
    const resolved = new Intl.NumberFormat('en-US', { style: 'currency', currency: code })
      .resolvedOptions()
      .maximumFractionDigits;
    if (Number.isInteger(resolved) && resolved >= 0 && resolved <= 3) {
      return resolved;
    }
  } catch {
    // Fallback to standard 2-decimal precision for unrecognized codes
  }
  return 2;
}

/**
 * Evaluates whether real Paddle `payout_reconciliation` report creation/ingestion
 * is permitted. CSV monetary unit format is verified as `'major_decimal'` from
 * genuine Sandbox output, while automated report creation/ingestion remains
 * explicitly gated behind PADDLE_PAYOUT_REPORT_INGESTION_ENABLED='true' because
 * Sandbox currently has 0 payouts with remittance_reference.
 */
function getReportIngestionGate(opts = {}) {
  const overrideUnit = _trimOrNull(opts.monetaryUnit)?.toLowerCase() || null;
  if (overrideUnit && CSV_MONETARY_UNIT_MODES.includes(overrideUnit)) {
    return {
      allowed: true,
      unitMode: overrideUnit,
      source: 'explicit_option',
      blocker: null,
    };
  }

  const enabled = String(process.env.PADDLE_PAYOUT_REPORT_INGESTION_ENABLED || '').trim().toLowerCase() === 'true';
  const envUnit = _trimOrNull(process.env.PADDLE_PAYOUT_REPORT_CSV_UNITS)?.toLowerCase() || null;
  const resolvedUnit = envUnit
    ? (CSV_MONETARY_UNIT_MODES.includes(envUnit) ? envUnit : null)
    : VERIFIED_PAYOUT_CSV_UNIT_MODE;

  if (enabled && resolvedUnit) {
    return {
      allowed: true,
      unitMode: resolvedUnit,
      source: envUnit ? 'env' : 'verified_sandbox_default',
      blocker: null,
    };
  }

  return {
    allowed: false,
    unitMode: resolvedUnit,
    source: 'opt_in_gate',
    blocker: enabled
      ? 'invalid_payout_reconciliation_csv_units'
      : 'payout_report_ingestion_not_enabled_no_sandbox_payouts_verified',
  };
}

function _trimOrNull(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function _isoOrNull(value) {
  const trimmed = _trimOrNull(value);
  if (!trimmed) return null;
  // Paddle CSV UTC timestamps may use space separators and/or omit trailing 'Z'
  // (e.g. '2026-12-09 17:53:52.463' or '2026-12-09 17:52:06.683 Z').
  const utcSpaceMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:\s*Z)?$/i);
  const normalized = utcSpaceMatch ? `${utcSpaceMatch[1]}T${utcSpaceMatch[2]}Z` : trimmed;
  if (Number.isNaN(Date.parse(normalized))) return null;
  return normalized;
}

function _decimalOrNull(value, { allowNegative = false } = {}) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return (allowNegative || value >= 0) ? String(value) : null;
  }
  const trimmed = _trimOrNull(value);
  if (!trimmed) return null;
  const pattern = allowNegative ? /^-?\d+(\.\d+)?$/ : /^\d+(\.\d+)?$/;
  return pattern.test(trimmed) ? trimmed : null;
}

/**
 * Extracts and validates Paddle payout fields from a `payout.created` / `payout.paid`
 * webhook event or Events API item without inventing missing fields.
 *
 * @param {object} eventOrData
 * @param {string|null} [occurredAt]
 * @returns {{
 *   payoutId: string,
 *   remittanceReference: string|null,
 *   status: 'unpaid'|'paid',
 *   amountCents: number,
 *   currency: string,
 *   occurredAt: string|null
 * }}
 */
function extractPayoutEventFields(eventOrData, occurredAt = null) {
  const isEventEnvelope = Boolean(eventOrData && typeof eventOrData === 'object' && eventOrData.data && eventOrData.event_type);
  const data = isEventEnvelope ? eventOrData.data : (eventOrData || {});
  const eventType = isEventEnvelope ? String(eventOrData.event_type).trim().toLowerCase() : null;

  const payoutId = _trimOrNull(data.id);
  if (!payoutId || !payoutId.startsWith('payout_')) {
    throw Object.assign(new Error(`Invalid or missing payout ID: ${payoutId || 'null'}`), { status: 400 });
  }

  let status = _trimOrNull(data.status)?.toLowerCase() || null;
  if (!status && eventType === 'payout.paid') status = 'paid';
  if (!status && eventType === 'payout.created') status = 'unpaid';
  if (!status || !VALID_PAYOUT_STATUSES.has(status)) {
    throw Object.assign(new Error(`Invalid payout status "${data.status}" for ${payoutId}`), { status: 400 });
  }

  const amountCents = parseCentsValue(data.amount);
  if (amountCents === null || amountCents < 0) {
    throw Object.assign(new Error(`Invalid payout amount "${data.amount}" for ${payoutId}`), { status: 400 });
  }

  const currency = normalizeCurrencyCode(data.currency_code || data.currency);
  if (!currency) {
    throw Object.assign(new Error(`Invalid payout currency "${data.currency_code}" for ${payoutId}`), { status: 400 });
  }

  const resolvedOccurredAt = _isoOrNull(occurredAt) || _isoOrNull(eventOrData?.occurred_at) || _isoOrNull(data.updated_at) || _isoOrNull(data.created_at);

  return {
    payoutId,
    remittanceReference: _trimOrNull(data.remittance_reference),
    status,
    amountCents,
    currency,
    occurredAt: resolvedOccurredAt,
  };
}

/**
 * Calls `public.apply_payout_event(...)` RPC atomically.
 *
 * @param {object} payoutFields
 * @param {object} [db]
 * @returns {Promise<object|null>}
 */
async function applyPayoutEventRpc(payoutFields, db = defaultDb) {
  const rows = await db.rpc('apply_payout_event', {
    p_payout_id: payoutFields.payoutId,
    p_remittance_reference: payoutFields.remittanceReference || null,
    p_status: payoutFields.status,
    p_amount_cents: payoutFields.amountCents,
    p_currency: payoutFields.currency,
    p_event_occurred_at: payoutFields.occurredAt || null,
  });
  return Array.isArray(rows) ? (rows[0] || null) : rows;
}

/**
 * Minimal RFC-4180 CSV parser supporting quoted fields, embedded commas/newlines,
 * escaped quotes (`""`), CRLF/LF line endings, and UTF-8 BOM.
 *
 * @param {string} csvText
 * @returns {{ headers: string[], rows: Array<Record<string, string>> }}
 */
function parseCsv(csvText) {
  if (typeof csvText !== 'string') {
    throw new Error('CSV input must be a string');
  }
  const cleanText = csvText.replace(/^\uFEFF/, '');
  if (!cleanText.trim()) {
    return { headers: [], rows: [] };
  }

  const records = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < cleanText.length; i += 1) {
    const ch = cleanText[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleanText[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (cleanText[i + 1] === '\n') i += 1;
      row.push(field);
      records.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      records.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (inQuotes) {
    throw new Error('Malformed CSV: unterminated quoted field');
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    records.push(row);
  }

  const nonEmptyRecords = records.filter((r) => !(r.length === 1 && r[0].trim() === ''));
  if (nonEmptyRecords.length === 0) {
    return { headers: [], rows: [] };
  }

  const headers = nonEmptyRecords[0].map((h) => h.trim().toLowerCase());
  const rows = [];
  for (let rIdx = 1; rIdx < nonEmptyRecords.length; rIdx += 1) {
    const values = nonEmptyRecords[rIdx];
    const obj = {};
    for (let cIdx = 0; cIdx < headers.length; cIdx += 1) {
      const key = headers[cIdx];
      if (!key) continue;
      obj[key] = values[cIdx] !== undefined ? values[cIdx].trim() : '';
    }
    rows.push(obj);
  }

  return { headers, rows };
}

function _parseMonetaryToMinorUnits(raw, currencyCode, unitMode, rowIndex, colName) {
  if (!CSV_MONETARY_UNIT_MODES.includes(unitMode)) {
    throw Object.assign(
      new Error(`Unverified CSV monetary unit mode "${unitMode || 'unset'}" (expected minor_units or major_decimal)`),
      { status: 400, code: 'UNVERIFIED_CSV_UNITS' }
    );
  }

  const str = typeof raw === 'number' ? (Number.isFinite(raw) ? String(raw) : '') : String(raw).trim();
  if (!str) {
    throw new Error(`Row ${rowIndex}: required monetary column "${colName}" is empty`);
  }

  if (unitMode === 'minor_units') {
    if (!/^-?\d+$/.test(str)) {
      throw new Error(`Row ${rowIndex}: non-integer minor-unit value "${str}" in column "${colName}"`);
    }
    const parsed = Number.parseInt(str, 10);
    if (!Number.isSafeInteger(parsed)) {
      throw new Error(`Row ${rowIndex}: integer overflow "${str}" in column "${colName}"`);
    }
    return parsed;
  }

  // unitMode === 'major_decimal': exact string arithmetic without float multiplication rounding
  const match = str.match(/^(-)?(\d+)(?:\.(\d+))?$/);
  if (!match) {
    throw new Error(`Row ${rowIndex}: invalid major-unit decimal value "${str}" in column "${colName}"`);
  }
  const negative = Boolean(match[1]);
  const intPart = match[2];
  const fracPart = match[3] || '';
  const decimals = getCurrencyDecimalPlaces(currencyCode);

  if (fracPart.length > decimals) {
    const extraDigits = fracPart.slice(decimals);
    if (/[^0]/.test(extraDigits)) {
      throw new Error(
        `Row ${rowIndex}: fractional precision "${str}" exceeds ${decimals} decimal place(s) for ${currencyCode || 'currency'} in column "${colName}"`
      );
    }
  }

  const normalizedFrac = fracPart.slice(0, decimals).padEnd(decimals, '0');
  const combinedDigits = `${intPart}${normalizedFrac}`.replace(/^0+(?=\d)/, '');
  const magnitude = Number.parseInt(combinedDigits || '0', 10);
  if (!Number.isSafeInteger(magnitude)) {
    throw new Error(`Row ${rowIndex}: converted minor-unit overflow "${str}" in column "${colName}"`);
  }
  return negative && magnitude !== 0 ? -magnitude : magnitude;
}

function _parseOptionalSignedCents(row, keys, rowIndex, { required = false, currency = null, unitMode } = {}) {
  for (const key of keys) {
    if (!(key in row)) continue;
    const raw = row[key];
    if (raw === '' || raw === null || raw === undefined) {
      if (required) {
        throw new Error(`Row ${rowIndex}: required monetary column "${key}" is empty`);
      }
      return null;
    }
    return _parseMonetaryToMinorUnits(raw, currency, unitMode, rowIndex, key);
  }
  if (required) {
    throw new Error(`Row ${rowIndex}: missing required column (${keys.join(' / ')})`);
  }
  return null;
}

function _firstNonEmpty(row, keys) {
  for (const key of keys) {
    const val = _trimOrNull(row[key]);
    if (val) return val;
  }
  return null;
}

function _deterministicMovementId(fields, occurrenceIndex) {
  const canonical = [
    fields.remittanceReference || '',
    fields.movementType || '',
    fields.movementOccurredAt || '',
    fields.transactionId || '',
    fields.paddleAdjustmentId || '',
    fields.balanceCurrency || '',
    fields.payoutCurrency || '',
    String(fields.movementBalanceCents),
    String(occurrenceIndex),
  ].join('|');
  const digest = crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
  return `pmv_${digest}`;
}

/**
 * Parses a Paddle Billing `payout_reconciliation` CSV report into normalized
 * movement records without fabricating missing currencies, totals, or purchase links.
 *
 * Requires an explicit verified `monetaryUnit` (`'minor_units'` or `'major_decimal'`)
 * either via `opts.monetaryUnit` or `PADDLE_PAYOUT_REPORT_CSV_UNITS`.
 *
 * @param {string} csvText
 * @param {object} [opts]
 * @param {'minor_units'|'major_decimal'} [opts.monetaryUnit]
 * @returns {Array<object>}
 */
function parsePayoutReconciliationCsv(csvText, opts = {}) {
  const unitMode = _trimOrNull(opts.monetaryUnit)?.toLowerCase() || getReportIngestionGate().unitMode;
  if (!CSV_MONETARY_UNIT_MODES.includes(unitMode)) {
    throw Object.assign(
      new Error('Cannot parse payout_reconciliation CSV: invalid monetary unit mode (expected minor_units or major_decimal)'),
      { status: 400, code: 'UNVERIFIED_CSV_UNITS' }
    );
  }

  const { headers, rows } = parseCsv(csvText);
  if (headers.length === 0) return [];

  if (!headers.includes('balance_movement_in_balance_currency')) {
    throw new Error('Malformed payout_reconciliation CSV: missing balance_movement_in_balance_currency header');
  }
  if (!headers.includes('balance_currency_code') && !headers.includes('balance_currency')) {
    throw new Error('Malformed payout_reconciliation CSV: missing balance_currency_code header');
  }

  const occurrenceCounts = new Map();
  const movements = [];

  for (let idx = 0; idx < rows.length; idx += 1) {
    const row = rows[idx];
    const rowNum = idx + 2; // 1-based CSV line including header

    const balanceCurrency = normalizeCurrencyCode(_firstNonEmpty(row, ['balance_currency_code', 'balance_currency']));
    if (!balanceCurrency) {
      throw new Error(`Row ${rowNum}: invalid or missing balance currency code`);
    }
    const payoutCurrency = normalizeCurrencyCode(_firstNonEmpty(row, ['payout_currency_code', 'payout_currency']));
    const transactionCurrency = normalizeCurrencyCode(_firstNonEmpty(row, ['transaction_currency_code', 'transaction_currency']));
    const txnAmountCurrency = transactionCurrency || balanceCurrency;

    const movementBalanceCents = _parseOptionalSignedCents(
      row,
      ['balance_movement_in_balance_currency'],
      rowNum,
      { required: true, currency: balanceCurrency, unitMode }
    );

    const movementType = (_firstNonEmpty(row, ['balance_movement_type']) || 'unknown').toLowerCase();
    const rawTxnId = _firstNonEmpty(row, ['transaction_id']);
    const rawAdjId = _firstNonEmpty(row, ['adjustment_id']);
    const remittanceReference = _firstNonEmpty(row, ['remittance_reference']);
    const movementOccurredAt = _isoOrNull(_firstNonEmpty(row, ['balance_movement_date']));

    // Account-level fees/rebates (e.g. swift_fee, rebate) or rows without transaction_id
    // MUST NEVER be attributed to an individual customer purchase.
    const isAccountLevel = ACCOUNT_LEVEL_MOVEMENT_TYPES.has(movementType) || !rawTxnId;
    const transactionId = isAccountLevel ? null : rawTxnId;
    const paddleAdjustmentId = isAccountLevel ? null : rawAdjId;

    const baseFields = {
      remittanceReference,
      transactionId,
      paddleAdjustmentId,
      movementType,
      isAccountLevel,
      movementOccurredAt,
      reason: _firstNonEmpty(row, ['reason']),
      transactionCurrency,
      balanceCurrency,
      payoutCurrency,
      exchangeRate: _decimalOrNull(_firstNonEmpty(row, [
        'transaction_to_balance_currency_exchange_rate',
        'transaction_to_balance_currency_base_exchange_rate',
      ])),
      baseExchangeRate: _decimalOrNull(_firstNonEmpty(row, ['transaction_to_balance_currency_base_exchange_rate'])),
      exchangeMarginRate: _decimalOrNull(_firstNonEmpty(row, ['exchange_margin_rate']), { allowNegative: true }),
      grossTransactionCents: _parseOptionalSignedCents(row, ['total_gross_in_transaction_currency'], rowNum, { currency: txnAmountCurrency, unitMode }),
      grossBalanceCents: _parseOptionalSignedCents(row, ['total_gross_in_balance_currency'], rowNum, { currency: balanceCurrency, unitMode }),
      subtotalTransactionCents: _parseOptionalSignedCents(row, ['subtotal_in_transaction_currency'], rowNum, { currency: txnAmountCurrency, unitMode }),
      subtotalBalanceCents: _parseOptionalSignedCents(row, ['subtotal_in_balance_currency'], rowNum, { currency: balanceCurrency, unitMode }),
      discountTransactionCents: _parseOptionalSignedCents(row, ['discount_in_transaction_currency'], rowNum, { currency: txnAmountCurrency, unitMode }),
      discountBalanceCents: _parseOptionalSignedCents(row, ['discount_in_balance_currency'], rowNum, { currency: balanceCurrency, unitMode }),
      taxTransactionCents: _parseOptionalSignedCents(row, ['tax_in_transaction_currency'], rowNum, { currency: txnAmountCurrency, unitMode }),
      taxBalanceCents: _parseOptionalSignedCents(row, ['tax_in_balance_currency'], rowNum, { currency: balanceCurrency, unitMode }),
      paddleFeeBalanceCents: _parseOptionalSignedCents(row, ['paddle_fee_in_balance_currency'], rowNum, { currency: balanceCurrency, unitMode }),
      retainedFeeBalanceCents: _parseOptionalSignedCents(row, ['retained_fee_in_balance_currency'], rowNum, { currency: balanceCurrency, unitMode }),
      fxFeeBalanceCents: _parseOptionalSignedCents(row, ['fx_fee_in_balance_currency'], rowNum, { currency: balanceCurrency, unitMode }),
      fxFeePrecisionAdjBalanceCents: _parseOptionalSignedCents(row, ['fx_fee_precision_adjustment_in_balance_currency'], rowNum, { currency: balanceCurrency, unitMode }),
      chargebackFeeBalanceCents: _parseOptionalSignedCents(row, ['chargeback_fee_in_balance_currency'], rowNum, { currency: balanceCurrency, unitMode }),
      payoutRebatesAndFeesBalanceCents: _parseOptionalSignedCents(row, ['payout_rebates_and_fees_in_balance_currency'], rowNum, { currency: balanceCurrency, unitMode }),
      movementTransactionCents: _parseOptionalSignedCents(row, ['balance_movement_in_transaction_currency'], rowNum, { currency: txnAmountCurrency, unitMode }),
      movementBalanceCents,
    };

    const explicitId = _firstNonEmpty(row, ['balance_movement_id', 'id']);
    let movementId = explicitId;
    if (!movementId) {
      const fingerprintBase = [
        remittanceReference || '',
        movementType,
        movementOccurredAt || '',
        transactionId || '',
        paddleAdjustmentId || '',
        balanceCurrency,
        payoutCurrency || '',
        String(movementBalanceCents),
      ].join('|');
      const occ = (occurrenceCounts.get(fingerprintBase) || 0) + 1;
      occurrenceCounts.set(fingerprintBase, occ);
      movementId = _deterministicMovementId(baseFields, occ);
    }

    movements.push({
      id: movementId,
      ...baseFields,
    });
  }

  return movements;
}

function _toRpcMovementPayload(m) {
  return {
    id: m.id,
    remittance_reference: m.remittanceReference,
    transaction_id: m.transactionId,
    paddle_adjustment_id: m.paddleAdjustmentId,
    movement_type: m.movementType,
    is_account_level: Boolean(m.isAccountLevel),
    movement_occurred_at: m.movementOccurredAt,
    reason: m.reason,
    transaction_currency: m.transactionCurrency,
    balance_currency: m.balanceCurrency,
    payout_currency: m.payoutCurrency || null,
    exchange_rate: m.exchangeRate,
    base_exchange_rate: m.baseExchangeRate || null,
    exchange_margin_rate: m.exchangeMarginRate || null,
    gross_transaction_cents: m.grossTransactionCents,
    gross_balance_cents: m.grossBalanceCents,
    subtotal_transaction_cents: m.subtotalTransactionCents,
    subtotal_balance_cents: m.subtotalBalanceCents,
    discount_transaction_cents: m.discountTransactionCents,
    discount_balance_cents: m.discountBalanceCents,
    tax_transaction_cents: m.taxTransactionCents,
    tax_balance_cents: m.taxBalanceCents,
    paddle_fee_balance_cents: m.paddleFeeBalanceCents,
    retained_fee_balance_cents: m.retainedFeeBalanceCents,
    fx_fee_balance_cents: m.fxFeeBalanceCents,
    fx_fee_precision_adj_balance_cents: m.fxFeePrecisionAdjBalanceCents,
    chargeback_fee_balance_cents: m.chargebackFeeBalanceCents,
    payout_rebates_and_fees_balance_cents: m.payoutRebatesAndFeesBalanceCents,
    movement_transaction_cents: m.movementTransactionCents,
    movement_balance_cents: m.movementBalanceCents,
  };
}

function _isAdjustmentActionCompatible(movementType, adj) {
  const action = String(adj?.action || '').trim().toLowerCase();
  const status = String(adj?.status || '').trim().toLowerCase();
  if (!action) return true;
  if (movementType === 'refund') return action === 'refund';
  if (movementType === 'credit') return action === 'credit' || action === 'credit_reverse';
  if (movementType === 'chargeback') return action === 'chargeback';
  if (movementType === 'chargeback_reverse') {
    return action === 'chargeback_reverse' || (action === 'chargeback' && status === 'reversed');
  }
  if (movementType === 'chargeback_warning') return action === 'chargeback_warning';
  if (movementType === 'chargeback_warning_reverse') {
    return action === 'chargeback_warning_reverse' || (action === 'chargeback_warning' && status === 'reversed');
  }
  return true;
}

/**
 * Cross-checks parsed payout movements against Stage 2 `purchases`,
 * `purchase_financials`, and `adjustments` records. Never modifies
 * `purchase_financials` and never fabricates missing values.
 *
 * @param {Array<object>} movements
 * @param {Map<string, object>} purchasesById
 * @param {Map<string, object>} financialsByPurchaseId
 * @param {Map<string, object>} [adjustmentsById]
 * @returns {{
 *   missingPurchases: string[],
 *   missingPurchaseFinancials: string[],
 *   missingAdjustments: string[],
 *   discrepancies: Array<object>,
 *   matchedTransactions: string[],
 *   matchedAdjustments: string[]
 * }}
 */
function compareMovementsAgainstPurchaseFinancials(
  movements,
  purchasesById,
  financialsByPurchaseId,
  adjustmentsById = new Map()
) {
  const missingPurchases = new Set();
  const missingPurchaseFinancials = new Set();
  const missingAdjustments = new Set();
  const discrepancies = [];
  const matchedTransactions = new Set();
  const matchedAdjustments = new Set();

  const saleTotalsByTxn = new Map();
  const adjAggById = new Map();

  for (const m of movements || []) {
    if (m.isAccountLevel || !m.transactionId) continue;

    if (!purchasesById.has(m.transactionId)) {
      missingPurchases.add(m.transactionId);
      if (m.paddleAdjustmentId && !adjustmentsById.has(m.paddleAdjustmentId)) {
        missingAdjustments.add(m.paddleAdjustmentId);
      }
      continue;
    }

    if (m.movementType === 'sale') {
      const prev = saleTotalsByTxn.get(m.transactionId) || {
        balanceTotalCents: 0,
        balanceCurrencies: new Set(),
        transactionCurrencies: new Set(),
        grossTxnTotalCents: null,
      };
      prev.balanceTotalCents += m.movementBalanceCents;
      if (m.balanceCurrency) prev.balanceCurrencies.add(m.balanceCurrency);
      if (m.transactionCurrency) prev.transactionCurrencies.add(m.transactionCurrency);
      if (m.grossTransactionCents !== null) {
        prev.grossTxnTotalCents = (prev.grossTxnTotalCents ?? 0) + m.grossTransactionCents;
      }
      saleTotalsByTxn.set(m.transactionId, prev);
      continue;
    }

    if (ADJUSTMENT_MOVEMENT_TYPES.has(m.movementType)) {
      if (!m.paddleAdjustmentId) {
        discrepancies.push({
          transaction_id: m.transactionId,
          movement_type: m.movementType,
          reason: 'missing_adjustment_id_for_adjustment_movement',
        });
        continue;
      }

      if (!adjustmentsById.has(m.paddleAdjustmentId)) {
        missingAdjustments.add(m.paddleAdjustmentId);
        continue;
      }

      const prevAdj = adjAggById.get(m.paddleAdjustmentId) || {
        adjustmentId: m.paddleAdjustmentId,
        transactionId: m.transactionId,
        movementTypes: new Set(),
        transactionCurrencies: new Set(),
        grossTxnTotalCents: null,
        movementBalanceTotalCents: 0,
      };
      prevAdj.movementTypes.add(m.movementType);
      if (m.transactionCurrency) prevAdj.transactionCurrencies.add(m.transactionCurrency);
      if (m.grossTransactionCents !== null) {
        prevAdj.grossTxnTotalCents = (prevAdj.grossTxnTotalCents ?? 0) + m.grossTransactionCents;
      }
      prevAdj.movementBalanceTotalCents += m.movementBalanceCents;
      adjAggById.set(m.paddleAdjustmentId, prevAdj);
    }
  }

  for (const [txnId, agg] of saleTotalsByTxn.entries()) {
    const fin = financialsByPurchaseId.get(txnId);
    if (!fin) {
      missingPurchaseFinancials.add(txnId);
      continue;
    }

    if (agg.balanceCurrencies.size > 1) {
      discrepancies.push({
        transaction_id: txnId,
        reason: 'multiple_movement_balance_currencies',
        currencies: [...agg.balanceCurrencies],
      });
      continue;
    }

    const movBalanceCurrency = [...agg.balanceCurrencies][0] || null;
    if (fin.payout_currency && movBalanceCurrency && fin.payout_currency !== movBalanceCurrency) {
      discrepancies.push({
        transaction_id: txnId,
        reason: 'payout_currency_mismatch',
        expected_currency: fin.payout_currency,
        actual_currency: movBalanceCurrency,
      });
      continue;
    }

    if (fin.payout_earnings_cents !== null && fin.payout_earnings_cents !== undefined && fin.payout_earnings_cents !== agg.balanceTotalCents) {
      discrepancies.push({
        transaction_id: txnId,
        reason: 'payout_earnings_mismatch',
        expected_earnings_cents: fin.payout_earnings_cents,
        actual_movement_cents: agg.balanceTotalCents,
        diff_cents: agg.balanceTotalCents - fin.payout_earnings_cents,
      });
      continue;
    }

    const movTxnCurrency = agg.transactionCurrencies.size === 1 ? [...agg.transactionCurrencies][0] : null;
    if (
      fin.transaction_currency &&
      movTxnCurrency &&
      fin.transaction_currency === movTxnCurrency &&
      fin.gross_amount_cents !== null &&
      fin.gross_amount_cents !== undefined &&
      agg.grossTxnTotalCents !== null &&
      fin.gross_amount_cents !== agg.grossTxnTotalCents
    ) {
      discrepancies.push({
        transaction_id: txnId,
        reason: 'gross_amount_mismatch',
        expected_gross_cents: fin.gross_amount_cents,
        actual_gross_cents: agg.grossTxnTotalCents,
        diff_cents: agg.grossTxnTotalCents - fin.gross_amount_cents,
      });
      continue;
    }

    matchedTransactions.add(txnId);
  }

  for (const [adjId, agg] of adjAggById.entries()) {
    const adj = adjustmentsById.get(adjId);
    if (!adj) continue;

    if (adj.transaction_id && adj.transaction_id !== agg.transactionId) {
      discrepancies.push({
        adjustment_id: adjId,
        transaction_id: agg.transactionId,
        reason: 'adjustment_transaction_mismatch',
        expected_transaction_id: adj.transaction_id,
      });
      continue;
    }

    const incompatType = [...agg.movementTypes].find((t) => !_isAdjustmentActionCompatible(t, adj));
    if (incompatType) {
      discrepancies.push({
        adjustment_id: adjId,
        transaction_id: agg.transactionId,
        reason: 'adjustment_action_mismatch',
        expected_action: adj.action,
        actual_movement_type: incompatType,
      });
      continue;
    }

    const movTxnCurr = agg.transactionCurrencies.size === 1 ? [...agg.transactionCurrencies][0] : null;
    if (
      adj.currency &&
      movTxnCurr &&
      adj.currency === movTxnCurr &&
      adj.amount_cents !== null &&
      adj.amount_cents !== undefined &&
      agg.grossTxnTotalCents !== null &&
      Math.abs(agg.grossTxnTotalCents) !== Math.abs(adj.amount_cents)
    ) {
      discrepancies.push({
        adjustment_id: adjId,
        transaction_id: agg.transactionId,
        reason: 'adjustment_amount_mismatch',
        expected_amount_cents: Math.abs(adj.amount_cents),
        actual_gross_cents: Math.abs(agg.grossTxnTotalCents),
      });
      continue;
    }

    matchedAdjustments.add(adjId);
  }

  return {
    missingPurchases: [...missingPurchases],
    missingPurchaseFinancials: [...missingPurchaseFinancials],
    missingAdjustments: [...missingAdjustments],
    discrepancies,
    matchedTransactions: [...matchedTransactions],
    matchedAdjustments: [...matchedAdjustments],
  };
}

function _chunkArray(items, size = 50) {
  const chunks = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function _loadPurchaseAndFinancialMaps(movements, db, chunkSize = 50) {
  const txnIds = [...new Set(
    (movements || [])
      .filter((m) => !m.isAccountLevel && m.transactionId)
      .map((m) => m.transactionId)
  )];
  const adjIds = [...new Set(
    (movements || [])
      .filter((m) => !m.isAccountLevel && m.paddleAdjustmentId)
      .map((m) => m.paddleAdjustmentId)
  )];

  const purchasesById = new Map();
  const financialsByPurchaseId = new Map();
  const adjustmentsById = new Map();

  for (const batch of _chunkArray(txnIds, chunkSize)) {
    const inFilter = batch.map((id) => encodeURIComponent(id)).join(',');
    const [purchaseRows, finRows] = await Promise.all([
      db.query('purchases', 'GET', `id=in.(${inFilter})&select=id,amount_cents,currency,status`),
      db.query(
        'purchase_financials',
        'GET',
        `purchase_id=in.(${inFilter})&select=purchase_id,transaction_currency,gross_amount_cents,payout_currency,payout_earnings_cents`
      ),
    ]);
    for (const row of (purchaseRows || [])) {
      if (row?.id) purchasesById.set(row.id, row);
    }
    for (const row of (finRows || [])) {
      if (row?.purchase_id) financialsByPurchaseId.set(row.purchase_id, row);
    }
  }

  for (const batch of _chunkArray(adjIds, chunkSize)) {
    const inFilter = batch.map((id) => encodeURIComponent(id)).join(',');
    const adjRows = await db.query(
      'adjustments',
      'GET',
      `id=in.(${inFilter})&select=id,transaction_id,action,status,amount_cents,currency`
    );
    for (const row of (adjRows || [])) {
      if (row?.id) adjustmentsById.set(row.id, row);
    }
  }

  return { purchasesById, financialsByPurchaseId, adjustmentsById };
}

async function _saveReportState(report, { payoutId, remittanceReference, runId, nowIso, ingestedAt = null, errorMessage = null }, db) {
  const status = String(report.status || '').toLowerCase();
  if (!VALID_REPORT_STATUSES.has(status)) {
    throw new Error(`Unexpected Paddle report status: ${report.status}`);
  }

  const body = {
    id: report.id,
    payout_id: payoutId,
    remittance_reference: remittanceReference || null,
    report_type: report.type || 'payout_reconciliation',
    status,
    filters: Array.isArray(report.filters) ? report.filters : [],
    row_count: Number.isInteger(report.rows) ? report.rows : null,
    expires_at: _isoOrNull(report.expires_at),
    last_polled_at: nowIso,
    ingested_at: ingestedAt,
    error_message: errorMessage ? String(errorMessage).slice(0, 500) : null,
    reconciliation_run_id: runId || null,
  };

  await db.query(
    'payout_reconciliation_reports',
    'POST',
    'on_conflict=id',
    body,
    'resolution=merge-duplicates,return=minimal'
  );
}

function _computeNextFailureRetryIso(nowMs, attemptCount) {
  const safeAttempts = Math.max(0, Number.isFinite(attemptCount) ? attemptCount : 0);
  const delayMs = Math.min(24 * 60 * 60 * 1000, 5 * 60 * 1000 * (2 ** Math.min(safeAttempts, 8)));
  return new Date(nowMs + delayMs).toISOString();
}

function _computeNextPendingPollIso(nowMs) {
  return new Date(nowMs + 60 * 1000).toISOString();
}

/**
 * Asynchronously creates/polls/downloads/reconciles a `payout_reconciliation`
 * report for a single payout record.
 *
 * Fail-closed gate: remains disabled (`report_ingestion_disabled`) until
 * live Sandbox CSV monetary units are verified via getReportIngestionGate().
 *
 * @param {object} opts
 * @param {object} [opts.payout]
 * @param {string} [opts.payoutId]
 * @param {object} [opts.db]
 * @param {object} [opts.paddle]
 * @param {string|null} [opts.runId]
 * @param {boolean} [opts.dryRun=false]
 * @param {'minor_units'|'major_decimal'} [opts.monetaryUnit]
 * @param {number} [opts.nowMs]
 * @returns {Promise<object>}
 */
async function reconcilePayoutWithPaddle({
  payout = null,
  payoutId = null,
  db = defaultDb,
  paddle = defaultPaddle,
  runId = null,
  dryRun = false,
  monetaryUnit = null,
  nowMs = Date.now(),
} = {}) {
  const nowIso = new Date(nowMs).toISOString();
  let targetPayout = payout;
  if (!targetPayout && payoutId) {
    const rows = await db.query('payouts', 'GET', `id=eq.${encodeURIComponent(payoutId)}&limit=1`);
    targetPayout = rows?.[0] || null;
  }
  if (!targetPayout) {
    throw Object.assign(new Error(`Payout ${payoutId || 'unknown'} not found`), { status: 404 });
  }

  const gate = getReportIngestionGate({ monetaryUnit });
  if (!gate.allowed) {
    return {
      payoutId: targetPayout.id,
      status: 'report_ingestion_disabled',
      blocker: gate.blocker,
      requestedNewReport: false,
      movementsSynced: 0,
    };
  }

  if (!targetPayout.remittance_reference) {
    return {
      payoutId: targetPayout.id,
      status: 'skipped_no_remittance_reference',
      requestedNewReport: false,
      movementsSynced: 0,
    };
  }

  // Find latest tracked report for this payout (if any)
  let existingReport = null;
  if (targetPayout.report_id) {
    const repRows = await db.query(
      'payout_reconciliation_reports',
      'GET',
      `id=eq.${encodeURIComponent(targetPayout.report_id)}&limit=1`
    );
    existingReport = repRows?.[0] || null;
  }
  if (!existingReport) {
    const repRows = await db.query(
      'payout_reconciliation_reports',
      'GET',
      `payout_id=eq.${encodeURIComponent(targetPayout.id)}&order=created_at.desc&limit=1`
    );
    existingReport = repRows?.[0] || null;
  }

  let report = null;
  let requestedNewReport = false;
  const needNewReport = !existingReport || existingReport.status === 'failed' || existingReport.status === 'expired';

  if (needNewReport) {
    if (dryRun) {
      return {
        payoutId: targetPayout.id,
        status: 'dry_run_would_request_report',
        requestedNewReport: false,
        movementsSynced: 0,
      };
    }
    report = await paddle.createReport({
      type: 'payout_reconciliation',
      filters: [{
        name: 'remittance_reference',
        operator: null,
        value: [targetPayout.remittance_reference],
      }],
    });
    requestedNewReport = true;
    await _saveReportState(
      report,
      { payoutId: targetPayout.id, remittanceReference: targetPayout.remittance_reference, runId, nowIso },
      db
    );
    await db.query('payouts', 'PATCH', `id=eq.${encodeURIComponent(targetPayout.id)}`, {
      report_id: report.id,
      report_status: String(report.status || 'pending').toLowerCase(),
      report_requested_at: nowIso,
      report_expires_at: _isoOrNull(report.expires_at),
      next_retry_at: String(report.status || '').toLowerCase() === 'ready' ? null : _computeNextPendingPollIso(nowMs),
      reconciliation_status: String(report.status || '').toLowerCase() === 'ready'
        ? targetPayout.reconciliation_status
        : 'report_pending',
      last_reconciliation_run_id: runId || null,
    });
  } else {
    report = await paddle.getReport(existingReport.id);
    if (!dryRun) {
      await _saveReportState(
        report,
        { payoutId: targetPayout.id, remittanceReference: targetPayout.remittance_reference, runId, nowIso },
        db
      );
    }
  }

  const reportStatus = String(report.status || '').toLowerCase();
  if (reportStatus === 'pending') {
    if (!dryRun && !requestedNewReport) {
      await db.query('payouts', 'PATCH', `id=eq.${encodeURIComponent(targetPayout.id)}`, {
        report_id: report.id,
        report_status: 'pending',
        report_expires_at: _isoOrNull(report.expires_at),
        next_retry_at: _computeNextPendingPollIso(nowMs),
        reconciliation_status: 'report_pending',
        last_reconciliation_run_id: runId || null,
      });
    }
    return {
      payoutId: targetPayout.id,
      reportId: report.id,
      status: 'report_pending',
      requestedNewReport,
      movementsSynced: 0,
    };
  }

  if (reportStatus === 'failed' || reportStatus === 'expired') {
    if (!dryRun) {
      const nextAttempts = (targetPayout.report_attempt_count || 0) + 1;
      await db.query('payouts', 'PATCH', `id=eq.${encodeURIComponent(targetPayout.id)}`, {
        report_id: report.id,
        report_status: reportStatus,
        report_expires_at: _isoOrNull(report.expires_at),
        report_attempt_count: nextAttempts,
        next_retry_at: _computeNextFailureRetryIso(nowMs, nextAttempts),
        reconciliation_status: 'failed',
        reconciliation_notes: `report_${reportStatus}`,
        last_reconciliation_run_id: runId || null,
      });
    }
    return {
      payoutId: targetPayout.id,
      reportId: report.id,
      status: `report_${reportStatus}`,
      requestedNewReport,
      movementsSynced: 0,
    };
  }

  if (reportStatus !== 'ready') {
    throw new Error(`Unsupported Paddle report status "${reportStatus}" for ${report.id}`);
  }

  const dl = await paddle.getReportDownloadUrl(report.id);
  const csvText = await paddle.downloadReportCsv(dl.url);
  const allMovements = parsePayoutReconciliationCsv(csvText, { monetaryUnit: gate.unitMode });

  // Strict remittance check: reject BOTH foreign remittance references AND blank/null
  // remittance references (rows not tied to a payout).
  const invalidRemitRows = allMovements.filter(
    (m) => m.remittanceReference !== targetPayout.remittance_reference
  );
  if (invalidRemitRows.length > 0) {
    throw new Error(
      `Report ${report.id} returned ${invalidRemitRows.length} movement(s) missing or mismatched remittance_reference (expected ${targetPayout.remittance_reference})`
    );
  }

  const { purchasesById, financialsByPurchaseId, adjustmentsById } = await _loadPurchaseAndFinancialMaps(allMovements, db);
  const financialsAudit = compareMovementsAgainstPurchaseFinancials(
    allMovements,
    purchasesById,
    financialsByPurchaseId,
    adjustmentsById
  );

  if (dryRun) {
    const totalCents = allMovements.reduce((sum, m) => sum + m.movementBalanceCents, 0);
    const balCurrencies = new Set(allMovements.map((m) => m.balanceCurrency));
    const payoutCurrencies = new Set(allMovements.map((m) => m.payoutCurrency).filter(Boolean));
    const sameCurrency = balCurrencies.size <= 1 && (balCurrencies.size === 0 || balCurrencies.has(targetPayout.currency));
    const crossCurrencyVerified = !sameCurrency && payoutCurrencies.size === 1 && payoutCurrencies.has(targetPayout.currency);
    let dryStatus;
    if (crossCurrencyVerified) {
      dryStatus = 'dry_run_cross_currency_unverified';
    } else if (!sameCurrency) {
      dryStatus = 'dry_run_mismatch';
    } else {
      dryStatus = totalCents === targetPayout.amount_cents ? 'dry_run_matched' : 'dry_run_mismatch';
    }
    return {
      payoutId: targetPayout.id,
      reportId: report.id,
      status: dryStatus,
      requestedNewReport,
      movementsSynced: allMovements.length,
      reconciledTotalCents: totalCents,
      payoutAmountCents: targetPayout.amount_cents,
      discrepancyCents: sameCurrency ? totalCents - targetPayout.amount_cents : null,
      financialsAudit,
    };
  }

  const rpcRows = await db.rpc('reconcile_payout_movements', {
    p_payout_id: targetPayout.id,
    p_report_id: report.id,
    p_remittance_reference: targetPayout.remittance_reference,
    p_report_status: 'ready',
    p_report_expires_at: _isoOrNull(report.expires_at),
    p_movements: allMovements.map(_toRpcMovementPayload),
    p_reconciliation_run_id: runId || null,
  });
  const reconResult = Array.isArray(rpcRows) ? (rpcRows[0] || null) : rpcRows;

  return {
    payoutId: targetPayout.id,
    reportId: report.id,
    status: reconResult?.reconciliation_status || 'matched',
    requestedNewReport,
    movementsSynced: reconResult?.movement_count ?? allMovements.length,
    reconciledTotalCents: reconResult?.reconciled_total_cents ?? null,
    payoutAmountCents: reconResult?.payout_amount_cents ?? targetPayout.amount_cents,
    discrepancyCents: reconResult?.discrepancy_cents ?? null,
    notes: reconResult?.notes || null,
    financialsAudit,
  };
}

/**
 * Recovers missed `payout.created` and `payout.paid` events from Paddle's
 * Events API (`GET /events`) using `reclaim_or_claim_webhook_event` +
 * `apply_payout_event` for idempotent, retry-safe ingestion.
 *
 * @param {object} [opts]
 * @returns {Promise<{ fetched: number, applied: number, skippedDuplicate: number, failed: Array<object>, latestOccurredAt: string|null, from: string|null, to: string|null }>}
 */
async function recoverPayoutEventsFromPaddle({
  db = defaultDb,
  paddle = defaultPaddle,
  from = null,
  to = null,
  maxPages = 10,
  dryRun = false,
  nowMs = Date.now(),
} = {}) {
  const minBoundMs = nowMs - EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  let resolvedFrom = from;
  if (resolvedFrom) {
    const parsedFromMs = Date.parse(resolvedFrom);
    if (Number.isFinite(parsedFromMs) && parsedFromMs < minBoundMs) {
      resolvedFrom = new Date(minBoundMs).toISOString();
    }
  }

  const events = await paddle.listEvents({
    eventTypes: PAYOUT_EVENT_TYPES,
    from: resolvedFrom,
    to,
    maxPages,
  });

  let applied = 0;
  let skippedDuplicate = 0;
  const failed = [];
  let latestMs = null;
  let latestOccurredAt = null;

  for (const evt of (events || [])) {
    const eventId = _trimOrNull(evt?.event_id);
    const eventType = _trimOrNull(evt?.event_type)?.toLowerCase();
    const occurredAt = _isoOrNull(evt?.occurred_at);
    if (!eventId || !PAYOUT_EVENT_TYPES.includes(eventType)) continue;

    if (occurredAt) {
      const ms = Date.parse(occurredAt);
      if (Number.isFinite(ms) && (latestMs === null || ms > latestMs)) {
        latestMs = ms;
        latestOccurredAt = occurredAt;
      }
    }

    if (dryRun) {
      extractPayoutEventFields(evt, occurredAt);
      applied += 1;
      continue;
    }

    const claimRows = await db.rpc('reclaim_or_claim_webhook_event', {
      p_event_id: eventId,
      p_event_type: eventType,
      p_payload: evt,
      p_occurred_at: occurredAt || new Date(nowMs).toISOString(),
      p_stale_after_seconds: 35,
    });
    const claim = Array.isArray(claimRows) ? claimRows[0] : claimRows;

    if (!claim || !claim.claim_outcome) {
      failed.push({ event_id: eventId, error: 'empty_claim_result' });
      continue;
    }
    if (claim.claim_outcome === 'already_processed') {
      skippedDuplicate += 1;
      continue;
    }
    if (claim.claim_outcome === 'in_progress') {
      failed.push({ event_id: eventId, error: 'in_progress' });
      continue;
    }

    const attemptFilter = claim.claim_attempts
      ? `event_id=eq.${encodeURIComponent(eventId)}&status=eq.processing&attempts=eq.${encodeURIComponent(String(claim.claim_attempts))}`
      : `event_id=eq.${encodeURIComponent(eventId)}&status=eq.processing`;

    try {
      const fields = extractPayoutEventFields(evt, occurredAt);
      await applyPayoutEventRpc(fields, db);
      await db.query('webhook_events', 'PATCH', attemptFilter, {
        status: 'processed',
        error_message: null,
        processed_at: new Date(nowMs).toISOString(),
      });
      applied += 1;
    } catch (err) {
      await db.query('webhook_events', 'PATCH', attemptFilter, {
        status: 'failed',
        error_message: String(err.message || 'Unknown error').slice(0, 500),
      }).catch(() => {});
      failed.push({ event_id: eventId, error: err.message });
    }
  }

  return {
    fetched: (events || []).length,
    applied,
    skippedDuplicate,
    failed,
    latestOccurredAt,
    from: resolvedFrom,
    to,
  };
}

async function _resolveRecoveryWatermarkFrom(db, { explicitFrom, nowMs }) {
  if (explicitFrom) return explicitFrom;

  const minBoundMs = nowMs - EVENT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  try {
    const prevRuns = await db.query(
      'reconciliation_runs',
      'GET',
      'run_type=in.(payout_events,payout_reconciliation)&status=in.(completed,partial)&dry_run=is.false&cursor_watermark=not.is.null&order=started_at.desc&limit=1'
    );
    const prevWatermark = _isoOrNull(prevRuns?.[0]?.cursor_watermark);
    if (prevWatermark) {
      const watermarkMs = Date.parse(prevWatermark);
      if (Number.isFinite(watermarkMs)) {
        const clampedMs = Math.max(minBoundMs, watermarkMs - EVENT_WATERMARK_OVERLAP_MS);
        return new Date(clampedMs).toISOString();
      }
    }
  } catch {
    // Fallback to bounded retention lookback if prior run lookup returns nothing/unsupported
  }
  return new Date(minBoundMs).toISOString();
}

async function _selectPrioritizedPayouts(db, { nowMs, maxPayouts = 10 }) {
  const isDue = (p) => !p?.next_retry_at || Date.parse(p.next_retry_at) <= nowMs;

  // Priority 1: Fresh pending payouts (cannot be starved by failed payouts)
  const pendingRows = (await db.query(
    'payouts',
    'GET',
    `reconciliation_status=eq.pending&order=created_at.asc&limit=${maxPayouts}`
  )) || [];
  const selected = pendingRows.filter(isDue).slice(0, maxPayouts);
  const seenIds = new Set(selected.map((p) => p.id));

  // Priority 2: Report-pending payouts whose poll backoff has elapsed
  if (selected.length < maxPayouts) {
    const remaining = maxPayouts - selected.length;
    const reportPendingRows = (await db.query(
      'payouts',
      'GET',
      `reconciliation_status=eq.report_pending&order=updated_at.asc&limit=${remaining * 2}`
    )) || [];
    for (const p of reportPendingRows) {
      if (selected.length >= maxPayouts) break;
      if (!seenIds.has(p.id) && isDue(p)) {
        seenIds.add(p.id);
        selected.push(p);
      }
    }
  }

  // Priority 3: Retriable failed payouts past exponential backoff & under retry cap
  if (selected.length < maxPayouts) {
    const remaining = maxPayouts - selected.length;
    const failedRows = (await db.query(
      'payouts',
      'GET',
      `reconciliation_status=eq.failed&order=updated_at.asc&limit=${remaining * 2}`
    )) || [];
    for (const p of failedRows) {
      if (selected.length >= maxPayouts) break;
      if (!seenIds.has(p.id) && (p.report_attempt_count || 0) < 8 && isDue(p)) {
        seenIds.add(p.id);
        selected.push(p);
      }
    }
  }

  return selected;
}

/**
 * Orchestrates a Stage 3 payout tracking & reconciliation run with distributed
 * lease concurrency protection (`claim_reconciliation_run`), watermark-resumed
 * Events API recovery, prioritized anti-starvation payout queuing, and durable
 * `public.reconciliation_runs` tracking.
 *
 * @param {object} [opts]
 * @returns {Promise<object>}
 */
async function runPayoutReconciliationJob({
  db = defaultDb,
  paddle = defaultPaddle,
  action = 'run',
  payoutId = null,
  from = null,
  to = null,
  dryRun = false,
  monetaryUnit = null,
  maxPayouts = 10,
  nowMs = Date.now(),
} = {}) {
  const startedAt = new Date(nowMs).toISOString();
  const runType = action === 'recover_events' ? 'payout_events' : 'payout_reconciliation';
  const scopeKey = payoutId ? `payout:${payoutId}` : 'global';

  const claimRows = await db.rpc('claim_reconciliation_run', {
    p_run_type: runType,
    p_scope_key: scopeKey,
    p_dry_run: Boolean(dryRun),
    p_cursor_watermark: _isoOrNull(to) || startedAt,
    p_lease_seconds: 90,
  });
  const claim = Array.isArray(claimRows) ? claimRows[0] : claimRows;
  if (!claim || !claim.claimed) {
    throw Object.assign(
      new Error(`A reconciliation job for scope "${scopeKey}" is already running`),
      { status: 409, code: 'RECONCILIATION_IN_PROGRESS', conflictRunId: claim?.conflict_run_id || null }
    );
  }
  const runId = claim.run_id;

  let eventsRecovered = 0;
  let payoutsSynced = 0;
  let movementsSynced = 0;
  let reportsRequested = 0;
  let mismatchesDetected = 0;
  let nextWatermark = _isoOrNull(to) || startedAt;
  const payoutResults = [];
  const errors = [];
  let recoveryResult = null;
  const gate = getReportIngestionGate({ monetaryUnit });

  try {
    if (action === 'recover_events' || action === 'run') {
      const effectiveFrom = await _resolveRecoveryWatermarkFrom(db, { explicitFrom: from, nowMs });
      recoveryResult = await recoverPayoutEventsFromPaddle({
        db,
        paddle,
        from: effectiveFrom,
        to,
        dryRun,
        nowMs,
      });
      eventsRecovered = recoveryResult.applied;
      if (recoveryResult.latestOccurredAt && recoveryResult.failed.length === 0) {
        nextWatermark = recoveryResult.latestOccurredAt;
      }
      if (recoveryResult.failed.length > 0) {
        errors.push(...recoveryResult.failed.map((f) => `event:${f.event_id}:${f.error}`));
      }
    }

    if (action === 'reconcile_payout' || action === 'run') {
      let targetPayouts = [];
      if (payoutId) {
        const rows = await db.query('payouts', 'GET', `id=eq.${encodeURIComponent(payoutId)}&limit=1`);
        targetPayouts = rows || [];
        if (targetPayouts.length === 0) {
          throw Object.assign(new Error(`Payout ${payoutId} not found`), { status: 404 });
        }
      } else if (gate.allowed) {
        targetPayouts = await _selectPrioritizedPayouts(db, { nowMs, maxPayouts });
      }

      for (const p of targetPayouts) {
        try {
          const res = await reconcilePayoutWithPaddle({
            payout: p,
            db,
            paddle,
            runId,
            dryRun,
            monetaryUnit: gate.allowed ? monetaryUnit : null,
            nowMs,
          });
          payoutResults.push(res);
          if (res.requestedNewReport) reportsRequested += 1;
          if (res.movementsSynced) movementsSynced += res.movementsSynced;
          if (
            res.status === 'matched' ||
            res.status === 'mismatch' ||
            res.status === 'cross_currency_unverified' ||
            res.status === 'dry_run_matched' ||
            res.status === 'dry_run_mismatch' ||
            res.status === 'dry_run_cross_currency_unverified'
          ) {
            payoutsSynced += 1;
          }
          if (
            res.status === 'mismatch' ||
            res.status === 'dry_run_mismatch' ||
            (res.financialsAudit && (
              res.financialsAudit.discrepancies.length > 0 ||
              res.financialsAudit.missingPurchases.length > 0 ||
              res.financialsAudit.missingPurchaseFinancials.length > 0 ||
              res.financialsAudit.missingAdjustments.length > 0
            ))
          ) {
            mismatchesDetected += 1;
          }
          if (res.status === 'report_failed' || res.status === 'report_expired') {
            errors.push(`payout:${p.id}:${res.status}`);
          }
        } catch (err) {
          errors.push(`payout:${p.id}:${err.message}`);
          payoutResults.push({ payoutId: p.id, status: 'error', error: err.message });
          if (!dryRun) {
            const nextAttempts = (p.report_attempt_count || 0) + 1;
            await db.query('payouts', 'PATCH', `id=eq.${encodeURIComponent(p.id)}`, {
              report_attempt_count: nextAttempts,
              next_retry_at: _computeNextFailureRetryIso(nowMs, nextAttempts),
              reconciliation_notes: String(err.message || 'error').slice(0, 500),
            }).catch(() => {});
          }
        }
      }
    }

    const finalStatus = errors.length === 0
      ? 'completed'
      : (payoutResults.some((r) => r.status !== 'error') || eventsRecovered > 0 ? 'partial' : 'failed');

    const summary = {
      action,
      reportIngestionGate: gate,
      recovery: recoveryResult,
      payoutResults,
      errors,
    };

    if (runId) {
      await db.query('reconciliation_runs', 'PATCH', `id=eq.${encodeURIComponent(runId)}`, {
        finished_at: new Date(nowMs).toISOString(),
        lease_expires_at: null,
        status: finalStatus,
        cursor_watermark: nextWatermark,
        events_recovered: eventsRecovered,
        payouts_synced: payoutsSynced,
        movements_synced: movementsSynced,
        reports_requested: reportsRequested,
        mismatches_detected: mismatchesDetected,
        error_message: errors.length > 0 ? errors.join('; ').slice(0, 1000) : null,
        summary,
      });
    }

    return {
      runId,
      status: finalStatus,
      dryRun: Boolean(dryRun),
      reportIngestionGate: gate,
      eventsRecovered,
      payoutsSynced,
      movementsSynced,
      reportsRequested,
      mismatchesDetected,
      recovery: recoveryResult,
      payoutResults,
      errors,
    };
  } catch (err) {
    if (runId) {
      await db.query('reconciliation_runs', 'PATCH', `id=eq.${encodeURIComponent(runId)}`, {
        finished_at: new Date(nowMs).toISOString(),
        lease_expires_at: null,
        status: 'failed',
        events_recovered: eventsRecovered,
        payouts_synced: payoutsSynced,
        movements_synced: movementsSynced,
        reports_requested: reportsRequested,
        mismatches_detected: mismatchesDetected,
        error_message: String(err.message || 'Unknown error').slice(0, 1000),
        summary: { action, reportIngestionGate: gate, recovery: recoveryResult, payoutResults, errors: [...errors, err.message] },
      }).catch(() => {});
    }
    throw err;
  }
}

module.exports = {
  PAYOUT_EVENT_TYPES,
  ACCOUNT_LEVEL_MOVEMENT_TYPES,
  ADJUSTMENT_MOVEMENT_TYPES,
  CSV_MONETARY_UNIT_MODES,
  VERIFIED_PAYOUT_CSV_UNIT_MODE,
  getCurrencyDecimalPlaces,
  getReportIngestionGate,
  extractPayoutEventFields,
  applyPayoutEventRpc,
  parseCsv,
  parsePayoutReconciliationCsv,
  compareMovementsAgainstPurchaseFinancials,
  reconcilePayoutWithPaddle,
  recoverPayoutEventsFromPaddle,
  runPayoutReconciliationJob,
};
