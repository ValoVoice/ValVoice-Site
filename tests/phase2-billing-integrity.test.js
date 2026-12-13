/**
 * ValVoice Phase 2 — Paddle Webhook, Billing, Checkout, Sync & Entitlement Integrity Tests
 *
 * Comprehensive regression suite covering every Phase 2 invariant:
 *   1. Webhook signature security (raw bytes, multi-h1, secret rotation, timing-safe, replay)
 *   2. Atomic event lifecycle (claimed, duplicate 200, in-progress 503, stale reclaim, failed retry, attempt-scoped PATCH)
 *   3. Full Paddle Billing v1 subscription lifecycle (created, imported, trialing, activated, updated,
 *      resumed with authoritative verification, paused with null periods, past_due non-extension,
 *      scheduled cancel vs immediate cancel, equal timestamps & out-of-order rejection)
 *   4. Paddle Adjustments & Refunds (adjustment.created/updated, pending, rejected, partial vs full,
 *      tax-only, credit/credit_reverse, chargeback, chargeback_reverse, chargeback_warning,
 *      older invoice refund vs newer paid subscription, out-of-order adjustment & reversal checks)
 *   5. Ownership, deleted auth users, customer collisions, and price/product allowlists
 *   6. Checkout concurrency locks, customer_id usage, active sub & lifetime blocking, session reuse
 *   7. Purchase claim verification (confirmed email, completed check, price allowlist, honest response)
 *   8. Sync pagination (>50 items via https mock), adjustment sync, cooldown/429, manual_grant immunity
 *   9. Ed25519 token expiry capping to finite valid_until, issuer preservation, scoped awaited PATCH
 *  10. checkout/success.html client runtime verification against server transaction_verification states
 *  11. Additive Phase 2 migration & rollback SQL security invariants
 */

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

const ROOT = path.join(__dirname, '..');

const { publicKey: TEST_PUB, privateKey: TEST_PRIV } = crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const PRIMARY_WEBHOOK_SECRET = 'whsec_primary_phase2_integrity_secret_001';
const SECONDARY_WEBHOOK_SECRET = 'whsec_rotated_phase2_integrity_secret_002';

const PRICE_MONTHLY = 'pri_01m7jkc2ede35h66a782903snk';
const PRICE_ANNUAL = 'pri_01annual_phase2_test';
const PRICE_LIFETIME = 'pri_01lifetime_phase2_test';
const PROD_VALVOICE = 'pro_01m7jjzd882y246v62y0test11';

Object.assign(process.env, {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  PADDLE_API_KEY: 'pdl_sdbx_test_integrity_api_key',
  PADDLE_CLIENT_TOKEN: 'test_mock_integrity_client_token',
  PADDLE_WEBHOOK_SECRET_KEY: PRIMARY_WEBHOOK_SECRET,
  PADDLE_ENVIRONMENT: 'sandbox',
  PADDLE_PRICE_MONTHLY: PRICE_MONTHLY,
  PADDLE_PRICE_ANNUAL: PRICE_ANNUAL,
  PADDLE_PRICE_LIFETIME: PRICE_LIFETIME,
  ED25519_PRIVATE_KEY_PEM: TEST_PRIV,
  ED25519_PUBLIC_KEY_PEM: TEST_PUB,
  ENTITLEMENT_TOKEN_TTL_SECONDS: '604800', // 7 days
});

const { readRawBodyBuffer } = require('../lib/http');
const {
  verifyPaddleWebhook,
  parsePaddleSignatureHeader,
  evaluateAdjustment,
  resolveAdjustmentType,
  WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS,
} = require('../lib/webhook');
const {
  computeTokenExpiry,
  signEntitlementToken,
  verifyEntitlementToken,
  decodeTokenClaims,
  TOKEN_ISSUER,
} = require('../lib/token');
const paddleClient = require('../lib/paddle');
const {
  validatePaddleItems,
  summarizeTransactionAdjustments,
  shouldRevokeSubscriptionForTransaction,
} = require('../lib/entitlements');
const { buildAccountSummary } = require('../lib/account');
const webhookHandler = require('../api/webhooks/paddle');
const { createCheckout } = require('../api/checkout/create');
const { claimPurchase } = require('../api/entitlements/claim');
const { syncUserEntitlements } = require('../api/entitlements/sync');
const { issueEntitlementToken } = require('../api/entitlements/token');

// ─────────────────────────────────────────────────────────────────────────────
// Helpers & High-Fidelity Transactional Mock Database (Phase 1 + Phase 2 RPCs)
// ─────────────────────────────────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function signRawBody(rawBuf, secret = PRIMARY_WEBHOOK_SECRET, tsOverride = null) {
  const ts = tsOverride !== null ? tsOverride : Math.floor(Date.now() / 1000);
  const bodyBuf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(rawBuf, 'utf8');
  const payload = Buffer.concat([Buffer.from(`${ts}:`, 'utf8'), bodyBuf]);
  const h1 = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return { ts, h1, header: `ts=${ts};h1=${h1}` };
}

function invokeHandler(fn, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const chunk = body === null ? [] : [Buffer.isBuffer(body) ? body : (typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(JSON.stringify(body), 'utf8'))];
    const stream = Readable.from(chunk);
    stream.method = method;
    stream.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    stream.url = '/';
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
    Promise.resolve(fn(stream, res)).catch(reject);
  });
}

/**
 * Full in-memory PostgreSQL + Phase 1/2 transactional RPC simulator.
 * Enforces rollback on error, UUID syntax, FK checks, auth.users checks,
 * billing_customers conflict blocking, unique source entitlements, out-of-order
 * adjustment/purchase guards, checkout_sessions lock/reuse, and sync_rate_limits.
 */
function createIntegrityDb(seed = {}) {
  const deletedUsers = new Set(seed.deletedUsers || []);
  const state = {
    profiles: new Map(Object.entries(seed.profiles || {})),
    billing_customers: new Map(Object.entries(seed.billing_customers || {})),
    subscriptions: new Map(Object.entries(seed.subscriptions || {})),
    purchases: new Map(Object.entries(seed.purchases || {})),
    purchase_financials: new Map(Object.entries(seed.purchase_financials || {})),
    adjustments: new Map(Object.entries(seed.adjustments || {})),
    entitlements: new Map(Object.entries(seed.entitlements || {})),
    webhook_events: new Map(Object.entries(seed.webhook_events || {})),
    orphaned_billing_records: new Map(Object.entries(seed.orphaned_billing_records || {})),
    checkout_sessions: new Map(Object.entries(seed.checkout_sessions || {})),
    sync_rate_limits: new Map(Object.entries(seed.sync_rate_limits || {})),
    users: new Map(Object.entries(seed.users || {})), // keyed by access token -> user object
    authUsers: new Set(seed.authUsers || []),
    queryLog: [],
    failHook: null,
  };

  for (const u of state.users.values()) {
    if (u?.id && !deletedUsers.has(u.id)) state.authUsers.add(u.id);
  }
  for (const uid of Object.keys(seed.profiles || {})) {
    if (!deletedUsers.has(uid)) state.authUsers.add(uid);
  }

  function cloneState() {
    const snap = {};
    for (const table of [
      'profiles', 'billing_customers', 'subscriptions', 'purchases', 'purchase_financials', 'adjustments',
      'entitlements', 'webhook_events', 'orphaned_billing_records', 'checkout_sessions', 'sync_rate_limits',
    ]) {
      snap[table] = new Map([...state[table].entries()].map(([k, v]) => [k, structuredClone(v)]));
    }
    return snap;
  }

  function restoreState(snap) {
    for (const [k, map] of Object.entries(snap)) {
      state[k].clear();
      for (const [rk, rv] of map.entries()) state[k].set(rk, rv);
    }
  }

  function inTx(fn) {
    const snap = cloneState();
    try {
      return fn();
    } catch (err) {
      restoreState(snap);
      throw err;
    }
  }

  function getPk(table) {
    if (table === 'webhook_events') return 'event_id';
    if (table === 'billing_customers') return 'paddle_customer_id';
    if (table === 'sync_rate_limits') return 'user_id';
    if (table === 'purchase_financials') return 'purchase_id';
    return 'id';
  }

  function parseFilters(queryStr) {
    const filters = [];
    let order = null;
    let limit = null;
    for (const part of (queryStr || '').split('&').filter(Boolean)) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      const key = part.slice(0, idx);
      const val = decodeURIComponent(part.slice(idx + 1));
      if (key === 'select') continue;
      if (key === 'order') { order = val; continue; }
      if (key === 'limit') { limit = parseInt(val, 10); continue; }
      filters.push({ key, val });
    }
    return { filters, order, limit };
  }

  function matchesRow(row, filters) {
    for (const { key, val } of filters) {
      if (val.startsWith('eq.')) {
        const expected = val.slice(3);
        const actual = row[key];
        if (expected === 'true' || expected === 'false') {
          if (String(actual) !== expected) return false;
        } else if (String(actual ?? '') !== expected) {
          return false;
        }
      } else if (val.startsWith('in.(') && val.endsWith(')')) {
        const opts = val.slice(4, -1).split(',').map((s) => s.trim());
        if (!opts.includes(String(row[key] ?? ''))) return false;
      } else if (val === 'is.null') {
        if (row[key] !== null && row[key] !== undefined) return false;
      } else if (val === 'not.is.null') {
        if (row[key] === null || row[key] === undefined) return false;
      } else if (val.startsWith('lt.')) {
        if (!(new Date(row[key]) < new Date(val.slice(3)))) return false;
      } else if (val.startsWith('lte.')) {
        if (!(new Date(row[key]) <= new Date(val.slice(4)))) return false;
      }
    }
    return true;
  }

  function authExists(uid) {
    if (!uid || !UUID_RE.test(uid)) return false;
    if (deletedUsers.has(uid)) return false;
    return state.authUsers.has(uid);
  }

  async function query(table, method, queryStr = '', body = null, prefer = null) {
    state.queryLog.push({ type: 'query', table, method, queryStr, body: structuredClone(body) });
    if (state.failHook) {
      const err = state.failHook({ type: 'query', table, method, queryStr, body });
      if (err) throw err;
    }

    const map = state[table];
    if (!map) throw new Error(`Unknown table: ${table}`);
    const pk = getPk(table);
    const { filters, order, limit } = parseFilters(queryStr);

    if (method === 'GET') {
      let rows = [...map.values()].filter((r) => matchesRow(r, filters));
      if (order) {
        const [field, dir] = order.split(',')[0].split('.');
        const desc = dir === 'desc';
        rows.sort((a, b) => {
          const av = a[field] ?? '';
          const bv = b[field] ?? '';
          return desc ? (bv > av ? 1 : bv < av ? -1 : 0) : (av > bv ? 1 : av < bv ? -1 : 0);
        });
      }
      if (limit) rows = rows.slice(0, limit);
      return rows.map((r) => structuredClone(r));
    }

    if (method === 'POST') {
      if (table === 'billing_customers') {
        const existingCust = map.get(body.paddle_customer_id);
        if (existingCust && existingCust.user_id !== body.user_id) {
          throw Object.assign(new Error('Customer ownership conflict'), { status: 409 });
        }
        const existingUser = [...map.values()].find((r) => r.user_id === body.user_id && r.paddle_customer_id !== body.paddle_customer_id);
        if (existingUser) {
          throw Object.assign(new Error('User already mapped to a Paddle customer'), { status: 409 });
        }
      }
      const id = body[pk] || crypto.randomUUID();
      if (map.has(id) && (!prefer || !prefer.includes('resolution=merge-duplicates'))) {
        throw Object.assign(new Error(`Duplicate key on ${table}`), { status: 409 });
      }
      const nowIso = new Date().toISOString();
      const row = {
        ...(map.get(id) || {}),
        ...body,
        [pk]: id,
        created_at: map.get(id)?.created_at || body.created_at || nowIso,
        updated_at: body.updated_at || nowIso,
      };
      map.set(id, row);
      return prefer?.includes('return=representation') ? [structuredClone(row)] : null;
    }

    if (method === 'PATCH') {
      const updated = [];
      for (const [id, row] of map.entries()) {
        if (matchesRow(row, filters)) {
          const next = { ...row, ...body, updated_at: body.updated_at || new Date().toISOString() };
          map.set(id, next);
          updated.push(structuredClone(next));
        }
      }
      return prefer?.includes('return=representation') ? updated : null;
    }

    if (method === 'DELETE') {
      for (const [id, row] of [...map.entries()]) {
        if (matchesRow(row, filters)) map.delete(id);
      }
      return null;
    }

    throw new Error(`Unsupported HTTP method: ${method}`);
  }

  async function rpc(fn, params = {}) {
    state.queryLog.push({ type: 'rpc', fn, params: structuredClone(params) });
    if (state.failHook) {
      const err = state.failHook({ type: 'rpc', fn, params });
      if (err) throw err;
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (fn === 'reclaim_or_claim_webhook_event') {
      return inTx(() => {
        const existing = state.webhook_events.get(params.p_event_id);
        const staleSecs = Math.max(params.p_stale_after_seconds ?? 35, 1);
        if (!existing) {
          state.webhook_events.set(params.p_event_id, {
            event_id: params.p_event_id,
            event_type: params.p_event_type,
            payload: params.p_payload,
            status: 'processing',
            attempts: 1,
            error_message: null,
            occurred_at: params.p_occurred_at,
            received_at: nowIso,
            processed_at: null,
            updated_at: nowIso,
          });
          return [{ claim_outcome: 'claimed', event_status: 'processing', claim_attempts: 1, lock_updated_at: nowIso }];
        }
        if (existing.status === 'processed' || existing.status === 'ignored') {
          return [{ claim_outcome: 'already_processed', event_status: existing.status, claim_attempts: existing.attempts, lock_updated_at: existing.updated_at }];
        }
        if (existing.status === 'failed') {
          existing.attempts += 1;
          existing.status = 'processing';
          existing.error_message = null;
          existing.updated_at = nowIso;
          return [{ claim_outcome: 'reclaimed_failed', event_status: 'processing', claim_attempts: existing.attempts, lock_updated_at: nowIso }];
        }
        if (existing.status === 'processing') {
          if (new Date(existing.updated_at).getTime() < nowMs - staleSecs * 1000) {
            existing.attempts += 1;
            existing.status = 'processing';
            existing.error_message = null;
            existing.updated_at = nowIso;
            return [{ claim_outcome: 'reclaimed_stale', event_status: 'processing', claim_attempts: existing.attempts, lock_updated_at: nowIso }];
          }
          return [{ claim_outcome: 'in_progress', event_status: 'processing', claim_attempts: existing.attempts, lock_updated_at: existing.updated_at }];
        }
        return [{ claim_outcome: 'in_progress', event_status: existing.status, claim_attempts: existing.attempts, lock_updated_at: existing.updated_at }];
      });
    }

    if (fn === 'apply_subscription_state') {
      return inTx(() => {
        const subId = params.p_subscription_id;
        const custId = params.p_customer_id;
        const status = (params.p_status || 'active').toLowerCase();
        const sub = state.subscriptions.get(subId) || null;
        const cust = state.billing_customers.get(custId) || null;
        const ent = [...state.entitlements.values()].find((e) => e.source_type === 'subscription' && e.source_id === subId) || null;

        let deletedCandidate = null;
        let candidateUserId = null;
        if (params.p_user_id) {
          if (authExists(params.p_user_id)) candidateUserId = params.p_user_id;
          else deletedCandidate = params.p_user_id;
        }

        // Strict billing_customers ownership conflict protection
        if (cust && candidateUserId && cust.user_id !== candidateUserId) {
          state.orphaned_billing_records.set(crypto.randomUUID(), {
            entity_type: 'subscription',
            paddle_subscription_id: subId,
            paddle_customer_id: custId,
            original_user_id: candidateUserId,
            orphan_reason: 'ownership_conflict',
            resolution_status: 'open',
            metadata: { existing_owner: cust.user_id, attempted_user: candidateUserId },
          });
          return [{
            applied: false,
            outcome: 'ownership_conflict',
            subscription_id: subId,
            resolved_user_id: cust.user_id,
            subscription_status: sub?.status || null,
            entitlement_status: ent?.status || null,
            orphaned: true,
          }];
        }

        let effectiveUserId = sub?.user_id || cust?.user_id || candidateUserId || null;
        if (effectiveUserId && !authExists(effectiveUserId)) {
          deletedCandidate = deletedCandidate || effectiveUserId;
          effectiveUserId = null;
        }

        if (!cust && effectiveUserId) {
          const otherCust = [...state.billing_customers.values()].find((c) => c.user_id === effectiveUserId);
          if (!otherCust) {
            state.billing_customers.set(custId, { paddle_customer_id: custId, user_id: effectiveUserId, email: params.p_customer_email || null });
          }
        }

        // Event timestamp ordering vs reconciliation snapshot ordering
        if (sub) {
          if (params.p_event_occurred_at && sub.last_event_occurred_at) {
            const inMs = new Date(params.p_event_occurred_at).getTime();
            const stMs = new Date(sub.last_event_occurred_at).getTime();
            if (inMs < stMs) {
              return [{ applied: false, outcome: 'stale_ignored', subscription_id: subId, resolved_user_id: effectiveUserId, subscription_status: sub.status, entitlement_status: ent?.status || null, orphaned: false }];
            }
            if (inMs === stMs) {
              if (!params.p_allow_equal_timestamp) {
                return [{ applied: false, outcome: 'equal_timestamp_ignored', subscription_id: subId, resolved_user_id: effectiveUserId, subscription_status: sub.status, entitlement_status: ent?.status || null, orphaned: false }];
              }
              if (sub.status === 'canceled' && status !== 'canceled') {
                return [{ applied: false, outcome: 'stale_terminal_ignored', subscription_id: subId, resolved_user_id: effectiveUserId, subscription_status: sub.status, entitlement_status: ent?.status || null, orphaned: false }];
              }
              if (sub.status === 'active' && status === 'trialing') {
                return [{ applied: false, outcome: 'stale_downgrade_ignored', subscription_id: subId, resolved_user_id: effectiveUserId, subscription_status: sub.status, entitlement_status: ent?.status || null, orphaned: false }];
              }
            }
          } else if (!params.p_event_occurred_at && params.p_paddle_updated_at && sub.last_paddle_updated_at) {
            if (new Date(params.p_paddle_updated_at).getTime() < new Date(sub.last_paddle_updated_at).getTime()) {
              return [{ applied: false, outcome: 'stale_paddle_ignored', subscription_id: subId, resolved_user_id: effectiveUserId, subscription_status: sub.status, entitlement_status: ent?.status || null, orphaned: false }];
            }
          }
        }

        const schedAction = (params.p_scheduled_change?.action || '').toLowerCase();
        const isCanceledOrPaused = status === 'canceled' || status === 'paused';
        const periodStart = isCanceledOrPaused ? params.p_current_period_start : (params.p_current_period_start || sub?.current_period_start || null);
        const periodEnd = isCanceledOrPaused ? params.p_current_period_end : (params.p_current_period_end || sub?.current_period_end || null);

        state.subscriptions.set(subId, {
          id: subId,
          user_id: effectiveUserId,
          customer_id: custId,
          status,
          plan_tier: 'pro',
          billing_cycle: params.p_billing_cycle || sub?.billing_cycle || 'monthly',
          price_id: params.p_price_id || sub?.price_id,
          product_id: params.p_product_id || sub?.product_id,
          current_period_start: periodStart,
          current_period_end: periodEnd,
          cancel_at_period_end: status === 'canceled' ? Boolean(params.p_cancel_at_period_end) : (schedAction === 'cancel' || Boolean(params.p_cancel_at_period_end)),
          canceled_at: status === 'canceled' ? (params.p_canceled_at || params.p_event_occurred_at || nowIso) : (params.p_canceled_at ?? sub?.canceled_at ?? null),
          paused_at: status === 'paused' ? (params.p_paused_at || params.p_event_occurred_at || nowIso) : (status === 'active' ? null : (sub?.paused_at ?? null)),
          scheduled_change: params.p_scheduled_change ?? null,
          last_event_occurred_at: params.p_event_occurred_at ?? sub?.last_event_occurred_at ?? null,
          last_paddle_updated_at: params.p_paddle_updated_at ?? sub?.last_paddle_updated_at ?? null,
          management_urls: params.p_management_urls || sub?.management_urls || null,
          created_at: sub?.created_at || nowIso,
          updated_at: nowIso,
        });

        let entStatus = ent?.status || null;
        if (effectiveUserId) {
          const hasBlockedLatestPurchase = [...state.purchases.values()]
            .filter((p) => p.subscription_id === subId)
            .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
          const latestBlocked = hasBlockedLatestPurchase && ['refunded', 'disputed'].includes(hasBlockedLatestPurchase.status);

          if (status === 'active' && params.p_grant_entitlement !== false && periodEnd && new Date(periodEnd) > new Date()) {
            if (ent?.status === 'revoked' && (!params.p_allow_reactivate_revoked || latestBlocked)) {
              entStatus = 'revoked';
            } else if (ent) {
              ent.status = 'active';
              ent.valid_until = periodEnd;
              ent.last_verified_at = nowIso;
              ent.updated_at = nowIso;
              entStatus = 'active';
            } else {
              const id = crypto.randomUUID();
              state.entitlements.set(id, {
                id,
                user_id: effectiveUserId,
                tier: 'pro',
                source_type: 'subscription',
                source_id: subId,
                status: 'active',
                is_lifetime: false,
                valid_from: periodStart || nowIso,
                valid_until: periodEnd,
                last_verified_at: nowIso,
                created_at: nowIso,
                updated_at: nowIso,
              });
              entStatus = 'active';
            }
          } else if (status === 'paused' || status === 'canceled') {
            if (ent && ent.status === 'active') {
              ent.status = ent.valid_until && new Date(ent.valid_until) <= new Date() ? 'expired' : 'revoked';
              ent.last_verified_at = nowIso;
              ent.updated_at = nowIso;
              entStatus = ent.status;
            }
          } else if (status === 'past_due') {
            // NEVER extend ent.valid_until into unpaid renewal period!
            if (ent && ent.status === 'active' && ent.valid_until && new Date(ent.valid_until) <= new Date()) {
              ent.status = 'expired';
              ent.last_verified_at = nowIso;
              ent.updated_at = nowIso;
              entStatus = 'expired';
            }
          }
        } else if (deletedCandidate) {
          state.orphaned_billing_records.set(crypto.randomUUID(), {
            entity_type: 'subscription',
            paddle_subscription_id: subId,
            paddle_customer_id: custId,
            original_user_id: deletedCandidate,
            orphan_reason: 'auth_user_deleted',
            resolution_status: 'open',
            metadata: { status },
          });
        }

        return [{
          applied: true,
          outcome: 'applied',
          subscription_id: subId,
          resolved_user_id: effectiveUserId,
          subscription_status: status,
          entitlement_status: entStatus,
          orphaned: effectiveUserId === null,
        }];
      });
    }

    if (fn === 'apply_purchase_and_adjustment') {
      return inTx(() => {
        const txnId = params.p_transaction_id;
        let purchase = state.purchases.get(txnId) || null;
        const subId = params.p_subscription_id || purchase?.subscription_id || null;
        const sub = subId ? state.subscriptions.get(subId) : null;
        const custId = params.p_customer_id || purchase?.customer_id || sub?.customer_id || null;
        const cust = custId ? state.billing_customers.get(custId) : null;

        let deletedCandidate = null;
        let candidateUser = null;
        if (params.p_user_id) {
          if (authExists(params.p_user_id)) candidateUser = params.p_user_id;
          else deletedCandidate = params.p_user_id;
        }

        let effectiveUserId = purchase?.user_id || sub?.user_id || cust?.user_id || candidateUser || null;
        if (effectiveUserId && !authExists(effectiveUserId)) {
          deletedCandidate = deletedCandidate || effectiveUserId;
          effectiveUserId = null;
        }

        const normStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
        const normCurr = (v) => {
          const s = normStr(v);
          return s ? s.toUpperCase().slice(0, 3) : null;
        };

        if (purchase && normStr(purchase.customer_id) && normStr(params.p_customer_id) && normStr(params.p_customer_id) !== normStr(purchase.customer_id)) {
          state.orphaned_billing_records.set(crypto.randomUUID(), {
            entity_type: 'purchase',
            paddle_subscription_id: subId,
            paddle_customer_id: purchase.customer_id,
            paddle_transaction_id: txnId,
            original_user_id: purchase.user_id || null,
            orphan_reason: 'ownership_conflict',
            resolution_status: 'open',
            metadata: { existing_customer_id: purchase.customer_id, conflicting_customer_id: normStr(params.p_customer_id), source: 'purchases_customer_id' },
          });
          return [{ applied: false, outcome: 'ownership_conflict', transaction_id: txnId, adjustment_id: params.p_adjustment_id || null, resolved_user_id: purchase.user_id || null, purchase_status: purchase.status || null, adjustment_status: null, entitlement_status: null }];
        }

        if (cust && effectiveUserId && cust.user_id !== effectiveUserId) {
          state.orphaned_billing_records.set(crypto.randomUUID(), {
            entity_type: 'purchase',
            paddle_transaction_id: txnId,
            paddle_customer_id: custId,
            original_user_id: effectiveUserId,
            orphan_reason: 'ownership_conflict',
            resolution_status: 'open',
            metadata: { existing_owner: cust.user_id },
          });
          return [{ applied: false, outcome: 'ownership_conflict', transaction_id: txnId, adjustment_id: params.p_adjustment_id || null, resolved_user_id: cust.user_id, purchase_status: purchase?.status || null, adjustment_status: null, entitlement_status: null }];
        }

        // Pre-existing out-of-order adjustments on this transaction
        const preAdjs = [...state.adjustments.values()].filter((a) => a.transaction_id === txnId);
        const preSummary = summarizeTransactionAdjustments(preAdjs, {
          transaction: purchase || { amount_cents: params.p_amount_cents, currency: params.p_currency },
        });
        const hasPreRevoking = preSummary.effectivePurchaseStatus !== 'completed';

        const inCurrency = normCurr(params.p_currency);
        const inPayoutCurrency = normCurr(params.p_payout_currency);
        const inProdId = normStr(params.p_product_id);
        const inPriceId = normStr(params.p_price_id);
        const inInvNum = normStr(params.p_invoice_number);
        const inInvId = normStr(params.p_invoice_id);
        const inReceiptUrl = normStr(params.p_receipt_url);
        const inEmail = normStr(params.p_customer_email)?.toLowerCase() || null;
        let purchaseStale = false;

        if (purchase) {
          const incomingMs = params.p_event_occurred_at ? new Date(params.p_event_occurred_at).getTime() : null;
          const storedMs = purchase.last_event_occurred_at ? new Date(purchase.last_event_occurred_at).getTime() : null;
          purchaseStale = incomingMs !== null && storedMs !== null && incomingMs < storedMs;
          if (!purchaseStale) {
            let nextStatus = params.p_purchase_status || purchase.status;
            if (!params.p_adjustment_id && ['refunded', 'disputed'].includes(purchase.status) && ['completed', 'paid', 'payment_failed'].includes(nextStatus)) {
              nextStatus = purchase.status;
            } else if (!params.p_adjustment_id && purchase.status === 'completed' && ['paid', 'payment_failed'].includes(nextStatus)) {
              nextStatus = purchase.status;
            }
            const nextEventTs = !params.p_event_occurred_at
              ? purchase.last_event_occurred_at
              : (!purchase.last_event_occurred_at || incomingMs >= storedMs ? params.p_event_occurred_at : purchase.last_event_occurred_at);
            const inUpdMs = params.p_paddle_updated_at ? new Date(params.p_paddle_updated_at).getTime() : null;
            const prevUpdMs = purchase.last_paddle_updated_at ? new Date(purchase.last_paddle_updated_at).getTime() : null;
            const nextPaddleUpd = !params.p_paddle_updated_at
              ? purchase.last_paddle_updated_at
              : (!purchase.last_paddle_updated_at || inUpdMs >= prevUpdMs ? params.p_paddle_updated_at : purchase.last_paddle_updated_at);

            purchase.user_id = purchase.user_id || effectiveUserId;
            purchase.customer_id = normStr(purchase.customer_id) || custId;
            purchase.customer_email = inEmail || purchase.customer_email;
            purchase.subscription_id = purchase.subscription_id || (!params.p_adjustment_id && sub ? subId : null);
            if (!params.p_adjustment_id && params.p_amount_cents !== null && params.p_amount_cents !== undefined &&
                (params.p_amount_cents > 0 || (purchase.amount_cents ?? 0) <= 0)) {
              purchase.amount_cents = params.p_amount_cents;
            }
            if (!params.p_adjustment_id && inCurrency) {
              purchase.currency = inCurrency;
            }
            purchase.status = nextStatus;
            if (!params.p_adjustment_id && inProdId) purchase.product_id = inProdId;
            if (!params.p_adjustment_id && inPriceId) purchase.price_id = inPriceId;
            purchase.is_lifetime = Boolean(purchase.is_lifetime || (!params.p_adjustment_id && params.p_is_lifetime));
            purchase.invoice_number = inInvNum || purchase.invoice_number || null;
            purchase.invoice_id = inInvId || purchase.invoice_id || null;
            purchase.receipt_url = inReceiptUrl || purchase.receipt_url || null;
            purchase.billed_at = purchase.billed_at || params.p_billed_at || null;
            purchase.last_event_occurred_at = nextEventTs || null;
            purchase.last_paddle_updated_at = nextPaddleUpd || null;
            purchase.updated_at = nowIso;
          }
        } else if (inPriceId && inProdId && custId) {
          if (subId && !sub) {
            throw Object.assign(new Error(`Parent subscription ${subId} must exist before inserting purchase ${txnId}`), { status: 409 });
          }
          let initStatus = params.p_purchase_status || 'completed';
          if (hasPreRevoking && initStatus === 'completed') {
            const hasChargeback = preAdjs.some((a) => a.action === 'chargeback' && a.status === 'approved');
            initStatus = hasChargeback ? 'disputed' : 'refunded';
          }
          purchase = {
            id: txnId,
            user_id: effectiveUserId,
            customer_id: custId,
            customer_email: inEmail,
            subscription_id: subId,
            amount_cents: params.p_amount_cents ?? 0,
            currency: inCurrency || 'USD',
            status: initStatus,
            product_id: inProdId,
            price_id: inPriceId,
            is_lifetime: Boolean(params.p_is_lifetime),
            invoice_number: inInvNum,
            invoice_id: inInvId,
            receipt_url: inReceiptUrl,
            billed_at: params.p_billed_at || null,
            last_event_occurred_at: params.p_event_occurred_at || null,
            last_paddle_updated_at: params.p_paddle_updated_at || null,
            created_at: nowIso,
            updated_at: nowIso,
          };
          state.purchases.set(txnId, purchase);
        }

        const hasFinancialPayload = Boolean(
          inCurrency || inPayoutCurrency ||
          params.p_amount_cents != null || params.p_subtotal_cents != null ||
          params.p_discount_cents != null || params.p_tax_cents != null ||
          params.p_fee_cents != null || params.p_earnings_cents != null ||
          params.p_payout_subtotal_cents != null || params.p_payout_discount_cents != null ||
          params.p_payout_tax_cents != null || params.p_payout_total_cents != null ||
          params.p_payout_fee_cents != null || params.p_payout_earnings_cents != null ||
          params.p_payout_exchange_rate != null || params.p_payout_fee_rate != null
        );
        if (purchase && !params.p_adjustment_id && !purchaseStale && hasFinancialPayload) {
          const prevFin = state.purchase_financials.get(txnId) || {};
          const nextGross = params.p_amount_cents != null && (params.p_amount_cents > 0 || (prevFin.gross_amount_cents ?? 0) <= 0)
            ? params.p_amount_cents
            : (prevFin.gross_amount_cents ?? null);
          state.purchase_financials.set(txnId, {
            purchase_id: txnId,
            transaction_currency: inCurrency ?? prevFin.transaction_currency ?? null,
            gross_amount_cents: nextGross,
            subtotal_cents: params.p_subtotal_cents ?? prevFin.subtotal_cents ?? null,
            discount_cents: params.p_discount_cents ?? prevFin.discount_cents ?? null,
            tax_cents: params.p_tax_cents ?? prevFin.tax_cents ?? null,
            fee_cents: params.p_fee_cents ?? prevFin.fee_cents ?? null,
            earnings_cents: params.p_earnings_cents ?? prevFin.earnings_cents ?? null,
            payout_currency: inPayoutCurrency ?? prevFin.payout_currency ?? null,
            payout_subtotal_cents: params.p_payout_subtotal_cents ?? prevFin.payout_subtotal_cents ?? null,
            payout_discount_cents: params.p_payout_discount_cents ?? prevFin.payout_discount_cents ?? null,
            payout_tax_cents: params.p_payout_tax_cents ?? prevFin.payout_tax_cents ?? null,
            payout_total_cents: params.p_payout_total_cents ?? prevFin.payout_total_cents ?? null,
            payout_fee_cents: params.p_payout_fee_cents ?? prevFin.payout_fee_cents ?? null,
            payout_earnings_cents: params.p_payout_earnings_cents ?? prevFin.payout_earnings_cents ?? null,
            payout_exchange_rate: params.p_payout_exchange_rate ?? prevFin.payout_exchange_rate ?? null,
            payout_fee_rate: params.p_payout_fee_rate ?? prevFin.payout_fee_rate ?? null,
            created_at: prevFin.created_at || nowIso,
            updated_at: nowIso,
          });
        }

        if (params.p_adjustment_id) {
          const prevAdj = state.adjustments.get(params.p_adjustment_id);
          const inUpdMs = params.p_adjustment_updated_at ? new Date(params.p_adjustment_updated_at).getTime() : 0;
          const prevUpdMs = prevAdj?.paddle_updated_at ? new Date(prevAdj.paddle_updated_at).getTime() : 0;
          if (!prevAdj || !prevUpdMs || inUpdMs >= prevUpdMs) {
            state.adjustments.set(params.p_adjustment_id, {
              id: params.p_adjustment_id,
              transaction_id: txnId,
              purchase_id: purchase ? txnId : null,
              subscription_id: subId,
              customer_id: custId,
              user_id: effectiveUserId,
              action: params.p_adjustment_action,
              status: params.p_adjustment_status,
              adjustment_type: params.p_adjustment_type || 'unknown',
              reason: params.p_adjustment_reason || null,
              amount_cents: params.p_adjustment_amount_cents ?? null,
              currency: params.p_adjustment_currency || null,
              occurred_at: params.p_event_occurred_at || nowIso,
              paddle_created_at: params.p_adjustment_created_at || null,
              paddle_updated_at: params.p_adjustment_updated_at || null,
              raw_items: params.p_adjustment_items || [],
              totals: params.p_adjustment_totals || null,
              raw_totals: params.p_adjustment_totals || null,
            });
          } else {
            return [{ applied: false, outcome: 'stale_adjustment_ignored', transaction_id: txnId, adjustment_id: params.p_adjustment_id, resolved_user_id: effectiveUserId, purchase_status: purchase?.status || null, adjustment_status: prevAdj.status, entitlement_status: null }];
          }
        }

        let entStatus = null;
        if (effectiveUserId) {
          if (params.p_entitlement_effect === 'grant_lifetime' && (!purchase || purchase.status === 'completed')) {
            const existingLife = [...state.entitlements.values()].find((e) => e.source_type === 'lifetime' && e.source_id === txnId);
            if (!existingLife) {
              const id = crypto.randomUUID();
              state.entitlements.set(id, {
                id,
                user_id: effectiveUserId,
                tier: 'pro',
                source_type: 'lifetime',
                source_id: txnId,
                status: 'active',
                is_lifetime: true,
                valid_from: nowIso,
                valid_until: null,
                last_verified_at: nowIso,
                created_at: nowIso,
                updated_at: nowIso,
              });
              entStatus = 'active';
            } else {
              entStatus = existingLife.status;
            }
          } else if (params.p_entitlement_effect === 'revoke') {
            for (const ent of state.entitlements.values()) {
              if ((ent.source_type === 'lifetime' && ent.source_id === txnId) ||
                  (params.p_revoke_subscription_entitlement && ent.source_type === 'subscription' && ent.source_id === subId)) {
                if (ent.status === 'active') ent.status = 'revoked';
                entStatus = ent.status;
              }
            }
          } else if (params.p_entitlement_effect === 'restore_from_reversal') {
            for (const ent of state.entitlements.values()) {
              if (ent.source_type === 'lifetime' && ent.source_id === txnId && ent.status === 'revoked' && (!purchase || purchase.status === 'completed')) {
                ent.status = 'active';
                entStatus = 'active';
              }
              if (ent.source_type === 'subscription' && ent.source_id === subId && ent.status === 'revoked' && sub?.status === 'active' && sub.current_period_end && new Date(sub.current_period_end) > new Date()) {
                const otherBad = [...state.purchases.values()].some((p) => p.subscription_id === subId && p.id !== txnId && ['refunded', 'disputed'].includes(p.status));
                if (!otherBad) {
                  ent.status = 'active';
                  ent.valid_until = sub.current_period_end;
                  entStatus = 'active';
                }
              }
            }
          }
        } else if (deletedCandidate) {
          state.orphaned_billing_records.set(crypto.randomUUID(), {
            entity_type: 'purchase',
            paddle_subscription_id: subId,
            paddle_customer_id: custId,
            paddle_transaction_id: txnId,
            original_user_id: deletedCandidate,
            orphan_reason: 'auth_user_deleted',
            resolution_status: 'open',
            metadata: { adjustment_id: params.p_adjustment_id || null },
          });
        }

        return [{
          applied: true,
          outcome: 'applied',
          transaction_id: txnId,
          adjustment_id: params.p_adjustment_id || null,
          resolved_user_id: effectiveUserId,
          purchase_status: purchase?.status || null,
          adjustment_status: params.p_adjustment_status || null,
          entitlement_status: entStatus,
        }];
      });
    }

    if (fn === 'claim_checkout_session') {
      return inTx(() => {
        const uid = params.p_user_id;
        if (!authExists(uid)) throw new Error(`User ${uid} not found`);

        const hasLifetime = [...state.entitlements.values()].some((e) => e.user_id === uid && e.status === 'active' && e.is_lifetime)
          || [...state.purchases.values()].some((p) => p.user_id === uid && p.is_lifetime && p.status === 'completed');
        if (hasLifetime) {
          return [{ claim_outcome: 'blocked', reason: 'already_lifetime', session_id: null, paddle_customer_id: null, paddle_transaction_id: null, checkout_url: null }];
        }

        const hasActiveSub = [...state.subscriptions.values()].some((s) => s.user_id === uid && ['active', 'trialing', 'past_due'].includes(s.status))
          || [...state.entitlements.values()].some((e) => e.user_id === uid && e.status === 'active' && e.source_type === 'subscription' && e.valid_until && new Date(e.valid_until) > new Date());
        if (hasActiveSub) {
          return [{ claim_outcome: 'blocked', reason: 'active_subscription_exists', session_id: null, paddle_customer_id: null, paddle_transaction_id: null, checkout_url: null }];
        }

        const staleMs = (params.p_stale_after_seconds ?? 30) * 1000;
        for (const cs of state.checkout_sessions.values()) {
          if (cs.user_id === uid && cs.status === 'creating' && new Date(cs.updated_at).getTime() < nowMs - staleMs) {
            cs.status = 'failed';
          }
        }

        const creating = [...state.checkout_sessions.values()].find((cs) => cs.user_id === uid && cs.status === 'creating');
        if (creating) {
          return [{ claim_outcome: 'in_progress', reason: 'checkout_in_progress', session_id: creating.id, paddle_customer_id: creating.paddle_customer_id, paddle_transaction_id: null, checkout_url: null }];
        }

        const ready = [...state.checkout_sessions.values()]
          .filter((cs) => cs.user_id === uid && cs.tier === params.p_tier && cs.status === 'ready' && cs.paddle_transaction_id && cs.checkout_url && (!cs.expires_at || new Date(cs.expires_at).getTime() > nowMs))
          .sort((a, b) => new Date(b.updated_at) - new Date(a.updated_at))[0];
        if (ready) {
          return [{ claim_outcome: 'reuse_ready', reason: 'existing_ready_checkout', session_id: ready.id, paddle_customer_id: ready.paddle_customer_id, paddle_transaction_id: ready.paddle_transaction_id, checkout_url: ready.checkout_url }];
        }

        for (const cs of state.checkout_sessions.values()) {
          if (cs.user_id === uid && cs.status === 'ready') cs.status = 'superseded';
        }

        const cust = [...state.billing_customers.values()].find((c) => c.user_id === uid);
        const sid = crypto.randomUUID();
        state.checkout_sessions.set(sid, {
          id: sid,
          user_id: uid,
          tier: params.p_tier,
          status: 'creating',
          paddle_customer_id: cust?.paddle_customer_id || null,
          paddle_transaction_id: null,
          checkout_url: null,
          expires_at: null,
          created_at: nowIso,
          updated_at: nowIso,
        });
        return [{ claim_outcome: 'claimed', reason: 'lock_acquired', session_id: sid, paddle_customer_id: cust?.paddle_customer_id || null, paddle_transaction_id: null, checkout_url: null }];
      });
    }

    if (fn === 'complete_checkout_session') {
      const cs = state.checkout_sessions.get(params.p_session_id);
      if (cs) {
        cs.status = params.p_status;
        if (params.p_paddle_customer_id) cs.paddle_customer_id = params.p_paddle_customer_id;
        if (params.p_paddle_transaction_id) cs.paddle_transaction_id = params.p_paddle_transaction_id;
        if (params.p_checkout_url) cs.checkout_url = params.p_checkout_url;
        if (params.p_status === 'ready') cs.expires_at = new Date(nowMs + 900_000).toISOString();
        cs.updated_at = nowIso;
      }
      return null;
    }

    if (fn === 'check_sync_cooldown') {
      const uid = params.p_user_id;
      const cooldownSec = params.p_cooldown_seconds ?? 15;
      const burstWinSec = params.p_burst_window_seconds ?? 60;
      const maxBurst = params.p_max_burst ?? 10;
      const cur = state.sync_rate_limits.get(uid) || {
        user_id: uid,
        last_sync_at: null,
        burst_window_start: nowIso,
        burst_count: 0,
      };
      if (new Date(cur.burst_window_start).getTime() + burstWinSec * 1000 <= nowMs) {
        cur.burst_window_start = nowIso;
        cur.burst_count = 1;
      } else {
        cur.burst_count += 1;
      }
      if (cur.burst_count > maxBurst) {
        state.sync_rate_limits.set(uid, cur);
        const retryAfter = Math.max(1, Math.ceil((new Date(cur.burst_window_start).getTime() + burstWinSec * 1000 - nowMs) / 1000));
        return [{ allowed: false, run_full_paddle_sync: false, retry_after_seconds: retryAfter, reason: 'rate_limited' }];
      }
      const cooldownDone = !cur.last_sync_at || (new Date(cur.last_sync_at).getTime() + cooldownSec * 1000 <= nowMs);
      if (cooldownDone) {
        cur.last_sync_at = nowIso;
        state.sync_rate_limits.set(uid, cur);
        return [{ allowed: true, run_full_paddle_sync: true, retry_after_seconds: 0, reason: 'ok' }];
      }
      state.sync_rate_limits.set(uid, cur);
      return [{ allowed: true, run_full_paddle_sync: Boolean(params.p_has_txn_hint), retry_after_seconds: 0, reason: params.p_has_txn_hint ? 'txn_verification_allowed' : 'cooldown_db_only' }];
    }

    if (fn === 'ensure_profile') {
      const uid = params.p_user_id;
      if (state.profiles.has(uid)) return state.profiles.get(uid);
      const prof = { id: uid, display_id: 'VV-TEST9999', email: 'test@example.com', is_confirmed: true };
      state.profiles.set(uid, prof);
      return prof;
    }

    if (fn === 'get_effective_entitlement') {
      const uid = params.p_user_id;
      const now = new Date();
      const ents = [...state.entitlements.values()].filter((e) => e.user_id === uid && e.status === 'active');
      const life = ents.find((e) => e.is_lifetime);
      if (life) return [structuredClone(life)];
      const manual = ents
        .filter((e) => e.source_type === 'manual_grant' && (!e.valid_until || new Date(e.valid_until) > now))
        .sort((a, b) => new Date(b.valid_until || '9999-12-31') - new Date(a.valid_until || '9999-12-31'))[0];
      if (manual) return [structuredClone(manual)];
      const sub = ents
        .filter((e) => !e.is_lifetime && e.valid_until && new Date(e.valid_until) > now)
        .sort((a, b) => new Date(b.valid_until || 0) - new Date(a.valid_until || 0))[0];
      if (sub) return [structuredClone(sub)];
      return [{ tier: 'free', is_lifetime: false, valid_until: null, status: 'active', source_type: 'default', source_id: null }];
    }

    throw new Error(`Unexpected RPC: ${fn}`);
  }

  async function verifyUserToken(token) {
    const user = state.users.get(token);
    if (!user) throw Object.assign(new Error('Unauthorized'), { status: 401 });
    return user;
  }

  return { state, deletedUsers, query, rpc, verifyUserToken };
}

const futureIso = (days = 30) => new Date(Date.now() + days * 86400_000).toISOString();
const pastIso = (days = 5) => new Date(Date.now() - days * 86400_000).toISOString();

function subPayload(id, userId, overrides = {}) {
  return {
    id,
    customer_id: 'ctm_user1',
    status: 'active',
    custom_data: userId === undefined ? null : (userId === null ? null : { supabase_user_id: userId }),
    current_billing_period: {
      starts_at: pastIso(1),
      ends_at: futureIso(29),
    },
    items: [{ price: { id: PRICE_MONTHLY, product_id: PROD_VALVOICE, billing_cycle: { interval: 'month' } } }],
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function txnPayload(id, userId, overrides = {}) {
  return {
    id,
    customer_id: 'ctm_user1',
    subscription_id: 'sub_1',
    status: 'completed',
    custom_data: userId === undefined ? null : (userId === null ? null : { supabase_user_id: userId }),
    details: { totals: { total: '399', currency_code: 'USD' } },
    items: [{ price: { id: PRICE_MONTHLY, product_id: PROD_VALVOICE, billing_cycle: { interval: 'month' } } }],
    updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function mockPaddleApi(handlers = {}) {
  return {
    resolvePriceId: paddleClient.resolvePriceId,
    createCustomer: handlers.createCustomer || (async ({ email }) => ({ id: 'ctm_created_1', email })),
    createCheckoutTransaction: handlers.createCheckoutTransaction || (async ({ tier, customerId }) => ({
      checkoutUrl: `https://sandbox-buy.paddle.com/checkout/${tier}`,
      transactionId: `txn_chk_${tier}`,
      customerId: customerId || null,
    })),
    getSubscription: handlers.getSubscription || (async (subId) => subPayload(subId, null)),
    getTransaction: handlers.getTransaction || (async (txnId) => txnPayload(txnId, null)),
    getCustomer: handlers.getCustomer || (async (custId) => ({ id: custId, email: 'user1@valvoice.app' })),
    getPrice: handlers.getPrice || (async (priceId) => ({ id: priceId, product_id: PROD_VALVOICE })),
    listCustomersByEmail: handlers.listCustomersByEmail || (async () => []),
    listSubscriptionsByCustomer: handlers.listSubscriptionsByCustomer || (async () => []),
    listTransactionsByCustomer: handlers.listTransactionsByCustomer || (async () => []),
    listAdjustments: handlers.listAdjustments || (async () => []),
    listRecentSubscriptions: handlers.listRecentSubscriptions || (async () => []),
    listRecentCompletedTransactions: handlers.listRecentCompletedTransactions || (async () => []),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Webhook Signature Security & Raw Bytes
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 2 Integrity 1 — Webhook Signature Security & Raw Request Bytes', () => {
  test('Preserves raw UTF-8 Buffer bytes through readRawBodyBuffer and rejects re-serialized body', async () => {
    const rawJsonWithSpaces = '{\n  "event_id": "evt_utf8",\n  "event_type": "subscription.activated",\n  "occurred_at": "' + new Date().toISOString() + '",\n  "data": { "note": "café €2.77" }\n}';
    const rawBuf = Buffer.from(rawJsonWithSpaces, 'utf8');
    const stream = Readable.from([rawBuf.subarray(0, 20), rawBuf.subarray(20)]);

    const captured = await readRawBodyBuffer(stream, 1024 * 1024);
    assert.ok(Buffer.isBuffer(captured));
    assert.ok(captured.equals(rawBuf));

    const { header } = signRawBody(captured, PRIMARY_WEBHOOK_SECRET);
    const verified = verifyPaddleWebhook(captured, header);
    assert.equal(verified.valid, true);
    assert.equal(verified.eventId, 'evt_utf8');

    // Re-serializing JSON loses formatting bytes and MUST fail HMAC check
    const compactStr = JSON.stringify(JSON.parse(rawJsonWithSpaces));
    assert.throws(() => verifyPaddleWebhook(compactStr, header), { status: 403 });
  });

  test('Verifies multi-h1 signatures and secret rotation (previous + primary secrets)', () => {
    const bodyBuf = Buffer.from(JSON.stringify({
      event_id: 'evt_rot_1',
      event_type: 'subscription.created',
      occurred_at: new Date().toISOString(),
      data: { id: 'sub_rot' },
    }), 'utf8');

    const nowTs = Math.floor(Date.now() / 1000);
    const fakeHex = crypto.randomBytes(32).toString('hex');
    const prevHex = crypto.createHmac('sha256', SECONDARY_WEBHOOK_SECRET)
      .update(Buffer.concat([Buffer.from(`${nowTs}:`, 'utf8'), bodyBuf]))
      .digest('hex');

    // Multiple h1 values: [stale/fake h1, valid h1 signed by rotated secret]
    const multiHeader = `ts=${nowTs};h1=${fakeHex};h1=${prevHex}`;
    const prevEnv = process.env.PADDLE_WEBHOOK_SECRET_KEY_PREVIOUS;
    process.env.PADDLE_WEBHOOK_SECRET_KEY_PREVIOUS = SECONDARY_WEBHOOK_SECRET;
    try {
      const res = verifyPaddleWebhook(bodyBuf, multiHeader, { nowSeconds: nowTs });
      assert.equal(res.valid, true);
      assert.equal(res.eventId, 'evt_rot_1');
    } finally {
      if (prevEnv === undefined) delete process.env.PADDLE_WEBHOOK_SECRET_KEY_PREVIOUS;
      else process.env.PADDLE_WEBHOOK_SECRET_KEY_PREVIOUS = prevEnv;
    }

    // Wrong rotation secret still fails with 403
    assert.throws(
      () => verifyPaddleWebhook(bodyBuf, multiHeader, { nowSeconds: nowTs, secrets: [PRIMARY_WEBHOOK_SECRET] }),
      { status: 403 }
    );
  });

  test('Rejects malformed headers, conflicting ts, non-hex h1, replay ts, and modified body cleanly', () => {
    const bodyBuf = Buffer.from(JSON.stringify({
      event_id: 'evt_sec_1',
      event_type: 'transaction.completed',
      occurred_at: new Date().toISOString(),
      data: { id: 'txn_1' },
    }), 'utf8');
    const nowTs = Math.floor(Date.now() / 1000);
    const sig = signRawBody(bodyBuf, PRIMARY_WEBHOOK_SECRET, nowTs);

    assert.throws(() => parsePaddleSignatureHeader(undefined), { status: 401 });
    assert.throws(() => parsePaddleSignatureHeader(['ts=1;h1=aa', 'ts=2;h1=bb']), { status: 401 });
    assert.throws(() => parsePaddleSignatureHeader(`ts=${nowTs};ts=${nowTs + 1};h1=${sig.h1}`), { status: 401 });
    assert.throws(() => parsePaddleSignatureHeader(`ts=${nowTs};h1=`), { status: 401 });

    // Non-numeric ts with trailing chars
    assert.throws(() => verifyPaddleWebhook(bodyBuf, `ts=${nowTs}abc;h1=${sig.h1}`, { nowSeconds: nowTs }), { status: 400 });
    // Non-hex h1
    assert.throws(() => verifyPaddleWebhook(bodyBuf, `ts=${nowTs};h1=zzzz`, { nowSeconds: nowTs }), { status: 400 });
    // Replay beyond tolerance
    const staleTs = nowTs - (WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS + 10);
    const staleSig = signRawBody(bodyBuf, PRIMARY_WEBHOOK_SECRET, staleTs);
    assert.throws(() => verifyPaddleWebhook(bodyBuf, staleSig.header, { nowSeconds: nowTs }), { status: 400 });
    // Altered body
    const alteredBuf = Buffer.from(bodyBuf.toString('utf8').replace('txn_1', 'txn_2'), 'utf8');
    assert.throws(() => verifyPaddleWebhook(alteredBuf, sig.header, { nowSeconds: nowTs }), { status: 403 });
  });

  test('HTTP webhook handler enforces POST and rejects forged signatures before DB interaction', async () => {
    const getRes = await invokeHandler(webhookHandler, { method: 'GET' });
    assert.equal(getRes.status, 405);

    const forged = await invokeHandler(webhookHandler, {
      method: 'POST',
      headers: { 'paddle-signature': `ts=${Math.floor(Date.now() / 1000)};h1=${'0'.repeat(64)}` },
      body: JSON.stringify({ event_id: 'evt_forged', event_type: 'transaction.completed', occurred_at: new Date().toISOString(), data: { id: 'txn_x' } }),
    });
    assert.equal(forged.status, 403);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Atomic Webhook Claiming, 503 In-Progress, Stale Lock & Retry Recovery
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 2 Integrity 2 — Webhook Locking, Retries, Stale Recovery & Attempt Fencing', () => {
  const UID = '11111111-1111-4111-8111-111111111111';

  test('Duplicate event returns skipped_duplicate without re-executing subscription mutation', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    const event = {
      event_id: 'evt_dup_check',
      event_type: 'subscription.activated',
      occurred_at: new Date().toISOString(),
      data: subPayload('sub_dup_1', UID),
    };

    const r1 = await webhookHandler.processEvent(event, event.event_id, event.occurred_at, { db, paddle: mockPaddleApi() });
    assert.equal(r1.status, 'processed');

    const logCountAfterFirst = db.state.queryLog.length;
    const r2 = await webhookHandler.processEvent(event, event.event_id, event.occurred_at, { db, paddle: mockPaddleApi() });
    assert.equal(r2.status, 'skipped_duplicate');
    // Only reclaim_or_claim_webhook_event RPC called on second delivery; no apply_subscription_state
    const newRpcCalls = db.state.queryLog.slice(logCountAfterFirst).filter((q) => q.type === 'rpc');
    assert.equal(newRpcCalls.length, 1);
    assert.equal(newRpcCalls[0].fn, 'reclaim_or_claim_webhook_event');
  });

  test('Active processing lock throws 503 EVENT_IN_PROGRESS; stale lock >35s reclaims cleanly', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    db.state.webhook_events.set('evt_lock_active', {
      event_id: 'evt_lock_active',
      event_type: 'subscription.activated',
      status: 'processing',
      attempts: 1,
      occurred_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    await assert.rejects(
      () => webhookHandler.processEvent(
        { event_id: 'evt_lock_active', event_type: 'subscription.activated', occurred_at: new Date().toISOString(), data: subPayload('sub_l1', UID) },
        'evt_lock_active',
        new Date().toISOString(),
        { db, paddle: mockPaddleApi(), staleProcessingSeconds: 35 }
      ),
      (err) => err.status === 503 && err.code === 'EVENT_IN_PROGRESS'
    );

    // Now age the lock beyond STALE_PROCESSING_SECONDS (45s ago)
    db.state.webhook_events.get('evt_lock_active').updated_at = new Date(Date.now() - 45_000).toISOString();
    const res = await webhookHandler.processEvent(
      { event_id: 'evt_lock_active', event_type: 'subscription.activated', occurred_at: new Date().toISOString(), data: subPayload('sub_l1', UID) },
      'evt_lock_active',
      new Date().toISOString(),
      { db, paddle: mockPaddleApi(), staleProcessingSeconds: 35 }
    );
    assert.equal(res.status, 'processed');
    assert.equal(db.state.webhook_events.get('evt_lock_active').attempts, 2);
    assert.equal(db.state.webhook_events.get('evt_lock_active').status, 'processed');
  });

  test('Transient failure preserves recoverability (marks failed, no false 200) and retry recovers cleanly', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    db.state.failHook = ({ type, fn }) => {
      if (type === 'rpc' && fn === 'apply_subscription_state') {
        return Object.assign(new Error('DB transient error (secret_should_not_leak)'), { status: 500 });
      }
      return null;
    };

    const event = {
      event_id: 'evt_retry_recover',
      event_type: 'subscription.activated',
      occurred_at: new Date().toISOString(),
      data: subPayload('sub_retry_1', UID),
    };

    await assert.rejects(
      () => webhookHandler.processEvent(event, event.event_id, event.occurred_at, { db, paddle: mockPaddleApi() }),
      { status: 500 }
    );

    assert.equal(db.state.webhook_events.get('evt_retry_recover').status, 'failed');
    assert.equal(db.state.entitlements.size, 0);

    // Clear DB outage and retry delivery
    db.state.failHook = null;
    const retryRes = await webhookHandler.processEvent(event, event.event_id, event.occurred_at, { db, paddle: mockPaddleApi() });
    assert.equal(retryRes.status, 'processed');
    assert.equal(db.state.webhook_events.get('evt_retry_recover').attempts, 2);
    assert.equal(db.state.entitlements.size, 1);
  });

  test('Late PATCH from reclaimed attempt 1 cannot overwrite attempt 2 status because of attempts filter', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    const event = {
      event_id: 'evt_fenced',
      event_type: 'subscription.activated',
      occurred_at: new Date().toISOString(),
      data: subPayload('sub_fence', UID),
    };

    await webhookHandler.processEvent(event, event.event_id, event.occurred_at, { db, paddle: mockPaddleApi() });
    const patchCalls = db.state.queryLog.filter((q) => q.type === 'query' && q.table === 'webhook_events' && q.method === 'PATCH');
    assert.equal(patchCalls.length, 1);
    assert.match(patchCalls[0].queryStr, /status=eq\.processing/);
    assert.match(patchCalls[0].queryStr, /attempts=eq\.1/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Full Subscription Lifecycle, Timestamp Equality & Out-of-Order Rules
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 2 Integrity 3 — Subscription Lifecycle, Cancellation & Timestamp Ordering', () => {
  const UID = '22222222-2222-4222-8222-222222222222';

  test('Equal-timestamp subscription.created + subscription.activated creates exactly one Pro entitlement', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    const paddle = mockPaddleApi();
    const ts = '2026-11-29T10:00:00.000Z';

    await webhookHandler.processEvent({
      event_id: 'evt_eq_created',
      event_type: 'subscription.created',
      occurred_at: ts,
      data: subPayload('sub_eq_1', UID, { status: 'trialing' }),
    }, 'evt_eq_created', ts, { db, paddle });

    assert.equal(db.state.entitlements.size, 0, 'trialing must not grant Pro');

    await webhookHandler.processEvent({
      event_id: 'evt_eq_activated',
      event_type: 'subscription.activated',
      occurred_at: ts, // Identical timestamp!
      data: subPayload('sub_eq_1', UID, { status: 'active' }),
    }, 'evt_eq_activated', ts, { db, paddle });

    assert.equal(db.state.subscriptions.get('sub_eq_1').status, 'active');
    const ents = [...db.state.entitlements.values()];
    assert.equal(ents.length, 1);
    assert.equal(ents[0].status, 'active');

    // Out-of-order delayed subscription.created (still same ts) arrives later: must NOT downgrade to trialing!
    await webhookHandler.processEvent({
      event_id: 'evt_eq_late_created',
      event_type: 'subscription.created',
      occurred_at: ts,
      data: subPayload('sub_eq_1', UID, { status: 'trialing' }),
    }, 'evt_eq_late_created', ts, { db, paddle });

    assert.equal(db.state.subscriptions.get('sub_eq_1').status, 'active');
    assert.equal(db.state.entitlements.size, 1);
  });

  test('subscription.imported, subscription.trialing, and renewal subscription.updated behave accurately', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    const paddle = mockPaddleApi();
    const t0 = new Date(Date.now() - 10_000).toISOString();
    const t1 = new Date(Date.now() - 5_000).toISOString();
    const t2 = new Date(Date.now() - 1_000).toISOString();
    const period1End = futureIso(30);
    const period2End = futureIso(60);

    // Imported active subscription
    await webhookHandler.processEvent({
      event_id: 'evt_imp',
      event_type: 'subscription.imported',
      occurred_at: t0,
      data: subPayload('sub_imp', UID, { status: 'active', current_billing_period: { starts_at: t0, ends_at: period1End } }),
    }, 'evt_imp', t0, { db, paddle });

    assert.equal(db.state.subscriptions.get('sub_imp').status, 'active');
    assert.equal([...db.state.entitlements.values()][0].valid_until, period1End);

    // Renewal updates period cleanly
    await webhookHandler.processEvent({
      event_id: 'evt_renew',
      event_type: 'subscription.updated',
      occurred_at: t1,
      data: subPayload('sub_imp', UID, { status: 'active', current_billing_period: { starts_at: period1End, ends_at: period2End } }),
    }, 'evt_renew', t1, { db, paddle });

    assert.equal([...db.state.entitlements.values()][0].valid_until, period2End);

    // Separate trialing subscription never grants Pro prematurely
    await webhookHandler.processEvent({
      event_id: 'evt_trial',
      event_type: 'subscription.trialing',
      occurred_at: t2,
      data: subPayload('sub_trial_only', '33333333-3333-4333-8333-333333333333', { status: 'trialing' }),
    }, 'evt_trial', t2, { db, paddle });

    const uid2 = '33333333-3333-4333-8333-333333333333';
    db.state.authUsers.add(uid2);
    const db2 = createIntegrityDb({ authUsers: [uid2] });
    await webhookHandler.processEvent({
      event_id: 'evt_trial_isolated',
      event_type: 'subscription.trialing',
      occurred_at: t2,
      data: subPayload('sub_trial_isolated', uid2, { status: 'trialing' }),
    }, 'evt_trial_isolated', t2, { db: db2, paddle });
    assert.equal(db2.state.subscriptions.get('sub_trial_isolated').status, 'trialing');
    assert.equal(db2.state.entitlements.size, 0);
    const effTrial = await db2.rpc('get_effective_entitlement', { p_user_id: uid2 });
    assert.equal(effTrial[0].tier, 'free');
  });

  test('subscription.past_due NEVER extends valid_until into unpaid renewal period and expires after paid period ends', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    const paddle = mockPaddleApi();
    const paidEnd = futureIso(2); // 2 days left on confirmed paid period
    const unpaidRenewalEnd = futureIso(32); // New unpaid cycle end on past_due webhook

    await webhookHandler.processEvent({
      event_id: 'evt_pd_act',
      event_type: 'subscription.activated',
      occurred_at: '2026-11-01T00:00:00Z',
      data: subPayload('sub_pd', UID, { status: 'active', current_billing_period: { starts_at: '2026-10-01T00:00:00Z', ends_at: paidEnd } }),
    }, 'evt_pd_act', '2026-11-01T00:00:00Z', { db, paddle });

    await webhookHandler.processEvent({
      event_id: 'evt_pd_past_due',
      event_type: 'subscription.past_due',
      occurred_at: '2026-11-28T00:00:00Z',
      data: subPayload('sub_pd', UID, {
        status: 'past_due',
        current_billing_period: { starts_at: paidEnd, ends_at: unpaidRenewalEnd },
      }),
    }, 'evt_pd_past_due', '2026-11-28T00:00:00Z', { db, paddle });

    const ent = [...db.state.entitlements.values()][0];
    // Critical: entitlement valid_until must stay at last confirmed paidEnd, NOT unpaidRenewalEnd!
    assert.equal(ent.valid_until, paidEnd);

    // Account summary must reflect past_due and display last confirmed paid valid_until (not unpaidRenewalEnd)
    const eff = await db.rpc('get_effective_entitlement', { p_user_id: UID });
    const summary = buildAccountSummary({
      user: { id: UID, email: 'user@valvoice.app' },
      profile: { id: UID, display_id: 'VV-PD1234', is_confirmed: true },
      effective: eff[0],
      subscriptions: [db.state.subscriptions.get('sub_pd')],
      purchases: [],
      entitlements: [ent],
    });
    assert.equal(summary.entitlement.status, 'past_due');
    assert.equal(summary.entitlement.renewal_date, paidEnd);

    // If paid period has already passed when past_due arrives, entitlement must expire (tier -> free)
    const pastPaidEnd = pastIso(1);
    ent.valid_until = pastPaidEnd;
    await webhookHandler.processEvent({
      event_id: 'evt_pd_expired_now',
      event_type: 'subscription.past_due',
      occurred_at: '2026-11-29T00:00:00Z',
      data: subPayload('sub_pd', UID, {
        status: 'past_due',
        current_billing_period: { starts_at: pastPaidEnd, ends_at: unpaidRenewalEnd },
      }),
    }, 'evt_pd_expired_now', '2026-11-29T00:00:00Z', { db, paddle });

    assert.equal(ent.status, 'expired');
    const effExpired = await db.rpc('get_effective_entitlement', { p_user_id: UID });
    assert.equal(effExpired[0].tier, 'free');
  });

  test('Paused & Canceled subscriptions allow null current_billing_period and subscription.resumed checks authoritative Paddle state', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    const pausedTime = '2026-11-20T00:00:00Z';

    // Paused subscription with NO local row and null period fields
    await webhookHandler.processEvent({
      event_id: 'evt_pause_cold',
      event_type: 'subscription.paused',
      occurred_at: pausedTime,
      data: subPayload('sub_pause_1', UID, {
        status: 'paused',
        paused_at: pausedTime,
        current_billing_period: null,
        next_billed_at: null,
      }),
    }, 'evt_pause_cold', pausedTime, { db, paddle: mockPaddleApi() });

    const pausedSub = db.state.subscriptions.get('sub_pause_1');
    assert.equal(pausedSub.status, 'paused');
    assert.equal(pausedSub.current_period_end, null);

    // subscription.resumed where Paddle authoritative lookup says CANCELED -> must NOT grant Pro!
    await webhookHandler.processEvent({
      event_id: 'evt_resume_liar',
      event_type: 'subscription.resumed',
      occurred_at: '2026-11-21T00:00:00Z',
      data: subPayload('sub_pause_1', UID, { status: 'active' }),
    }, 'evt_resume_liar', '2026-11-21T00:00:00Z', {
      db,
      paddle: mockPaddleApi({
        getSubscription: async (id) => subPayload(id, UID, { status: 'canceled', current_billing_period: null }),
      }),
    });
    assert.equal(db.state.subscriptions.get('sub_pause_1').status, 'canceled');
    assert.equal(db.state.entitlements.size, 0);

    // Fresh pause -> valid resume where Paddle authoritative lookup confirms ACTIVE with valid period
    await webhookHandler.processEvent({
      event_id: 'evt_p2_act',
      event_type: 'subscription.activated',
      occurred_at: '2026-11-01T00:00:00Z',
      data: subPayload('sub_resume_ok', UID),
    }, 'evt_p2_act', '2026-11-01T00:00:00Z', { db, paddle: mockPaddleApi() });

    await webhookHandler.processEvent({
      event_id: 'evt_p2_pause',
      event_type: 'subscription.paused',
      occurred_at: '2026-11-10T00:00:00Z',
      data: subPayload('sub_resume_ok', UID, { status: 'paused', current_billing_period: null }),
    }, 'evt_p2_pause', '2026-11-10T00:00:00Z', { db, paddle: mockPaddleApi() });
    assert.equal([...db.state.entitlements.values()].find((e) => e.source_id === 'sub_resume_ok').status, 'revoked');

    const resumedPeriodEnd = futureIso(25);
    await webhookHandler.processEvent({
      event_id: 'evt_p2_resume',
      event_type: 'subscription.resumed',
      occurred_at: '2026-11-15T00:00:00Z',
      data: subPayload('sub_resume_ok', UID, { status: 'active' }),
    }, 'evt_p2_resume', '2026-11-15T00:00:00Z', {
      db,
      paddle: mockPaddleApi({
        getSubscription: async (id) => subPayload(id, UID, { status: 'active', current_billing_period: { starts_at: pastIso(1), ends_at: resumedPeriodEnd } }),
      }),
    });
    const restoredEnt = [...db.state.entitlements.values()].find((e) => e.source_id === 'sub_resume_ok');
    assert.equal(restoredEnt.status, 'active');
    assert.equal(restoredEnt.valid_until, resumedPeriodEnd);
  });

  test('Scheduled cancel preserves access; un-cancel clears flag; immediate cancel revokes even after scheduled cancel & blocks older event resurrection', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    const paddle = mockPaddleApi();
    const endIso = futureIso(20);

    await webhookHandler.processEvent({
      event_id: 'evt_c_act',
      event_type: 'subscription.activated',
      occurred_at: '2026-11-01T00:00:00Z',
      data: subPayload('sub_c', UID, { current_billing_period: { starts_at: '2026-10-01T00:00:00Z', ends_at: endIso } }),
    }, 'evt_c_act', '2026-11-01T00:00:00Z', { db, paddle });

    // Scheduled cancel
    await webhookHandler.processEvent({
      event_id: 'evt_c_sched',
      event_type: 'subscription.updated',
      occurred_at: '2026-11-05T00:00:00Z',
      data: subPayload('sub_c', UID, {
        status: 'active',
        current_billing_period: { starts_at: '2026-10-01T00:00:00Z', ends_at: endIso },
        scheduled_change: { action: 'cancel', effective_at: endIso, resume_at: null },
      }),
    }, 'evt_c_sched', '2026-11-05T00:00:00Z', { db, paddle });

    assert.equal(db.state.subscriptions.get('sub_c').cancel_at_period_end, true);
    assert.equal(db.state.subscriptions.get('sub_c').scheduled_change.effective_at, endIso);
    assert.equal([...db.state.entitlements.values()][0].status, 'active');

    // Immediate cancellation arrives while cancel_at_period_end was true, with null billing period
    await webhookHandler.processEvent({
      event_id: 'evt_c_imm',
      event_type: 'subscription.canceled',
      occurred_at: '2026-11-10T00:00:00Z',
      data: subPayload('sub_c', UID, {
        status: 'canceled',
        canceled_at: '2026-11-10T00:00:00Z',
        current_billing_period: null,
        next_billed_at: null,
        scheduled_change: null,
      }),
    }, 'evt_c_imm', '2026-11-10T00:00:00Z', { db, paddle });

    assert.equal(db.state.subscriptions.get('sub_c').status, 'canceled');
    assert.equal(db.state.subscriptions.get('sub_c').cancel_at_period_end, false);
    assert.equal([...db.state.entitlements.values()][0].status, 'revoked');

    // Stale earlier subscription.updated or equal-ts non-canceled MUST NOT resurrect revoked Pro!
    await webhookHandler.processEvent({
      event_id: 'evt_c_stale_resurrect',
      event_type: 'subscription.updated',
      occurred_at: '2026-11-10T00:00:00Z',
      data: subPayload('sub_c', UID, { status: 'active' }),
    }, 'evt_c_stale_resurrect', '2026-11-10T00:00:00Z', { db, paddle });

    assert.equal(db.state.subscriptions.get('sub_c').status, 'canceled');
    assert.equal([...db.state.entitlements.values()][0].status, 'revoked');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Transactions, Adjustments, Refunds, Chargebacks & Authoritative Reversals
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 2 Integrity 4 — Paddle Adjustments, Refunds & Chargebacks', () => {
  const UID = '44444444-4444-4444-8444-444444444444';

  test('Fictional transaction.refunded is ignored (unsupported); real adjustment schema matrix is accurate', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    const res = await webhookHandler.processEvent({
      event_id: 'evt_fict',
      event_type: 'transaction.refunded',
      occurred_at: new Date().toISOString(),
      data: { id: 'txn_x' },
    }, 'evt_fict', new Date().toISOString(), { db, paddle: mockPaddleApi() });
    assert.equal(res.status, 'ignored');

    // Top-level type='full' with items=[{type:'tax'}] is tax-only -> must NOT revoke!
    const taxOnly = evaluateAdjustment({
      action: 'refund',
      status: 'approved',
      type: 'full',
      items: [{ id: 'adjitm_1', item_id: 'txnitm_1', type: 'tax', amount: '50' }],
    });
    assert.equal(taxOnly.shouldRevoke, false);
    assert.equal(taxOnly.isTaxOnly, true);

    // Partial refund -> must NOT revoke!
    const partial = evaluateAdjustment({
      action: 'refund',
      status: 'approved',
      type: 'partial',
      items: [{ id: 'adjitm_2', item_id: 'txnitm_1', type: 'partial', amount: '100' }],
    });
    assert.equal(partial.shouldRevoke, false);
    assert.equal(partial.isPartial, true);

    // Pending & rejected full refunds -> must NOT revoke!
    assert.equal(evaluateAdjustment({ action: 'refund', status: 'pending_approval', type: 'full', items: [{ type: 'full' }] }).shouldRevoke, false);
    assert.equal(evaluateAdjustment({ action: 'refund', status: 'rejected', type: 'full', items: [{ type: 'full' }] }).shouldRevoke, false);

    // Credit & chargeback_warning -> must NOT revoke!
    assert.equal(evaluateAdjustment({ action: 'credit', status: 'approved', type: 'full', items: [{ type: 'full' }] }).shouldRevoke, false);
    assert.equal(evaluateAdjustment({ action: 'chargeback_warning', status: 'approved', type: 'full', items: [{ type: 'full' }] }).shouldRevoke, false);
    assert.equal(evaluateAdjustment({ action: 'chargeback_warning_reverse', status: 'approved', type: 'full', items: [] }).shouldCheckReversal, false);

    // Reversal actions & status='reversed' trigger authoritative check
    assert.equal(evaluateAdjustment({ action: 'chargeback_reverse', status: 'approved', type: 'full', items: [] }).shouldCheckReversal, true);
    assert.equal(evaluateAdjustment({ action: 'chargeback', status: 'reversed', type: 'full', items: [] }).shouldCheckReversal, true);
    assert.equal(evaluateAdjustment({ action: 'credit_reverse', status: 'approved', type: 'full', items: [] }).shouldCheckReversal, false);
  });

  test('transaction.paid and transaction.payment_failed NEVER grant Pro; out-of-order completed after approved refund never grants Lifetime', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    const paddle = mockPaddleApi();

    // Paid webhook alone must not grant lifetime Pro
    await webhookHandler.processEvent({
      event_id: 'evt_life_paid',
      event_type: 'transaction.paid',
      occurred_at: '2026-11-01T00:00:00Z',
      data: txnPayload('txn_life_paid', UID, {
        subscription_id: null,
        status: 'paid',
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      }),
    }, 'evt_life_paid', '2026-11-01T00:00:00Z', { db, paddle });

    assert.equal(db.state.purchases.get('txn_life_paid').status, 'paid');
    assert.equal(db.state.entitlements.size, 0);

    // Payment failed webhook
    await webhookHandler.processEvent({
      event_id: 'evt_txn_fail',
      event_type: 'transaction.payment_failed',
      occurred_at: '2026-11-01T00:05:00Z',
      data: txnPayload('txn_fail', UID, {
        subscription_id: null,
        status: 'payment_failed',
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      }),
    }, 'evt_txn_fail', '2026-11-01T00:05:00Z', { db, paddle });
    assert.equal(db.state.purchases.get('txn_fail').status, 'payment_failed');
    assert.equal(db.state.entitlements.size, 0);

    // Out-of-order: approved full refund arrives BEFORE transaction.completed on txn_ooo_refund
    await webhookHandler.processEvent({
      event_id: 'evt_ooo_adj',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-02T00:05:00Z',
      data: {
        id: 'adj_ooo_1',
        transaction_id: 'txn_ooo_refund',
        customer_id: 'ctm_user1',
        action: 'refund',
        status: 'approved',
        type: 'full',
        custom_data: { supabase_user_id: UID },
        items: [{ id: 'ai_1', type: 'full', amount: '4900' }],
        totals: { total: '4900', currency_code: 'USD' },
        updated_at: '2026-11-02T00:05:00Z',
      },
    }, 'evt_ooo_adj', '2026-11-02T00:05:00Z', { db, paddle });

    await webhookHandler.processEvent({
      event_id: 'evt_ooo_comp',
      event_type: 'transaction.completed',
      occurred_at: '2026-11-02T00:01:00Z',
      data: txnPayload('txn_ooo_refund', UID, {
        subscription_id: null,
        status: 'completed',
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      }),
    }, 'evt_ooo_comp', '2026-11-02T00:01:00Z', { db, paddle });

    assert.equal(db.state.purchases.get('txn_ooo_refund').status, 'refunded');
    assert.equal(db.state.entitlements.size, 0, 'Pre-existing approved refund must block delayed Lifetime grant');
  });

  test('Pending -> rejected -> partial -> tax-only -> approved full refund on Lifetime preserves until approved full, then revokes', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    const paddle = mockPaddleApi();

    await webhookHandler.processEvent({
      event_id: 'evt_l_comp',
      event_type: 'transaction.completed',
      occurred_at: '2026-11-01T00:00:00Z',
      data: txnPayload('txn_life_1', UID, {
        subscription_id: null,
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      }),
    }, 'evt_l_comp', '2026-11-01T00:00:00Z', { db, paddle });
    assert.equal([...db.state.entitlements.values()][0].status, 'active');

    // Pending approval
    await webhookHandler.processEvent({
      event_id: 'evt_l_pend',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-02T00:00:00Z',
      data: {
        id: 'adj_l_1', transaction_id: 'txn_life_1', customer_id: 'ctm_user1',
        action: 'refund', status: 'pending_approval', type: 'full',
        items: [{ type: 'full', amount: '4900' }], totals: { total: '4900', currency_code: 'USD' },
        updated_at: '2026-11-02T00:00:00Z',
      },
    }, 'evt_l_pend', '2026-11-02T00:00:00Z', { db, paddle });
    assert.equal([...db.state.entitlements.values()][0].status, 'active');

    // Rejected
    await webhookHandler.processEvent({
      event_id: 'evt_l_rej',
      event_type: 'adjustment.updated',
      occurred_at: '2026-11-02T01:00:00Z',
      data: {
        id: 'adj_l_1', transaction_id: 'txn_life_1', customer_id: 'ctm_user1',
        action: 'refund', status: 'rejected', type: 'full',
        items: [{ type: 'full', amount: '4900' }], totals: { total: '4900', currency_code: 'USD' },
        updated_at: '2026-11-02T01:00:00Z',
      },
    }, 'evt_l_rej', '2026-11-02T01:00:00Z', { db, paddle });
    assert.equal([...db.state.entitlements.values()][0].status, 'active');

    // Stale adjustment.created arriving late must not clobber rejected status
    await webhookHandler.processEvent({
      event_id: 'evt_l_stale_adj',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-02T00:00:00Z',
      data: {
        id: 'adj_l_1', transaction_id: 'txn_life_1', customer_id: 'ctm_user1',
        action: 'refund', status: 'pending_approval', type: 'full',
        items: [{ type: 'full', amount: '4900' }], updated_at: '2026-11-02T00:00:00Z',
      },
    }, 'evt_l_stale_adj', '2026-11-02T00:00:00Z', { db, paddle });
    assert.equal(db.state.adjustments.get('adj_l_1').status, 'rejected');

    // Partial & Tax-only adjustments keep Pro active
    await webhookHandler.processEvent({
      event_id: 'evt_l_part',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-03T00:00:00Z',
      data: {
        id: 'adj_l_2', transaction_id: 'txn_life_1', customer_id: 'ctm_user1',
        action: 'refund', status: 'approved', type: 'partial',
        items: [{ type: 'partial', amount: '500' }], updated_at: '2026-11-03T00:00:00Z',
      },
    }, 'evt_l_part', '2026-11-03T00:00:00Z', { db, paddle });
    await webhookHandler.processEvent({
      event_id: 'evt_l_tax',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-03T01:00:00Z',
      data: {
        id: 'adj_l_3', transaction_id: 'txn_life_1', customer_id: 'ctm_user1',
        action: 'refund', status: 'approved', type: 'full',
        items: [{ type: 'tax', amount: '200' }], updated_at: '2026-11-03T01:00:00Z',
      },
    }, 'evt_l_tax', '2026-11-03T01:00:00Z', { db, paddle });
    assert.equal([...db.state.entitlements.values()][0].status, 'active');

    // Approved full refund revokes immediately and persists full raw_items metadata
    await webhookHandler.processEvent({
      event_id: 'evt_l_full',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-04T00:00:00Z',
      data: {
        id: 'adj_l_4', transaction_id: 'txn_life_1', customer_id: 'ctm_user1',
        action: 'refund', status: 'approved', type: 'full', reason: 'user requested full refund',
        items: [{ type: 'full', amount: '4900' }, { type: 'tax', amount: '200' }],
        totals: { total: '5100', currency_code: 'USD' },
        updated_at: '2026-11-04T00:00:00Z',
      },
    }, 'evt_l_full', '2026-11-04T00:00:00Z', { db, paddle });

    assert.equal(db.state.purchases.get('txn_life_1').status, 'refunded');
    assert.equal([...db.state.entitlements.values()][0].status, 'revoked');
    assert.equal(db.state.adjustments.get('adj_l_4').adjustment_type, 'full');
    assert.equal(db.state.adjustments.get('adj_l_4').raw_items.length, 2);
  });

  test('Older subscription invoice full refund NEVER revokes newer active subscription period; newest invoice refund DOES', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    const paddle = mockPaddleApi();

    await webhookHandler.processEvent({
      event_id: 'evt_sub_init',
      event_type: 'subscription.activated',
      occurred_at: '2026-10-01T00:00:00Z',
      data: subPayload('sub_renew_ref', UID, {
        current_billing_period: { starts_at: '2026-10-01T00:00:00Z', ends_at: '2026-11-01T00:00:00Z' },
      }),
    }, 'evt_sub_init', '2026-10-01T00:00:00Z', { db, paddle });

    await webhookHandler.processEvent({
      event_id: 'evt_txn_oct',
      event_type: 'transaction.completed',
      occurred_at: '2026-10-01T00:01:00Z',
      data: txnPayload('txn_oct', UID, { subscription_id: 'sub_renew_ref' }),
    }, 'evt_txn_oct', '2026-10-01T00:01:00Z', { db, paddle });

    // Renewal for Nov -> future
    const curEnd = futureIso(25);
    await webhookHandler.processEvent({
      event_id: 'evt_sub_nov',
      event_type: 'subscription.updated',
      occurred_at: '2026-11-01T00:00:00Z',
      data: subPayload('sub_renew_ref', UID, {
        current_billing_period: { starts_at: '2026-11-01T00:00:00Z', ends_at: curEnd },
      }),
    }, 'evt_sub_nov', '2026-11-01T00:00:00Z', { db, paddle });

    await webhookHandler.processEvent({
      event_id: 'evt_txn_nov',
      event_type: 'transaction.completed',
      occurred_at: '2026-11-01T00:01:00Z',
      data: txnPayload('txn_nov', UID, { subscription_id: 'sub_renew_ref' }),
    }, 'evt_txn_nov', '2026-11-01T00:01:00Z', { db, paddle });

    // Full refund arrives on OLDER October invoice txn_oct!
    await webhookHandler.processEvent({
      event_id: 'evt_ref_oct',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-10T00:00:00Z',
      data: {
        id: 'adj_oct_1', transaction_id: 'txn_oct', subscription_id: 'sub_renew_ref', customer_id: 'ctm_user1',
        action: 'refund', status: 'approved', type: 'full',
        items: [{ type: 'full', amount: '399' }], updated_at: '2026-11-10T00:00:00Z',
      },
    }, 'evt_ref_oct', '2026-11-10T00:00:00Z', { db, paddle });

    assert.equal(db.state.purchases.get('txn_oct').status, 'refunded');
    assert.equal(db.state.purchases.get('txn_nov').status, 'completed');
    assert.equal([...db.state.entitlements.values()][0].status, 'active', 'Older invoice refund must NOT revoke active newer subscription');

    // Now full refund arrives on CURRENT November invoice txn_nov -> MUST revoke!
    await webhookHandler.processEvent({
      event_id: 'evt_ref_nov',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-12T00:00:00Z',
      data: {
        id: 'adj_nov_1', transaction_id: 'txn_nov', subscription_id: 'sub_renew_ref', customer_id: 'ctm_user1',
        action: 'refund', status: 'approved', type: 'full',
        items: [{ type: 'full', amount: '399' }], updated_at: '2026-11-12T00:00:00Z',
      },
    }, 'evt_ref_nov', '2026-11-12T00:00:00Z', { db, paddle });

    assert.equal(db.state.purchases.get('txn_nov').status, 'refunded');
    assert.equal([...db.state.entitlements.values()][0].status, 'revoked');
  });

  test('Chargeback revokes; valid chargeback reversal restores ONLY after verifying authoritative Paddle state (and blocks if refunded/canceled)', async () => {
    const db = createIntegrityDb({ authUsers: [UID] });
    const basePaddle = mockPaddleApi();

    await webhookHandler.processEvent({
      event_id: 'evt_cb_comp',
      event_type: 'transaction.completed',
      occurred_at: '2026-11-01T00:00:00Z',
      data: txnPayload('txn_cb', UID, {
        subscription_id: null,
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      }),
    }, 'evt_cb_comp', '2026-11-01T00:00:00Z', { db, paddle: basePaddle });

    // Chargeback warning does NOT revoke
    await webhookHandler.processEvent({
      event_id: 'evt_cb_warn',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-02T00:00:00Z',
      data: {
        id: 'adj_cb_w', transaction_id: 'txn_cb', customer_id: 'ctm_user1',
        action: 'chargeback_warning', status: 'approved', type: 'full', items: [{ type: 'full' }],
        updated_at: '2026-11-02T00:00:00Z',
      },
    }, 'evt_cb_warn', '2026-11-02T00:00:00Z', { db, paddle: basePaddle });
    assert.equal([...db.state.entitlements.values()][0].status, 'active');

    // Completed chargeback -> revokes
    await webhookHandler.processEvent({
      event_id: 'evt_cb_hit',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-03T00:00:00Z',
      data: {
        id: 'adj_cb_1', transaction_id: 'txn_cb', customer_id: 'ctm_user1',
        action: 'chargeback', status: 'approved', type: 'full', items: [{ type: 'full' }],
        updated_at: '2026-11-03T00:00:00Z',
      },
    }, 'evt_cb_hit', '2026-11-03T00:00:00Z', { db, paddle: basePaddle });
    assert.equal(db.state.purchases.get('txn_cb').status, 'disputed');
    assert.equal([...db.state.entitlements.values()][0].status, 'revoked');

    // Reversal check fails closed (marks event failed for retry) if Paddle API fails
    await assert.rejects(
      () => webhookHandler.processEvent({
        event_id: 'evt_cb_rev_api_fail',
        event_type: 'adjustment.created',
        occurred_at: '2026-11-04T00:00:00Z',
        data: {
          id: 'adj_cb_rev', transaction_id: 'txn_cb', customer_id: 'ctm_user1',
          action: 'chargeback_reverse', status: 'approved', type: 'full', items: [],
          updated_at: '2026-11-04T00:00:00Z',
        },
      }, 'evt_cb_rev_api_fail', '2026-11-04T00:00:00Z', {
        db,
        paddle: mockPaddleApi({ getTransaction: async () => { throw new Error('Paddle timeout'); } }),
      })
    );
    assert.equal([...db.state.entitlements.values()][0].status, 'revoked');

    // Reversal blocked if Paddle also shows an active approved full refund on the transaction
    await webhookHandler.processEvent({
      event_id: 'evt_cb_rev_blocked_by_refund',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-04T01:00:00Z',
      data: {
        id: 'adj_cb_rev_2', transaction_id: 'txn_cb', customer_id: 'ctm_user1',
        action: 'chargeback_reverse', status: 'approved', type: 'full', items: [],
        updated_at: '2026-11-04T01:00:00Z',
      },
    }, 'evt_cb_rev_blocked_by_refund', '2026-11-04T01:00:00Z', {
      db,
      paddle: mockPaddleApi({
        getTransaction: async () => txnPayload('txn_cb', UID, {
          subscription_id: null,
          items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
          adjustments: [
            { id: 'adj_cb_1', action: 'chargeback', status: 'reversed', type: 'full', items: [{ type: 'full' }], updated_at: '2026-11-04T01:00:00Z' },
            { id: 'adj_full_still_active', action: 'refund', status: 'approved', type: 'full', items: [{ type: 'full' }], updated_at: '2026-11-04T01:00:00Z' },
          ],
        }),
      }),
    });
    assert.equal([...db.state.entitlements.values()][0].status, 'revoked');
    assert.equal(db.state.purchases.get('txn_cb').status, 'refunded');

    // Valid reversal when Paddle confirms transaction completed + chargeback reversed + no active full refund -> restores!
    await webhookHandler.processEvent({
      event_id: 'evt_cb_rev_ok',
      event_type: 'adjustment.updated',
      occurred_at: '2026-11-05T00:00:00Z',
      data: {
        id: 'adj_cb_1', transaction_id: 'txn_cb', customer_id: 'ctm_user1',
        action: 'chargeback', status: 'reversed', type: 'full', items: [{ type: 'full' }],
        updated_at: '2026-11-05T00:00:00Z',
      },
    }, 'evt_cb_rev_ok', '2026-11-05T00:00:00Z', {
      db,
      paddle: mockPaddleApi({
        getTransaction: async () => txnPayload('txn_cb', UID, {
          subscription_id: null,
          items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
          adjustments: [
            { id: 'adj_cb_1', action: 'chargeback', status: 'reversed', type: 'full', items: [{ type: 'full' }], updated_at: '2026-11-05T00:00:00Z' },
          ],
        }),
      }),
    });

    assert.equal(db.state.purchases.get('txn_cb').status, 'completed');
    assert.equal([...db.state.entitlements.values()][0].status, 'active');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Ownership, Deleted Users & Price/Product Allowlist Validation
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 2 Integrity 5 — Account Ownership, Deleted Users & Price Allowlists', () => {
  const UID_A = '55555555-5555-4555-8555-555555555551';
  const UID_B = '55555555-5555-4555-8555-555555555552';
  const UID_DELETED = '55555555-5555-4555-8555-555555555599';

  test('Unknown prices and unrelated Paddle products NEVER grant Pro and are logged in orphaned_billing_records', async () => {
    const db = createIntegrityDb({ authUsers: [UID_A] });

    // Unknown price_id
    const resUnknown = await webhookHandler.processEvent({
      event_id: 'evt_bad_price',
      event_type: 'subscription.activated',
      occurred_at: new Date().toISOString(),
      data: subPayload('sub_bad_p', UID_A, {
        items: [{ price: { id: 'pri_evil_other_product', product_id: PROD_VALVOICE } }],
      }),
    }, 'evt_bad_price', new Date().toISOString(), { db, paddle: mockPaddleApi() });

    assert.equal(resUnknown.status, 'ignored');
    assert.equal(db.state.entitlements.size, 0);
    assert.equal([...db.state.orphaned_billing_records.values()].length, 1);

    // Unrelated product via PADDLE_ALLOWED_PRODUCT_IDS even with allowlisted price ID in forged payload
    const prevAllowedProds = process.env.PADDLE_ALLOWED_PRODUCT_IDS;
    process.env.PADDLE_ALLOWED_PRODUCT_IDS = PROD_VALVOICE;
    try {
      const check = await validatePaddleItems({
        items: [{ price: { id: PRICE_MONTHLY, product_id: 'pro_unrelated_foreign' } }],
      });
      assert.equal(check.valid, false);
      assert.equal(check.reason, 'unrecognized_product_id');
    } finally {
      if (prevAllowedProds === undefined) delete process.env.PADDLE_ALLOWED_PRODUCT_IDS;
      else process.env.PADDLE_ALLOWED_PRODUCT_IDS = prevAllowedProds;
    }
  });

  test('Never reassigns an existing billing_customers mapping to another user or auto-creates deleted auth users', async () => {
    const db = createIntegrityDb({
      authUsers: [UID_A, UID_B],
      deletedUsers: [UID_DELETED],
      billing_customers: {
        ctm_owned_a: { paddle_customer_id: 'ctm_owned_a', user_id: UID_A, email: 'a@valvoice.app' },
      },
    });
    const paddle = mockPaddleApi();

    // Attempt to hijack ctm_owned_a onto UID_B via custom_data
    const conflictRes = await webhookHandler.processEvent({
      event_id: 'evt_hijack',
      event_type: 'subscription.activated',
      occurred_at: new Date().toISOString(),
      data: subPayload('sub_hijack', UID_B, { customer_id: 'ctm_owned_a' }),
    }, 'evt_hijack', new Date().toISOString(), { db, paddle });

    assert.equal(conflictRes.diagnostic, 'ownership_conflict');
    assert.equal(db.state.billing_customers.get('ctm_owned_a').user_id, UID_A);
    assert.equal([...db.state.entitlements.values()].filter((e) => e.user_id === UID_B).length, 0);
    assert.equal([...db.state.orphaned_billing_records.values()].some((o) => o.orphan_reason === 'ownership_conflict'), true);

    // Deleted auth user keeps billing record preserved with user_id=null and records orphan (no crash/no auto-user)
    await webhookHandler.processEvent({
      event_id: 'evt_del_user',
      event_type: 'subscription.activated',
      occurred_at: new Date().toISOString(),
      data: subPayload('sub_del_u', UID_DELETED, { customer_id: 'ctm_deleted_u' }),
    }, 'evt_del_user', new Date().toISOString(), { db, paddle });

    assert.equal(db.state.subscriptions.get('sub_del_u').user_id, null);
    assert.equal(db.state.authUsers.has(UID_DELETED), false);
    assert.equal([...db.state.orphaned_billing_records.values()].some((o) => o.orphan_reason === 'auth_user_deleted' && o.original_user_id === UID_DELETED), true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Checkout Security, Customer Mapping & Concurrent Checkout Safety
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 2 Integrity 6 — Checkout Security, Customer ID & Concurrency Locks', () => {
  const UID = '66666666-6666-4666-8666-666666666666';
  const USER = { id: UID, email: 'buyer@valvoice.app', email_confirmed_at: '2026-01-01T00:00:00Z' };

  test('Checkout passes Paddle customer_id (never inline customer) and reuses billing_customers', async () => {
    const db = createIntegrityDb({ users: { tok_1: USER } });
    const capturedBodies = [];
    const origRequest = https.request;

    https.request = (opts, cb) => {
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.destroy = () => {};
      req.write = (chunk) => { capturedBodies.push({ path: opts.path, body: JSON.parse(chunk.toString()) }); };
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 201;
        process.nextTick(() => {
          cb(res);
          res.emit('data', JSON.stringify({
            data: opts.path === '/customers'
              ? { id: 'ctm_paddle_new' }
              : { id: 'txn_paddle_1', customer_id: 'ctm_paddle_new', checkout: { url: 'https://sandbox-buy.paddle.com/chk1' } },
          }));
          res.emit('end');
        });
      };
      return req;
    };

    try {
      const out1 = await invokeHandler(
        (req, res) => createCheckout(req, res, { db, paddle: paddleClient }),
        {
          method: 'POST',
          headers: { authorization: 'Bearer tok_1', 'content-type': 'application/json' },
          body: { tier: 'monthly' },
        }
      );

      assert.equal(out1.status, 200);
      assert.equal(out1.body.transaction_id, 'txn_paddle_1');
      assert.equal(out1.body.reused, undefined);
      assert.equal(db.state.billing_customers.get('ctm_paddle_new').user_id, UID);

      const txnPost = capturedBodies.find((b) => b.path === '/transactions');
      assert.ok(txnPost);
      assert.equal(txnPost.body.customer_id, 'ctm_paddle_new');
      assert.equal('customer' in txnPost.body, false, 'Must NEVER send unsupported inline customer object to POST /transactions');

      // Repeating checkout immediately reuses active ready checkout session without creating a duplicate transaction
      const out2 = await invokeHandler(
        (req, res) => createCheckout(req, res, { db, paddle: mockPaddleApi({
          getTransaction: async () => ({ id: 'txn_paddle_1', status: 'ready' }),
        }) }),
        {
          method: 'POST',
          headers: { authorization: 'Bearer tok_1', 'content-type': 'application/json' },
          body: { tier: 'monthly' },
        }
      );
      assert.equal(out2.status, 200);
      assert.equal(out2.body.transaction_id, 'txn_paddle_1');
      assert.equal(out2.body.reused, true);
    } finally {
      https.request = origRequest;
    }
  });

  test('Blocks checkout on active sub or Lifetime license and blocks concurrent double-click with 409 CHECKOUT_IN_PROGRESS', async () => {
    // 1. Concurrent double-click
    const dbConc = createIntegrityDb({ users: { tok_u1: USER } });
    let releaseFirst;
    const slowPaddle = mockPaddleApi({
      createCheckoutTransaction: () => new Promise((resolve) => {
        releaseFirst = () => resolve({ checkoutUrl: 'https://chk', transactionId: 'txn_c1', customerId: 'ctm_c1' });
      }),
    });

    const p1 = invokeHandler((req, res) => createCheckout(req, res, { db: dbConc, paddle: slowPaddle }), {
      method: 'POST', headers: { authorization: 'Bearer tok_u1' }, body: { tier: 'annual' },
    });
    await new Promise((r) => setTimeout(r, 15));
    const p2 = await invokeHandler((req, res) => createCheckout(req, res, { db: dbConc, paddle: slowPaddle }), {
      method: 'POST', headers: { authorization: 'Bearer tok_u1' }, body: { tier: 'annual' },
    });
    assert.equal(p2.status, 409);
    assert.equal(p2.body.code, 'CHECKOUT_IN_PROGRESS');
    releaseFirst();
    const res1 = await p1;
    assert.equal(res1.status, 200);

    // 2. Active subscription blocks new checkout (including cross-tier Lifetime pending policy decision)
    dbConc.state.subscriptions.set('sub_blk', { id: 'sub_blk', user_id: UID, customer_id: 'ctm_c1', status: 'active' });
    const blockedSub = await invokeHandler((req, res) => createCheckout(req, res, { db: dbConc, paddle: mockPaddleApi() }), {
      method: 'POST', headers: { authorization: 'Bearer tok_u1' }, body: { tier: 'lifetime' },
    });
    assert.equal(blockedSub.status, 409);
    assert.equal(blockedSub.body.code, 'ACTIVE_SUBSCRIPTION_EXISTS');

    // 3. Lifetime license blocks any subsequent checkout
    dbConc.state.subscriptions.clear();
    dbConc.state.entitlements.set('ent_life', { id: 'ent_life', user_id: UID, tier: 'pro', is_lifetime: true, status: 'active', source_type: 'lifetime', source_id: 'txn_l' });
    const blockedLife = await invokeHandler((req, res) => createCheckout(req, res, { db: dbConc, paddle: mockPaddleApi() }), {
      method: 'POST', headers: { authorization: 'Bearer tok_u1' }, body: { tier: 'monthly' },
    });
    assert.equal(blockedLife.status, 409);
    assert.equal(blockedLife.body.code, 'ALREADY_LIFETIME');
  });

  test('Sandbox card-only allowlist applies strictly to confirmed allowlisted Sandbox emails and ignores client overrides', async () => {
    const envLib = require('../lib/env');
    const savedEnv = { ...process.env };

    const ALLOW_UID = '66666666-6666-4666-8666-666666666601';
    const OTHER_UID = '66666666-6666-4666-8666-666666666602';
    const UNCONF_UID = '66666666-6666-4666-8666-666666666603';

    const allowUser = { id: ALLOW_UID, email: 'test+CardOnly@gmail.com', email_confirmed_at: '2026-11-01T00:00:00Z' };
    const otherUser = { id: OTHER_UID, email: 'normal-customer@gmail.com', email_confirmed_at: '2026-11-01T00:00:00Z' };
    const unconfUser = { id: UNCONF_UID, email: 'test+cardonly@gmail.com', email_confirmed_at: null, confirmed_at: null };

    try {
      process.env.PADDLE_ENVIRONMENT = 'sandbox';
      process.env.PADDLE_SANDBOX_CARD_ONLY_EMAILS = ' TEST+cardonly@GMAIL.com , spare@example.com ';
      envLib._resetForTest();

      let txnSeq = 0;
      const db = createIntegrityDb({
        users: {
          tok_allow: allowUser,
          tok_other: otherUser,
          tok_unconf: unconfUser,
        },
      });
      const paddle = mockPaddleApi({
        createCustomer: async ({ email }) => ({ id: `ctm_${email.replace(/[^a-z0-9]/gi, '_')}` }),
        createCheckoutTransaction: async () => {
          txnSeq += 1;
          return {
            checkoutUrl: `https://sandbox-buy.paddle.com/chk_${txnSeq}`,
            transactionId: `txn_card_${txnSeq}`,
            customerId: 'ctm_test',
          };
        },
        getTransaction: async (txnId) => ({ id: txnId, status: 'ready' }),
      });

      // 1. Allowlisted confirmed Sandbox user gets card-only checkout_settings on fresh creation
      const allowRes = await invokeHandler((req, res) => createCheckout(req, res, { db, paddle }), {
        method: 'POST',
        headers: { authorization: 'Bearer tok_allow' },
        body: { tier: 'lifetime' },
      });
      assert.equal(allowRes.status, 200);
      assert.deepEqual(allowRes.body.checkout_settings, { allowedPaymentMethods: ['card'] });

      // 2. Allowlisted confirmed Sandbox user also preserves checkout_settings on reuse_ready
      const allowReuseRes = await invokeHandler((req, res) => createCheckout(req, res, { db, paddle }), {
        method: 'POST',
        headers: { authorization: 'Bearer tok_allow' },
        body: { tier: 'lifetime' },
      });
      assert.equal(allowReuseRes.status, 200);
      assert.equal(allowReuseRes.body.reused, true);
      assert.deepEqual(allowReuseRes.body.checkout_settings, { allowedPaymentMethods: ['card'] });

      // 3. Normal Sandbox user never receives checkout_settings even when sending malicious body flags
      const otherRes = await invokeHandler((req, res) => createCheckout(req, res, { db, paddle }), {
        method: 'POST',
        headers: { authorization: 'Bearer tok_other' },
        body: {
          tier: 'lifetime',
          card_only: true,
          allowedPaymentMethods: ['card'],
          checkout_settings: { allowedPaymentMethods: ['card'] },
        },
      });
      assert.equal(otherRes.status, 200);
      assert.equal('checkout_settings' in otherRes.body, false);

      // 4. Unconfirmed user with matching email does not receive card-only settings
      const unconfRes = await invokeHandler((req, res) => createCheckout(req, res, { db, paddle }), {
        method: 'POST',
        headers: { authorization: 'Bearer tok_unconf' },
        body: { tier: 'lifetime' },
      });
      assert.equal(unconfRes.status, 200);
      assert.equal('checkout_settings' in unconfRes.body, false);

      // 5. Production rejects PADDLE_SANDBOX_CARD_ONLY_EMAILS and never emits checkout_settings when clean
      delete process.env.PADDLE_WEBHOOK_SECRET_KEY;
      delete process.env.PADDLE_PRICE_MONTHLY;
      delete process.env.PADDLE_PRICE_ANNUAL;
      delete process.env.PADDLE_PRICE_LIFETIME;
      delete process.env.PADDLE_ALLOWED_PRODUCT_IDS;
      process.env.VERCEL_ENV = 'production';
      process.env.PADDLE_ENVIRONMENT = 'production';
      process.env.PADDLE_API_KEY = 'pdl_live_synthetic_api_key_do_not_expose';
      process.env.PADDLE_CLIENT_TOKEN = 'live_synthetic_client_token';
      process.env.PADDLE_LIVE_WEBHOOK_SECRET_KEY = 'pdl_ntfset_synthetic_live_secret_000000000001';
      process.env.PADDLE_LIVE_PRICE_MONTHLY = 'pri_01synthetic_live_monthly';
      process.env.PADDLE_LIVE_PRICE_ANNUAL = 'pri_01synthetic_live_annual';
      process.env.PADDLE_LIVE_PRICE_LIFETIME = 'pri_01synthetic_live_lifetime';
      process.env.PADDLE_LIVE_ALLOWED_PRODUCT_IDS = 'pro_01synthetic_live_pro';
      envLib._resetForTest();

      assert.throws(() => envLib.validateEnv(), /PADDLE_SANDBOX_CARD_ONLY_EMAILS.*production/i);
      envLib._resetForTest();
      await assert.rejects(
        () => invokeHandler((req, res) => createCheckout(req, res, { db, paddle }), {
          method: 'POST',
          headers: { authorization: 'Bearer tok_allow' },
          body: { tier: 'lifetime' },
        }),
        /PADDLE_SANDBOX_CARD_ONLY_EMAILS.*production/i
      );

      delete process.env.PADDLE_SANDBOX_CARD_ONLY_EMAILS;
      envLib._resetForTest();
      const liveClean = await invokeHandler((req, res) => createCheckout(req, res, { db, paddle }), {
        method: 'POST',
        headers: { authorization: 'Bearer tok_other' },
        body: { tier: 'lifetime' },
      });
      assert.equal(liveClean.status, 200);
      assert.equal('checkout_settings' in liveClean.body, false);
    } finally {
      for (const key of Object.keys(process.env)) {
        if (!(key in savedEnv)) delete process.env[key];
      }
      Object.assign(process.env, savedEnv);
      envLib._resetForTest();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. Purchase Claim Security & Truthful Response
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 2 Integrity 7 — /api/entitlements/claim Verification', () => {
  const UID = '77777777-7777-4777-8777-777777777777';

  test('Enforces confirmed email, completed/non-refunded status, price allowlist, and honest post-claim entitlement', async () => {
    const unconfirmedUser = { id: UID, email: 'claimer@valvoice.app', email_confirmed_at: null };
    const confirmedUser = { id: UID, email: 'claimer@valvoice.app', email_confirmed_at: '2026-11-01T00:00:00Z' };
    const db = createIntegrityDb({ users: { tok_unconf: unconfirmedUser, tok_conf: confirmedUser } });

    // Unconfirmed user rejected
    const rUnconf = await invokeHandler((req, res) => claimPurchase(req, res, { db, paddle: mockPaddleApi() }), {
      method: 'POST', headers: { authorization: 'Bearer tok_unconf' }, body: { transaction_id: 'txn_claim1' },
    });
    assert.equal(rUnconf.status, 403);

    // Malformed transaction ID format is rejected cleanly
    const rBadFmt = await invokeHandler((req, res) => claimPurchase(req, res, { db, paddle: mockPaddleApi() }), {
      method: 'POST', headers: { authorization: 'Bearer tok_conf' }, body: { transaction_id: 'txn_bad_format' },
    });
    assert.equal(rBadFmt.status, 400);

    // Non-completed status (`paid`) rejected
    const rPaid = await invokeHandler((req, res) => claimPurchase(req, res, {
      db,
      paddle: mockPaddleApi({
        getTransaction: async (id) => txnPayload(id, null, { status: 'paid', subscription_id: null, items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }], customer: { email: 'claimer@valvoice.app' } }),
      }),
    }), {
      method: 'POST', headers: { authorization: 'Bearer tok_conf' }, body: { transaction_id: 'txn_01claimpaid' },
    });
    assert.equal(rPaid.status, 403);

    // Unrecognized product/price rejected
    const rBadPrice = await invokeHandler((req, res) => claimPurchase(req, res, {
      db,
      paddle: mockPaddleApi({
        getTransaction: async (id) => txnPayload(id, null, { status: 'completed', subscription_id: null, items: [{ price: { id: 'pri_foreign', product_id: 'pro_foreign' } }], customer: { email: 'claimer@valvoice.app' } }),
      }),
    }), {
      method: 'POST', headers: { authorization: 'Bearer tok_conf' }, body: { transaction_id: 'txn_01claimforeign' },
    });
    assert.equal(rBadPrice.status, 403);
    assert.equal(rBadPrice.body.code, 'UNRECOGNIZED_PRICE');

    // Completed subscription txn whose parent subscription is CANCELED claims record honestly with tier='free' (never false 'pro')
    const rCanceledSubClaim = await invokeHandler((req, res) => claimPurchase(req, res, {
      db,
      paddle: mockPaddleApi({
        getTransaction: async (id) => txnPayload(id, null, {
          status: 'completed',
          subscription_id: 'sub_canceled_old',
          customer_id: 'ctm_claim_sub',
          customer: { email: 'claimer@valvoice.app' },
        }),
        getSubscription: async (id) => subPayload(id, null, {
          customer_id: 'ctm_claim_sub',
          status: 'canceled',
          current_billing_period: null,
        }),
      }),
    }), {
      method: 'POST', headers: { authorization: 'Bearer tok_conf' }, body: { transaction_id: 'txn_01claimoldsub' },
    });
    assert.equal(rCanceledSubClaim.status, 200);
    assert.equal(rCanceledSubClaim.body.claimed, true);
    assert.equal(rCanceledSubClaim.body.tier, 'free');

    // Completed unrefunded Lifetime txn grants Lifetime and returns tier='pro', is_lifetime=true
    const rLife = await invokeHandler((req, res) => claimPurchase(req, res, {
      db,
      paddle: mockPaddleApi({
        getTransaction: async (id) => txnPayload(id, null, {
          status: 'completed',
          subscription_id: null,
          customer_id: 'ctm_claim_life',
          customer: { email: 'claimer@valvoice.app' },
          items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
        }),
      }),
    }), {
      method: 'POST', headers: { authorization: 'Bearer tok_conf' }, body: { transaction_id: 'txn_01claimlife' },
    });
    assert.equal(rLife.status, 200);
    assert.equal(rLife.body.tier, 'pro');
    assert.equal(rLife.body.is_lifetime, true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. Sync Cursor Pagination (>50), Cooldown/Rate Limit, Manual Grant Immunity
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 2 Integrity 8 — Paddle Pagination (>50), Sync Reconciliation, Cooldown & Manual Grant', () => {
  const UID = '88888888-8888-4888-8888-888888888888';
  const MANUAL_ID = '89cd17eb-0271-402f-93ee-3a27b2786620';

  test('Paddle client paginates beyond 50 subscriptions and 50 transactions using cursor metadata', async () => {
    const requestedPaths = [];
    const origRequest = https.request;

    https.request = (opts, cb) => {
      requestedPaths.push(opts.path);
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.destroy = () => {};
      req.write = () => {};
      req.end = () => {
        const res = new EventEmitter();
        res.statusCode = 200;
        let payload;
        if (opts.path.startsWith('/subscriptions') && !opts.path.includes('after=')) {
          payload = {
            data: Array.from({ length: 50 }, (_, i) => ({ id: `sub_p1_${i}` })),
            meta: { pagination: { has_more: true, next: 'https://sandbox-api.paddle.com/subscriptions?customer_id=ctm_big&per_page=50&after=sub_p1_49' } },
          };
        } else if (opts.path.startsWith('/subscriptions') && opts.path.includes('after=sub_p1_49')) {
          payload = {
            data: Array.from({ length: 25 }, (_, i) => ({ id: `sub_p2_${i}` })),
            meta: { pagination: { has_more: false, next: null } },
          };
        } else if (opts.path.startsWith('/transactions') && !opts.path.includes('after=')) {
          payload = {
            data: Array.from({ length: 50 }, (_, i) => ({ id: `txn_p1_${i}` })),
            meta: { pagination: { has_more: true, next: 'https://sandbox-api.paddle.com/transactions?customer_id=ctm_big&per_page=50&include=adjustments,adjustments_totals&after=txn_p1_49' } },
          };
        } else {
          payload = {
            data: Array.from({ length: 30 }, (_, i) => ({ id: `txn_p2_${i}` })),
            meta: { pagination: { has_more: false, next: null } },
          };
        }
        process.nextTick(() => {
          cb(res);
          res.emit('data', JSON.stringify(payload));
          res.emit('end');
        });
      };
      return req;
    };

    try {
      const subs = await paddleClient.listSubscriptionsByCustomer('ctm_big');
      assert.equal(subs.length, 75);
      const txns = await paddleClient.listTransactionsByCustomer('ctm_big');
      assert.equal(txns.length, 80);
      assert.ok(requestedPaths.some((p) => p.includes('include=adjustments,adjustments_totals')));
    } finally {
      https.request = origRequest;
    }
  });

  test('Sync detects approved full refund adjustment from Paddle API, never touches manual_grant, and enforces 15s cooldown & 429 burst limit', async () => {
    const user = { id: UID, email: 'syncer@valvoice.app', email_confirmed_at: '2026-11-01T00:00:00Z' };
    const db = createIntegrityDb({
      users: { tok_sync: user },
      entitlements: {
        [MANUAL_ID]: {
          id: MANUAL_ID,
          user_id: UID,
          tier: 'pro',
          source_type: 'manual_grant',
          source_id: null,
          status: 'active',
          is_lifetime: false,
          valid_until: pastIso(1), // Even if finite manual_grant date elapsed, sync MUST NOT auto-expire manual_grant!
        },
        ent_sub_exp: {
          id: 'ent_sub_exp',
          user_id: UID,
          tier: 'pro',
          source_type: 'subscription',
          source_id: 'sub_expired_old',
          status: 'active',
          is_lifetime: false,
          valid_until: pastIso(1),
        },
      },
      billing_customers: {
        ctm_sync: { paddle_customer_id: 'ctm_sync', user_id: UID, email: 'syncer@valvoice.app' },
      },
    });

    const paddle = mockPaddleApi({
      getTransaction: async (id) => txnPayload(id, UID, {
        subscription_id: null,
        customer_id: 'ctm_sync',
        status: 'completed',
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
        adjustments: [{
          id: 'adj_sync_ref', action: 'refund', status: 'approved', type: 'full',
          items: [{ type: 'full', amount: '4900' }], updated_at: '2026-11-28T00:00:00Z',
        }],
      }),
    });

    // 1. Sync with ?txn= pointing to refunded Lifetime purchase -> returns transaction_verification.status='refunded'
    //    AND PATCH expiry strictly expires ent_sub_exp, leaving manual_grant UNTOUCHED
    const r1 = await invokeHandler((req, res) => syncUserEntitlements(req, res, { db, paddle }), {
      method: 'POST', headers: { authorization: 'Bearer tok_sync' }, body: { transaction_id: 'txn_01syncref' },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.transaction_verification.status, 'refunded');
    assert.equal(db.state.entitlements.get('ent_sub_exp').status, 'expired');
    assert.equal(db.state.entitlements.get(MANUAL_ID).status, 'active', 'manual_grant must NEVER be mutated by sync expiry PATCH');

    // Verify PATCH filter literally includes source_type=eq.subscription
    const entPatch = db.state.queryLog.find((q) => q.type === 'query' && q.table === 'entitlements' && q.method === 'PATCH');
    assert.match(entPatch.queryStr, /source_type=eq\.subscription/);

    // 2. Immediate second call hits 15s cooldown (cooldown_active: true)
    const r2 = await invokeHandler((req, res) => syncUserEntitlements(req, res, { db, paddle }), {
      method: 'POST', headers: { authorization: 'Bearer tok_sync' }, body: {},
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.cooldown_active, true);

    // 3. Burst limit (>10 calls within 60s) triggers HTTP 429 RATE_LIMITED with Retry-After
    for (let i = 0; i < 8; i += 1) {
      const okRes = await invokeHandler((req, res) => syncUserEntitlements(req, res, { db, paddle }), {
        method: 'POST', headers: { authorization: 'Bearer tok_sync' }, body: {},
      });
      assert.equal(okRes.status, 200);
    }
    const r429 = await invokeHandler((req, res) => syncUserEntitlements(req, res, { db, paddle }), {
      method: 'POST', headers: { authorization: 'Bearer tok_sync' }, body: {},
    });
    assert.equal(r429.status, 429);
    assert.equal(r429.body.code, 'RATE_LIMITED');
    assert.ok(Number(r429.headers['Retry-After']) >= 1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. Offline Ed25519 Token Expiry Capping, Issuer & Scoped Awaited PATCH
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 2 Integrity 9 — Offline Token Capping, Issuer & Scoped PATCH', () => {
  test('computeTokenExpiry caps finite Pro token exp strictly to valid_until while preserving issuer and lifetime TTL', () => {
    assert.equal(TOKEN_ISSUER, 'https://valvoice.vercel.app');
    const nowSec = 1_760_000_000;
    const ttl = 604800; // 7 days

    // Finite sub ending in 2 days -> capped to 2 days
    const soonIso = new Date((nowSec + 2 * 86400) * 1000).toISOString();
    assert.equal(computeTokenExpiry({ tier: 'pro', isLifetime: false, validUntil: soonIso, ttlSeconds: ttl, nowSeconds: nowSec }), nowSec + 2 * 86400);

    // Finite sub ending in 30 days -> capped to 7 day TTL
    const farIso = new Date((nowSec + 30 * 86400) * 1000).toISOString();
    assert.equal(computeTokenExpiry({ tier: 'pro', isLifetime: false, validUntil: farIso, ttlSeconds: ttl, nowSeconds: nowSec }), nowSec + ttl);

    // Lifetime Pro (null valid_until) -> full TTL
    assert.equal(computeTokenExpiry({ tier: 'pro', isLifetime: true, validUntil: null, ttlSeconds: ttl, nowSeconds: nowSec }), nowSec + ttl);
  });

  test('/api/entitlements/token caps expires_at to claims.exp and scopes last_verified_at PATCH to active source row', async () => {
    const UID = '99999999-9999-4999-8999-999999999999';
    const soonValidUntil = new Date(Date.now() + 3600_000).toISOString(); // +1h (< 7d TTL)
    const db = createIntegrityDb({
      users: { tok_t1: { id: UID, email: 'tok@valvoice.app' } },
      profiles: { [UID]: { id: UID, display_id: 'VV-TOK123', is_confirmed: true } },
      entitlements: {
        ent_active_sub: {
          id: 'ent_active_sub',
          user_id: UID,
          tier: 'pro',
          source_type: 'subscription',
          source_id: 'sub_tok_1',
          status: 'active',
          is_lifetime: false,
          valid_until: soonValidUntil,
          last_verified_at: '2026-01-01T00:00:00Z',
        },
        ent_other_revoked: {
          id: 'ent_other_revoked',
          user_id: UID,
          tier: 'pro',
          source_type: 'lifetime',
          source_id: 'txn_old_revoked',
          status: 'revoked',
          is_lifetime: true,
          valid_until: null,
          last_verified_at: '2026-01-01T00:00:00Z',
        },
      },
    });

    const res = await invokeHandler((req, resObj) => issueEntitlementToken(req, resObj, { db }), {
      method: 'GET', headers: { authorization: 'Bearer tok_t1' },
    });
    assert.equal(res.status, 200);

    const verified = verifyEntitlementToken(res.body.token);
    assert.equal(verified.valid, true);
    assert.equal(verified.claims.iss, TOKEN_ISSUER);
    assert.equal(decodeTokenClaims(res.body.token).exp, Math.floor(new Date(res.body.expires_at).getTime() / 1000));
    assert.ok(verified.claims.exp <= Math.floor(new Date(soonValidUntil).getTime() / 1000));

    // Confirm last_verified_at was awaited and ONLY mutated ent_active_sub (not ent_other_revoked)
    assert.notEqual(db.state.entitlements.get('ent_active_sub').last_verified_at, '2026-01-01T00:00:00Z');
    assert.equal(db.state.entitlements.get('ent_other_revoked').last_verified_at, '2026-01-01T00:00:00Z');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 10. checkout/success.html Client Verification Logic Against Server States
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 2 Integrity 10 — checkout/success.html Server Verification Matrix', () => {
  const html = fs.readFileSync(path.join(ROOT, 'checkout', 'success.html'), 'utf8');
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const inlineScript = scriptMatches[scriptMatches.length - 1]?.[1] || '';

  async function runSuccessScriptWithSyncResponse(searchQuery, syncJson, syncHttpStatus = 200) {
    const ids = ['success-icon', 'success-plan-pill', 'success-title', 'success-message', 'sync-status', 'success-meta', 'success-actions', 'recheck-btn', 'account-btn', 'download-btn'];
    const els = {};
    for (const id of ids) {
      els[id] = { id, className: '', innerHTML: '', textContent: '', style: {}, onclick: null };
    }

    const sandbox = {
      document: { getElementById: (id) => els[id] },
      window: {
        location: { search: searchQuery, href: '' },
        supabase: {
          createClient: () => ({
            auth: { getSession: async () => ({ data: { session: { access_token: 'tok_dom' } } }) },
          }),
        },
      },
      fetch: async (url) => {
        if (url === '/api/config') {
          return { ok: true, status: 200, json: async () => ({ supabaseUrl: 'https://test.supabase.co', supabaseAnonKey: 'anon' }) };
        }
        return { ok: syncHttpStatus >= 200 && syncHttpStatus < 300, status: syncHttpStatus, json: async () => syncJson };
      },
      URLSearchParams,
      setTimeout: () => 0,
      console: { error: () => {}, warn: () => {}, log: () => {} },
    };

    vm.runInNewContext(inlineScript, sandbox);
    await new Promise((r) => setTimeout(r, 15));
    return els;
  }

  test('Never unlocks Pro from ?txn= alone; renders distinct attention/pending/success states cleanly', async () => {
    assert.ok(inlineScript.length > 200, 'Expected inline verification script in checkout/success.html');

    for (const badStatus of ['draft', 'ready', 'billed', 'canceled', 'past_due', 'refunded', 'disputed', 'not_found', 'invalid', 'unauthorized', 'unrecognized_product', 'lookup_failed']) {
      // Even if user already had an unrelated active Pro subscription, spoofing ?txn=txn_bad must NOT render "Pro Access Activated!"
      const els = await runSuccessScriptWithSyncResponse('?txn=txn_spoof', {
        tier: 'pro',
        transaction_verification: { transaction_id: 'txn_spoof', status: badStatus },
        account: { user: { display_id: 'VV-X' }, entitlement: { status: 'active' } },
      });
      assert.notEqual(els['success-title'].textContent, 'Pro Access Activated!', `Status ${badStatus} must NEVER display activation success`);
      assert.match(els['success-icon'].className, /\berror\b/);
    }

    // Paid interim renders SYNC PENDING (waiting), never activated
    const paidEls = await runSuccessScriptWithSyncResponse('?txn=txn_paid', {
      tier: 'free',
      transaction_verification: { transaction_id: 'txn_paid', status: 'paid' },
      account: { user: { display_id: 'VV-X' }, entitlement: { status: 'active' } },
    });
    assert.match(paidEls['success-title'].textContent, /Awaiting Entitlement Synchronization/);
    assert.match(paidEls['success-icon'].className, /\bpending\b/);

    // Server-verified completed + Pro -> renders Pro Access Activated!
    const okEls = await runSuccessScriptWithSyncResponse('?txn=txn_ok', {
      tier: 'pro',
      transaction_verification: { transaction_id: 'txn_ok', status: 'completed' },
      account: {
        user: { display_id: 'VV-OK12' },
        entitlement: { plan: 'monthly', plan_label: 'Pro Monthly', badge_label: 'PRO', renewal_date: futureIso(30), status: 'active' },
      },
    });
    assert.equal(okEls['success-title'].textContent, 'Pro Access Activated!');
    assert.match(okEls['success-icon'].className, /\bok\b/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 11. Additive Phase 2 Migration & Rollback SQL Static Security Verification
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 2 Integrity 11 — Migration & Rollback SQL Invariants', () => {
  const migSql = fs.readFileSync(
    path.join(ROOT, 'supabase', 'migrations', '20261129000000_phase2_checkout_sync_and_adjustment_guards.sql'),
    'utf8'
  );
  const runbookMd = fs.readFileSync(
    path.join(ROOT, 'supabase', 'PHASE2_ROLLBACK_AND_RUNBOOK.md'),
    'utf8'
  );

  test('Phase 2 migration enables strict RLS, pins search_path = "", and restricts RPC EXECUTE strictly to service_role', () => {
    assert.match(migSql, /ALTER TABLE public\.checkout_sessions ENABLE ROW LEVEL SECURITY;/);
    assert.match(migSql, /ALTER TABLE public\.sync_rate_limits ENABLE ROW LEVEL SECURITY;/);
    assert.match(migSql, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.checkout_sessions TO service_role;/);
    assert.match(migSql, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.sync_rate_limits TO service_role;/);

    const revokes = migSql.match(/REVOKE ALL ON FUNCTION public\.\w+\([\s\S]*?\)\s+FROM PUBLIC, anon, authenticated;/g) || [];
    const grants = migSql.match(/GRANT EXECUTE ON FUNCTION public\.\w+\([\s\S]*?\)\s+TO service_role;/g) || [];
    assert.equal(revokes.length, 5, 'Expected REVOKE ALL on all 5 Phase 2 functions');
    assert.equal(grants.length, 5, 'Expected GRANT EXECUTE TO service_role on all 5 Phase 2 functions');

    const searchPaths = migSql.match(/SET search_path = ''/g) || [];
    assert.ok(searchPaths.length >= 5, 'Expected pinned empty search_path on all 5 Phase 2 functions');

    assert.match(runbookMd, /DROP TABLE IF EXISTS public\.checkout_sessions;/);
    assert.match(runbookMd, /DROP TABLE IF EXISTS public\.sync_rate_limits;/);
    assert.match(runbookMd, /DROP FUNCTION IF EXISTS public\.claim_checkout_session/);
    assert.match(runbookMd, /DROP FUNCTION IF EXISTS public\.complete_checkout_session/);
    assert.match(runbookMd, /DROP FUNCTION IF EXISTS public\.check_sync_cooldown/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 12. Phase 8.2.1 — Refund Integrity & Account 2 Live Payload Regression Suite
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 8.2.1 — Item-Level & Cumulative Refund Integrity Regression Suite', () => {
  const ACCOUNT2_UID = '28f6a64a-e092-48cd-bee8-dfea49dda497';
  const ACCOUNT2_CTM = 'ctm_01m8pnr6q4xma86cayaens0k5c';
  const ACCOUNT2_SUB = 'sub_01m8pnv2dq2kv259xhrh1qs927';
  const ACCOUNT2_TXN = 'txn_01m8pnr7gea9agw18yf20htm6r';
  const ACCOUNT2_ADJ = 'adj_01m8ppww00chkh4a0m7ra8vwzd';
  const ACCOUNT2_PRICE = 'pri_01m7jkhxg4hx76rs0q9xgw80ac';
  const ACCOUNT2_PROD = 'pro_01m7jk5h34kfsq3n39tezz0qec';

  const MANUAL_UID = '7fead54d-3a7b-42f0-8902-63fb98ac97cf';
  const OTHER_UID = '0e192fc5-57bc-4f94-a9a9-ce705a431aae';

  function account2CreatedAdjustmentEvent() {
    return {
      event_id: 'evt_01m8ppww121xd57syfka2mtsnd',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-30T17:09:02.114791Z',
      notification_id: 'ntf_01m8ppwwd58c1jgvfxfskdh169',
      data: {
        id: ACCOUNT2_ADJ,
        type: 'partial',
        items: [
          {
            id: 'adjitm_01m8ppww00chkh4a0m7tg3j7g2',
            type: 'full',
            amount: '138613',
            totals: { tax: '21144', total: '138613', subtotal: '117469' },
            item_id: 'txnitm_01m8pntdttkyqdbfpwpdrkd6rm',
            proration: null,
          },
        ],
        action: 'refund',
        reason: 'Sandbox technical verification',
        status: 'pending_approval',
        totals: {
          fee: '11551',
          tax: '21144',
          total: '138613',
          earnings: '105918',
          subtotal: '117469',
          retained_fee: '0',
          currency_code: 'INR',
        },
        created_at: '2026-11-30T17:09:02.104441Z',
        updated_at: '2026-11-30T17:09:02.104441Z',
        customer_id: ACCOUNT2_CTM,
        currency_code: 'INR',
        transaction_id: ACCOUNT2_TXN,
        subscription_id: ACCOUNT2_SUB,
        credit_applied_to_balance: null,
      },
    };
  }

  function account2ApprovedAdjustmentEvent() {
    const base = account2CreatedAdjustmentEvent();
    return {
      ...base,
      event_id: 'evt_01m8ppyw0w8dtphaw9950x5g9k',
      event_type: 'adjustment.updated',
      occurred_at: '2026-11-30T17:10:07.644291Z',
      notification_id: 'ntf_01m8ppywbb6aqbj84f1erscnkt',
      data: {
        ...base.data,
        status: 'approved',
        totals: { ...base.data.totals, retained_fee: '11551' },
        updated_at: '2026-11-30T17:10:07.630398Z',
      },
    };
  }

  function withAccount2CatalogEnv(fn) {
    const prevAnnual = process.env.PADDLE_PRICE_ANNUAL;
    const prevProds = process.env.PADDLE_ALLOWED_PRODUCT_IDS;
    process.env.PADDLE_PRICE_ANNUAL = ACCOUNT2_PRICE;
    process.env.PADDLE_ALLOWED_PRODUCT_IDS = `${PROD_VALVOICE},${ACCOUNT2_PROD}`;
    return Promise.resolve()
      .then(fn)
      .finally(() => {
        process.env.PADDLE_PRICE_ANNUAL = prevAnnual;
        if (prevProds === undefined) delete process.env.PADDLE_ALLOWED_PRODUCT_IDS;
        else process.env.PADDLE_ALLOWED_PRODUCT_IDS = prevProds;
      });
  }

  function account2PaddleMock(overrides = {}) {
    const annualEnd = futureIso(365);
    const liveSub = {
      id: ACCOUNT2_SUB,
      customer_id: ACCOUNT2_CTM,
      status: 'active',
      custom_data: { supabase_user_id: ACCOUNT2_UID, tier: 'annual' },
      items: [{ price: { id: ACCOUNT2_PRICE, product_id: ACCOUNT2_PROD, billing_cycle: { interval: 'year', frequency: 1 } } }],
      current_billing_period: { starts_at: '2026-11-30T16:50:34.197523Z', ends_at: annualEnd },
      updated_at: '2026-11-30T16:50:34.710Z',
    };
    const approvedAdj = account2ApprovedAdjustmentEvent().data;
    const liveTxn = {
      id: ACCOUNT2_TXN,
      customer_id: ACCOUNT2_CTM,
      subscription_id: ACCOUNT2_SUB,
      status: 'completed',
      currency_code: 'INR',
      invoice_number: '152975-10004',
      custom_data: { supabase_user_id: ACCOUNT2_UID, tier: 'annual' },
      details: { totals: { subtotal: '117469', tax: '21144', total: '138613', currency_code: 'INR' } },
      items: [{ price: { id: ACCOUNT2_PRICE, product_id: ACCOUNT2_PROD, billing_cycle: { interval: 'year', frequency: 1 } } }],
      billing_period: { starts_at: '2026-11-30T16:50:34.197523Z', ends_at: annualEnd },
      adjustments: [approvedAdj],
      updated_at: '2026-11-30T16:50:35.504Z',
    };
    return mockPaddleApi({
      getSubscription: async () => liveSub,
      getTransaction: async () => liveTxn,
      getPrice: async (priceId) => ({ id: priceId, product_id: ACCOUNT2_PROD }),
      listSubscriptionsByCustomer: async () => [liveSub],
      listTransactionsByCustomer: async () => [liveTxn],
      getCustomer: async (cid) => ({ id: cid, email: 'shreyashgupta999@gmail.com' }),
      ...overrides,
    });
  }

  test('Classifies exact Account 2 payload (top-level type=partial, items[0].type=full) accurately for pending, approved, rejected, and genuine partial', () => {
    const pendingEv = account2CreatedAdjustmentEvent();
    const pendingRes = evaluateAdjustment(pendingEv);
    assert.equal(resolveAdjustmentType(pendingEv.data), 'full');
    assert.equal(pendingRes.adjustmentType, 'full');
    assert.equal(pendingRes.isPartial, false);
    assert.equal(pendingRes.shouldRevoke, false);
    assert.equal(pendingRes.purchaseStatus, null);
    assert.equal(pendingRes.reason, 'refund_pending_approval');

    const approvedEv = account2ApprovedAdjustmentEvent();
    const approvedRes = evaluateAdjustment(approvedEv);
    assert.equal(resolveAdjustmentType(approvedEv.data), 'full');
    assert.equal(approvedRes.adjustmentType, 'full');
    assert.equal(approvedRes.isPartial, false);
    assert.equal(approvedRes.shouldRevoke, true);
    assert.equal(approvedRes.purchaseStatus, 'refunded');
    assert.equal(approvedRes.reason, 'full_refund_approved');

    const rejectedEv = {
      ...approvedEv,
      data: { ...approvedEv.data, status: 'rejected' },
    };
    const rejectedRes = evaluateAdjustment(rejectedEv);
    assert.equal(rejectedRes.shouldRevoke, false);
    assert.equal(rejectedRes.purchaseStatus, null);
    assert.equal(rejectedRes.reason, 'refund_rejected');

    // Genuine partial refund (< full transaction total) must keep entitlement active
    const genuinePartial = evaluateAdjustment({
      action: 'refund',
      status: 'approved',
      type: 'partial',
      currency_code: 'INR',
      totals: { total: '50000', currency_code: 'INR' },
      items: [{ id: 'adjitm_p1', type: 'partial', amount: '50000' }],
    }, { transaction: { amount_cents: 138613, currency: 'INR' } });
    assert.equal(genuinePartial.adjustmentType, 'partial');
    assert.equal(genuinePartial.isPartial, true);
    assert.equal(genuinePartial.shouldRevoke, false);
    assert.equal(genuinePartial.reason, 'partial_refund_goodwill');

    // Multi-item partial where item says 'full' for only half of total INR transaction remains partial until full total refunded
    const subsetItem = evaluateAdjustment({
      action: 'refund',
      status: 'approved',
      type: 'partial',
      currency_code: 'INR',
      totals: { total: '69306', currency_code: 'INR' },
      items: [{ id: 'adjitm_sub', type: 'full', amount: '69306' }],
    }, { transaction: { amount_cents: 138613, currency: 'INR' } });
    assert.equal(subsetItem.isPartial, true);
    assert.equal(subsetItem.shouldRevoke, false);
  });

  test('End-to-end Account 2 webhook lifecycle: pending preserves Pro, approved revokes, duplicate is idempotent, unrelated grants/users untouched', async () => {
    await withAccount2CatalogEnv(async () => {
      const db = createIntegrityDb({
        authUsers: [ACCOUNT2_UID, MANUAL_UID, OTHER_UID],
        users: {
          tok_a2: { id: ACCOUNT2_UID, email: 'shreyashgupta999@gmail.com', email_confirmed_at: '2026-11-30T00:00:00Z' },
        },
        profiles: {
          [ACCOUNT2_UID]: { id: ACCOUNT2_UID, display_id: 'VV-LK2E2BCV', email: 'shreyashgupta999@gmail.com', is_confirmed: true },
          [MANUAL_UID]: { id: MANUAL_UID, display_id: 'VV-BAR8NH6Y', email: 'valorantvoiceofficials@gmail.com', is_confirmed: true },
          [OTHER_UID]: { id: OTHER_UID, display_id: 'VV-6U6QYRVC', email: 'shreyash00300@gmail.com', is_confirmed: true },
        },
        entitlements: {
          ent_manual: {
            id: 'ent_manual', user_id: MANUAL_UID, tier: 'pro', source_type: 'manual_grant',
            source_id: 'manual_main_pro_grant', status: 'active', is_lifetime: false,
            valid_from: pastIso(5), valid_until: futureIso(30), last_verified_at: pastIso(1), created_at: pastIso(5), updated_at: pastIso(1),
          },
          ent_other: {
            id: 'ent_other', user_id: OTHER_UID, tier: 'pro', source_type: 'subscription',
            source_id: 'sub_other_active', status: 'active', is_lifetime: false,
            valid_from: pastIso(10), valid_until: futureIso(20), last_verified_at: pastIso(1), created_at: pastIso(10), updated_at: pastIso(1),
          },
        },
      });
      const paddle = account2PaddleMock();
      const annualEnd = futureIso(365);

      await webhookHandler.processEvent({
        event_id: 'evt_a2_sub_act',
        event_type: 'subscription.activated',
        occurred_at: '2026-11-30T16:50:34.710029Z',
        data: {
          id: ACCOUNT2_SUB,
          customer_id: ACCOUNT2_CTM,
          status: 'active',
          custom_data: { supabase_user_id: ACCOUNT2_UID, tier: 'annual' },
          items: [{ price: { id: ACCOUNT2_PRICE, product_id: ACCOUNT2_PROD, billing_cycle: { interval: 'year', frequency: 1 } } }],
          current_billing_period: { starts_at: '2026-11-30T16:50:34.197523Z', ends_at: annualEnd },
          updated_at: '2026-11-30T16:50:34.710Z',
        },
      }, 'evt_a2_sub_act', '2026-11-30T16:50:34.710029Z', { db, paddle });

      await webhookHandler.processEvent({
        event_id: 'evt_a2_txn_comp',
        event_type: 'transaction.completed',
        occurred_at: '2026-11-30T16:50:35.518912Z',
        data: {
          id: ACCOUNT2_TXN,
          customer_id: ACCOUNT2_CTM,
          subscription_id: ACCOUNT2_SUB,
          status: 'completed',
          invoice_number: '152975-10004',
          custom_data: { supabase_user_id: ACCOUNT2_UID, tier: 'annual' },
          details: { totals: { total: '138613', currency_code: 'INR' } },
          items: [{ price: { id: ACCOUNT2_PRICE, product_id: ACCOUNT2_PROD, billing_cycle: { interval: 'year', frequency: 1 } } }],
          updated_at: '2026-11-30T16:50:35.504Z',
        },
      }, 'evt_a2_txn_comp', '2026-11-30T16:50:35.518912Z', { db, paddle });

      // Pending adjustment must keep Pro active
      const pendingEv = account2CreatedAdjustmentEvent();
      await webhookHandler.processEvent(pendingEv, pendingEv.event_id, pendingEv.occurred_at, { db, paddle });
      assert.equal(db.state.purchases.get(ACCOUNT2_TXN).status, 'completed');
      assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: ACCOUNT2_UID }))[0].tier, 'pro');

      // Approved Account 2 refund (top-level type='partial', items[0].type='full') must revoke Pro & mark refunded
      const approvedEv = account2ApprovedAdjustmentEvent();
      await webhookHandler.processEvent(approvedEv, approvedEv.event_id, approvedEv.occurred_at, { db, paddle });
      assert.equal(db.state.purchases.get(ACCOUNT2_TXN).status, 'refunded');
      assert.equal(db.state.adjustments.get(ACCOUNT2_ADJ).adjustment_type, 'full');
      assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: ACCOUNT2_UID }))[0].tier, 'free');

      // Duplicate webhook delivery must return duplicate without restoring Pro
      const dupRes = await webhookHandler.processEvent(approvedEv, approvedEv.event_id, approvedEv.occurred_at, { db, paddle });
      assert.equal(dupRes.status, 'skipped_duplicate');
      assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: ACCOUNT2_UID }))[0].tier, 'free');

      // Token issuance after revocation must issue Free token
      const tokenRes = await invokeHandler(
        (req, resObj) => issueEntitlementToken(req, resObj, { db }),
        { method: 'GET', headers: { authorization: 'Bearer tok_a2' } }
      );
      assert.equal(tokenRes.status, 200);
      assert.equal(tokenRes.body.tier, 'free');
      assert.equal(verifyEntitlementToken(tokenRes.body.token, TEST_PUB).claims.tier, 'free');

      // Unrelated manual grant and other user's subscription entitlement remain completely untouched
      assert.equal(db.state.entitlements.get('ent_manual').status, 'active');
      assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: MANUAL_UID }))[0].tier, 'pro');
      assert.equal(db.state.entitlements.get('ent_other').status, 'active');
      assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: OTHER_UID }))[0].tier, 'pro');
    });
  });

  test('Multiple partial refunds collectively becoming full refund revoke entitlement (respecting currency, tax, and pending/rejected)', async () => {
    await withAccount2CatalogEnv(async () => {
      const db = createIntegrityDb({
        authUsers: [ACCOUNT2_UID],
        profiles: {
          [ACCOUNT2_UID]: { id: ACCOUNT2_UID, display_id: 'VV-LK2E2BCV', email: 'shreyashgupta999@gmail.com', is_confirmed: true },
        },
      });
      const paddle = account2PaddleMock();
      const annualEnd = futureIso(365);

      await webhookHandler.processEvent({
        event_id: 'evt_multi_sub',
        event_type: 'subscription.activated',
        occurred_at: '2026-11-30T16:50:34Z',
        data: {
          id: ACCOUNT2_SUB,
          customer_id: ACCOUNT2_CTM,
          status: 'active',
          custom_data: { supabase_user_id: ACCOUNT2_UID, tier: 'annual' },
          items: [{ price: { id: ACCOUNT2_PRICE, product_id: ACCOUNT2_PROD, billing_cycle: { interval: 'year', frequency: 1 } } }],
          current_billing_period: { starts_at: '2026-11-30T16:50:34Z', ends_at: annualEnd },
          updated_at: '2026-11-30T16:50:34Z',
        },
      }, 'evt_multi_sub', '2026-11-30T16:50:34Z', { db, paddle });

      await webhookHandler.processEvent({
        event_id: 'evt_multi_txn',
        event_type: 'transaction.completed',
        occurred_at: '2026-11-30T16:50:35Z',
        data: {
          id: ACCOUNT2_TXN,
          customer_id: ACCOUNT2_CTM,
          subscription_id: ACCOUNT2_SUB,
          status: 'completed',
          custom_data: { supabase_user_id: ACCOUNT2_UID, tier: 'annual' },
          details: { totals: { total: '138613', currency_code: 'INR' } },
          items: [{ price: { id: ACCOUNT2_PRICE, product_id: ACCOUNT2_PROD, billing_cycle: { interval: 'year', frequency: 1 } } }],
          updated_at: '2026-11-30T16:50:35Z',
        },
      }, 'evt_multi_txn', '2026-11-30T16:50:35Z', { db, paddle });

      // 1st partial approved (60,000 INR) -> keeps Pro active
      await webhookHandler.processEvent({
        event_id: 'evt_p1',
        event_type: 'adjustment.updated',
        occurred_at: '2026-11-30T17:01:00Z',
        data: {
          id: 'adj_p1', transaction_id: ACCOUNT2_TXN, subscription_id: ACCOUNT2_SUB, customer_id: ACCOUNT2_CTM,
          action: 'refund', status: 'approved', type: 'partial', currency_code: 'INR',
          items: [{ id: 'ai_1', type: 'partial', amount: '60000' }],
          totals: { total: '60000', currency_code: 'INR' },
          updated_at: '2026-11-30T17:01:00Z',
        },
      }, 'evt_p1', '2026-11-30T17:01:00Z', { db, paddle });
      assert.equal(db.state.purchases.get(ACCOUNT2_TXN).status, 'completed');
      assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: ACCOUNT2_UID }))[0].tier, 'pro');

      // Pending + Rejected + Mismatched-Currency partials must NOT push over threshold
      await webhookHandler.processEvent({
        event_id: 'evt_p_pend',
        event_type: 'adjustment.created',
        occurred_at: '2026-11-30T17:02:00Z',
        data: {
          id: 'adj_p_pend', transaction_id: ACCOUNT2_TXN, subscription_id: ACCOUNT2_SUB, customer_id: ACCOUNT2_CTM,
          action: 'refund', status: 'pending_approval', type: 'partial', currency_code: 'INR',
          items: [{ id: 'ai_p', type: 'partial', amount: '78613' }],
          totals: { total: '78613', currency_code: 'INR' },
          updated_at: '2026-11-30T17:02:00Z',
        },
      }, 'evt_p_pend', '2026-11-30T17:02:00Z', { db, paddle });

      await webhookHandler.processEvent({
        event_id: 'evt_p_usd',
        event_type: 'adjustment.updated',
        occurred_at: '2026-11-30T17:03:00Z',
        data: {
          id: 'adj_p_usd', transaction_id: ACCOUNT2_TXN, subscription_id: ACCOUNT2_SUB, customer_id: ACCOUNT2_CTM,
          action: 'refund', status: 'approved', type: 'partial', currency_code: 'USD',
          items: [{ id: 'ai_u', type: 'partial', amount: '90000' }],
          totals: { total: '90000', currency_code: 'USD' },
          updated_at: '2026-11-30T17:03:00Z',
        },
      }, 'evt_p_usd', '2026-11-30T17:03:00Z', { db, paddle });
      assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: ACCOUNT2_UID }))[0].tier, 'pro');

      // 2nd partial approved (78,613 INR): 60,000 + 78,613 = 138,613 -> revokes Pro & marks refunded!
      await webhookHandler.processEvent({
        event_id: 'evt_p2',
        event_type: 'adjustment.updated',
        occurred_at: '2026-11-30T17:04:00Z',
        data: {
          id: 'adj_p2', transaction_id: ACCOUNT2_TXN, subscription_id: ACCOUNT2_SUB, customer_id: ACCOUNT2_CTM,
          action: 'refund', status: 'approved', type: 'partial', currency_code: 'INR',
          items: [{ id: 'ai_2', type: 'partial', amount: '78613' }],
          totals: { total: '78613', currency_code: 'INR' },
          updated_at: '2026-11-30T17:04:00Z',
        },
      }, 'evt_p2', '2026-11-30T17:04:00Z', { db, paddle });
      assert.equal(db.state.purchases.get(ACCOUNT2_TXN).status, 'refunded');
      assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: ACCOUNT2_UID }))[0].tier, 'free');
    });
  });

  test('Out-of-order adjustments: stale pending after approved ignored; approved full refund before transaction.completed blocks Pro', async () => {
    await withAccount2CatalogEnv(async () => {
      const db = createIntegrityDb({
        authUsers: [ACCOUNT2_UID],
        profiles: {
          [ACCOUNT2_UID]: { id: ACCOUNT2_UID, display_id: 'VV-LK2E2BCV', email: 'shreyashgupta999@gmail.com', is_confirmed: true },
        },
      });
      const paddle = account2PaddleMock();
      const annualEnd = futureIso(365);

      // Approved adjustment.updated arrives FIRST (before transaction.completed and before adjustment.created)
      const approvedEv = account2ApprovedAdjustmentEvent();
      await webhookHandler.processEvent(approvedEv, approvedEv.event_id, approvedEv.occurred_at, { db, paddle });

      // Stale pending adjustment.created arrives late -> must NOT overwrite approved status
      const createdEv = account2CreatedAdjustmentEvent();
      await webhookHandler.processEvent(createdEv, createdEv.event_id, createdEv.occurred_at, { db, paddle });
      assert.equal(db.state.adjustments.get(ACCOUNT2_ADJ).status, 'approved');

      // Subscription & delayed transaction.completed arrive later -> purchase saved as refunded, entitlement revoked
      await webhookHandler.processEvent({
        event_id: 'evt_ooo_a2_sub',
        event_type: 'subscription.activated',
        occurred_at: '2026-11-30T16:50:34.710029Z',
        data: {
          id: ACCOUNT2_SUB,
          customer_id: ACCOUNT2_CTM,
          status: 'active',
          custom_data: { supabase_user_id: ACCOUNT2_UID, tier: 'annual' },
          items: [{ price: { id: ACCOUNT2_PRICE, product_id: ACCOUNT2_PROD, billing_cycle: { interval: 'year', frequency: 1 } } }],
          current_billing_period: { starts_at: '2026-11-30T16:50:34.197523Z', ends_at: annualEnd },
          updated_at: '2026-11-30T16:50:34.710Z',
        },
      }, 'evt_ooo_a2_sub', '2026-11-30T16:50:34.710029Z', { db, paddle });

      await webhookHandler.processEvent({
        event_id: 'evt_ooo_a2_txn',
        event_type: 'transaction.completed',
        occurred_at: '2026-11-30T16:50:35.518912Z',
        data: {
          id: ACCOUNT2_TXN,
          customer_id: ACCOUNT2_CTM,
          subscription_id: ACCOUNT2_SUB,
          status: 'completed',
          custom_data: { supabase_user_id: ACCOUNT2_UID, tier: 'annual' },
          details: { totals: { total: '138613', currency_code: 'INR' } },
          items: [{ price: { id: ACCOUNT2_PRICE, product_id: ACCOUNT2_PROD, billing_cycle: { interval: 'year', frequency: 1 } } }],
          updated_at: '2026-11-30T16:50:35.504Z',
        },
      }, 'evt_ooo_a2_txn', '2026-11-30T16:50:35.518912Z', { db, paddle });

      assert.equal(db.state.purchases.get(ACCOUNT2_TXN).status, 'refunded');
      assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: ACCOUNT2_UID }))[0].tier, 'free');
    });
  });

  test('/api/entitlements/sync reconciles Account 2 refunded state (even with subscription_id=null), blocks re-sync reactivation, and /checkout/success rejects refunded txn', async () => {
    await withAccount2CatalogEnv(async () => {
      const annualEnd = futureIso(365);
      // Seed the EXACT pre-fix Account 2 database state observed in Sandbox!
      const db = createIntegrityDb({
        authUsers: [ACCOUNT2_UID, MANUAL_UID],
        users: {
          tok_a2: { id: ACCOUNT2_UID, email: 'shreyashgupta999@gmail.com', email_confirmed_at: '2026-11-30T00:00:00Z' },
        },
        profiles: {
          [ACCOUNT2_UID]: { id: ACCOUNT2_UID, display_id: 'VV-LK2E2BCV', email: 'shreyashgupta999@gmail.com', is_confirmed: true },
          [MANUAL_UID]: { id: MANUAL_UID, display_id: 'VV-BAR8NH6Y', email: 'valorantvoiceofficials@gmail.com', is_confirmed: true },
        },
        billing_customers: {
          [ACCOUNT2_CTM]: { paddle_customer_id: ACCOUNT2_CTM, user_id: ACCOUNT2_UID, email: 'shreyashgupta999@gmail.com' },
        },
        subscriptions: {
          [ACCOUNT2_SUB]: {
            id: ACCOUNT2_SUB, user_id: ACCOUNT2_UID, customer_id: ACCOUNT2_CTM, status: 'active',
            plan_tier: 'pro', billing_cycle: 'annual', price_id: ACCOUNT2_PRICE, product_id: ACCOUNT2_PROD,
            current_period_start: '2026-11-30T16:50:34.197523Z', current_period_end: annualEnd,
            cancel_at_period_end: false, canceled_at: null, scheduled_change: null,
            last_event_occurred_at: '2026-11-30T16:50:34.710029Z', last_paddle_updated_at: '2026-11-30T16:50:34.710Z',
          },
        },
        purchases: {
          [ACCOUNT2_TXN]: {
            id: ACCOUNT2_TXN, user_id: ACCOUNT2_UID, customer_id: ACCOUNT2_CTM, subscription_id: null,
            amount_cents: 138613, currency: 'INR', status: 'completed',
            product_id: ACCOUNT2_PROD, price_id: ACCOUNT2_PRICE, is_lifetime: false,
            invoice_number: '152975-10004', receipt_url: null,
            last_event_occurred_at: '2026-11-30T16:50:35.518912Z', last_paddle_updated_at: '2026-11-30T16:50:35.504Z',
            created_at: '2026-11-30T16:50:36.538471Z', updated_at: '2026-11-30T17:10:07.644291Z',
          },
        },
        adjustments: {
          [ACCOUNT2_ADJ]: {
            id: ACCOUNT2_ADJ, transaction_id: ACCOUNT2_TXN, purchase_id: ACCOUNT2_TXN,
            subscription_id: ACCOUNT2_SUB, customer_id: ACCOUNT2_CTM, user_id: ACCOUNT2_UID,
            action: 'refund', status: 'approved', adjustment_type: 'partial',
            amount_cents: 138613, currency: 'INR',
            raw_items: account2ApprovedAdjustmentEvent().data.items,
            totals: account2ApprovedAdjustmentEvent().data.totals,
            occurred_at: '2026-11-30T17:10:07.644291Z', paddle_updated_at: '2026-11-30T17:10:07.630398Z',
          },
        },
        entitlements: {
          ent_a2: {
            id: 'ent_a2', user_id: ACCOUNT2_UID, tier: 'pro', source_type: 'subscription',
            source_id: ACCOUNT2_SUB, status: 'active', is_lifetime: false,
            valid_from: '2026-11-30T16:50:34.197523Z', valid_until: annualEnd,
            last_verified_at: pastIso(0), created_at: pastIso(0), updated_at: pastIso(0),
          },
          ent_manual: {
            id: 'ent_manual', user_id: MANUAL_UID, tier: 'pro', source_type: 'manual_grant',
            source_id: 'manual_main_pro_grant', status: 'active', is_lifetime: false,
            valid_from: pastIso(5), valid_until: futureIso(30),
            last_verified_at: pastIso(1), created_at: pastIso(5), updated_at: pastIso(1),
          },
        },
      });
      const paddle = account2PaddleMock();

      // 1. Sync Status reconciles live transaction + adjustment and revokes Pro despite subscription remaining 'active' in Paddle
      const sync1 = await invokeHandler(
        (req, resObj) => syncUserEntitlements(req, resObj, { db, paddle, bypassCooldown: true }),
        { method: 'POST', headers: { authorization: 'Bearer tok_a2' }, body: {} }
      );
      assert.equal(sync1.status, 200);
      assert.equal(sync1.body.tier, 'free');
      assert.equal(sync1.body.account.latest_purchase.status, 'refunded');
      assert.equal(db.state.purchases.get(ACCOUNT2_TXN).status, 'refunded');
      assert.equal(db.state.adjustments.get(ACCOUNT2_ADJ).adjustment_type, 'full');
      assert.equal(db.state.entitlements.get('ent_a2').status, 'revoked');
      assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: ACCOUNT2_UID }))[0].tier, 'free');

      // 2. Subsequent Sync Status cannot restore refunded Pro access
      const sync2 = await invokeHandler(
        (req, resObj) => syncUserEntitlements(req, resObj, { db, paddle, bypassCooldown: true }),
        { method: 'POST', headers: { authorization: 'Bearer tok_a2' }, body: {} }
      );
      assert.equal(sync2.status, 200);
      assert.equal(sync2.body.tier, 'free');
      assert.equal(db.state.entitlements.get('ent_a2').status, 'revoked');

      // 3. Visiting /checkout/success?_ptxn=txn_01m8pnr7gea9agw18yf20htm6r returns transaction_verification.status='refunded' and NEVER shows Pro Access Activated
      const checkoutSync = await invokeHandler(
        (req, resObj) => syncUserEntitlements(req, resObj, { db, paddle, bypassCooldown: true }),
        { method: 'POST', headers: { authorization: 'Bearer tok_a2' }, body: { transaction_id: ACCOUNT2_TXN } }
      );
      assert.equal(checkoutSync.status, 200);
      assert.equal(checkoutSync.body.tier, 'free');
      assert.equal(checkoutSync.body.transaction_verification.status, 'refunded');

      const successHtml = fs.readFileSync(path.join(ROOT, 'checkout', 'success.html'), 'utf8');
      const scriptMatch = successHtml.match(/<script>([\s\S]*?)<\/script>/);
      const els = {};
      const mkEl = (id) => (els[id] = els[id] || { id, textContent: '', innerHTML: '', className: '', style: {}, onclick: null });
      const sandbox = {
        window: {
          location: { search: `?txn=${ACCOUNT2_TXN}`, href: '' },
          supabase: { createClient: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 'tok' } } }) } }) },
        },
        document: { getElementById: (id) => mkEl(id) },
        fetch: async (url) => url === '/api/config'
          ? { ok: true, status: 200, json: async () => ({ supabaseUrl: 'https://x.supabase.co', supabaseAnonKey: 'anon' }) }
          : { ok: true, status: 200, json: async () => checkoutSync.body },
        URLSearchParams,
        setTimeout: () => 0,
        console: { error: () => {}, warn: () => {}, log: () => {} },
      };
      vm.runInNewContext(scriptMatch[1], sandbox);
      await new Promise((r) => setTimeout(r, 15));
      assert.notEqual(els['success-title'].textContent, 'Pro Access Activated!');
      assert.equal(els['success-title'].textContent, 'Payment Requires Attention');
      assert.match(els['sync-status'].textContent, /refunded/i);

      // 4. Unrelated manual grant remains active
      assert.equal(db.state.entitlements.get('ent_manual').status, 'active');
      assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: MANUAL_UID }))[0].tier, 'pro');
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Phase 8.4 Lite — Billing Lifecycle, Ordering, Revocation & Checkout Session Regression Tests
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 8.4 Lite — Billing Lifecycle, Ordering, Revocation & Checkout Session Regression Tests', () => {
  const UID = '88888888-8888-4888-8888-888888888888';
  const USER = { id: UID, email: 'lite84@valvoice.app', email_confirmed_at: '2026-10-01T00:00:00Z' };

  test('1. Delayed subscription webhook cannot undo newer cancellation or synchronization state', async () => {
    const db = createIntegrityDb({
      authUsers: [UID],
      users: { tok_lite: USER },
      profiles: { [UID]: { id: UID, display_id: 'VV-LITE01', email: USER.email, is_confirmed: true } },
    });
    const periodEnd = futureIso(25);
    const paddle = mockPaddleApi();

    // T1: Initial subscription.activated webhook
    await webhookHandler.processEvent({
      event_id: 'evt_l84_sub_act',
      event_type: 'subscription.activated',
      occurred_at: '2026-11-01T00:00:00Z',
      data: subPayload('sub_l84_1', UID, {
        current_billing_period: { starts_at: '2026-11-01T00:00:00Z', ends_at: periodEnd },
        updated_at: '2026-11-01T00:00:00Z',
      }),
    }, 'evt_l84_sub_act', '2026-11-01T00:00:00Z', { db, paddle });

    // T3: Sync / API cancellation advances subscription with occurredAt: null and last_paddle_updated_at = T3
    await syncUserEntitlements(
      { method: 'POST', headers: { authorization: 'Bearer tok_lite' }, body: {} },
      { statusCode: 200, setHeader() {}, end() {} },
      {
        db,
        bypassCooldown: true,
        paddle: mockPaddleApi({
          getSubscription: async () => subPayload('sub_l84_1', UID, {
            status: 'active',
            scheduled_change: { action: 'cancel', effective_at: periodEnd },
            current_billing_period: { starts_at: '2026-11-01T00:00:00Z', ends_at: periodEnd },
            updated_at: '2026-11-05T12:00:00Z',
          }),
          listSubscriptionsByCustomer: async () => [subPayload('sub_l84_1', UID, {
            status: 'active',
            scheduled_change: { action: 'cancel', effective_at: periodEnd },
            current_billing_period: { starts_at: '2026-11-01T00:00:00Z', ends_at: periodEnd },
            updated_at: '2026-11-05T12:00:00Z',
          })],
        }),
      }
    );
    assert.equal(db.state.subscriptions.get('sub_l84_1').cancel_at_period_end, true);

    // T2 (T1 < T2 < T3): Delayed subscription.updated without scheduled_change must be ignored!
    const delayedSchedRes = await webhookHandler.processEvent({
      event_id: 'evt_l84_delayed_upd',
      event_type: 'subscription.updated',
      occurred_at: '2026-11-03T00:00:00Z',
      data: subPayload('sub_l84_1', UID, {
        status: 'active',
        scheduled_change: null,
        current_billing_period: { starts_at: '2026-11-01T00:00:00Z', ends_at: periodEnd },
        updated_at: '2026-11-03T00:00:00Z',
      }),
    }, 'evt_l84_delayed_upd', '2026-11-03T00:00:00Z', { db, paddle });

    assert.equal(delayedSchedRes.status, 'ignored');
    assert.equal(delayedSchedRes.diagnostic, 'stale_paddle_updated_ignored');
    assert.equal(db.state.subscriptions.get('sub_l84_1').cancel_at_period_end, true);

    // T4: Sync advances subscription to terminal 'canceled' (occurredAt: null)
    await syncUserEntitlements(
      { method: 'POST', headers: { authorization: 'Bearer tok_lite' }, body: {} },
      { statusCode: 200, setHeader() {}, end() {} },
      {
        db,
        bypassCooldown: true,
        paddle: mockPaddleApi({
          getSubscription: async () => subPayload('sub_l84_1', UID, {
            status: 'canceled',
            current_billing_period: null,
            canceled_at: '2026-11-06T00:00:00Z',
            updated_at: '2026-11-06T00:00:00Z',
          }),
          listSubscriptionsByCustomer: async () => [subPayload('sub_l84_1', UID, {
            status: 'canceled',
            current_billing_period: null,
            canceled_at: '2026-11-06T00:00:00Z',
            updated_at: '2026-11-06T00:00:00Z',
          })],
        }),
      }
    );
    assert.equal(db.state.subscriptions.get('sub_l84_1').status, 'canceled');

    // Delayed non-canceled webhook (even with newer occurred_at) must NEVER reactivate canceled subscription
    const reactivateRes = await webhookHandler.processEvent({
      event_id: 'evt_l84_reactivate_canceled',
      event_type: 'subscription.updated',
      occurred_at: '2026-11-07T00:00:00Z',
      data: subPayload('sub_l84_1', UID, {
        status: 'active',
        current_billing_period: { starts_at: '2026-11-01T00:00:00Z', ends_at: periodEnd },
        updated_at: '2026-11-07T00:00:00Z',
      }),
    }, 'evt_l84_reactivate_canceled', '2026-11-07T00:00:00Z', { db, paddle });

    assert.equal(reactivateRes.status, 'ignored');
    assert.equal(reactivateRes.diagnostic, 'stale_terminal_ignored');
    assert.equal(db.state.subscriptions.get('sub_l84_1').status, 'canceled');
    assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: UID }))[0].tier, 'free');
  });

  test('2 & 3. Older invoice adjustment/refund never revokes newer paid period even after last_event_occurred_at advances; current-period full refund revokes', async () => {
    const db = createIntegrityDb({
      authUsers: [UID],
      profiles: { [UID]: { id: UID, display_id: 'VV-LITE02', email: USER.email, is_confirmed: true } },
    });
    const novEnd = futureIso(25);
    const txnFixtures = {
      txn_oct_old: txnPayload('txn_oct_old', UID, {
        subscription_id: 'sub_l84_period',
        billed_at: '2026-10-01T00:01:00Z',
        created_at: '2026-10-01T00:00:50Z',
        billing_period: { starts_at: '2026-10-01T00:00:00Z', ends_at: '2026-11-01T00:00:00Z' },
      }),
      txn_nov_cur: txnPayload('txn_nov_cur', UID, {
        subscription_id: 'sub_l84_period',
        billed_at: '2026-11-01T00:01:00Z',
        created_at: '2026-11-01T00:00:50Z',
        billing_period: { starts_at: '2026-11-01T00:00:00Z', ends_at: novEnd },
      }),
    };
    const paddle = mockPaddleApi({
      getTransaction: async (txnId) => txnFixtures[txnId] || txnPayload(txnId, UID),
    });

    await webhookHandler.processEvent({
      event_id: 'evt_p_sub1',
      event_type: 'subscription.activated',
      occurred_at: '2026-10-01T00:00:00Z',
      data: subPayload('sub_l84_period', UID, {
        current_billing_period: { starts_at: '2026-10-01T00:00:00Z', ends_at: '2026-11-01T00:00:00Z' },
        updated_at: '2026-10-01T00:00:00Z',
      }),
    }, 'evt_p_sub1', '2026-10-01T00:00:00Z', { db, paddle });

    await webhookHandler.processEvent({
      event_id: 'evt_p_oct',
      event_type: 'transaction.completed',
      occurred_at: '2026-10-01T00:01:00Z',
      data: txnFixtures.txn_oct_old,
    }, 'evt_p_oct', '2026-10-01T00:01:00Z', { db, paddle });

    // Renewal for Nov
    await webhookHandler.processEvent({
      event_id: 'evt_p_sub2',
      event_type: 'subscription.updated',
      occurred_at: '2026-11-01T00:00:00Z',
      data: subPayload('sub_l84_period', UID, {
        current_billing_period: { starts_at: '2026-11-01T00:00:00Z', ends_at: novEnd },
        updated_at: '2026-11-01T00:00:00Z',
      }),
    }, 'evt_p_sub2', '2026-11-01T00:00:00Z', { db, paddle });

    await webhookHandler.processEvent({
      event_id: 'evt_p_nov',
      event_type: 'transaction.completed',
      occurred_at: '2026-11-01T00:01:00Z',
      data: txnFixtures.txn_nov_cur,
    }, 'evt_p_nov', '2026-11-01T00:01:00Z', { db, paddle });

    // Pending adjustment on OLDER October invoice advances txn_oct_old.last_event_occurred_at to Nov 10 (> Nov 1)!
    await webhookHandler.processEvent({
      event_id: 'evt_p_oct_pend',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-10T00:00:00Z',
      data: {
        id: 'adj_oct_pend', transaction_id: 'txn_oct_old', subscription_id: 'sub_l84_period', customer_id: 'ctm_user1',
        action: 'refund', status: 'pending_approval', type: 'full', items: [{ type: 'full', amount: '399' }],
        updated_at: '2026-11-10T00:00:00Z',
      },
    }, 'evt_p_oct_pend', '2026-11-10T00:00:00Z', { db, paddle });
    assert.equal(db.state.purchases.get('txn_oct_old').last_event_occurred_at, '2026-11-10T00:00:00Z');

    // Approved full refund on OLDER October invoice on Nov 12 MUST STILL NOT revoke November Pro access!
    await webhookHandler.processEvent({
      event_id: 'evt_p_oct_appr',
      event_type: 'adjustment.updated',
      occurred_at: '2026-11-12T00:00:00Z',
      data: {
        id: 'adj_oct_pend', transaction_id: 'txn_oct_old', subscription_id: 'sub_l84_period', customer_id: 'ctm_user1',
        action: 'refund', status: 'approved', type: 'full', items: [{ type: 'full', amount: '399' }],
        updated_at: '2026-11-12T00:00:00Z',
      },
    }, 'evt_p_oct_appr', '2026-11-12T00:00:00Z', { db, paddle });

    assert.equal(db.state.purchases.get('txn_oct_old').status, 'refunded');
    assert.equal([...db.state.entitlements.values()][0].status, 'active');

    // Current-period (November) full refund MUST revoke Pro access!
    await webhookHandler.processEvent({
      event_id: 'evt_p_nov_appr',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-15T00:00:00Z',
      data: {
        id: 'adj_nov_appr', transaction_id: 'txn_nov_cur', subscription_id: 'sub_l84_period', customer_id: 'ctm_user1',
        action: 'refund', status: 'approved', type: 'full', items: [{ type: 'full', amount: '399' }],
        updated_at: '2026-11-15T00:00:00Z',
      },
    }, 'evt_p_nov_appr', '2026-11-15T00:00:00Z', { db, paddle });

    assert.equal(db.state.purchases.get('txn_nov_cur').status, 'refunded');
    assert.equal([...db.state.entitlements.values()][0].status, 'revoked');
  });

  test('4, 5 & 6. Checkout session completes on payment, stays retryable on payment_failed, and completes on late success without regressing', async () => {
    const db = createIntegrityDb({
      authUsers: [UID],
      users: { tok_lite: USER },
      profiles: { [UID]: { id: UID, display_id: 'VV-LITE03', email: USER.email, is_confirmed: true } },
    });

    let createdCount = 0;
    const paddleCreate = mockPaddleApi({
      createCustomer: async () => ({ id: 'ctm_l84_retry' }),
      createCheckoutTransaction: async () => {
        createdCount += 1;
        return {
          checkoutUrl: `https://sandbox-buy.paddle.com/chk_retry_${createdCount}`,
          transactionId: `txn_l84_retry_${createdCount}`,
          customerId: 'ctm_l84_retry',
        };
      },
      getTransaction: async (txnId) => ({ id: txnId, status: 'ready' }),
    });

    const chk1 = await invokeHandler((req, res) => createCheckout(req, res, { db, paddle: paddleCreate }), {
      method: 'POST',
      headers: { authorization: 'Bearer tok_lite' },
      body: { tier: 'lifetime' },
    });
    assert.equal(chk1.status, 200);
    assert.equal(chk1.body.transaction_id, 'txn_l84_retry_1');
    const session1 = [...db.state.checkout_sessions.values()].find((s) => s.paddle_transaction_id === 'txn_l84_retry_1');
    assert.equal(session1.status, 'ready');

    // 5. transaction.payment_failed must NOT permanently mark checkout_sessions failed; retry reuses same txn
    await webhookHandler.processEvent({
      event_id: 'evt_l84_fail_1',
      event_type: 'transaction.payment_failed',
      occurred_at: '2026-11-02T00:00:00Z',
      data: txnPayload('txn_l84_retry_1', UID, {
        customer_id: 'ctm_l84_retry',
        subscription_id: null,
        status: 'payment_failed',
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      }),
    }, 'evt_l84_fail_1', '2026-11-02T00:00:00Z', { db, paddle: paddleCreate });

    assert.equal(db.state.checkout_sessions.get(session1.id).status, 'ready');
    const chkRetry = await invokeHandler((req, res) => createCheckout(req, res, { db, paddle: paddleCreate }), {
      method: 'POST',
      headers: { authorization: 'Bearer tok_lite' },
      body: { tier: 'lifetime' },
    });
    assert.equal(chkRetry.status, 200);
    assert.equal(chkRetry.body.reused, true);
    assert.equal(chkRetry.body.transaction_id, 'txn_l84_retry_1');
    assert.equal(createdCount, 1);

    // 6 & 4. Late transaction.completed for the same transaction marks checkout_sessions 'completed' and grants Pro
    await webhookHandler.processEvent({
      event_id: 'evt_l84_comp_1',
      event_type: 'transaction.completed',
      occurred_at: '2026-11-02T00:02:00Z',
      data: txnPayload('txn_l84_retry_1', UID, {
        customer_id: 'ctm_l84_retry',
        subscription_id: null,
        status: 'completed',
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      }),
    }, 'evt_l84_comp_1', '2026-11-02T00:02:00Z', { db, paddle: paddleCreate });

    assert.equal(db.state.checkout_sessions.get(session1.id).status, 'completed');
    assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: UID }))[0].tier, 'pro');

    // Out-of-order late payment_failed webhook must NEVER regress terminal completed purchase or checkout session
    await webhookHandler.processEvent({
      event_id: 'evt_l84_late_fail',
      event_type: 'transaction.payment_failed',
      occurred_at: '2026-11-02T00:03:00Z',
      data: txnPayload('txn_l84_retry_1', UID, {
        customer_id: 'ctm_l84_retry',
        subscription_id: null,
        status: 'payment_failed',
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      }),
    }, 'evt_l84_late_fail', '2026-11-02T00:03:00Z', { db, paddle: paddleCreate });

    assert.equal(db.state.checkout_sessions.get(session1.id).status, 'completed');
    assert.equal(db.state.purchases.get('txn_l84_retry_1').status, 'completed');
  });

  test('7 & 8. Truly completed/lagging transactions are not reused; billed is non-reusable; refunded/canceled retries only when entitlement ended (never on period-end cancel)', async () => {
    const db = createIntegrityDb({
      authUsers: [UID],
      users: { tok_lite: USER },
      profiles: { [UID]: { id: UID, display_id: 'VV-LITE04', email: USER.email, is_confirmed: true } },
      billing_customers: { ctm_l84_4: { paddle_customer_id: 'ctm_l84_4', user_id: UID, email: USER.email } },
    });

    // A. Completed transaction with webhook lag (no purchase row in DB yet) -> 409 CHECKOUT_ALREADY_PAID, session marked completed
    db.state.checkout_sessions.set('cs_lag', {
      id: 'cs_lag', user_id: UID, tier: 'monthly', status: 'ready',
      paddle_customer_id: 'ctm_l84_4', paddle_transaction_id: 'txn_lag_1',
      checkout_url: 'https://sandbox-buy.paddle.com/lag',
      expires_at: futureIso(1), created_at: pastIso(0), updated_at: pastIso(0),
    });
    const lagRes = await invokeHandler((req, res) => createCheckout(req, res, {
      db,
      paddle: mockPaddleApi({
        getTransaction: async () => ({ id: 'txn_lag_1', status: 'completed', subscription_id: 'sub_lag_1' }),
      }),
    }), { method: 'POST', headers: { authorization: 'Bearer tok_lite' }, body: { tier: 'monthly' } });
    assert.equal(lagRes.status, 409);
    assert.equal(lagRes.body.code, 'CHECKOUT_ALREADY_PAID');
    assert.equal(db.state.checkout_sessions.get('cs_lag').status, 'completed');

    // B. Billed transaction is non-reusable and retires cleanly to create a fresh checkout
    let createSeq = 0;
    db.state.checkout_sessions.set('cs_billed', {
      id: 'cs_billed', user_id: UID, tier: 'monthly', status: 'ready',
      paddle_customer_id: 'ctm_l84_4', paddle_transaction_id: 'txn_billed_1',
      checkout_url: 'https://sandbox-buy.paddle.com/billed',
      expires_at: futureIso(1), created_at: pastIso(0), updated_at: pastIso(0),
    });
    const billedRes = await invokeHandler((req, res) => createCheckout(req, res, {
      db,
      paddle: mockPaddleApi({
        getTransaction: async () => ({ id: 'txn_billed_1', status: 'billed' }),
        createCheckoutTransaction: async () => {
          createSeq += 1;
          return { checkoutUrl: 'https://sandbox-buy.paddle.com/new1', transactionId: `txn_fresh_${createSeq}`, customerId: 'ctm_l84_4' };
        },
      }),
    }), { method: 'POST', headers: { authorization: 'Bearer tok_lite' }, body: { tier: 'monthly' } });
    assert.equal(billedRes.status, 200);
    assert.equal(billedRes.body.transaction_id, 'txn_fresh_1');
    assert.equal(db.state.checkout_sessions.get('cs_billed').status, 'superseded');

    // C. Scheduled end-of-period cancellation MUST NOT be treated as canceled -> remains blocked (409)
    db.state.subscriptions.set('sub_sched', {
      id: 'sub_sched', user_id: UID, customer_id: 'ctm_l84_4', status: 'active',
      cancel_at_period_end: true, scheduled_change: { action: 'cancel', effective_at: futureIso(10) },
      current_period_end: futureIso(10),
    });
    const schedBlocked = await invokeHandler((req, res) => createCheckout(req, res, { db, paddle: mockPaddleApi() }), {
      method: 'POST', headers: { authorization: 'Bearer tok_lite' }, body: { tier: 'monthly' },
    });
    assert.equal(schedBlocked.status, 409);
    assert.equal(schedBlocked.body.code, 'ACTIVE_SUBSCRIPTION_EXISTS');

    // D. Once subscription is genuinely canceled (or purchase refunded), user CAN start a new checkout even if old session was still 'ready'
    db.state.subscriptions.set('sub_sched', {
      id: 'sub_sched', user_id: UID, customer_id: 'ctm_l84_4', status: 'canceled',
      cancel_at_period_end: false, scheduled_change: null, current_period_end: null,
    });
    db.state.purchases.set('txn_fresh_1', {
      id: 'txn_fresh_1', user_id: UID, customer_id: 'ctm_l84_4', subscription_id: 'sub_sched',
      status: 'completed', is_lifetime: false,
    });
    const retryAfterCancel = await invokeHandler((req, res) => createCheckout(req, res, {
      db,
      paddle: mockPaddleApi({
        getTransaction: async () => ({ id: 'txn_fresh_1', status: 'completed', subscription_id: 'sub_sched' }),
        createCheckoutTransaction: async () => {
          createSeq += 1;
          return { checkoutUrl: 'https://sandbox-buy.paddle.com/new2', transactionId: `txn_fresh_${createSeq}`, customerId: 'ctm_l84_4' };
        },
      }),
    }), { method: 'POST', headers: { authorization: 'Bearer tok_lite' }, body: { tier: 'monthly' } });
    assert.equal(retryAfterCancel.status, 200);
    assert.equal(retryAfterCancel.body.transaction_id, 'txn_fresh_2');

    // E. Refunded Lifetime purchase with lingering 'ready' session allows starting a fresh Lifetime checkout
    db.state.checkout_sessions.set('cs_life_ref', {
      id: 'cs_life_ref', user_id: UID, tier: 'lifetime', status: 'ready',
      paddle_customer_id: 'ctm_l84_4', paddle_transaction_id: 'txn_life_ref',
      checkout_url: 'https://sandbox-buy.paddle.com/life_ref',
      expires_at: futureIso(1), created_at: pastIso(0), updated_at: pastIso(0),
    });
    db.state.purchases.set('txn_life_ref', {
      id: 'txn_life_ref', user_id: UID, customer_id: 'ctm_l84_4', subscription_id: null,
      status: 'refunded', is_lifetime: true,
    });
    const retryAfterLifeRefund = await invokeHandler((req, res) => createCheckout(req, res, {
      db,
      paddle: mockPaddleApi({
        getTransaction: async () => ({ id: 'txn_life_ref', status: 'completed', subscription_id: null }),
        createCheckoutTransaction: async () => {
          createSeq += 1;
          return { checkoutUrl: 'https://sandbox-buy.paddle.com/life_new', transactionId: `txn_fresh_${createSeq}`, customerId: 'ctm_l84_4' };
        },
      }),
    }), { method: 'POST', headers: { authorization: 'Bearer tok_lite' }, body: { tier: 'lifetime' } });
    assert.equal(retryAfterLifeRefund.status, 200);
    assert.equal(retryAfterLifeRefund.body.transaction_id, 'txn_fresh_3');
  });

  test('9. Transient Paddle lookup failure returns 503 without creating duplicate; checkout_sessions update failure recovers safely without marking payable txn failed', async () => {
    const db = createIntegrityDb({
      authUsers: [UID],
      users: { tok_lite: USER },
      profiles: { [UID]: { id: UID, display_id: 'VV-LITE05', email: USER.email, is_confirmed: true } },
      billing_customers: { ctm_l84_5: { paddle_customer_id: 'ctm_l84_5', user_id: UID, email: USER.email } },
    });

    db.state.checkout_sessions.set('cs_transient', {
      id: 'cs_transient', user_id: UID, tier: 'annual', status: 'ready',
      paddle_customer_id: 'ctm_l84_5', paddle_transaction_id: 'txn_existing_1',
      checkout_url: 'https://sandbox-buy.paddle.com/existing',
      expires_at: futureIso(1), created_at: pastIso(0), updated_at: pastIso(0),
    });

    let createdTxnCalls = 0;
    const transientRes = await invokeHandler((req, res) => createCheckout(req, res, {
      db,
      paddle: mockPaddleApi({
        getTransaction: async () => {
          throw Object.assign(new Error('Paddle 502'), { status: 502 });
        },
        createCheckoutTransaction: async () => {
          createdTxnCalls += 1;
          return { checkoutUrl: 'https://dup', transactionId: 'txn_dup', customerId: 'ctm_l84_5' };
        },
      }),
    }), { method: 'POST', headers: { authorization: 'Bearer tok_lite' }, body: { tier: 'annual' } });

    assert.equal(transientRes.status, 503);
    assert.equal(transientRes.body.code, 'CHECKOUT_VERIFICATION_UNAVAILABLE');
    assert.equal(transientRes.body.retryable, true);
    assert.equal(createdTxnCalls, 0);
    assert.equal(db.state.checkout_sessions.get('cs_transient').status, 'ready');

    // Now test complete_checkout_session('ready') RPC failure -> safe fallback PATCH preserves ready + txn_id!
    db.state.checkout_sessions.clear();
    db.state.failHook = ({ type, fn, params }) => {
      if (type === 'rpc' && fn === 'complete_checkout_session' && params.p_status === 'ready') {
        return new Error('Simulated RPC failure');
      }
      return null;
    };

    const recoveredRes = await invokeHandler((req, res) => createCheckout(req, res, {
      db,
      paddle: mockPaddleApi({
        createCheckoutTransaction: async () => ({
          checkoutUrl: 'https://sandbox-buy.paddle.com/payable',
          transactionId: 'txn_payable_1',
          customerId: 'ctm_l84_5',
        }),
      }),
    }), { method: 'POST', headers: { authorization: 'Bearer tok_lite' }, body: { tier: 'monthly' } });

    assert.equal(recoveredRes.status, 200);
    assert.equal(recoveredRes.body.transaction_id, 'txn_payable_1');
    const savedSession = [...db.state.checkout_sessions.values()].find((s) => s.paddle_transaction_id === 'txn_payable_1');
    assert.ok(savedSession);
    assert.equal(savedSession.status, 'ready');
    assert.equal(savedSession.checkout_url, 'https://sandbox-buy.paddle.com/payable');

    // Even if BOTH complete_checkout_session AND fallback PATCH fail, NEVER mark session 'failed' and still return 200!
    db.state.checkout_sessions.clear();
    db.state.failHook = ({ type, fn, table, method }) => {
      if (type === 'rpc' && fn === 'complete_checkout_session') {
        return new Error('Simulated RPC outage');
      }
      if (type === 'query' && table === 'checkout_sessions' && method === 'PATCH') {
        return new Error('Simulated PATCH outage');
      }
      return null;
    };
    const preservedRes = await invokeHandler((req, res) => createCheckout(req, res, {
      db,
      paddle: mockPaddleApi({
        createCheckoutTransaction: async () => ({
          checkoutUrl: 'https://sandbox-buy.paddle.com/payable_2',
          transactionId: 'txn_payable_2',
          customerId: 'ctm_l84_5',
        }),
      }),
    }), { method: 'POST', headers: { authorization: 'Bearer tok_lite' }, body: { tier: 'monthly' } });

    assert.equal(preservedRes.status, 200);
    assert.equal(preservedRes.body.transaction_id, 'txn_payable_2');
    const creatingSessions = [...db.state.checkout_sessions.values()];
    assert.equal(creatingSessions.length, 1);
    assert.notEqual(creatingSessions[0].status, 'failed');
  });

  test('10. Older invoice with later adjustment timestamp never revokes newer paid period even when Paddle transaction lookup fails', async () => {
    const novEnd = futureIso(25);
    const db = createIntegrityDb({
      authUsers: [UID],
      profiles: { [UID]: { id: UID, display_id: 'VV-LITE10', email: USER.email, is_confirmed: true } },
      billing_customers: { ctm_fail_lkp: { paddle_customer_id: 'ctm_fail_lkp', user_id: UID, email: USER.email } },
      subscriptions: {
        sub_fail_lkp: {
          id: 'sub_fail_lkp', user_id: UID, customer_id: 'ctm_fail_lkp', status: 'active',
          plan_tier: 'pro', billing_cycle: 'monthly', price_id: PRICE_MONTHLY, product_id: PROD_VALVOICE,
          current_period_start: '2026-11-01T00:00:00Z', current_period_end: novEnd,
          cancel_at_period_end: false, canceled_at: null, scheduled_change: null,
          last_event_occurred_at: '2026-11-01T00:00:00Z', last_paddle_updated_at: '2026-11-01T00:00:00Z',
        },
      },
      purchases: {
        txn_oct_tainted: {
          id: 'txn_oct_tainted', user_id: UID, customer_id: 'ctm_fail_lkp', subscription_id: 'sub_fail_lkp',
          amount_cents: 399, currency: 'USD', status: 'completed', product_id: PROD_VALVOICE, price_id: PRICE_MONTHLY,
          is_lifetime: false, created_at: '2026-10-01T00:01:00Z', last_event_occurred_at: '2026-11-10T00:00:00Z',
        },
        txn_nov_active: {
          id: 'txn_nov_active', user_id: UID, customer_id: 'ctm_fail_lkp', subscription_id: 'sub_fail_lkp',
          amount_cents: 399, currency: 'USD', status: 'completed', product_id: PROD_VALVOICE, price_id: PRICE_MONTHLY,
          is_lifetime: false, created_at: '2026-11-01T00:01:00Z', last_event_occurred_at: '2026-11-01T00:01:00Z',
        },
      },
      entitlements: {
        ent_fail_lkp: {
          id: 'ent_fail_lkp', user_id: UID, tier: 'pro', source_type: 'subscription', source_id: 'sub_fail_lkp',
          status: 'active', is_lifetime: false, valid_from: '2026-11-01T00:00:00Z', valid_until: novEnd,
          last_verified_at: pastIso(0), created_at: '2026-11-01T00:00:00Z', updated_at: '2026-11-01T00:00:00Z',
        },
      },
    });

    const failingPaddle = mockPaddleApi({
      getTransaction: async () => {
        throw Object.assign(new Error('Paddle 503 outage'), { status: 503 });
      },
    });

    // Direct helper check with txnData = null: old tainted invoice must NOT revoke, current invoice MUST revoke
    assert.equal(await shouldRevokeSubscriptionForTransaction('txn_oct_tainted', 'sub_fail_lkp', null, db), false);
    assert.equal(await shouldRevokeSubscriptionForTransaction('txn_nov_active', 'sub_fail_lkp', null, db), true);

    // End-to-end approved full refund webhook on older October invoice while Paddle getTransaction fails
    await webhookHandler.processEvent({
      event_id: 'evt_oct_fail_lkp',
      event_type: 'adjustment.updated',
      occurred_at: '2026-11-12T00:00:00Z',
      data: {
        id: 'adj_oct_fail_lkp',
        transaction_id: 'txn_oct_tainted',
        subscription_id: 'sub_fail_lkp',
        customer_id: 'ctm_fail_lkp',
        action: 'refund',
        status: 'approved',
        type: 'full',
        items: [{ type: 'full', amount: '399' }],
        updated_at: '2026-11-12T00:00:00Z',
      },
    }, 'evt_oct_fail_lkp', '2026-11-12T00:00:00Z', { db, paddle: failingPaddle });

    assert.equal(db.state.purchases.get('txn_oct_tainted').status, 'refunded');
    assert.equal(db.state.entitlements.get('ent_fail_lkp').status, 'active');
    assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: UID }))[0].tier, 'pro');

    // Current-period refund even with failed Paddle lookup still revokes active entitlement
    await webhookHandler.processEvent({
      event_id: 'evt_nov_fail_lkp',
      event_type: 'adjustment.created',
      occurred_at: '2026-11-15T00:00:00Z',
      data: {
        id: 'adj_nov_fail_lkp',
        transaction_id: 'txn_nov_active',
        subscription_id: 'sub_fail_lkp',
        customer_id: 'ctm_fail_lkp',
        action: 'refund',
        status: 'approved',
        type: 'full',
        items: [{ type: 'full', amount: '399' }],
        updated_at: '2026-11-15T00:00:00Z',
      },
    }, 'evt_nov_fail_lkp', '2026-11-15T00:00:00Z', { db, paddle: failingPaddle });

    assert.equal(db.state.purchases.get('txn_nov_active').status, 'refunded');
    assert.equal(db.state.entitlements.get('ent_fail_lkp').status, 'revoked');
  });

  test('11. Paid Lifetime txn keeps checkout session ready, blocks repeat checkout with 409, completes on transaction.completed, and never regresses', async () => {
    const db = createIntegrityDb({
      authUsers: [UID],
      users: { tok_lite: USER },
      profiles: { [UID]: { id: UID, display_id: 'VV-LITE11', email: USER.email, is_confirmed: true } },
    });

    let createdCount = 0;
    let currentPaddleStatus = 'ready';
    const paddle = mockPaddleApi({
      createCustomer: async () => ({ id: 'ctm_l84_paid' }),
      createCheckoutTransaction: async () => {
        createdCount += 1;
        return {
          checkoutUrl: `https://sandbox-buy.paddle.com/chk_paid_${createdCount}`,
          transactionId: `txn_l84_paid_${createdCount}`,
          customerId: 'ctm_l84_paid',
        };
      },
      getTransaction: async (txnId) => txnPayload(txnId, UID, {
        customer_id: 'ctm_l84_paid',
        subscription_id: null,
        status: currentPaddleStatus,
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      }),
    });

    const chk1 = await invokeHandler((req, res) => createCheckout(req, res, { db, paddle }), {
      method: 'POST',
      headers: { authorization: 'Bearer tok_lite' },
      body: { tier: 'lifetime' },
    });
    assert.equal(chk1.status, 200);
    assert.equal(chk1.body.transaction_id, 'txn_l84_paid_1');
    const sid = [...db.state.checkout_sessions.values()].find((s) => s.paddle_transaction_id === 'txn_l84_paid_1').id;
    assert.equal(db.state.checkout_sessions.get(sid).status, 'ready');

    // Declined card payment_failed keeps session ready & retryable
    await webhookHandler.processEvent({
      event_id: 'evt_l84_paid_declined',
      event_type: 'transaction.payment_failed',
      occurred_at: '2026-11-01T00:00:30Z',
      data: txnPayload('txn_l84_paid_1', UID, {
        customer_id: 'ctm_l84_paid',
        subscription_id: null,
        status: 'payment_failed',
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      }),
    }, 'evt_l84_paid_declined', '2026-11-01T00:00:30Z', { db, paddle });
    assert.equal(db.state.checkout_sessions.get(sid).status, 'ready');

    const retryDeclined = await invokeHandler((req, res) => createCheckout(req, res, { db, paddle }), {
      method: 'POST',
      headers: { authorization: 'Bearer tok_lite' },
      body: { tier: 'lifetime' },
    });
    assert.equal(retryDeclined.status, 200);
    assert.equal(retryDeclined.body.reused, true);
    assert.equal(retryDeclined.body.transaction_id, 'txn_l84_paid_1');
    assert.equal(createdCount, 1);

    // 1. transaction.paid persists 'paid' purchase WITHOUT completing checkout_sessions or granting Pro
    currentPaddleStatus = 'paid';
    await webhookHandler.processEvent({
      event_id: 'evt_l84_paid_interim',
      event_type: 'transaction.paid',
      occurred_at: '2026-11-01T00:01:00Z',
      data: txnPayload('txn_l84_paid_1', UID, {
        customer_id: 'ctm_l84_paid',
        subscription_id: null,
        status: 'paid',
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      }),
    }, 'evt_l84_paid_interim', '2026-11-01T00:01:00Z', { db, paddle });

    assert.equal(db.state.purchases.get('txn_l84_paid_1').status, 'paid');
    assert.equal(db.state.checkout_sessions.get(sid).status, 'ready');
    assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: UID }))[0].tier, 'free');

    // Sync during 'paid' also must NOT mark checkout_sessions completed
    const syncPaid = await invokeHandler(
      (req, res) => syncUserEntitlements(req, res, { db, paddle, bypassCooldown: true }),
      { method: 'POST', headers: { authorization: 'Bearer tok_lite' }, body: { transaction_id: 'txn_l84_paid_1' } }
    );
    assert.equal(syncPaid.status, 200);
    assert.equal(syncPaid.body.tier, 'free');
    assert.equal(db.state.checkout_sessions.get(sid).status, 'ready');

    // 2. Repeated checkout requests while 'paid' return 409 CHECKOUT_ALREADY_PAID and create ZERO duplicate transactions
    const repeatPaid1 = await invokeHandler((req, res) => createCheckout(req, res, { db, paddle }), {
      method: 'POST',
      headers: { authorization: 'Bearer tok_lite' },
      body: { tier: 'lifetime' },
    });
    assert.equal(repeatPaid1.status, 409);
    assert.equal(repeatPaid1.body.code, 'CHECKOUT_ALREADY_PAID');
    assert.equal(db.state.checkout_sessions.get(sid).status, 'ready');

    const repeatPaid2 = await invokeHandler((req, res) => createCheckout(req, res, { db, paddle }), {
      method: 'POST',
      headers: { authorization: 'Bearer tok_lite' },
      body: { tier: 'lifetime' },
    });
    assert.equal(repeatPaid2.status, 409);
    assert.equal(repeatPaid2.body.code, 'CHECKOUT_ALREADY_PAID');
    assert.equal(createdCount, 1);

    // 3. transaction.completed subsequently completes the same checkout session and grants Lifetime Pro
    currentPaddleStatus = 'completed';
    await webhookHandler.processEvent({
      event_id: 'evt_l84_paid_done',
      event_type: 'transaction.completed',
      occurred_at: '2026-11-01T00:02:00Z',
      data: txnPayload('txn_l84_paid_1', UID, {
        customer_id: 'ctm_l84_paid',
        subscription_id: null,
        status: 'completed',
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      }),
    }, 'evt_l84_paid_done', '2026-11-01T00:02:00Z', { db, paddle });

    assert.equal(db.state.checkout_sessions.get(sid).status, 'completed');
    assert.equal(db.state.purchases.get('txn_l84_paid_1').status, 'completed');
    assert.equal((await db.rpc('get_effective_entitlement', { p_user_id: UID }))[0].tier, 'pro');

    // 4. Late payment_failed cannot regress completed session or completed purchase
    await webhookHandler.processEvent({
      event_id: 'evt_l84_paid_late_fail',
      event_type: 'transaction.payment_failed',
      occurred_at: '2026-11-01T00:03:00Z',
      data: txnPayload('txn_l84_paid_1', UID, {
        customer_id: 'ctm_l84_paid',
        subscription_id: null,
        status: 'payment_failed',
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      }),
    }, 'evt_l84_paid_late_fail', '2026-11-01T00:03:00Z', { db, paddle });

    assert.equal(db.state.checkout_sessions.get(sid).status, 'completed');
    assert.equal(db.state.purchases.get('txn_l84_paid_1').status, 'completed');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 13. Stage 2 — Purchase Record Enrichment, Financial Ledger & Identity Guards
// ─────────────────────────────────────────────────────────────────────────────

describe('Phase 8.3 — Stage 2 Purchase Enrichment & Financial Ledger Integrity', () => {
  const { extractTransactionFinancials } = require('../lib/entitlements');

  test('extractTransactionFinancials preserves NULL for absent fields and legitimate 0 when explicitly provided', () => {
    const empty = extractTransactionFinancials({ id: 'txn_empty' });
    assert.equal(empty.amountCents, null);
    assert.equal(empty.currency, null);
    assert.equal(empty.subtotalCents, null);
    assert.equal(empty.feeCents, null);
    assert.equal(empty.earningsCents, null);
    assert.equal(empty.payoutCurrency, null);
    assert.equal(empty.payoutExchangeRate, null);
    assert.equal(empty.billedAt, null);
    assert.equal(empty.invoiceId, null);

    const zeroFree = extractTransactionFinancials({
      id: 'txn_zero',
      currency_code: 'eur',
      billed_at: '2026-12-01T10:00:00Z',
      invoice_id: 'inv_zero_1',
      details: {
        totals: {
          subtotal: '999',
          discount: '999',
          tax: '0',
          total: '0',
          fee: '0',
          earnings: '0',
          currency_code: 'EUR',
        },
        payout_totals: {
          subtotal: '1050',
          discount: '1050',
          tax: '0',
          total: '0',
          fee: '0',
          earnings: '0',
          currency_code: 'USD',
          exchange_rate: '1.05125000',
          fee_rate: '0.000000',
        },
      },
    });
    assert.equal(zeroFree.amountCents, 0);
    assert.equal(zeroFree.currency, 'EUR');
    assert.equal(zeroFree.subtotalCents, 999);
    assert.equal(zeroFree.discountCents, 999);
    assert.equal(zeroFree.taxCents, 0);
    assert.equal(zeroFree.feeCents, 0);
    assert.equal(zeroFree.earningsCents, 0);
    assert.equal(zeroFree.payoutCurrency, 'USD');
    assert.equal(zeroFree.payoutTotalCents, 0);
    assert.equal(zeroFree.payoutFeeCents, 0);
    assert.equal(zeroFree.payoutEarningsCents, 0);
    assert.equal(zeroFree.payoutExchangeRate, '1.05125000');
    assert.equal(zeroFree.payoutFeeRate, '0.000000');
    assert.equal(zeroFree.billedAt, '2026-12-01T10:00:00Z');
    assert.equal(zeroFree.invoiceId, 'inv_zero_1');
  });

  test('transaction.paid -> transaction.completed enriches purchase & ledger without clobbering richer values or non-USD currency', async () => {
    const UID = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaa1';
    const TXN_ID = 'txn_stage2_enrich_1';
    const CTM_ID = 'ctm_stage2_enrich_1';
    const db = createIntegrityDb({
      users: { tok: { id: UID, email: 'buyer@example.com', email_confirmed_at: '2026-12-01T00:00:00Z' } },
      profiles: { [UID]: { id: UID, email: 'buyer@example.com', display_id: 'VV-EN1' } },
      billing_customers: { [CTM_ID]: { paddle_customer_id: CTM_ID, user_id: UID } },
    });

    // Step 1: Early transaction.paid (minimal payload: subtotal present, fee/payout missing)
    await webhookHandler.processEvent({
      event_id: 'evt_s2_paid',
      event_type: 'transaction.paid',
      occurred_at: '2026-12-01T10:00:00Z',
      data: {
        id: TXN_ID,
        customer_id: CTM_ID,
        status: 'paid',
        currency_code: 'INR',
        custom_data: { valvoice_user_id: UID },
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
        details: { totals: { subtotal: '150000', total: '177000', tax: '27000', currency_code: 'INR' } },
      },
    }, 'evt_s2_paid', '2026-12-01T10:00:00Z', { db });

    const paidPurchase = db.state.purchases.get(TXN_ID);
    assert.equal(paidPurchase.status, 'paid');
    assert.equal(paidPurchase.currency, 'INR');
    assert.equal(paidPurchase.amount_cents, 177000);
    assert.equal(paidPurchase.billed_at, null);
    assert.equal(paidPurchase.invoice_id, null);

    // Step 2: Authoritative transaction.completed enriches invoice, billed_at, fees, earnings, and USD settlement payout
    await webhookHandler.processEvent({
      event_id: 'evt_s2_done',
      event_type: 'transaction.completed',
      occurred_at: '2026-12-01T10:01:00Z',
      updated_at: '2026-12-01T10:01:02Z',
      data: {
        id: TXN_ID,
        customer_id: CTM_ID,
        status: 'completed',
        currency_code: 'INR',
        billed_at: '2026-12-01T10:00:30Z',
        invoice_id: 'inv_s2_001',
        invoice_number: 'VV-2026-1001',
        receipt_data: { url: 'https://sandbox-my.paddle.com/receipt/inv_s2_001' },
        custom_data: { valvoice_user_id: UID },
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
        details: {
          totals: {
            subtotal: '150000',
            discount: '0',
            tax: '27000',
            total: '177000',
            fee: '12500',
            earnings: '137500',
            currency_code: 'INR',
          },
          payout_totals: {
            subtotal: '1785',
            discount: '0',
            tax: '321',
            total: '2106',
            fee: '149',
            earnings: '1636',
            currency_code: 'USD',
            exchange_rate: '0.01190000',
            fee_rate: '0.050000',
          },
        },
      },
    }, 'evt_s2_done', '2026-12-01T10:01:00Z', { db });

    const donePurchase = db.state.purchases.get(TXN_ID);
    assert.equal(donePurchase.status, 'completed');
    assert.equal(donePurchase.currency, 'INR');
    assert.equal(donePurchase.amount_cents, 177000);
    assert.equal(donePurchase.is_lifetime, true);
    assert.equal(donePurchase.billed_at, '2026-12-01T10:00:30Z');
    assert.equal(donePurchase.invoice_id, 'inv_s2_001');
    assert.equal(donePurchase.invoice_number, 'VV-2026-1001');

    const fin = db.state.purchase_financials.get(TXN_ID);
    assert.ok(fin, 'purchase_financials row must be created');
    assert.equal(fin.transaction_currency, 'INR');
    assert.equal(fin.gross_amount_cents, 177000);
    assert.equal(fin.subtotal_cents, 150000);
    assert.equal(fin.discount_cents, 0);
    assert.equal(fin.tax_cents, 27000);
    assert.equal(fin.fee_cents, 12500);
    assert.equal(fin.earnings_cents, 137500);
    assert.equal(fin.payout_currency, 'USD');
    assert.equal(fin.payout_total_cents, 2106);
    assert.equal(fin.payout_fee_cents, 149);
    assert.equal(fin.payout_earnings_cents, 1636);
    assert.equal(fin.payout_exchange_rate, '0.01190000');
    assert.equal(fin.payout_fee_rate, '0.050000');

    // Step 3: Later incomplete event + stale paid regression event must NOT erase non-USD currency, positive amount, or financials
    await webhookHandler.processEvent({
      event_id: 'evt_s2_late_incomplete',
      event_type: 'transaction.completed',
      occurred_at: '2026-12-01T10:02:00Z',
      data: {
        id: TXN_ID,
        customer_id: CTM_ID,
        status: 'completed',
        custom_data: { valvoice_user_id: UID },
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
        // Omitted totals, currency_code, invoice_id, billed_at
      },
    }, 'evt_s2_late_incomplete', '2026-12-01T10:02:00Z', { db });

    await webhookHandler.processEvent({
      event_id: 'evt_s2_stale_paid',
      event_type: 'transaction.paid',
      occurred_at: '2026-12-01T09:59:00Z', // strictly older
      data: {
        id: TXN_ID,
        customer_id: CTM_ID,
        status: 'paid',
        currency_code: 'EUR',
        custom_data: { valvoice_user_id: UID },
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
        details: { totals: { total: '500', subtotal: '500', fee: '50', earnings: '450', currency_code: 'EUR' } },
      },
    }, 'evt_s2_stale_paid', '2026-12-01T09:59:00Z', { db });

    const afterPurchase = db.state.purchases.get(TXN_ID);
    assert.equal(afterPurchase.status, 'completed');
    assert.equal(afterPurchase.currency, 'INR');
    assert.equal(afterPurchase.amount_cents, 177000);
    assert.equal(afterPurchase.invoice_id, 'inv_s2_001');
    const afterFin = db.state.purchase_financials.get(TXN_ID);
    assert.equal(afterFin.transaction_currency, 'INR');
    assert.equal(afterFin.earnings_cents, 137500);
    assert.equal(afterFin.payout_earnings_cents, 1636);

    // Step 4: Direct RPC attempt with p_amount_cents = 0 cannot clobber known positive 177000
    await db.rpc('apply_purchase_and_adjustment', {
      p_transaction_id: TXN_ID,
      p_customer_id: CTM_ID,
      p_amount_cents: 0,
      p_purchase_status: 'paid',
      p_event_occurred_at: '2026-12-01T10:03:00Z',
    });
    assert.equal(db.state.purchases.get(TXN_ID).amount_cents, 177000);
    assert.equal(db.state.purchases.get(TXN_ID).status, 'completed');

    // Step 5: Refund adjustment cannot reset is_lifetime = true and does not wipe purchase_financials
    await webhookHandler.processEvent({
      event_id: 'evt_s2_adj_partial',
      event_type: 'adjustment.updated',
      occurred_at: '2026-12-01T10:05:00Z',
      data: {
        id: 'adj_s2_part_1',
        transaction_id: TXN_ID,
        customer_id: CTM_ID,
        action: 'refund',
        status: 'approved',
        type: 'partial',
        currency_code: 'INR',
        items: [{ id: 'ai_1', item_id: 'ti_1', type: 'partial', amount: '10000' }],
        totals: { total: '10000', currency_code: 'INR' },
        updated_at: '2026-12-01T10:05:00Z',
      },
    }, 'evt_s2_adj_partial', '2026-12-01T10:05:00Z', { db });
    assert.equal(db.state.purchases.get(TXN_ID).is_lifetime, true);
    assert.equal(db.state.purchase_financials.get(TXN_ID).earnings_cents, 137500);
  });

  test('Customer identity conflict on existing purchase rejects safely with ownership_conflict and preserves original purchase', async () => {
    const UID = 'aaaaaaaa-2222-4222-8222-aaaaaaaaaaa2';
    const TXN_ID = 'txn_cust_conflict_1';
    const db = createIntegrityDb({
      users: { tok: { id: UID, email: 'owner@example.com', email_confirmed_at: '2026-12-01T00:00:00Z' } },
      profiles: { [UID]: { id: UID, email: 'owner@example.com', display_id: 'VV-CC1' } },
      billing_customers: { ctm_orig_1: { paddle_customer_id: 'ctm_orig_1', user_id: UID } },
      purchases: {
        [TXN_ID]: {
          id: TXN_ID,
          user_id: UID,
          customer_id: 'ctm_orig_1',
          amount_cents: 2999,
          currency: 'USD',
          status: 'completed',
          product_id: PROD_VALVOICE,
          price_id: PRICE_LIFETIME,
          is_lifetime: true,
        },
      },
    });

    const res = await webhookHandler.processEvent({
      event_id: 'evt_cust_conflict_1',
      event_type: 'transaction.completed',
      occurred_at: '2026-12-01T12:00:00Z',
      data: {
        id: TXN_ID,
        customer_id: 'ctm_attacker_999',
        status: 'completed',
        currency_code: 'EUR',
        items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
        details: { totals: { total: '100', currency_code: 'EUR' } },
      },
    }, 'evt_cust_conflict_1', '2026-12-01T12:00:00Z', { db });

    assert.equal(res.status, 'processed');
    assert.equal(res.diagnostic, 'ownership_conflict');
    assert.equal(db.state.purchases.get(TXN_ID).customer_id, 'ctm_orig_1');
    assert.equal(db.state.purchases.get(TXN_ID).amount_cents, 2999);
    assert.equal(db.state.purchases.get(TXN_ID).currency, 'USD');
    assert.equal(db.state.purchase_financials.has(TXN_ID), false);
    const orphans = [...db.state.orphaned_billing_records.values()];
    assert.equal(orphans.length, 1);
    assert.equal(orphans[0].orphan_reason, 'ownership_conflict');
  });

  test('Webhook, /api/entitlements/claim, and /api/entitlements/sync produce consistent purchase & financial ledger state', async () => {
    const UID_A = 'aaaaaaaa-3333-4333-8333-aaaaaaaaaaa3';
    const UID_B = 'aaaaaaaa-4444-4444-8444-aaaaaaaaaaa4';
    const liveTxnA = {
      id: 'txn_claimconsistent1',
      customer_id: 'ctm_claim_1',
      status: 'completed',
      currency_code: 'GBP',
      billed_at: '2026-12-02T08:00:00Z',
      invoice_id: 'inv_claim_1',
      invoice_number: 'VV-GBP-1',
      custom_data: { valvoice_user_id: UID_A },
      customer: { email: 'claim@example.com' },
      items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      details: {
        totals: { subtotal: '2500', discount: '500', tax: '400', total: '2400', fee: '210', earnings: '2190', currency_code: 'GBP' },
        payout_totals: { subtotal: '3100', discount: '620', tax: '496', total: '2976', fee: '260', earnings: '2716', currency_code: 'USD', exchange_rate: '1.24000000', fee_rate: '0.050000' },
      },
    };

    const dbClaim = createIntegrityDb({
      users: { tok_a: { id: UID_A, email: 'claim@example.com', email_confirmed_at: '2026-12-01T00:00:00Z' } },
      profiles: { [UID_A]: { id: UID_A, email: 'claim@example.com', display_id: 'VV-CLM' } },
    });
    const paddleA = { getTransaction: async () => liveTxnA };
    const claimRes = await invokeHandler((req, res) => claimPurchase(req, res, { db: dbClaim, paddle: paddleA }), {
      method: 'POST',
      headers: { authorization: 'Bearer tok_a' },
      body: { transaction_id: 'txn_claimconsistent1' },
    });
    assert.equal(claimRes.status, 200);
    assert.equal(claimRes.body.tier, 'pro');

    const dbSync = createIntegrityDb({
      users: { tok_b: { id: UID_B, email: 'claim@example.com', email_confirmed_at: '2026-12-01T00:00:00Z' } },
      profiles: { [UID_B]: { id: UID_B, email: 'claim@example.com', display_id: 'VV-SYN' } },
    });
    const liveTxnB = structuredClone(liveTxnA);
    liveTxnB.custom_data = { valvoice_user_id: UID_B };
    const paddleB = {
      getTransaction: async () => liveTxnB,
      getCustomer: async () => ({ id: 'ctm_claim_1', email: 'claim@example.com' }),
      listCustomersByEmail: async () => [{ id: 'ctm_claim_1', email: 'claim@example.com' }],
      listSubscriptionsByCustomer: async () => [],
      listTransactionsByCustomer: async () => [liveTxnB],
      listAdjustmentsForTransaction: async () => [],
    };
    const syncRes = await invokeHandler((req, res) => syncUserEntitlements(req, res, { db: dbSync, paddle: paddleB }), {
      method: 'POST',
      headers: { authorization: 'Bearer tok_b' },
      body: {},
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.body.tier, 'pro');

    const pClaim = dbClaim.state.purchases.get('txn_claimconsistent1');
    const pSync = dbSync.state.purchases.get('txn_claimconsistent1');
    const fClaim = dbClaim.state.purchase_financials.get('txn_claimconsistent1');
    const fSync = dbSync.state.purchase_financials.get('txn_claimconsistent1');

    assert.equal(pClaim.currency, 'GBP');
    assert.equal(pSync.currency, 'GBP');
    assert.equal(pClaim.amount_cents, 2400);
    assert.equal(pSync.amount_cents, 2400);
    assert.equal(pClaim.billed_at, pSync.billed_at);
    assert.equal(pClaim.invoice_id, pSync.invoice_id);
    assert.equal(fClaim.earnings_cents, fSync.earnings_cents);
    assert.equal(fClaim.payout_earnings_cents, fSync.payout_earnings_cents);
    assert.equal(fClaim.payout_exchange_rate, fSync.payout_exchange_rate);
    assert.equal(fClaim.payout_fee_rate, fSync.payout_fee_rate);
  });

  test('Sync stops immediately on RPC ownership_conflict without processing adjustments or completing checkout session', async () => {
    const UID = 'aaaaaaaa-5555-4555-8555-aaaaaaaaaaa5';
    const TXN_ID = 'txn_syncconflict1';
    const SID = 'aaaaaaaa-6666-4666-8666-aaaaaaaaaaa6';
    const db = createIntegrityDb({
      users: { tok_sync_conf: { id: UID, email: 'owner@example.com', email_confirmed_at: '2026-12-01T00:00:00Z' } },
      profiles: { [UID]: { id: UID, email: 'owner@example.com', display_id: 'VV-SCN' } },
      purchases: {
        [TXN_ID]: {
          id: TXN_ID,
          user_id: null,
          customer_id: 'ctm_orig_sync',
          amount_cents: 2999,
          currency: 'USD',
          status: 'paid',
          product_id: PROD_VALVOICE,
          price_id: PRICE_LIFETIME,
          is_lifetime: true,
        },
      },
      checkout_sessions: {
        [SID]: {
          id: SID,
          user_id: UID,
          tier: 'lifetime',
          status: 'ready',
          paddle_customer_id: 'ctm_conflicting_sync',
          paddle_transaction_id: TXN_ID,
          created_at: '2026-12-01T00:00:00Z',
          updated_at: '2026-12-01T00:00:00Z',
        },
      },
    });

    const conflictingCompletedTxn = {
      id: TXN_ID,
      customer_id: 'ctm_conflicting_sync',
      status: 'completed',
      currency_code: 'EUR',
      custom_data: { supabase_user_id: UID },
      items: [{ price: { id: PRICE_LIFETIME, product_id: PROD_VALVOICE } }],
      details: { totals: { total: '100', currency_code: 'EUR' } },
      adjustments: [{
        id: 'adj_sync_conflict_1',
        transaction_id: TXN_ID,
        customer_id: 'ctm_conflicting_sync',
        action: 'refund',
        status: 'approved',
        type: 'partial',
        items: [{ id: 'ai_sc_1', item_id: 'ti_sc_1', type: 'partial', amount: '50' }],
        totals: { total: '50', currency_code: 'EUR' },
      }],
    };
    const paddle = {
      getTransaction: async () => conflictingCompletedTxn,
      getCustomer: async () => ({ id: 'ctm_conflicting_sync', email: 'owner@example.com' }),
      listCustomersByEmail: async () => [],
      listSubscriptionsByCustomer: async () => [],
      listTransactionsByCustomer: async () => [],
    };

    const syncRes = await invokeHandler((req, res) => syncUserEntitlements(req, res, { db, paddle }), {
      method: 'POST',
      headers: { authorization: 'Bearer tok_sync_conf' },
      body: { transaction_id: TXN_ID },
    });

    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.body.synced, false);
    assert.equal(syncRes.body.tier, 'free');
    assert.equal(syncRes.body.transaction_verification.transaction_id, TXN_ID);
    assert.equal(syncRes.body.transaction_verification.status, 'unauthorized');
    assert.equal(syncRes.body.transaction_verification.owned, false);
    assert.equal(db.state.adjustments.size, 0, 'Adjustments must not be processed after ownership_conflict');
    assert.equal(db.state.checkout_sessions.get(SID).status, 'ready', 'Checkout session must not complete on ownership_conflict');
    assert.equal(db.state.purchases.get(TXN_ID).customer_id, 'ctm_orig_sync');
    assert.equal(db.state.purchases.get(TXN_ID).amount_cents, 2999);
    assert.equal(db.state.purchase_financials.has(TXN_ID), false);

    // Also verify interim paid branch stops cleanly on RPC ownership_conflict
    const seen = new Map();
    const { reconcileLiveTransaction } = require('../api/entitlements/sync');
    const paidConflictRes = await reconcileLiveTransaction(
      { ...conflictingCompletedTxn, status: 'paid', adjustments: [] },
      { id: UID, email: 'owner@example.com', email_confirmed_at: '2026-12-01T00:00:00Z' },
      new Set(['ctm_conflicting_sync']),
      db,
      paddle,
      new Set(),
      seen
    );
    assert.deepEqual(paidConflictRes, { changed: false, status: 'unauthorized' });
    assert.equal(seen.get(TXN_ID), 'unauthorized');
    assert.equal(db.state.checkout_sessions.get(SID).status, 'ready');
  });
});
