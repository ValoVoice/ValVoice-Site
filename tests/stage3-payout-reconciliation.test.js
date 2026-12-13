/**
 * ValVoice Stage 3 — Payout Tracking & Reconciliation Test Suite
 *
 * Covers:
 *   1. Stage 3 SQL migration DDL, RLS, service_role-only grants, and constraints
 *   2. Duplicate & out-of-order payout.created / payout.paid webhooks
 *   3. Multiple movements per payout & transaction/adjustment attribution
 *   4. Account-level movements (swift_fee, rebate) never attributed to purchases
 *   5. Multi-currency & FX fee/rate handling + Stage 2 purchase_financials audit
 *   6. Payout total matching & mismatch detection
 *   7. Delayed async report polling, duplicate report prevention, failed/expired retries, & Events API recovery
 *   8. Paddle API client wrappers (listEvents, createReport, getReport, getReportDownloadUrl, downloadReportCsv)
 *   9. Authorization & service-role restrictions on /api/reconcile/payouts and Stage 3 tables/RPCs
 */

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const ROOT = path.join(__dirname, '..');
const WEBHOOK_SECRET = 'whsec_stage3_payout_reconciliation_secret_001';

const { publicKey: TEST_PUB, privateKey: TEST_PRIV } = crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

Object.assign(process.env, {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  PADDLE_API_KEY: 'pdl_sdbx_test_stage3_api_key',
  PADDLE_CLIENT_TOKEN: 'test_mock_stage3_client_token',
  PADDLE_WEBHOOK_SECRET_KEY: WEBHOOK_SECRET,
  PADDLE_ENVIRONMENT: 'sandbox',
  PADDLE_PRICE_MONTHLY: 'pri_01m7jkc2ede35h66a782903snk',
  PADDLE_PRICE_ANNUAL: 'pri_01annual_stage3_test',
  PADDLE_PRICE_LIFETIME: 'pri_01lifetime_stage3_test',
  ED25519_PRIVATE_KEY_PEM: TEST_PRIV,
  ED25519_PUBLIC_KEY_PEM: TEST_PUB,
  ENTITLEMENT_TOKEN_TTL_SECONDS: '604800',
});

const paddleClient = require('../lib/paddle');
const payoutsLib = require('../lib/payouts');
const { withErrorHandling } = require('../lib/http');
const webhookHandler = require('../api/webhooks/paddle');
const reconcileHandler = require('../api/reconcile/payouts');

function signBody(bodyObj, secret = WEBHOOK_SECRET) {
  const raw = Buffer.from(JSON.stringify(bodyObj), 'utf8');
  const ts = Math.floor(Date.now() / 1000);
  const h1 = crypto.createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`${ts}:`, 'utf8'), raw])).digest('hex');
  return { raw, header: `ts=${ts};h1=${h1}` };
}

function invokeHttp(fn, { method = 'POST', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = body === null ? [] : [
      Buffer.isBuffer(body) ? body : (typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(JSON.stringify(body), 'utf8')),
    ];
    const req = Readable.from(chunks);
    req.method = method;
    req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    req.url = '/api/reconcile/payouts';
    const resHeaders = {};
    const res = {
      statusCode: 200,
      setHeader(k, v) { resHeaders[k] = v; },
      end(data) {
        let parsed;
        try { parsed = data ? JSON.parse(data) : null; } catch { parsed = data; }
        resolve({ status: res.statusCode, body: parsed, headers: resHeaders });
      },
    };
    Promise.resolve(fn(req, res)).catch(reject);
  });
}

function createStage3MockDb(seed = {}) {
  const state = {
    webhook_events: new Map(Object.entries(seed.webhook_events || {})),
    purchases: new Map(Object.entries(seed.purchases || {})),
    purchase_financials: new Map(Object.entries(seed.purchase_financials || {})),
    adjustments: new Map(Object.entries(seed.adjustments || {})),
    payouts: new Map(Object.entries(seed.payouts || {})),
    payout_movements: new Map(Object.entries(seed.payout_movements || {})),
    payout_reconciliation_reports: new Map(Object.entries(seed.payout_reconciliation_reports || {})),
    reconciliation_runs: new Map(Object.entries(seed.reconciliation_runs || {})),
  };

  function matchFilters(row, queryStr) {
    for (const part of (queryStr || '').split('&').filter(Boolean)) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const k = part.slice(0, idx);
      const v = decodeURIComponent(part.slice(idx + 1));
      if (['select', 'order', 'limit', 'on_conflict'].includes(k)) continue;
      if (v.startsWith('eq.')) {
        const expected = v.slice(3);
        if (String(row[k]) !== expected) return false;
      } else if (v.startsWith('is.')) {
        const expected = v.slice(3);
        if (expected === 'null' && row[k] !== null && row[k] !== undefined) return false;
        if (expected === 'false' && row[k] !== false) return false;
        if (expected === 'true' && row[k] !== true) return false;
      } else if (v.startsWith('not.is.')) {
        const expected = v.slice(7);
        if (expected === 'null' && (row[k] === null || row[k] === undefined)) return false;
      } else if (v.startsWith('in.(') && v.endsWith(')')) {
        const set = new Set(v.slice(4, -1).split(',').map((s) => s.trim()));
        if (!set.has(String(row[k]))) return false;
      }
    }
    return true;
  }

  return {
    state,
    async query(table, method, queryStr = '', body = null, prefer = null) {
      const map = state[table];
      if (!map) throw new Error(`Unknown mock table: ${table}`);

      if (method === 'GET') {
        let rows = [...map.values()].filter((r) => matchFilters(r, queryStr)).map((r) => structuredClone(r));
        const orderMatch = (queryStr || '').match(/order=([^&]+)/);
        if (orderMatch) {
          const [col, dir] = decodeURIComponent(orderMatch[1]).split('.');
          rows.sort((a, b) => {
            const av = a[col] ?? '';
            const bv = b[col] ?? '';
            return dir === 'desc' ? String(bv).localeCompare(String(av)) : String(av).localeCompare(String(bv));
          });
        }
        const limitMatch = (queryStr || '').match(/limit=(\d+)/);
        if (limitMatch) rows = rows.slice(0, Number.parseInt(limitMatch[1], 10));
        return rows;
      }

      if (method === 'POST') {
        const row = structuredClone(body || {});
        if (!row.id) row.id = crypto.randomUUID();
        if (!row.created_at) row.created_at = new Date().toISOString();
        row.updated_at = new Date().toISOString();
        if (prefer && prefer.includes('merge-duplicates') && map.has(row.id)) {
          map.set(row.id, { ...map.get(row.id), ...row });
        } else {
          map.set(row.id, row);
        }
        return [structuredClone(map.get(row.id))];
      }

      if (method === 'PATCH') {
        const updated = [];
        for (const [k, row] of map.entries()) {
          if (matchFilters(row, queryStr)) {
            const next = { ...row, ...structuredClone(body || {}), updated_at: new Date().toISOString() };
            map.set(k, next);
            updated.push(structuredClone(next));
          }
        }
        return updated;
      }

      throw new Error(`Unsupported mock method: ${method}`);
    },

    async rpc(fnName, params = {}) {
      if (fnName === 'reclaim_or_claim_webhook_event') {
        const existing = state.webhook_events.get(params.p_event_id);
        if (!existing) {
          state.webhook_events.set(params.p_event_id, {
            event_id: params.p_event_id,
            event_type: params.p_event_type,
            payload: params.p_payload,
            occurred_at: params.p_occurred_at,
            status: 'processing',
            attempts: 1,
          });
          return [{ claim_outcome: 'claimed', event_status: 'processing', claim_attempts: 1 }];
        }
        if (existing.status === 'processed' || existing.status === 'ignored') {
          return [{ claim_outcome: 'already_processed', event_status: existing.status, claim_attempts: existing.attempts }];
        }
        if (existing.status === 'failed') {
          existing.attempts += 1;
          existing.status = 'processing';
          return [{ claim_outcome: 'reclaimed_failed', event_status: 'processing', claim_attempts: existing.attempts }];
        }
        return [{ claim_outcome: 'in_progress', event_status: 'processing', claim_attempts: existing.attempts }];
      }

      if (fnName === 'claim_reconciliation_run') {
        const scopeKey = String(params.p_scope_key || 'global').trim() || 'global';
        const runType = String(params.p_run_type || 'payout_reconciliation').trim();
        const leaseSeconds = Math.max(10, Math.min(Number(params.p_lease_seconds || 90), 600));
        const nowMs = Date.now();

        for (const r of state.reconciliation_runs.values()) {
          if (r.status === 'running' && r.lease_expires_at && Date.parse(r.lease_expires_at) < nowMs) {
            r.status = 'failed';
            r.finished_at = new Date(nowMs).toISOString();
            r.error_message = r.error_message || 'reconciliation_lease_expired';
          }
        }

        const activeConflict = [...state.reconciliation_runs.values()].find((r) => {
          if (r.status !== 'running') return false;
          if (scopeKey === 'global') return true;
          return r.scope_key === 'global' || r.scope_key === scopeKey;
        });

        if (activeConflict) {
          return [{ claimed: false, run_id: null, conflict_run_id: activeConflict.id }];
        }

        const runId = crypto.randomUUID();
        state.reconciliation_runs.set(runId, {
          id: runId,
          run_type: runType,
          scope_key: scopeKey,
          started_at: new Date(nowMs).toISOString(),
          lease_expires_at: new Date(nowMs + leaseSeconds * 1000).toISOString(),
          status: 'running',
          dry_run: Boolean(params.p_dry_run),
          cursor_watermark: params.p_cursor_watermark || new Date(nowMs).toISOString(),
          created_at: new Date(nowMs).toISOString(),
          updated_at: new Date(nowMs).toISOString(),
        });
        return [{ claimed: true, run_id: runId, conflict_run_id: null }];
      }

      if (fnName === 'apply_payout_event') {
        const id = String(params.p_payout_id || '').trim();
        if (!id) throw new Error('p_payout_id is required');
        const incomingStatus = params.p_status ? String(params.p_status).trim().toLowerCase() : null;
        if (incomingStatus && !['unpaid', 'paid'].includes(incomingStatus)) {
          throw new Error(`Unsupported payout status: ${incomingStatus}`);
        }
        const incomingRemit = params.p_remittance_reference ? String(params.p_remittance_reference).trim() : null;
        const incomingTs = params.p_event_occurred_at || null;
        const existing = state.payouts.get(id);

        if (existing) {
          if (existing.status === 'paid' && incomingStatus === 'unpaid') {
            existing.remittance_reference = existing.remittance_reference || incomingRemit;
            existing.payout_created_at = existing.payout_created_at || incomingTs;
            if (existing.remittance_reference) {
              for (const mov of state.payout_movements.values()) {
                if (mov.remittance_reference === existing.remittance_reference && !mov.payout_id) {
                  mov.payout_id = id;
                }
              }
            }
            return [{ applied: false, outcome: 'stale_payout_regression_ignored', payout_id: id, status: existing.status, remittance_reference: existing.remittance_reference }];
          }
          if (incomingTs && existing.last_event_occurred_at && Date.parse(incomingTs) < Date.parse(existing.last_event_occurred_at)) {
            return [{ applied: false, outcome: 'stale_payout_event_ignored', payout_id: id, status: existing.status, remittance_reference: existing.remittance_reference }];
          }
          const nextStatus = incomingStatus || existing.status;
          const nextRemit = incomingRemit || existing.remittance_reference || null;
          const nextAmount = params.p_amount_cents ?? existing.amount_cents;
          const nextCurr = params.p_currency || existing.currency;
          if (existing.status === nextStatus && existing.remittance_reference === nextRemit && existing.amount_cents === nextAmount && existing.currency === nextCurr) {
            if (incomingTs && (!existing.last_event_occurred_at || Date.parse(incomingTs) > Date.parse(existing.last_event_occurred_at))) {
              existing.last_event_occurred_at = incomingTs;
            }
            existing.payout_created_at = existing.payout_created_at || (incomingStatus === 'unpaid' ? incomingTs : null);
            existing.payout_paid_at = existing.payout_paid_at || (nextStatus === 'paid' ? (incomingTs || new Date().toISOString()) : null);
            return [{ applied: true, outcome: 'idempotent_payout_event', payout_id: id, status: nextStatus, remittance_reference: nextRemit }];
          }
          existing.status = nextStatus;
          existing.remittance_reference = nextRemit;
          existing.amount_cents = nextAmount;
          existing.currency = nextCurr;
          existing.payout_created_at = existing.payout_created_at || (incomingStatus === 'unpaid' ? incomingTs : null);
          existing.payout_paid_at = existing.payout_paid_at || (nextStatus === 'paid' ? (incomingTs || new Date().toISOString()) : null);
          if (incomingTs && (!existing.last_event_occurred_at || Date.parse(incomingTs) > Date.parse(existing.last_event_occurred_at))) {
            existing.last_event_occurred_at = incomingTs;
          }
        } else {
          state.payouts.set(id, {
            id,
            remittance_reference: incomingRemit,
            status: incomingStatus,
            amount_cents: params.p_amount_cents,
            currency: params.p_currency,
            payout_created_at: incomingStatus === 'unpaid' ? incomingTs : null,
            payout_paid_at: incomingStatus === 'paid' ? (incomingTs || new Date().toISOString()) : null,
            last_event_occurred_at: incomingTs,
            report_id: null,
            report_status: null,
            report_attempt_count: 0,
            next_retry_at: null,
            reconciliation_status: 'pending',
            reconciled_movement_count: 0,
            reconciled_total_cents: null,
            discrepancy_cents: null,
            reconciliation_notes: null,
            last_reconciliation_run_id: null,
          });
        }

        const saved = state.payouts.get(id);
        if (saved.remittance_reference) {
          for (const mov of state.payout_movements.values()) {
            if (mov.remittance_reference === saved.remittance_reference && !mov.payout_id) {
              mov.payout_id = id;
            }
          }
        }
        return [{ applied: true, outcome: 'applied', payout_id: id, status: saved.status, remittance_reference: saved.remittance_reference }];
      }

      if (fnName === 'reconcile_payout_movements') {
        const payout = state.payouts.get(params.p_payout_id);
        if (!payout) throw new Error(`Payout ${params.p_payout_id} does not exist`);
        const remit = params.p_remittance_reference || payout.remittance_reference || null;
        const movements = Array.isArray(params.p_movements) ? params.p_movements : [];
        const ingestedIds = new Set();

        state.payout_reconciliation_reports.set(params.p_report_id, {
          id: params.p_report_id,
          payout_id: payout.id,
          remittance_reference: remit,
          report_type: 'payout_reconciliation',
          status: params.p_report_status || 'ready',
          row_count: movements.length,
          expires_at: params.p_report_expires_at || null,
          ingested_at: new Date().toISOString(),
          reconciliation_run_id: params.p_reconciliation_run_id || null,
        });

        for (const m of movements) {
          ingestedIds.add(m.id);
          const isAcct = Boolean(m.is_account_level) || !m.transaction_id || ['swift_fee', 'rebate'].includes(String(m.movement_type || '').toLowerCase());
          const purchaseId = isAcct ? null : (state.purchases.has(m.transaction_id) ? m.transaction_id : null);
          const adjId = m.paddle_adjustment_id && state.adjustments.has(m.paddle_adjustment_id) ? m.paddle_adjustment_id : null;
          if (isAcct && purchaseId !== null) throw new Error('chk_payout_movements_account_level_no_purchase violated');
          state.payout_movements.set(m.id, {
            ...structuredClone(m),
            payout_id: payout.id,
            remittance_reference: m.remittance_reference || remit,
            report_id: params.p_report_id,
            is_account_level: isAcct,
            purchase_id: purchaseId,
            adjustment_id: adjId,
          });
        }

        let supersededCount = 0;
        for (const [k, mov] of state.payout_movements.entries()) {
          if (mov.payout_id === payout.id && (mov.report_id !== params.p_report_id || !ingestedIds.has(k))) {
            state.payout_movements.delete(k);
            supersededCount += 1;
          }
        }

        const payoutMovs = [...state.payout_movements.values()].filter((m) => m.payout_id === payout.id);
        const totalCents = payoutMovs.reduce((sum, m) => sum + m.movement_balance_cents, 0);
        const currencies = new Set(payoutMovs.map((m) => m.balance_currency));
        const payoutCurrencies = new Set(payoutMovs.map((m) => m.payout_currency).filter(Boolean));
        const distinctPayoutCurr = payoutCurrencies.size === 1 ? [...payoutCurrencies][0] : null;

        let reconStatus;
        let discrepancy = null;
        let notes = null;
        if (currencies.size > 1) {
          reconStatus = 'mismatch';
          notes = 'multiple_balance_currencies_in_payout_movements';
        } else if (payoutCurrencies.size > 1) {
          reconStatus = 'mismatch';
          notes = 'multiple_payout_currencies_in_payout_movements';
        } else if (distinctPayoutCurr && distinctPayoutCurr !== payout.currency) {
          reconStatus = 'mismatch';
          notes = `payout_currency_mismatch:payout=${payout.currency},movements_payout=${distinctPayoutCurr}`;
        } else if (payoutMovs.length === 0) {
          discrepancy = 0 - payout.amount_cents;
          reconStatus = payout.amount_cents === 0 ? 'matched' : 'mismatch';
          notes = payout.amount_cents === 0 ? 'zero_amount_payout_with_zero_movements' : 'no_movements_for_nonzero_payout';
        } else if (!currencies.has(payout.currency)) {
          if (distinctPayoutCurr === payout.currency) {
            reconStatus = 'cross_currency_unverified';
            notes = `balance_currency=${[...currencies][0]} differs from payout_currency=${payout.currency}; report omits balance-to-payout FX rate`;
          } else {
            reconStatus = 'mismatch';
            notes = `currency_mismatch:payout=${payout.currency},movements=${[...currencies][0]}`;
          }
        } else {
          discrepancy = totalCents - payout.amount_cents;
          reconStatus = discrepancy === 0 ? 'matched' : 'mismatch';
          notes = discrepancy === 0
            ? (supersededCount > 0 ? `superseded_prior_movements=${supersededCount}` : null)
            : `total_mismatch:payout=${payout.amount_cents},movements=${totalCents},diff=${discrepancy}`;
        }

        payout.report_id = params.p_report_id;
        payout.report_status = params.p_report_status || 'ready';
        payout.report_attempt_count = 0;
        payout.next_retry_at = null;
        payout.reconciled_at = new Date().toISOString();
        payout.reconciliation_status = reconStatus;
        payout.reconciled_movement_count = payoutMovs.length;
        payout.reconciled_total_cents = totalCents;
        payout.discrepancy_cents = discrepancy;
        payout.reconciliation_notes = notes;
        payout.last_reconciliation_run_id = params.p_reconciliation_run_id || null;

        return [{
          reconciled: true,
          reconciliation_status: reconStatus,
          payout_id: payout.id,
          report_id: params.p_report_id,
          movement_count: payoutMovs.length,
          reconciled_total_cents: totalCents,
          payout_amount_cents: payout.amount_cents,
          discrepancy_cents: discrepancy,
          notes,
        }];
      }

      throw new Error(`Unknown mock RPC: ${fnName}`);
    },
  };
}

describe('Stage 3 — Payout Tracking & Reconciliation', () => {
  test('1. Stage 3 SQL migration enforces schema, account-level CHECK, RLS, service_role ACLs, and search_path', () => {
    const sql = fs.readFileSync(
      path.join(ROOT, 'supabase', 'migrations', '20261213000000_payout_tracking_and_reconciliation.sql'),
      'utf8'
    );

    assert.match(sql, /^[\s\S]*\bBEGIN;/);
    assert.match(sql, /\bCOMMIT;\s*$/);
    assert.match(sql, /ALTER TABLE public\.reconciliation_runs[\s\S]*ADD COLUMN IF NOT EXISTS run_type/i);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.payouts\b/i);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.payout_reconciliation_reports\b/i);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.payout_movements\b/i);
    assert.match(sql, /CONSTRAINT chk_payout_movements_account_level_no_purchase CHECK\s*\(\s*NOT is_account_level OR purchase_id IS NULL\s*\)/i);

    for (const tbl of ['public.payouts', 'public.payout_reconciliation_reports', 'public.payout_movements']) {
      const escaped = tbl.replace('.', '\\.');
      assert.match(sql, new RegExp(`ALTER TABLE ${escaped} ENABLE ROW LEVEL SECURITY;`, 'i'));
      assert.match(sql, new RegExp(`REVOKE ALL ON TABLE ${escaped} FROM PUBLIC, anon, authenticated, service_role;`, 'i'));
      assert.match(sql, new RegExp(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${escaped} TO service_role;`, 'i'));
    }

    for (const fn of ['public.claim_reconciliation_run', 'public.apply_payout_event', 'public.reconcile_payout_movements']) {
      const escaped = fn.replace('.', '\\.');
      assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION ${escaped}\\([\\s\\S]*?SECURITY DEFINER\\s+SET search_path = ''`, 'i'));
      assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION ${escaped}\\([\\s\\S]*?\\) FROM PUBLIC, anon, authenticated;`, 'i'));
      assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION ${escaped}\\([\\s\\S]*?\\) TO service_role;`, 'i'));
    }
    assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS uq_reconciliation_runs_active_scope/i);
    assert.match(sql, /NOTIFY pgrst, 'reload schema';/i);
  });

  test('2. Duplicate and out-of-order payout.created / payout.paid webhooks preserve monotonic lifecycle and backfill payout_created_at', async () => {
    const db = createStage3MockDb();

    // Out-of-order: payout.paid arrives first
    const paidEvt = {
      event_id: 'evt_payout_paid_1',
      event_type: 'payout.paid',
      occurred_at: '2026-12-02T10:00:00Z',
      data: {
        id: 'payout_01stage3test001',
        remittance_reference: null,
        status: 'paid',
        amount: '5000',
        currency_code: 'USD',
      },
    };
    const r1 = await webhookHandler.processEvent(paidEvt, paidEvt.event_id, paidEvt.occurred_at, { db });
    assert.equal(r1.status, 'processed');
    assert.equal(db.state.payouts.get('payout_01stage3test001').status, 'paid');
    assert.equal(db.state.payouts.get('payout_01stage3test001').payout_paid_at, '2026-12-02T10:00:00Z');
    assert.equal(db.state.payouts.get('payout_01stage3test001').payout_created_at, null);

    // Duplicate exact event_id -> skipped_duplicate
    const rDup = await webhookHandler.processEvent(paidEvt, paidEvt.event_id, paidEvt.occurred_at, { db });
    assert.equal(rDup.status, 'skipped_duplicate');

    // Delayed payout.created arrives later (T1 < T2) -> NEVER regresses paid back to unpaid,
    // AND safely backfills payout_created_at & missing remittance_reference (H5)
    const createdEvt = {
      event_id: 'evt_payout_created_late_1',
      event_type: 'payout.created',
      occurred_at: '2026-12-01T00:05:00Z',
      data: {
        id: 'payout_01stage3test001',
        remittance_reference: 'REM-1001',
        status: 'unpaid',
        amount: '4900',
        currency_code: 'USD',
      },
    };
    const rLate = await webhookHandler.processEvent(createdEvt, createdEvt.event_id, createdEvt.occurred_at, { db });
    assert.equal(rLate.status, 'ignored');
    assert.equal(rLate.diagnostic, 'stale_payout_regression_ignored');
    const row1 = db.state.payouts.get('payout_01stage3test001');
    assert.equal(row1.status, 'paid');
    assert.equal(row1.amount_cents, 5000);
    assert.equal(row1.payout_created_at, '2026-12-01T00:05:00Z', 'Delayed payout.created must backfill payout_created_at');
    assert.equal(row1.remittance_reference, 'REM-1001', 'Delayed payout.created must backfill missing remittance_reference');
    assert.equal(row1.last_event_occurred_at, '2026-12-02T10:00:00Z');

    // Normal forward transition on second payout: unpaid -> paid
    const c2 = {
      event_id: 'evt_payout_created_2',
      event_type: 'payout.created',
      occurred_at: '2026-12-01T00:00:00Z',
      data: { id: 'payout_01stage3test002', remittance_reference: null, status: 'unpaid', amount: '2500', currency_code: 'USD' },
    };
    await webhookHandler.processEvent(c2, c2.event_id, c2.occurred_at, { db });
    assert.equal(db.state.payouts.get('payout_01stage3test002').status, 'unpaid');
    assert.equal(db.state.payouts.get('payout_01stage3test002').remittance_reference, null);

    const p2 = {
      event_id: 'evt_payout_paid_2',
      event_type: 'payout.paid',
      occurred_at: '2026-12-03T12:00:00Z',
      data: { id: 'payout_01stage3test002', remittance_reference: 'REM-1002', status: 'paid', amount: '2500', currency_code: 'USD' },
    };
    await webhookHandler.processEvent(p2, p2.event_id, p2.occurred_at, { db });
    const row2 = db.state.payouts.get('payout_01stage3test002');
    assert.equal(row2.status, 'paid');
    assert.equal(row2.remittance_reference, 'REM-1002');
    assert.equal(row2.payout_created_at, '2026-12-01T00:00:00Z');
    assert.equal(row2.payout_paid_at, '2026-12-03T12:00:00Z');

    // Signed HTTP webhook request exercises verifyPaddleWebhook -> processEvent -> payout handler
    const signedEvt = {
      event_id: 'evt_payout_http_3',
      event_type: 'payout.paid',
      occurred_at: new Date().toISOString(),
      data: { id: 'payout_01stage3test003', remittance_reference: 'REM-1003', status: 'paid', amount: '1200', currency_code: 'EUR' },
    };
    const { raw, header } = signBody(signedEvt);
    const parsed = require('../lib/webhook').verifyPaddleWebhook(raw, header);
    assert.equal(parsed.event.data.id, 'payout_01stage3test003');
  });

  test('3. CSV parsing & reconciliation support multiple movements, Paddle exchange rate column, adjustments, and account-level non-attribution', async () => {
    const validCsv = [
      'remittance_reference,balance_movement_type,balance_movement_date,transaction_id,adjustment_id,transaction_currency_code,balance_currency_code,payout_currency_code,transaction_to_balance_currency_base_exchange_rate,exchange_margin_rate,transaction_to_balance_currency_exchange_rate,total_gross_in_transaction_currency,total_gross_in_balance_currency,paddle_fee_in_balance_currency,fx_fee_in_balance_currency,fx_fee_precision_adjustment_in_balance_currency,chargeback_fee_in_balance_currency,payout_rebates_and_fees_in_balance_currency,balance_movement_in_transaction_currency,balance_movement_in_balance_currency,reason',
      'REM-2001,sale,2026-11-28T10:00:00Z,txn_sale_inr,,INR,USD,USD,0.01200000,0.02500000,0.01190000,138935,1653,130,30,2,0,0,119000,1491,"Subscription Annual"',
      'REM-2001,sale,2026-11-29T10:00:00Z,txn_missing_local,,USD,USD,USD,1.00000000,0,1.00000000,3000,3000,200,0,0,0,0,2800,2800,"Lifetime"',
      'REM-2001,refund,2026-11-30T10:00:00Z,txn_sale_inr,adj_ref_1,INR,USD,USD,0.01200000,0.02500000,0.01190000,-138935,-1653,0,0,0,0,0,-138935,-1653,"Customer refund"',
      'REM-2001,swift_fee,2026-12-01T00:00:00Z,txn_should_not_link,,USD,USD,USD,1.00000000,0,1.00000000,0,0,0,0,0,0,-1500,,-1500,"Wire fee"',
      'REM-2001,rebate,2026-12-01T00:00:00Z,,,USD,USD,USD,1.00000000,0,1.00000000,0,0,0,0,0,0,500,,500,"Monthly volume rebate"',
    ].join('\n');

    // Sum: 1491 + 2800 - 1653 - 1500 + 500 = 1638 USD cents
    const movements = payoutsLib.parsePayoutReconciliationCsv(validCsv, { monetaryUnit: 'minor_units' });
    assert.equal(movements.length, 5);
    assert.equal(movements[0].exchangeRate, '0.01190000');
    assert.equal(movements[0].baseExchangeRate, '0.01200000');
    assert.equal(movements[0].exchangeMarginRate, '0.02500000');
    assert.equal(movements[0].payoutCurrency, 'USD');
    assert.equal(movements[3].movementType, 'swift_fee');
    assert.equal(movements[3].isAccountLevel, true);
    assert.equal(movements[3].transactionId, null, 'Account-level swift_fee must NEVER carry a transactionId');
    assert.equal(movements[4].movementType, 'rebate');
    assert.equal(movements[4].isAccountLevel, true);
    assert.equal(movements[4].transactionId, null);

    // Re-parsing produces identical deterministic movement IDs
    const movementsAgain = payoutsLib.parsePayoutReconciliationCsv(validCsv, { monetaryUnit: 'minor_units' });
    assert.deepEqual(movements.map((m) => m.id), movementsAgain.map((m) => m.id));

    const db = createStage3MockDb({
      payouts: {
        payout_2001: {
          id: 'payout_2001',
          remittance_reference: 'REM-2001',
          status: 'paid',
          amount_cents: 1638,
          currency: 'USD',
          reconciliation_status: 'pending',
        },
      },
      purchases: {
        txn_sale_inr: { id: 'txn_sale_inr', amount_cents: 138935, currency: 'INR', status: 'refunded' },
      },
      purchase_financials: {
        txn_sale_inr: {
          purchase_id: 'txn_sale_inr',
          transaction_currency: 'INR',
          gross_amount_cents: 138935,
          payout_currency: 'USD',
          payout_earnings_cents: 1491,
        },
      },
      adjustments: {
        adj_ref_1: { id: 'adj_ref_1', transaction_id: 'txn_sale_inr', action: 'refund', status: 'approved', amount_cents: 138935, currency: 'INR' },
      },
    });

    const seenCreateFilters = [];
    const mockPaddle = {
      async createReport(opts) {
        seenCreateFilters.push(opts);
        return { id: 'rep_2001', type: 'payout_reconciliation', status: 'ready', rows: 5, filters: opts.filters };
      },
      async getReportDownloadUrl() {
        return { url: 'https://reports.paddle.com/rep_2001.csv' };
      },
      async downloadReportCsv() {
        return validCsv;
      },
    };

    const res = await payoutsLib.reconcilePayoutWithPaddle({
      payoutId: 'payout_2001',
      db,
      paddle: mockPaddle,
      monetaryUnit: 'minor_units',
    });
    assert.deepEqual(seenCreateFilters[0], {
      type: 'payout_reconciliation',
      filters: [{ name: 'remittance_reference', operator: null, value: ['REM-2001'] }],
    });
    assert.equal(res.status, 'matched');
    assert.equal(res.movementsSynced, 5);
    assert.equal(res.reconciledTotalCents, 1638);
    assert.equal(res.discrepancyCents, 0);
    assert.deepEqual(res.financialsAudit.matchedTransactions, ['txn_sale_inr']);
    assert.deepEqual(res.financialsAudit.matchedAdjustments, ['adj_ref_1']);
    assert.deepEqual(res.financialsAudit.missingPurchases, ['txn_missing_local']);
    assert.equal(res.financialsAudit.discrepancies.length, 0);

    // Check DB state
    const movs = [...db.state.payout_movements.values()];
    assert.equal(movs.length, 5);
    const swiftRow = movs.find((m) => m.movement_type === 'swift_fee');
    assert.equal(swiftRow.is_account_level, true);
    assert.equal(swiftRow.purchase_id, null);
    const saleInr = movs.find((m) => m.transaction_id === 'txn_sale_inr' && m.movement_type === 'sale');
    assert.equal(saleInr.purchase_id, 'txn_sale_inr');
    assert.equal(saleInr.exchange_rate, '0.01190000');
    const refundInr = movs.find((m) => m.paddle_adjustment_id === 'adj_ref_1');
    assert.equal(refundInr.adjustment_id, 'adj_ref_1');
    const missingLocal = movs.find((m) => m.transaction_id === 'txn_missing_local');
    assert.equal(missingLocal.purchase_id, null, 'Missing local purchase leaves purchase_id NULL without FK failure');
  });

  test('4. Uses verified major_decimal default, rejects invalid unit modes, supports decimal & zero-decimal currencies safely, and detects mismatches', async () => {
    const decimalCsv = [
      'remittance_reference,balance_movement_type,balance_currency_code,balance_movement_in_balance_currency',
      'REM-DEC,sale,USD,10.00',
    ].join('\n');
    // Verified Sandbox format (major_decimal) parses 10.00 -> 1000 cents by default
    const defaultParsed = payoutsLib.parsePayoutReconciliationCsv(decimalCsv);
    assert.equal(defaultParsed[0].movementBalanceCents, 1000);
    // Rejects unknown/unverified explicit unit modes
    assert.throws(() => payoutsLib.parsePayoutReconciliationCsv(decimalCsv, { monetaryUnit: 'unknown_mode' }), /invalid monetary unit mode/i);
    // In minor_units mode, decimals are strictly rejected
    assert.throws(
      () => payoutsLib.parsePayoutReconciliationCsv(decimalCsv, { monetaryUnit: 'minor_units' }),
      /non-integer minor-unit/
    );
    // In major_decimal mode, USD, HUF (2 decimals per Paddle), KWD (3 decimals), and JPY (0 decimals) parse cleanly without float drift
    const multiCurrDecimalCsv = [
      'remittance_reference,balance_movement_type,transaction_id,transaction_currency_code,balance_currency_code,total_gross_in_transaction_currency,balance_movement_in_balance_currency',
      'REM-DEC,sale,txn_usd_1,USD,USD,19.99,18.49',
      'REM-DEC,refund,txn_usd_2,USD,USD,-16.53,-16.53',
      'REM-DEC,sale,txn_jpy_dec,JPY,USD,1500,9.75',
      'REM-DEC,sale,txn_huf_1,HUF,EUR,252.00,0.65',
      'REM-DEC,sale,txn_kwd_1,KWD,USD,1.250,4.08',
    ].join('\n');
    const parsedDec = payoutsLib.parsePayoutReconciliationCsv(multiCurrDecimalCsv, { monetaryUnit: 'major_decimal' });
    assert.equal(parsedDec[0].grossTransactionCents, 1999);
    assert.equal(parsedDec[0].movementBalanceCents, 1849);
    assert.equal(parsedDec[1].grossTransactionCents, -1653);
    assert.equal(parsedDec[1].movementBalanceCents, -1653);
    assert.equal(parsedDec[2].grossTransactionCents, 1500);
    assert.equal(parsedDec[2].movementBalanceCents, 975);
    assert.equal(parsedDec[3].grossTransactionCents, 25200);
    assert.equal(parsedDec[3].movementBalanceCents, 65);
    assert.equal(parsedDec[4].grossTransactionCents, 1250);

    // Reject fractional digits exceeding currency's decimal precision (e.g., 10.5 for JPY, 10.555 for USD)
    assert.throws(
      () => payoutsLib.parsePayoutReconciliationCsv(
        'remittance_reference,balance_currency_code,balance_movement_in_balance_currency\nR1,JPY,10.5\n',
        { monetaryUnit: 'major_decimal' }
      ),
      /exceeds 0 decimal place/
    );
    assert.throws(
      () => payoutsLib.parsePayoutReconciliationCsv(
        'remittance_reference,balance_currency_code,balance_movement_in_balance_currency\nR1,USD,10.555\n',
        { monetaryUnit: 'major_decimal' }
      ),
      /exceeds 2 decimal place/
    );

    const mismatchCsv = [
      'remittance_reference,balance_movement_type,transaction_id,transaction_currency_code,balance_currency_code,total_gross_in_transaction_currency,balance_movement_in_balance_currency',
      'REM-3001,sale,txn_3001,USD,USD,3000,2500',
    ].join('\n');

    const db = createStage3MockDb({
      payouts: {
        payout_3001: { id: 'payout_3001', remittance_reference: 'REM-3001', status: 'paid', amount_cents: 2700, currency: 'USD', reconciliation_status: 'pending' },
      },
      purchases: {
        txn_3001: { id: 'txn_3001', amount_cents: 3000, currency: 'USD', status: 'completed' },
      },
      purchase_financials: {
        txn_3001: { purchase_id: 'txn_3001', transaction_currency: 'USD', gross_amount_cents: 3000, payout_currency: 'USD', payout_earnings_cents: 2700 },
      },
    });
    const mockPaddle = {
      async createReport() { return { id: 'rep_3001', type: 'payout_reconciliation', status: 'ready' }; },
      async getReportDownloadUrl() { return { url: 'https://reports.paddle.com/rep_3001.csv' }; },
      async downloadReportCsv() { return mismatchCsv; },
    };

    const res = await payoutsLib.reconcilePayoutWithPaddle({
      payoutId: 'payout_3001',
      db,
      paddle: mockPaddle,
      monetaryUnit: 'minor_units',
    });
    assert.equal(res.status, 'mismatch');
    assert.equal(res.discrepancyCents, -200);
    assert.equal(db.state.payouts.get('payout_3001').reconciliation_status, 'mismatch');
    assert.equal(res.financialsAudit.discrepancies.length, 1);
    assert.equal(res.financialsAudit.discrepancies[0].reason, 'payout_earnings_mismatch');

    // Currency mismatch between payout and report movements
    const eurCsv = [
      'remittance_reference,balance_movement_type,balance_currency_code,balance_movement_in_balance_currency',
      'REM-3002,rebate,EUR,2700',
    ].join('\n');
    db.state.payouts.set('payout_3002', { id: 'payout_3002', remittance_reference: 'REM-3002', status: 'paid', amount_cents: 2700, currency: 'USD', reconciliation_status: 'pending' });
    const resCurr = await payoutsLib.reconcilePayoutWithPaddle({
      payoutId: 'payout_3002',
      db,
      monetaryUnit: 'minor_units',
      paddle: {
        async createReport() { return { id: 'rep_3002', type: 'payout_reconciliation', status: 'ready' }; },
        async getReportDownloadUrl() { return { url: 'https://reports.paddle.com/rep_3002.csv' }; },
        async downloadReportCsv() { return eurCsv; },
      },
    });
    assert.equal(resCurr.status, 'mismatch');
    assert.match(resCurr.notes, /currency_mismatch/);
  });

  test('5. Delayed pending reports poll without duplicates, failed/expired reports retry after backoff, and Events API recovers missed payouts', async () => {
    const db = createStage3MockDb();
    let createCalls = 0;
    let pollCalls = 0;
    let reportStatus = 'pending';
    let clockMs = Date.parse('2026-12-03T10:00:00Z');

    const readyCsv = [
      'remittance_reference,balance_movement_type,transaction_id,transaction_currency_code,balance_currency_code,balance_movement_in_balance_currency',
      'REM-4001,sale,txn_4001,USD,USD,4000',
    ].join('\n');

    const mockPaddle = {
      async listEvents() {
        return [
          {
            event_id: 'evt_rec_1',
            event_type: 'payout.created',
            occurred_at: '2026-12-01T00:00:00Z',
            data: { id: 'payout_4001', remittance_reference: 'REM-4001', status: 'unpaid', amount: '4000', currency_code: 'USD' },
          },
          {
            event_id: 'evt_rec_2',
            event_type: 'payout.paid',
            occurred_at: '2026-12-02T09:00:00Z',
            data: { id: 'payout_4001', remittance_reference: 'REM-4001', status: 'paid', amount: '4000', currency_code: 'USD' },
          },
        ];
      },
      async createReport() {
        createCalls += 1;
        return { id: `rep_4001_${createCalls}`, type: 'payout_reconciliation', status: 'pending', filters: [] };
      },
      async getReport(id) {
        pollCalls += 1;
        return { id, type: 'payout_reconciliation', status: reportStatus, rows: reportStatus === 'ready' ? 1 : null };
      },
      async getReportDownloadUrl(id) {
        return { url: `https://reports.paddle.com/${id}.csv` };
      },
      async downloadReportCsv() {
        return readyCsv;
      },
    };

    // Run 1: recovers 2 events + requests 1 pending report
    const run1 = await payoutsLib.runPayoutReconciliationJob({
      db,
      paddle: mockPaddle,
      action: 'run',
      monetaryUnit: 'minor_units',
      nowMs: clockMs,
    });
    assert.equal(run1.status, 'completed');
    assert.equal(run1.eventsRecovered, 2);
    assert.equal(run1.reportsRequested, 1);
    assert.equal(createCalls, 1);
    assert.equal(db.state.payouts.get('payout_4001').reconciliation_status, 'report_pending');

    // Before 60s poll cooldown elapses, global run respects backoff and skips polling
    const runBeforeCooldown = await payoutsLib.runPayoutReconciliationJob({
      db,
      paddle: mockPaddle,
      action: 'run',
      monetaryUnit: 'minor_units',
      nowMs: clockMs + 10_000,
    });
    assert.equal(pollCalls, 0);
    assert.equal(runBeforeCooldown.eventsRecovered, 0);

    // Run 2 after poll cooldown: polls existing report, NEVER creates duplicate report
    clockMs += 90_000;
    const run2 = await payoutsLib.runPayoutReconciliationJob({
      db,
      paddle: mockPaddle,
      action: 'run',
      monetaryUnit: 'minor_units',
      nowMs: clockMs,
    });
    assert.equal(createCalls, 1, 'Must not create a duplicate report while existing report is pending');
    assert.equal(pollCalls, 1);
    assert.equal(run2.eventsRecovered, 0, 'Already processed events must be skipped');

    // Report fails -> run 3 marks failed + sets backoff; run 4 requests replacement and succeeds when ready
    reportStatus = 'failed';
    clockMs += 90_000;
    const run3 = await payoutsLib.runPayoutReconciliationJob({
      db,
      paddle: mockPaddle,
      action: 'reconcile_payout',
      payoutId: 'payout_4001',
      monetaryUnit: 'minor_units',
      nowMs: clockMs,
    });
    assert.equal(run3.status, 'partial');
    assert.equal(db.state.payouts.get('payout_4001').reconciliation_status, 'failed');
    assert.equal(db.state.payouts.get('payout_4001').report_attempt_count, 1);
    assert.ok(db.state.payouts.get('payout_4001').next_retry_at);

    // Replacement requested on explicit reconcile_payout; then ready on next poll
    reportStatus = 'ready';
    const run4 = await payoutsLib.runPayoutReconciliationJob({
      db,
      paddle: mockPaddle,
      action: 'reconcile_payout',
      payoutId: 'payout_4001',
      monetaryUnit: 'minor_units',
      nowMs: clockMs + 1000,
    });
    assert.equal(createCalls, 2, 'Replacement report should be requested after prior report failed');
    assert.equal(run4.payoutResults[0].status, 'report_pending');

    const run5 = await payoutsLib.runPayoutReconciliationJob({
      db,
      paddle: mockPaddle,
      action: 'reconcile_payout',
      payoutId: 'payout_4001',
      monetaryUnit: 'minor_units',
      nowMs: clockMs + 2000,
    });
    assert.equal(run5.status, 'completed');
    assert.equal(run5.payoutsSynced, 1);
    assert.equal(db.state.payouts.get('payout_4001').reconciliation_status, 'matched');
    assert.equal(db.state.payouts.get('payout_4001').report_attempt_count, 0);
  });

  test('6. lib/paddle.js Events cursor pagination (event_id), report filter validation, redirect chain SSRF, and no API key leakage', async () => {
    const originalRequest = https.request;
    const seenRequests = [];

    https.request = (options, cb) => {
      let bodyData = '';
      const req = new EventEmitter();
      req.write = (chunk) => { bodyData += String(chunk || ''); };
      req.destroy = (e) => req.emit('error', e);
      req.end = () => {
        seenRequests.push({ ...options, bodyData });
        const res = new EventEmitter();
        res.headers = {};
        res.resume = () => {};
        if (options.hostname === 'sandbox-api.paddle.com' && options.path.startsWith('/events')) {
          res.statusCode = 200;
          cb(res);
          if (!options.path.includes('after=')) {
            res.emit('data', JSON.stringify({
              data: [{ event_id: 'evt_page1_last', event_type: 'payout.created' }],
              meta: { pagination: { has_more: true } }, // no next URL -> triggers event_id fallback cursor!
            }));
          } else {
            res.emit('data', JSON.stringify({
              data: [{ event_id: 'evt_page2_only', event_type: 'payout.paid' }],
              meta: { pagination: { has_more: false } },
            }));
          }
          res.emit('end');
        } else if (options.hostname === 'sandbox-api.paddle.com' && options.path === '/reports' && options.method === 'POST') {
          res.statusCode = 201;
          cb(res);
          res.emit('data', JSON.stringify({ data: { id: 'rep_abc123', status: 'pending', type: 'payout_reconciliation' } }));
          res.emit('end');
        } else if (options.hostname === 'sandbox-api.paddle.com' && options.path === '/reports/rep_abc123') {
          res.statusCode = 200;
          cb(res);
          res.emit('data', JSON.stringify({ data: { id: 'rep_abc123', status: 'ready' } }));
          res.emit('end');
        } else if (options.hostname === 'sandbox-api.paddle.com' && options.path === '/reports/rep_abc123/download-url') {
          res.statusCode = 200;
          cb(res);
          res.emit('data', JSON.stringify({ data: { url: 'https://reports.paddle.com/rep_abc123.csv' } }));
          res.emit('end');
        } else if (options.hostname === 'reports.paddle.com' && options.path === '/rep_abc123.csv') {
          res.statusCode = 302;
          res.headers = { location: 'https://paddle-reports.s3.eu-west-1.amazonaws.com/signed.csv?sig=1' };
          cb(res);
          res.emit('end');
        } else if (options.hostname === 'paddle-reports.s3.eu-west-1.amazonaws.com' && options.path.startsWith('/signed.csv')) {
          res.statusCode = 307;
          res.headers = { location: 'https://reports-cdn.acc123.r2.cloudflarestorage.com/final.csv?tok=2' };
          cb(res);
          res.emit('end');
        } else if (options.hostname === 'reports-cdn.acc123.r2.cloudflarestorage.com' && options.path.startsWith('/final.csv')) {
          res.statusCode = 200;
          cb(res);
          res.emit('data', 'remittance_reference,balance_currency_code,balance_movement_in_balance_currency\nR1,USD,100\n');
          res.emit('end');
        } else if (options.hostname === 'reports.paddle.com' && options.path === '/evil-redirect.csv') {
          res.statusCode = 302;
          res.headers = { location: 'https://127.0.0.1/metadata' };
          cb(res);
          res.emit('end');
        } else if (options.hostname === 'reports.paddle.com' && options.path === '/http-redirect.csv') {
          res.statusCode = 302;
          res.headers = { location: 'http://reports.paddle.com/downgrade.csv' };
          cb(res);
          res.emit('end');
        } else if (options.hostname === 'reports.paddle.com' && options.path === '/loop.csv') {
          res.statusCode = 302;
          res.headers = { location: 'https://reports.paddle.com/loop.csv' };
          cb(res);
          res.emit('end');
        } else {
          res.statusCode = 404;
          cb(res);
          res.emit('end');
        }
      };
      return req;
    };

    try {
      // H4: pagination cursor advances using event_id when meta.pagination.next is omitted
      const events = await paddleClient.listEvents({ eventTypes: ['payout.created', 'payout.paid'] });
      assert.equal(events.length, 2);
      assert.equal(events[1].event_id, 'evt_page2_only');
      assert.ok(seenRequests.some((r) => r.path.includes('after=evt_page1_last')));

      // C1: createReport validates exact Paddle filter schema and rejects invalid filters locally
      await assert.rejects(
        () => paddleClient.createReport({
          type: 'payout_reconciliation',
          filters: [{ name: 'remittance_reference', value: 'R1' }],
        }),
        /requires operator: null/
      );
      await assert.rejects(
        () => paddleClient.createReport({
          type: 'payout_reconciliation',
          filters: [{ name: 'remittance_reference', operator: null, value: 'R1' }],
        }),
        /requires value: \["<remittance_reference>"\]/
      );

      const rep = await paddleClient.createReport({
        type: 'payout_reconciliation',
        filters: [{ name: 'remittance_reference', operator: null, value: ['R1'] }],
      });
      assert.equal(rep.id, 'rep_abc123');
      const repReq = seenRequests.find((r) => r.path === '/reports' && r.method === 'POST');
      assert.deepEqual(JSON.parse(repReq.bodyData), {
        type: 'payout_reconciliation',
        filters: [{ name: 'remittance_reference', operator: null, value: ['R1'] }],
      });

      const gotRep = await paddleClient.getReport('rep_abc123');
      assert.equal(gotRep.status, 'ready');

      // H2: follows 302 -> 307 -> 200 redirects without forwarding Authorization headers
      const dl = await paddleClient.getReportDownloadUrl('rep_abc123');
      const csv = await paddleClient.downloadReportCsv(dl.url);
      assert.ok(csv.includes('R1,USD,100'));

      for (const dlHost of [
        'reports.paddle.com',
        'paddle-reports.s3.eu-west-1.amazonaws.com',
        'reports-cdn.acc123.r2.cloudflarestorage.com',
      ]) {
        const hopReq = seenRequests.find((r) => r.hostname === dlHost);
        assert.ok(hopReq, `Expected request to ${dlHost}`);
        assert.equal(hopReq.headers.Authorization, undefined, 'Must never forward Paddle API key to download/redirect hosts');
      }

      // Malicious / unsafe initial URLs & redirect targets are blocked
      await assert.rejects(
        () => paddleClient.downloadReportCsv('https://evil.example.com/steal.csv'),
        /Unexpected report download host/
      );
      await assert.rejects(
        () => paddleClient.downloadReportCsv('http://reports.paddle.com/insecure.csv'),
        /must use HTTPS/
      );
      await assert.rejects(
        () => paddleClient.downloadReportCsv('https://reports.paddle.com/evil-redirect.csv'),
        /Disallowed report download host: 127\.0\.0\.1/
      );
      await assert.rejects(
        () => paddleClient.downloadReportCsv('https://reports.paddle.com/http-redirect.csv'),
        /must use HTTPS/
      );
      await assert.rejects(
        () => paddleClient.downloadReportCsv('https://reports.paddle.com/loop.csv', { maxRedirects: 2 }),
        /Too many redirects/
      );
    } finally {
      https.request = originalRequest;
    }
  });

  test('7. /api/reconcile/payouts enforces strict service-only auth, secret precedence, method guards, and dry-run support', async () => {
    const db = createStage3MockDb();
    const mockPaddle = {
      async listEvents() { return []; },
    };

    const getRes = await invokeHttp(reconcileHandler, { method: 'GET' });
    assert.equal(getRes.status, 405);

    const noAuth = await invokeHttp(reconcileHandler, { method: 'POST', body: { action: 'run' } });
    assert.equal(noAuth.status, 401);

    const badAuth = await invokeHttp(reconcileHandler, {
      method: 'POST',
      headers: { authorization: 'Bearer ordinary-user-jwt' },
      body: { action: 'run' },
    });
    assert.equal(badAuth.status, 403);

    const badWindow = await invokeHttp(
      withErrorHandling((req, res) => reconcileHandler.reconcilePayouts(req, res, { db, paddle: mockPaddle })),
      {
        method: 'POST',
        headers: { authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` },
        body: { action: 'recover_events', from: '2026-12-05T00:00:00Z', to: '2026-12-01T00:00:00Z' },
      }
    );
    assert.equal(badWindow.status, 400);

    // When RECONCILIATION_SECRET is set, SUPABASE_SERVICE_ROLE_KEY fallback must be rejected (M3)
    const prevReconSecret = process.env.RECONCILIATION_SECRET;
    process.env.RECONCILIATION_SECRET = 'dedicated_reconcile_secret_stage3';
    try {
      const serviceKeyRejected = await invokeHttp(
        withErrorHandling((req, res) => reconcileHandler.reconcilePayouts(req, res, { db, paddle: mockPaddle })),
        {
          method: 'POST',
          headers: { authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` },
          body: { action: 'recover_events', dry_run: true },
        }
      );
      assert.equal(serviceKeyRejected.status, 403);

      const dedicatedOk = await invokeHttp(
        withErrorHandling((req, res) => reconcileHandler.reconcilePayouts(req, res, { db, paddle: mockPaddle })),
        {
          method: 'POST',
          headers: { authorization: 'Bearer dedicated_reconcile_secret_stage3' },
          body: { action: 'recover_events', dry_run: true },
        }
      );
      assert.equal(dedicatedOk.status, 200);
      assert.equal(dedicatedOk.body.status, 'completed');
      assert.equal(dedicatedOk.body.dryRun, true);
      assert.equal(db.state.reconciliation_runs.size, 1);
    } finally {
      if (prevReconSecret === undefined) delete process.env.RECONCILIATION_SECRET;
      else process.env.RECONCILIATION_SECRET = prevReconSecret;
    }
  });

  test('8. Zero-decimal JPY currency, split sale movements, and RLS/role ACL enforcement', async () => {
    const jpyCsv = [
      'remittance_reference,balance_movement_type,transaction_id,transaction_currency_code,balance_currency_code,transaction_to_balance_currency_exchange_rate,total_gross_in_transaction_currency,balance_movement_in_balance_currency',
      'REM-JPY-1,sale,txn_jpy_1,JPY,USD,0.00670000,1500,500',
      'REM-JPY-1,sale,txn_jpy_1,JPY,USD,0.00670000,1500,450',
    ].join('\n');

    const movs = payoutsLib.parsePayoutReconciliationCsv(jpyCsv, { monetaryUnit: 'minor_units' });
    assert.equal(movs.length, 2);
    assert.notEqual(movs[0].id, movs[1].id, 'Distinct occurrences in same CSV must produce distinct IDs');
    assert.equal(movs[0].grossTransactionCents, 1500);
    assert.equal(movs[0].movementBalanceCents, 500);
    assert.equal(movs[0].exchangeRate, '0.00670000');

    // Split sale movements sum to 950 USD cents and 3000 JPY gross -> matches purchase_financials
    const purchasesMap = new Map([['txn_jpy_1', { id: 'txn_jpy_1', amount_cents: 3000, currency: 'JPY' }]]);
    const finMap = new Map([['txn_jpy_1', {
      purchase_id: 'txn_jpy_1',
      transaction_currency: 'JPY',
      gross_amount_cents: 3000,
      payout_currency: 'USD',
      payout_earnings_cents: 950,
    }]]);
    const matchAudit = payoutsLib.compareMovementsAgainstPurchaseFinancials(movs, purchasesMap, finMap);
    assert.deepEqual(matchAudit.matchedTransactions, ['txn_jpy_1']);
    assert.equal(matchAudit.discrepancies.length, 0);

    // Mismatched currency in purchase_financials is flagged
    const badCurrFinMap = new Map([['txn_jpy_1', {
      purchase_id: 'txn_jpy_1',
      transaction_currency: 'JPY',
      gross_amount_cents: 3000,
      payout_currency: 'EUR',
      payout_earnings_cents: 950,
    }]]);
    const currAudit = payoutsLib.compareMovementsAgainstPurchaseFinancials(movs, purchasesMap, badCurrFinMap);
    assert.equal(currAudit.discrepancies.length, 1);
    assert.equal(currAudit.discrepancies[0].reason, 'payout_currency_mismatch');

    // Verify SQL migration denies anon & authenticated on all Stage 3 tables & RPCs
    const sql = fs.readFileSync(
      path.join(ROOT, 'supabase', 'migrations', '20261213000000_payout_tracking_and_reconciliation.sql'),
      'utf8'
    );
    for (const pol of [
      'No public access to payouts',
      'No public access to payout reconciliation reports',
      'No public access to payout movements',
    ]) {
      assert.match(sql, new RegExp(`CREATE POLICY "${pol}"[\\s\\S]*?TO authenticated, anon[\\s\\S]*?USING \\(FALSE\\)[\\s\\S]*?WITH CHECK \\(FALSE\\);`, 'i'));
    }
  });

  test('9. Fail-closed real-report ingestion blocker keeps unverified report ingestion disabled while Events API recovery stays active', async () => {
    const prevEnabled = process.env.PADDLE_PAYOUT_REPORT_INGESTION_ENABLED;
    const prevUnits = process.env.PADDLE_PAYOUT_REPORT_CSV_UNITS;
    delete process.env.PADDLE_PAYOUT_REPORT_INGESTION_ENABLED;
    delete process.env.PADDLE_PAYOUT_REPORT_CSV_UNITS;

    let reportCreated = false;
    try {
      const gate = payoutsLib.getReportIngestionGate();
      assert.equal(gate.allowed, false);
      assert.equal(gate.unitMode, 'major_decimal');
      assert.equal(gate.blocker, 'payout_report_ingestion_not_enabled_no_sandbox_payouts_verified');

      const db = createStage3MockDb({
        payouts: {
          payout_blk_1: { id: 'payout_blk_1', remittance_reference: 'REM-BLK', status: 'paid', amount_cents: 1000, currency: 'USD', reconciliation_status: 'pending' },
        },
      });
      const mockPaddle = {
        async listEvents() {
          return [{
            event_id: 'evt_blk_1',
            event_type: 'payout.paid',
            occurred_at: '2026-12-02T00:00:00Z',
            data: { id: 'payout_blk_2', remittance_reference: 'REM-BLK2', status: 'paid', amount: '2000', currency_code: 'USD' },
          }];
        },
        async createReport() {
          reportCreated = true;
          throw new Error('Should never create report while ingestion gate is disabled');
        },
      };

      const singleRes = await payoutsLib.reconcilePayoutWithPaddle({ payoutId: 'payout_blk_1', db, paddle: mockPaddle });
      assert.equal(singleRes.status, 'report_ingestion_disabled');
      assert.equal(singleRes.blocker, 'payout_report_ingestion_not_enabled_no_sandbox_payouts_verified');
      assert.equal(reportCreated, false);

      const jobRes = await payoutsLib.runPayoutReconciliationJob({ db, paddle: mockPaddle, action: 'run' });
      assert.equal(jobRes.status, 'completed');
      assert.equal(jobRes.eventsRecovered, 1);
      assert.equal(jobRes.reportsRequested, 0);
      assert.equal(jobRes.reportIngestionGate.allowed, false);
      assert.equal(reportCreated, false);

      // Single-payout reconcile_payout through runPayoutReconciliationJob must also respect the gate
      const targetedRes = await payoutsLib.runPayoutReconciliationJob({
        db,
        paddle: mockPaddle,
        action: 'reconcile_payout',
        payoutId: 'payout_blk_1',
      });
      assert.equal(targetedRes.status, 'completed');
      assert.equal(targetedRes.reportsRequested, 0);
      assert.equal(targetedRes.payoutResults[0].status, 'report_ingestion_disabled');
      assert.equal(reportCreated, false);
    } finally {
      if (prevEnabled === undefined) delete process.env.PADDLE_PAYOUT_REPORT_INGESTION_ENABLED;
      else process.env.PADDLE_PAYOUT_REPORT_INGESTION_ENABLED = prevEnabled;
      if (prevUnits === undefined) delete process.env.PADDLE_PAYOUT_REPORT_CSV_UNITS;
      else process.env.PADDLE_PAYOUT_REPORT_CSV_UNITS = prevUnits;
    }
  });

  test('10. Regenerated reports atomically replace prior movements (no double-counting) and reordered/duplicate CSV rows stay consistent', async () => {
    const csvV1 = [
      'remittance_reference,balance_movement_type,balance_movement_date,transaction_id,transaction_currency_code,balance_currency_code,payout_currency_code,balance_movement_in_balance_currency',
      'REM-5001,sale,2026-12-01T10:00:00Z,txn_a,USD,USD,USD,2000',
      'REM-5001,sale,2026-12-01T11:00:00Z,txn_b,USD,USD,USD,1000',
    ].join('\n');

    // Reordered distinct rows produce identical movement IDs; two identical duplicate lines get distinct IDs
    const reorderedCsv = [
      'remittance_reference,balance_movement_type,balance_movement_date,transaction_id,transaction_currency_code,balance_currency_code,payout_currency_code,balance_movement_in_balance_currency',
      'REM-5001,sale,2026-12-01T11:00:00Z,txn_b,USD,USD,USD,1000',
      'REM-5001,sale,2026-12-01T10:00:00Z,txn_a,USD,USD,USD,2000',
      'REM-5001,swift_fee,2026-12-01T12:00:00Z,,USD,USD,USD,-500',
      'REM-5001,swift_fee,2026-12-01T12:00:00Z,,USD,USD,USD,-500',
    ].join('\n');

    const mV1 = payoutsLib.parsePayoutReconciliationCsv(csvV1, { monetaryUnit: 'minor_units' });
    const mReordered = payoutsLib.parsePayoutReconciliationCsv(reorderedCsv, { monetaryUnit: 'minor_units' });
    assert.equal(mReordered[0].id, mV1[1].id, 'Distinct txn_b ID must be invariant to row ordering');
    assert.equal(mReordered[1].id, mV1[0].id, 'Distinct txn_a ID must be invariant to row ordering');
    assert.notEqual(mReordered[2].id, mReordered[3].id, 'Duplicate identical movements get distinct occurrence IDs');

    // Regenerated report V2 changes txn_b amount from 1000 -> 1500 and adds -500 fee (net still 3000)
    const csvV2 = [
      'remittance_reference,balance_movement_type,balance_movement_date,transaction_id,transaction_currency_code,balance_currency_code,payout_currency_code,balance_movement_in_balance_currency',
      'REM-5001,sale,2026-12-01T10:00:00Z,txn_a,USD,USD,USD,2000',
      'REM-5001,sale,2026-12-01T11:00:00Z,txn_b,USD,USD,USD,1500',
      'REM-5001,swift_fee,2026-12-01T12:00:00Z,,USD,USD,USD,-500',
    ].join('\n');

    const db = createStage3MockDb({
      payouts: {
        payout_5001: { id: 'payout_5001', remittance_reference: 'REM-5001', status: 'paid', amount_cents: 3000, currency: 'USD', reconciliation_status: 'pending' },
      },
    });

    await payoutsLib.reconcilePayoutWithPaddle({
      payoutId: 'payout_5001',
      db,
      monetaryUnit: 'minor_units',
      paddle: {
        async createReport() { return { id: 'rep_5001_v1', type: 'payout_reconciliation', status: 'ready' }; },
        async getReportDownloadUrl() { return { url: 'https://reports.paddle.com/v1.csv' }; },
        async downloadReportCsv() { return csvV1; },
      },
    });
    assert.equal([...db.state.payout_movements.values()].length, 2);

    // Mark report failed so regenerated report V2 is requested cleanly
    db.state.payout_reconciliation_reports.get('rep_5001_v1').status = 'expired';
    const resV2 = await payoutsLib.reconcilePayoutWithPaddle({
      payoutId: 'payout_5001',
      db,
      monetaryUnit: 'minor_units',
      paddle: {
        async createReport() { return { id: 'rep_5001_v2', type: 'payout_reconciliation', status: 'ready' }; },
        async getReportDownloadUrl() { return { url: 'https://reports.paddle.com/v2.csv' }; },
        async downloadReportCsv() { return csvV2; },
      },
    });
    assert.equal(resV2.status, 'matched');
    assert.equal(resV2.movementsSynced, 3);
    assert.equal(resV2.reconciledTotalCents, 3000);
    assert.equal(resV2.discrepancyCents, 0);
    assert.equal([...db.state.payout_movements.values()].length, 3, 'Old txn_b movement (1000) from rep_v1 must be deleted on regeneration');
  });

  test('11. Handles balance vs payout currency conversion explicitly and audits refund, credit & chargeback movements', async () => {
    const crossCurrCsv = [
      'remittance_reference,balance_movement_type,transaction_id,transaction_currency_code,balance_currency_code,payout_currency_code,balance_movement_in_balance_currency',
      'REM-FX-1,sale,txn_fx_1,USD,USD,EUR,1000',
    ].join('\n');

    const db = createStage3MockDb({
      payouts: {
        payout_fx_1: { id: 'payout_fx_1', remittance_reference: 'REM-FX-1', status: 'paid', amount_cents: 920, currency: 'EUR', reconciliation_status: 'pending' },
      },
      purchases: {
        txn_fx_1: { id: 'txn_fx_1', amount_cents: 1000, currency: 'USD', status: 'completed' },
      },
      purchase_financials: {
        txn_fx_1: { purchase_id: 'txn_fx_1', transaction_currency: 'USD', gross_amount_cents: 1000, payout_currency: 'USD', payout_earnings_cents: 1000 },
      },
    });

    const fxRes = await payoutsLib.reconcilePayoutWithPaddle({
      payoutId: 'payout_fx_1',
      db,
      monetaryUnit: 'minor_units',
      paddle: {
        async createReport() { return { id: 'rep_fx_1', type: 'payout_reconciliation', status: 'ready' }; },
        async getReportDownloadUrl() { return { url: 'https://reports.paddle.com/fx1.csv' }; },
        async downloadReportCsv() { return crossCurrCsv; },
      },
    });
    assert.equal(fxRes.status, 'cross_currency_unverified');
    assert.equal(fxRes.discrepancyCents, null, 'Must never fabricate FX conversion between balance currency USD and payout currency EUR');
    assert.match(fxRes.notes, /balance_currency=USD differs from payout_currency=EUR/);

    // Refund, credit, chargeback, and chargeback_reverse adjustment auditing
    const adjCsv = [
      'remittance_reference,balance_movement_type,transaction_id,adjustment_id,transaction_currency_code,balance_currency_code,payout_currency_code,total_gross_in_transaction_currency,balance_movement_in_balance_currency',
      'REM-ADJ-1,refund,txn_a1,adj_refund_ok,USD,USD,USD,-1500,-1500',
      'REM-ADJ-1,chargeback,txn_a1,adj_cb_mismatch_amt,USD,USD,USD,-1500,-2000',
      'REM-ADJ-1,credit,txn_a1,adj_credit_wrong_action,USD,USD,USD,-500,-500',
      'REM-ADJ-1,chargeback_reverse,txn_a1,adj_cb_rev_missing,USD,USD,USD,1500,1500',
    ].join('\n');

    const movs = payoutsLib.parsePayoutReconciliationCsv(adjCsv, { monetaryUnit: 'minor_units' });
    const purchases = new Map([['txn_a1', { id: 'txn_a1', amount_cents: 3000, currency: 'USD' }]]);
    const adjustments = new Map([
      ['adj_refund_ok', { id: 'adj_refund_ok', transaction_id: 'txn_a1', action: 'refund', status: 'approved', amount_cents: 1500, currency: 'USD' }],
      ['adj_cb_mismatch_amt', { id: 'adj_cb_mismatch_amt', transaction_id: 'txn_a1', action: 'chargeback', status: 'approved', amount_cents: 1000, currency: 'USD' }],
      ['adj_credit_wrong_action', { id: 'adj_credit_wrong_action', transaction_id: 'txn_a1', action: 'refund', status: 'approved', amount_cents: 500, currency: 'USD' }],
    ]);

    const adjAudit = payoutsLib.compareMovementsAgainstPurchaseFinancials(movs, purchases, new Map(), adjustments);
    assert.deepEqual(adjAudit.matchedAdjustments, ['adj_refund_ok']);
    assert.deepEqual(adjAudit.missingAdjustments, ['adj_cb_rev_missing']);
    assert.deepEqual(
      adjAudit.discrepancies.map((d) => d.reason).sort(),
      ['adjustment_action_mismatch', 'adjustment_amount_mismatch']
    );
  });

  test('12. Enforces concurrent job locking (409), blank/foreign remittance rejection, anti-starvation queuing, chunked queries, and watermark recovery', async () => {
    const failedPayouts = {};
    for (let i = 0; i < 30; i += 1) {
      const id = `payout_failed_${String(i).padStart(2, '0')}`;
      failedPayouts[id] = {
        id,
        remittance_reference: `REM-FAIL-${i}`,
        status: 'paid',
        amount_cents: 1000,
        currency: 'USD',
        reconciliation_status: 'failed',
        report_attempt_count: 1,
        next_retry_at: '2099-01-01T00:00:00Z',
        created_at: `2026-11-01T00:${String(i).padStart(2, '0')}:00Z`,
      };
    }

    const db = createStage3MockDb({
      payouts: {
        ...failedPayouts,
        payout_fresh_pending: {
          id: 'payout_fresh_pending',
          remittance_reference: 'REM-FRESH',
          status: 'paid',
          amount_cents: 1200,
          currency: 'USD',
          reconciliation_status: 'pending',
          report_attempt_count: 0,
          next_retry_at: null,
          created_at: '2026-12-10T00:00:00Z',
        },
      },
      reconciliation_runs: {
        prev_run_1: {
          id: 'prev_run_1',
          run_type: 'payout_reconciliation',
          status: 'completed',
          dry_run: false,
          started_at: '2026-12-10T00:00:00Z',
          cursor_watermark: '2026-12-10T05:00:00.000Z',
        },
      },
    });

    let capturedListFrom = null;
    const processedPayoutIds = [];
    const mockPaddle = {
      async listEvents(opts) {
        capturedListFrom = opts.from;
        return [];
      },
      async createReport(opts) {
        const ref = opts.filters[0].value[0];
        processedPayoutIds.push(ref);
        return { id: `rep_${ref}`, type: 'payout_reconciliation', status: 'ready' };
      },
      async getReportDownloadUrl(id) {
        return { url: `https://reports.paddle.com/${id}.csv` };
      },
      async downloadReportCsv() {
        return [
          'remittance_reference,balance_movement_type,transaction_id,transaction_currency_code,balance_currency_code,balance_movement_in_balance_currency',
          ...Array.from({ length: 60 }, (_, idx) => `REM-FRESH,sale,txn_chunk_${idx},USD,USD,20`),
        ].join('\n');
      },
    };

    // Anti-starvation + chunking + watermark (prevWatermark - 1h = 04:00:00)
    const runRes = await payoutsLib.runPayoutReconciliationJob({
      db,
      paddle: mockPaddle,
      action: 'run',
      monetaryUnit: 'minor_units',
      nowMs: Date.parse('2026-12-11T00:00:00Z'),
    });
    assert.equal(capturedListFrom, '2026-12-10T04:00:00.000Z', 'Events API recovery must resume from previous watermark minus 1h overlap');
    assert.deepEqual(processedPayoutIds, ['REM-FRESH'], '30 failed payouts must not starve fresh pending payout');
    assert.equal(runRes.payoutsSynced, 1);

    // Concurrent lock conflict (M3) -> 409 RECONCILIATION_IN_PROGRESS
    db.state.reconciliation_runs.set('active_global_lock', {
      id: 'active_global_lock',
      run_type: 'payout_reconciliation',
      scope_key: 'global',
      status: 'running',
      started_at: new Date().toISOString(),
      lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    await assert.rejects(
      () => payoutsLib.runPayoutReconciliationJob({ db, paddle: mockPaddle, action: 'recover_events' }),
      (err) => err.status === 409 && err.code === 'RECONCILIATION_IN_PROGRESS'
    );
    db.state.reconciliation_runs.delete('active_global_lock');

    // Blank / null remittance_reference row in CSV must be rejected (M4)
    db.state.payouts.set('payout_blank_remit', {
      id: 'payout_blank_remit',
      remittance_reference: 'REM-STRICT',
      status: 'paid',
      amount_cents: 1000,
      currency: 'USD',
      reconciliation_status: 'pending',
    });
    await assert.rejects(
      () => payoutsLib.reconcilePayoutWithPaddle({
        payoutId: 'payout_blank_remit',
        db,
        monetaryUnit: 'minor_units',
        paddle: {
          async createReport() { return { id: 'rep_blank_remit', type: 'payout_reconciliation', status: 'ready' }; },
          async getReportDownloadUrl() { return { url: 'https://reports.paddle.com/blank.csv' }; },
          async downloadReportCsv() {
            return 'remittance_reference,balance_movement_type,balance_currency_code,balance_movement_in_balance_currency\n,rebate,USD,1000\n';
          },
        },
      }),
      /missing or mismatched remittance_reference/
    );
  });

  test('13. Genuine sanitized Paddle Sandbox payout_reconciliation CSV parses major decimals, negative margin rates, -0, and UTC timestamps', () => {
    const genuineSanitizedSandboxCsv = [
      '"remittance_reference","transaction_id","adjustment_id","customer_id","subscription_id","payout_created_at","payout_period_starts_at","payout_period_ends_at","transaction_created_at","transaction_updated_at","transaction_completed_at","balance_movement_date","reason","balance_currency_code","payout_currency_code","transaction_currency_code","balance_movement_type","direction","customer_tax_code","customer_zip_code","customer_country_state","customer_country_code","customer_email","price_tax_mode","tax_rate_list","origin","payment_method","product_id_list","product_name_list","price_id_list","product_price_description_list","discount_id_list","discount_code_list","discount_type_list","discount_description_list","discount_rate_list","billing_cycle_frequency","billing_cycle_interval","transaction_to_balance_currency_base_exchange_rate","exchange_margin_rate","transaction_to_balance_currency_exchange_rate","invoice_entity","subtotal_in_transaction_currency","subtotal_in_balance_currency","discount_in_transaction_currency","discount_in_balance_currency","total_gross_in_transaction_currency","total_gross_in_balance_currency","tax_in_transaction_currency","tax_in_balance_currency","paddle_fee_in_transaction_currency","paddle_fee_in_balance_currency","fx_fee_in_balance_currency","fx_fee_precision_adjustment_in_balance_currency","chargeback_fee_in_transaction_currency","chargeback_fee_in_balance_currency","retained_fee_in_transaction_currency","retained_fee_in_balance_currency","payout_rebates_and_fees_in_balance_currency","balance_movement_in_transaction_currency","balance_movement_in_balance_currency"',
      ',"txn_01m9dyy6zyxk37aqgjhba23vat",,"ctm_redacted_1","sub_01m9dz1dafh09axy583dttb88w",,,,"2026-12-09 17:52:06.683 Z","2026-12-09 17:53:52.463 Z","2026-12-09T17:53:52.463Z","2026-12-09 17:53:52.463",,"USD",,"INR","sale","in",,"000000",,"IN","redacted@example.invalid","location","[0.18]","api","upi","[""pro_01m7jk5h34kfsq3n39tezz0qec""]","[""ValVoice Pro""]","[""pri_01m7jkhxg4hx76rs0q9xgw80ac""]","[""ValVoice Pro Annual Subscription""]","[]","[]","[]","[]","[]","1","year",0.01079600000000,0.03000,0.01047212000000,"RoW",1177.42,12.71,0,0,1389.35,15.00,211.93,2.29,115.78,1.25,0.34,-0,0,0,0.000000000,0.000000000,0.000000000,1061.64,11.12',
      ',"txn_01m8pvxmh5b7mx9hyanmsqh701",,"ctm_redacted_2",,,,,"2026-11-30 18:36:50.115 Z","2026-11-30 18:38:48.130 Z","2026-11-30T18:38:48.130Z","2026-11-30 18:38:48.130",,"USD",,"INR","sale","in",,"000000",,"IN","redacted@example.invalid","location","[0.18]","api","upi","[""pro_01m7m3922n48c5fnt25x3mgsdt""]","[""ValVoice Lifetime""]","[""pri_01m7m3bdstjb7700wpwsf9wbxw""]","[""Lifetime access to ValVoice Pro features""]","[]","[]","[]","[]","[]",,,0.01083400000000,0.03000,0.01050898000000,"RoW",2346.62,25.42,0,0,2769.01,30.00,422.39,4.58,184.6,2,0.70,-0,0,0,0.000000000,0.000000000,0.000000000,2162.02,22.72',
      ',"txn_01m8pnr7gea9agw18yf20htm6r","adj_01m8ppww00chkh4a0m7ra8vwzd","ctm_redacted_3","sub_01m8pnv2dq2kv259xhrh1qs927",,,,"2026-11-30 16:49:01.495 Z","2026-11-30 16:50:35.504 Z","2026-11-30T16:50:35.504Z","2026-11-30 17:09:02.104","Sandbox technical verification","USD",,"INR","refund","out",,"000000",,"IN","redacted@example.invalid","location","[0.18]","api","upi","[""pro_01m7jk5h34kfsq3n39tezz0qec""]","[""ValVoice Pro""]","[""pri_01m7jkhxg4hx76rs0q9xgw80ac""]","[""ValVoice Pro Annual Subscription""]","[]","[]","[]","[]","[]","1","year",0.01082200000000,-0.03000,0.01049734000000,"RoW",-1174.69,-12.71,0,0,-1386.13,-15.00,-211.44,-2.29,-115.51,-1.25,-0.34,-0,0,0,115.250000000,1.210000000,0.000000000,-1174.43,-12.33',
    ].join('\n');

    const parsed = payoutsLib.parsePayoutReconciliationCsv(genuineSanitizedSandboxCsv);
    assert.equal(parsed.length, 3);

    // Row 1: Annual sale INR -> USD
    assert.equal(parsed[0].transactionId, 'txn_01m9dyy6zyxk37aqgjhba23vat');
    assert.equal(parsed[0].movementType, 'sale');
    assert.equal(parsed[0].transactionCurrency, 'INR');
    assert.equal(parsed[0].balanceCurrency, 'USD');
    assert.equal(parsed[0].payoutCurrency, null);
    assert.equal(parsed[0].remittanceReference, null);
    assert.equal(parsed[0].movementOccurredAt, '2026-12-09T17:53:52.463Z');
    assert.equal(parsed[0].exchangeRate, '0.01047212000000');
    assert.equal(parsed[0].baseExchangeRate, '0.01079600000000');
    assert.equal(parsed[0].exchangeMarginRate, '0.03000');
    assert.equal(parsed[0].subtotalTransactionCents, 117742);
    assert.equal(parsed[0].grossTransactionCents, 138935);
    assert.equal(parsed[0].grossBalanceCents, 1500);
    assert.equal(parsed[0].taxBalanceCents, 229);
    assert.equal(parsed[0].paddleFeeBalanceCents, 125);
    assert.equal(parsed[0].fxFeeBalanceCents, 34);
    assert.equal(parsed[0].fxFeePrecisionAdjBalanceCents, 0);
    assert.equal(parsed[0].movementTransactionCents, 106164);
    assert.equal(parsed[0].movementBalanceCents, 1112);

    // Row 2: Lifetime sale with unpadded '2' ($2.00) and '184.6' (184.60 INR), '-0', and 9-decimal zeros
    assert.equal(parsed[1].grossBalanceCents, 3000);
    assert.equal(parsed[1].paddleFeeBalanceCents, 200);
    assert.equal(parsed[1].fxFeePrecisionAdjBalanceCents, 0);
    assert.equal(parsed[1].retainedFeeBalanceCents, 0);
    assert.equal(parsed[1].movementBalanceCents, 2272);

    // Row 3: Refund with negative amounts, negative exchange_margin_rate (-0.03000), and retained fee (1.210000000)
    assert.equal(parsed[2].movementType, 'refund');
    assert.equal(parsed[2].paddleAdjustmentId, 'adj_01m8ppww00chkh4a0m7ra8vwzd');
    assert.equal(parsed[2].reason, 'Sandbox technical verification');
    assert.equal(parsed[2].movementOccurredAt, '2026-11-30T17:09:02.104Z');
    assert.equal(parsed[2].exchangeMarginRate, '-0.03000');
    assert.equal(parsed[2].grossTransactionCents, -138613);
    assert.equal(parsed[2].grossBalanceCents, -1500);
    assert.equal(parsed[2].retainedFeeBalanceCents, 121);
    assert.equal(parsed[2].movementBalanceCents, -1233);
  });
});
