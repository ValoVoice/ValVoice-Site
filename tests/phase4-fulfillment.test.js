/**
 * ValVoice Phase 4 — Payment Fulfillment, Reconciliation & Account Experience Tests
 *
 * Covers:
 *   - Webhook fulfillment of transaction.completed, subscription.created, subscription.activated
 *   - Duplicate event idempotency, active processing 503, and stale processing recovery
 *   - Retry after database failure
 *   - Concurrent same-timestamp subscription.created + subscription.activated (no duplicate entitlements)
 *   - Out-of-order transaction.completed before subscription.created (FK parent bootstrap)
 *   - Missing user association & unlinked fallback behavior
 *   - Subscription cancellation (period-end vs immediate), expiration, pause, and refund/adjustment
 *   - Server-side reconciliation (/api/entitlements/sync) & /api/account state builder
 *   - Phase B frontend account menu, account page, checkout success states & SEO favicon invariants
 */

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Set valid test environment before loading backend handlers
const { publicKey: TEST_PUB, privateKey: TEST_PRIV } = crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

Object.assign(process.env, {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  PADDLE_API_KEY: 'pdl_sdbx_test_fulfillment_api_key',
  PADDLE_CLIENT_TOKEN: 'test_mock_fulfillment_client_token',
  PADDLE_WEBHOOK_SECRET_KEY: 'test-webhook-secret-key',
  PADDLE_ENVIRONMENT: 'sandbox',
  PADDLE_PRICE_MONTHLY: 'pri_01m7jkc2ede35h66a782903snk',
  PADDLE_PRICE_ANNUAL: 'pri_01annual_test',
  PADDLE_PRICE_LIFETIME: 'pri_01lifetime_test',
  ED25519_PRIVATE_KEY_PEM: TEST_PRIV,
  ED25519_PUBLIC_KEY_PEM: TEST_PUB,
  ENTITLEMENT_TOKEN_TTL_SECONDS: '604800',
});

const webhookModule = require('../api/webhooks/paddle');
const syncModule = require('../api/entitlements/sync');
const claimModule = require('../api/entitlements/claim');
const accountModule = require('../api/account');
const { buildAccountSummary } = require('../lib/account');
const { verifyEntitlementToken } = require('../lib/token');
const { withErrorHandling } = require('../lib/http');

// ─────────────────────────────────────────────────────────────────────────────
// In-Memory Supabase Mock (enforces FK, unique PK, timestamps, and entitlement resolution)
// ─────────────────────────────────────────────────────────────────────────────

function createMockSupabase(seed = {}) {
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
    users: new Map(Object.entries(seed.users || {})),
    failNext: null, // optional hook: (table, method, queryStr, body) => Error|null
  };

  function cloneState() {
    const copy = {};
    for (const key of [
      'profiles', 'billing_customers', 'subscriptions', 'purchases', 'purchase_financials', 'adjustments',
      'entitlements', 'webhook_events', 'orphaned_billing_records', 'checkout_sessions', 'sync_rate_limits',
    ]) {
      copy[key] = new Map([...state[key].entries()].map(([k, v]) => [k, structuredClone(v)]));
    }
    return copy;
  }

  function restoreState(snap) {
    for (const [key, map] of Object.entries(snap)) {
      state[key].clear();
      for (const [k, v] of map.entries()) state[key].set(k, v);
    }
  }

  function runInTransaction(fn) {
    const snap = cloneState();
    try {
      return fn();
    } catch (err) {
      restoreState(snap);
      throw err;
    }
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
      if (key === 'order') {
        order = val;
        continue;
      }
      if (key === 'limit') {
        limit = parseInt(val, 10);
        continue;
      }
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
        const opts = val.slice(4, -1).split(',').map(s => s.trim());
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

  function getTableMap(table) {
    if (!state[table]) throw new Error(`Unknown table: ${table}`);
    return state[table];
  }

  function getPkField(table) {
    if (table === 'webhook_events') return 'event_id';
    if (table === 'billing_customers') return 'paddle_customer_id';
    if (table === 'sync_rate_limits') return 'user_id';
    return 'id';
  }

  async function query(table, method, queryStr = '', body = null, prefer = null) {
    if (state.failNext) {
      const err = state.failNext(table, method, queryStr, body);
      if (err) throw err;
    }

    const map = getTableMap(table);
    const pk = getPkField(table);
    const { filters, order, limit } = parseFilters(queryStr);

    if (method === 'GET') {
      let rows = [...map.values()].filter(r => matchesRow(r, filters));
      if (order) {
        const firstOrder = order.split(',')[0].split('.');
        const field = firstOrder[0];
        const desc = firstOrder[1] === 'desc';
        rows.sort((a, b) => {
          const av = a[field] ?? '';
          const bv = b[field] ?? '';
          return desc ? (bv > av ? 1 : bv < av ? -1 : 0) : (av > bv ? 1 : av < bv ? -1 : 0);
        });
      }
      if (limit) rows = rows.slice(0, limit);
      return rows.map(r => ({ ...r }));
    }

    if (method === 'POST') {
      if (table === 'purchases' && body.subscription_id) {
        if (!state.subscriptions.has(body.subscription_id)) {
          const fkErr = new Error(`insert or update on table "purchases" violates foreign key constraint "purchases_subscription_id_fkey"`);
          fkErr.status = 409;
          throw fkErr;
        }
      }
      const id = body[pk] || crypto.randomUUID();
      const existing = map.get(id);
      if (existing && (!prefer || !prefer.includes('resolution=merge-duplicates'))) {
        throw Object.assign(new Error(`Duplicate key on ${table}`), { status: 409 });
      }
      const nowIso = new Date().toISOString();
      const row = {
        ...(existing || {}),
        ...body,
        [pk]: id,
        created_at: existing?.created_at || body.created_at || nowIso,
        updated_at: body.updated_at || nowIso,
      };
      map.set(id, row);
      return prefer?.includes('return=representation') ? [{ ...row }] : null;
    }

    if (method === 'PATCH') {
      const updated = [];
      for (const [id, row] of map.entries()) {
        if (matchesRow(row, filters)) {
          const next = { ...row, ...body, updated_at: body.updated_at || new Date().toISOString() };
          map.set(id, next);
          updated.push({ ...next });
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

    throw new Error(`Unsupported method: ${method}`);
  }

  function authUserExists(uid) {
    if (!uid) return false;
    // In Phase 4 tests without users map populated, treat UUIDs as valid auth users unless explicitly seeded in deletedUsers
    if (seed.authUsers instanceof Set) return seed.authUsers.has(uid);
    return true;
  }

  async function rpc(fn, params = {}) {
    if (state.failNext) {
      const err = state.failNext('rpc:' + fn, 'POST', '', params);
      if (err) throw err;
    }

    const nowIso = new Date().toISOString();

    if (fn === 'reclaim_or_claim_webhook_event') {
      return runInTransaction(() => {
        const existing = state.webhook_events.get(params.p_event_id);
        const staleSecs = params.p_stale_after_seconds ?? 35;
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
          const cutoffMs = Date.now() - staleSecs * 1000;
          if (new Date(existing.updated_at).getTime() < cutoffMs) {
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

    if (fn === 'claim_webhook_event') {
      const existing = state.webhook_events.get(params.p_event_id);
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
        return 'processing';
      }
      if (existing.status === 'failed') {
        existing.attempts += 1;
        existing.status = 'processing';
        existing.error_message = null;
        existing.updated_at = nowIso;
        return 'processing';
      }
      return null;
    }

    if (fn === 'apply_subscription_state') {
      return runInTransaction(() => {
        const subId = params.p_subscription_id;
        const custId = params.p_customer_id;
        const status = (params.p_status || 'active').toLowerCase();
        const sub = state.subscriptions.get(subId) || null;
        const cust = state.billing_customers.get(custId) || null;
        const ent = [...state.entitlements.values()].find(e => e.source_type === 'subscription' && e.source_id === subId) || null;
        const candidateUserId = params.p_user_id && authUserExists(params.p_user_id) ? params.p_user_id : null;
        const effectiveUserId = sub?.user_id || cust?.user_id || candidateUserId || null;

        if (!cust && effectiveUserId) {
          state.billing_customers.set(custId, { paddle_customer_id: custId, user_id: effectiveUserId, email: params.p_customer_email || null });
        }

        if (sub && params.p_event_occurred_at && sub.last_event_occurred_at) {
          const inMs = new Date(params.p_event_occurred_at).getTime();
          const stMs = new Date(sub.last_event_occurred_at).getTime();
          if (inMs < stMs) {
            return [{ applied: false, outcome: 'stale_ignored', subscription_id: subId, resolved_user_id: effectiveUserId, subscription_status: sub.status, entitlement_status: ent?.status || null, orphaned: false }];
          }
          if (inMs === stMs && sub.status === 'canceled' && status !== 'canceled') {
            return [{ applied: false, outcome: 'stale_terminal_ignored', subscription_id: subId, resolved_user_id: effectiveUserId, subscription_status: sub.status, entitlement_status: ent?.status || null, orphaned: false }];
          }
          if (inMs === stMs && sub.status === 'active' && status === 'trialing') {
            return [{ applied: false, outcome: 'stale_downgrade_ignored', subscription_id: subId, resolved_user_id: effectiveUserId, subscription_status: sub.status, entitlement_status: ent?.status || null, orphaned: false }];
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
          if (status === 'active' && params.p_grant_entitlement !== false && periodEnd && new Date(periodEnd) > new Date()) {
            if (ent?.status === 'revoked' && !params.p_allow_reactivate_revoked) {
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
              entStatus = ent.status;
            }
          }
        }

        return [{ applied: true, outcome: 'applied', subscription_id: subId, resolved_user_id: effectiveUserId, subscription_status: status, entitlement_status: entStatus, orphaned: effectiveUserId === null }];
      });
    }

    if (fn === 'apply_purchase_and_adjustment') {
      return runInTransaction(() => {
        const txnId = params.p_transaction_id;
        let purchase = state.purchases.get(txnId) || null;
        const subId = params.p_subscription_id || purchase?.subscription_id || null;
        const sub = subId ? state.subscriptions.get(subId) : null;
        const custId = params.p_customer_id || purchase?.customer_id || sub?.customer_id || null;
        const cust = custId ? state.billing_customers.get(custId) : null;
        const effectiveUserId = purchase?.user_id || sub?.user_id || cust?.user_id || (params.p_user_id && authUserExists(params.p_user_id) ? params.p_user_id : null);

        if (purchase && params.p_customer_id && purchase.customer_id && params.p_customer_id !== purchase.customer_id) {
          state.orphaned_billing_records.set(crypto.randomUUID(), {
            entity_type: 'purchase',
            paddle_subscription_id: subId,
            paddle_customer_id: purchase.customer_id,
            paddle_transaction_id: txnId,
            original_user_id: purchase.user_id || null,
            orphan_reason: 'ownership_conflict',
            resolution_status: 'open',
          });
          return [{ applied: false, outcome: 'ownership_conflict', transaction_id: txnId, adjustment_id: params.p_adjustment_id || null, resolved_user_id: purchase.user_id || null, purchase_status: purchase.status || null, adjustment_status: null, entitlement_status: null }];
        }

        const inCurrency = params.p_currency ? String(params.p_currency).trim().toUpperCase().slice(0, 3) : null;
        const inPayoutCurrency = params.p_payout_currency ? String(params.p_payout_currency).trim().toUpperCase().slice(0, 3) : null;
        const incomingMs = params.p_event_occurred_at ? new Date(params.p_event_occurred_at).getTime() : null;
        const storedMs = purchase?.last_event_occurred_at ? new Date(purchase.last_event_occurred_at).getTime() : null;
        const purchaseStale = Boolean(purchase && incomingMs !== null && storedMs !== null && incomingMs < storedMs);

        if (purchase && !purchaseStale) {
          let nextStatus = params.p_purchase_status || purchase.status;
          if (!params.p_adjustment_id && ['refunded', 'disputed'].includes(purchase.status) && ['completed', 'paid', 'payment_failed'].includes(nextStatus)) {
            nextStatus = purchase.status;
          } else if (!params.p_adjustment_id && purchase.status === 'completed' && ['paid', 'payment_failed'].includes(nextStatus)) {
            nextStatus = purchase.status;
          }
          purchase.user_id = purchase.user_id || effectiveUserId;
          purchase.customer_id = purchase.customer_id || custId;
          purchase.customer_email = params.p_customer_email || purchase.customer_email;
          purchase.subscription_id = purchase.subscription_id || (!params.p_adjustment_id && sub ? subId : null);
          if (!params.p_adjustment_id && params.p_amount_cents != null && (params.p_amount_cents > 0 || (purchase.amount_cents ?? 0) <= 0)) {
            purchase.amount_cents = params.p_amount_cents;
          }
          if (!params.p_adjustment_id && inCurrency) {
            purchase.currency = inCurrency;
          }
          purchase.status = nextStatus;
          if (!params.p_adjustment_id && params.p_product_id) purchase.product_id = params.p_product_id;
          if (!params.p_adjustment_id && params.p_price_id) purchase.price_id = params.p_price_id;
          purchase.is_lifetime = Boolean(purchase.is_lifetime || (!params.p_adjustment_id && params.p_is_lifetime));
          purchase.invoice_number = params.p_invoice_number || purchase.invoice_number || null;
          purchase.invoice_id = params.p_invoice_id || purchase.invoice_id || null;
          purchase.receipt_url = params.p_receipt_url || purchase.receipt_url || null;
          purchase.billed_at = purchase.billed_at || params.p_billed_at || null;
          if (params.p_event_occurred_at && (!purchase.last_event_occurred_at || incomingMs >= storedMs)) {
            purchase.last_event_occurred_at = params.p_event_occurred_at;
          }
          purchase.updated_at = nowIso;
        } else if (!purchase && params.p_price_id && params.p_product_id && custId) {
          if (subId && !sub) {
            throw Object.assign(new Error(`Parent subscription ${subId} must exist before inserting purchase ${txnId}`), { status: 409 });
          }
          purchase = {
            id: txnId,
            user_id: effectiveUserId,
            customer_id: custId,
            customer_email: params.p_customer_email || null,
            subscription_id: subId,
            amount_cents: params.p_amount_cents ?? 0,
            currency: inCurrency || 'USD',
            status: params.p_purchase_status || 'completed',
            product_id: params.p_product_id,
            price_id: params.p_price_id,
            is_lifetime: Boolean(params.p_is_lifetime),
            invoice_number: params.p_invoice_number || null,
            invoice_id: params.p_invoice_id || null,
            receipt_url: params.p_receipt_url || null,
            billed_at: params.p_billed_at || null,
            last_event_occurred_at: params.p_event_occurred_at || null,
            created_at: nowIso,
            updated_at: nowIso,
          };
          state.purchases.set(txnId, purchase);
        }

        const hasFinPayload = Boolean(
          inCurrency || inPayoutCurrency ||
          params.p_amount_cents != null || params.p_subtotal_cents != null ||
          params.p_discount_cents != null || params.p_tax_cents != null ||
          params.p_fee_cents != null || params.p_earnings_cents != null ||
          params.p_payout_subtotal_cents != null || params.p_payout_discount_cents != null ||
          params.p_payout_tax_cents != null || params.p_payout_total_cents != null ||
          params.p_payout_fee_cents != null || params.p_payout_earnings_cents != null ||
          params.p_payout_exchange_rate != null || params.p_payout_fee_rate != null
        );
        if (purchase && !params.p_adjustment_id && !purchaseStale && hasFinPayload) {
          const prevFin = state.purchase_financials.get(txnId) || {};
          state.purchase_financials.set(txnId, {
            purchase_id: txnId,
            transaction_currency: inCurrency ?? prevFin.transaction_currency ?? null,
            gross_amount_cents: params.p_amount_cents != null && (params.p_amount_cents > 0 || (prevFin.gross_amount_cents ?? 0) <= 0) ? params.p_amount_cents : (prevFin.gross_amount_cents ?? null),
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
          });
        }

        if (params.p_adjustment_id) {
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
            occurred_at: params.p_event_occurred_at || nowIso,
            raw_items: params.p_adjustment_items || [],
          });
        }

        if (effectiveUserId) {
          if (params.p_entitlement_effect === 'grant_lifetime' && (!purchase || purchase.status === 'completed')) {
            const existingLife = [...state.entitlements.values()].find(e => e.source_type === 'lifetime' && e.source_id === txnId);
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
            }
          } else if (params.p_entitlement_effect === 'revoke') {
            for (const ent of state.entitlements.values()) {
              if ((ent.source_type === 'lifetime' && ent.source_id === txnId) ||
                  (params.p_revoke_subscription_entitlement && ent.source_type === 'subscription' && ent.source_id === subId)) {
                if (ent.status === 'active') ent.status = 'revoked';
              }
            }
          } else if (params.p_entitlement_effect === 'restore_from_reversal') {
            for (const ent of state.entitlements.values()) {
              if ((ent.source_type === 'lifetime' && ent.source_id === txnId && ent.status === 'revoked') ||
                  (ent.source_type === 'subscription' && ent.source_id === subId && ent.status === 'revoked' && sub?.status === 'active')) {
                ent.status = 'active';
              }
            }
          }
        }

        return [{
          applied: true,
          outcome: 'applied',
          transaction_id: txnId,
          adjustment_id: params.p_adjustment_id || null,
          resolved_user_id: effectiveUserId,
          purchase_status: purchase?.status || null,
          adjustment_status: params.p_adjustment_status || null,
          entitlement_status: null,
        }];
      });
    }

    if (fn === 'check_sync_cooldown') {
      return [{ allowed: true, run_full_paddle_sync: true, retry_after_seconds: 0, reason: 'ok' }];
    }

    if (fn === 'ensure_profile') {
      const uid = params.p_user_id;
      if (state.profiles.has(uid)) return state.profiles.get(uid);
      const u = state.users.get(uid);
      const prof = {
        id: uid,
        display_id: 'VV-TEST1234',
        email: u?.email || 'test@example.com',
        is_confirmed: Boolean(u?.email_confirmed_at),
      };
      state.profiles.set(uid, prof);
      return prof;
    }

    if (fn === 'get_effective_entitlement') {
      const uid = params.p_user_id;
      const now = new Date();
      const ents = [...state.entitlements.values()].filter(e => e.user_id === uid && e.status === 'active');
      const life = ents.find(e => e.is_lifetime);
      if (life) return [life];
      const sub = ents
        .filter(e => !e.is_lifetime && e.valid_until && new Date(e.valid_until) > now)
        .sort((a, b) => new Date(b.valid_until || 0) - new Date(a.valid_until || 0))[0];
      if (sub) return [sub];
      return [{ tier: 'free', is_lifetime: false, valid_until: null, status: 'active', source_type: 'default', source_id: null }];
    }

    throw new Error(`Unknown RPC: ${fn}`);
  }

  async function verifyUserToken(token) {
    const user = state.users.get(token);
    if (!user) throw Object.assign(new Error('Unauthorized'), { status: 401 });
    return user;
  }

  return { state, query, rpc, verifyUserToken };
}

function invokeHandler(fn, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const { Readable } = require('stream');
    const stream = body ? Readable.from([typeof body === 'string' ? body : JSON.stringify(body)]) : Readable.from([]);
    stream.method = method;
    stream.headers = headers;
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

// Sample real-shape Paddle events matching the ₹277.95 UPI Sandbox Pro Monthly transaction
const USER_ID = '0e192fc5-57bc-4f94-a9a9-ce705a431aae';
const SUB_ID = 'sub_01m7x32nctyzrt11wsb1es646d';
const TXN_ID = 'txn_01m7x30b4dvx4r9170evj5hnd2';
const CTM_ID = 'ctm_01m7wz9an2trgthmcwdpt1387b';
const FUTURE_END = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
const START_AT = new Date(Date.now() - 60 * 1000).toISOString();
const OCCURRED_SUB = new Date(Date.now() - 5000).toISOString();
const OCCURRED_TXN = new Date(Date.now() - 4000).toISOString();

function makeSubEvent(eventType, overrides = {}) {
  return {
    event_id: overrides.event_id || `evt_${eventType.replace('.', '_')}`,
    event_type: eventType,
    occurred_at: overrides.occurred_at || OCCURRED_SUB,
    data: {
      id: SUB_ID,
      customer_id: CTM_ID,
      status: overrides.status !== undefined ? overrides.status : 'active',
      custom_data: overrides.custom_data !== undefined ? overrides.custom_data : { supabase_user_id: USER_ID, tier: 'monthly' },
      current_billing_period: { starts_at: START_AT, ends_at: overrides.ends_at || FUTURE_END },
      scheduled_change: overrides.scheduled_change || null,
      canceled_at: overrides.canceled_at || null,
      management_urls: overrides.management_urls || null,
      items: [{
        price: {
          id: overrides.price_id || 'pri_01m7jkc2ede35h66a782903snk',
          product_id: 'pro_01m7jk5h34kfsq3n39tezz0qec',
          billing_cycle: { interval: overrides.interval || 'month', frequency: 1 },
        },
      }],
    },
  };
}

function makeTxnEvent(overrides = {}) {
  return {
    event_id: overrides.event_id || 'evt_txn_completed',
    event_type: overrides.event_type || 'transaction.completed',
    occurred_at: overrides.occurred_at || OCCURRED_TXN,
    data: {
      id: overrides.id || TXN_ID,
      status: overrides.status || 'completed',
      customer_id: CTM_ID,
      subscription_id: overrides.subscription_id !== undefined ? overrides.subscription_id : SUB_ID,
      custom_data: overrides.custom_data !== undefined ? overrides.custom_data : { supabase_user_id: USER_ID, tier: 'monthly' },
      details: { totals: { total: overrides.total || '27795', currency_code: overrides.currency || 'INR' } },
      invoice_number: '152975-10001',
      items: [{
        price: {
          id: overrides.price_id || 'pri_01m7jkc2ede35h66a782903snk',
          product_id: 'pro_01m7jk5h34kfsq3n39tezz0qec',
          billing_cycle: { interval: 'month', frequency: 1 },
        },
      }],
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Webhook Processing, Idempotency, Concurrency & Failure Recovery Tests
// ─────────────────────────────────────────────────────────────────────────────

describe('1. Webhook Fulfillment, Retries & Concurrency', () => {

  test('Successful processing of subscription.created + subscription.activated + transaction.completed yields 1 sub, 1 purchase, 1 entitlement', async () => {
    const db = createMockSupabase();
    const subCreated = makeSubEvent('subscription.created', { event_id: 'evt_sub_created' });
    const subActivated = makeSubEvent('subscription.activated', { event_id: 'evt_sub_activated' });
    const txnCompleted = makeTxnEvent({ event_id: 'evt_txn_done' });
    const paddle = { getSubscription: async () => subActivated.data, getCustomer: async () => ({ email: 'player@example.com' }) };

    // Simulate concurrent delivery (exact order from Nov 20 incident: activated, created, transaction.completed)
    await Promise.all([
      webhookModule.processEvent(subActivated, subActivated.event_id, subActivated.occurred_at, { db, paddle }),
      webhookModule.processEvent(subCreated, subCreated.event_id, subCreated.occurred_at, { db, paddle }),
      webhookModule.processEvent(txnCompleted, txnCompleted.event_id, txnCompleted.occurred_at, { db, paddle }),
    ]);

    assert.equal(db.state.subscriptions.size, 1);
    assert.equal(db.state.purchases.size, 1);
    assert.equal(db.state.entitlements.size, 1);

    const sub = db.state.subscriptions.get(SUB_ID);
    const purch = db.state.purchases.get(TXN_ID);
    const ent = [...db.state.entitlements.values()][0];

    assert.equal(sub.status, 'active');
    assert.equal(sub.user_id, USER_ID);
    assert.equal(purch.amount_cents, 27795);
    assert.equal(purch.currency, 'INR');
    assert.equal(purch.subscription_id, SUB_ID);
    assert.equal(ent.tier, 'pro');
    assert.equal(ent.status, 'active');

    for (const evt of db.state.webhook_events.values()) {
      assert.equal(evt.status, 'processed');
    }
  });

  test('Out-of-order transaction.completed arriving BEFORE subscription.created bootstraps FK parent without blocking activation', async () => {
    const db = createMockSupabase();
    const subActivated = makeSubEvent('subscription.activated', { event_id: 'evt_sub_act' });
    const txnCompleted = makeTxnEvent({ event_id: 'evt_txn_first' });
    const paddle = {
      getSubscription: async () => subActivated.data,
      getCustomer: async () => ({ email: 'player@example.com' }),
    };

    const r1 = await webhookModule.processEvent(txnCompleted, txnCompleted.event_id, txnCompleted.occurred_at, { db, paddle });
    assert.equal(r1.status, 'processed');
    assert.equal(db.state.purchases.size, 1);
    assert.equal(db.state.subscriptions.size, 1);
    // Bootstrapped parent must NOT set last_event_occurred_at so subscription.activated still grants entitlement
    assert.equal(db.state.subscriptions.get(SUB_ID).last_event_occurred_at, null);

    const r2 = await webhookModule.processEvent(subActivated, subActivated.event_id, subActivated.occurred_at, { db, paddle });
    assert.equal(r2.status, 'processed');
    assert.equal(db.state.entitlements.size, 1);
    assert.equal([...db.state.entitlements.values()][0].status, 'active');
  });

  test('Duplicate already-processed event is skipped without duplicating purchases or entitlements', async () => {
    const db = createMockSupabase();
    const evt = makeSubEvent('subscription.activated', { event_id: 'evt_dup_1' });

    const r1 = await webhookModule.processEvent(evt, evt.event_id, evt.occurred_at, { db });
    const r2 = await webhookModule.processEvent(evt, evt.event_id, evt.occurred_at, { db });

    assert.equal(r1.status, 'processed');
    assert.equal(r2.status, 'skipped_duplicate');
    assert.equal(db.state.entitlements.size, 1);
  });

  test('In-flight duplicate returns 503 while fresh, and stale processing lock (>35s) is reclaimed and processed', async () => {
    const nowMs = Date.now();
    const db = createMockSupabase({
      webhook_events: {
        evt_fresh_proc: {
          event_id: 'evt_fresh_proc',
          event_type: 'subscription.activated',
          status: 'processing',
          attempts: 1,
          updated_at: new Date(nowMs - 5000).toISOString(),
        },
        evt_stale_proc: {
          event_id: 'evt_stale_proc',
          event_type: 'subscription.activated',
          status: 'processing',
          attempts: 1,
          updated_at: new Date(nowMs - 120_000).toISOString(),
        },
      },
    });

    const freshEvt = makeSubEvent('subscription.activated', { event_id: 'evt_fresh_proc' });
    await assert.rejects(
      () => webhookModule.processEvent(freshEvt, freshEvt.event_id, freshEvt.occurred_at, { db, nowMs }),
      (err) => err.status === 503 && err.code === 'EVENT_IN_PROGRESS'
    );
    assert.equal(db.state.entitlements.size, 0);

    const staleEvt = makeSubEvent('subscription.activated', { event_id: 'evt_stale_proc' });
    const res = await webhookModule.processEvent(staleEvt, staleEvt.event_id, staleEvt.occurred_at, { db, nowMs });
    assert.equal(res.status, 'processed');
    assert.equal(db.state.webhook_events.get('evt_stale_proc').attempts, 2);
    assert.equal(db.state.webhook_events.get('evt_stale_proc').status, 'processed');
    assert.equal(db.state.entitlements.size, 1);
  });

  test('Retry after database failure marks event failed and succeeds on next delivery', async () => {
    const db = createMockSupabase();
    db.state.failNext = (table, method) => {
      if (table === 'rpc:apply_subscription_state' && method === 'POST') {
        return Object.assign(new Error('HTTP 403 permission denied'), { status: 403 });
      }
      return null;
    };

    const evt = makeSubEvent('subscription.activated', { event_id: 'evt_db_fail' });
    await assert.rejects(
      () => webhookModule.processEvent(evt, evt.event_id, evt.occurred_at, { db }),
      /permission denied/
    );
    assert.equal(db.state.webhook_events.get('evt_db_fail').status, 'failed');
    assert.equal(db.state.entitlements.size, 0);

    // DB recovered — clear failure hook and retry
    db.state.failNext = null;
    const retryRes = await webhookModule.processEvent(evt, evt.event_id, evt.occurred_at, { db });
    assert.equal(retryRes.status, 'processed');
    assert.equal(db.state.webhook_events.get('evt_db_fail').attempts, 2);
    assert.equal(db.state.entitlements.size, 1);
  });

  test('Missing user association records purchase without granting Pro entitlement', async () => {
    const db = createMockSupabase();
    const txn = makeTxnEvent({
      event_id: 'evt_no_user',
      subscription_id: null,
      custom_data: null,
      price_id: 'pri_01lifetime_test',
    });
    const res = await webhookModule.processEvent(txn, txn.event_id, txn.occurred_at, {
      db,
      paddle: { getCustomer: async () => ({ email: 'unregistered@example.com' }) },
    });
    assert.equal(res.status, 'processed');
    assert.equal(db.state.purchases.size, 1);
    assert.equal(db.state.purchases.get(TXN_ID).user_id, null);
    assert.equal(db.state.entitlements.size, 0);
  });

  test('Cancellation at period end preserves access until valid_until; immediate cancel and refund revoke immediately', async () => {
    const db = createMockSupabase();
    const act = makeSubEvent('subscription.activated', { event_id: 'evt_act' });
    await webhookModule.processEvent(act, act.event_id, act.occurred_at, { db });
    assert.equal([...db.state.entitlements.values()][0].status, 'active');

    // Scheduled cancel at period end via subscription.updated
    const cancelScheduled = makeSubEvent('subscription.updated', {
      event_id: 'evt_sched_cancel',
      occurred_at: new Date(Date.now() - 2000).toISOString(),
      status: 'active',
      scheduled_change: { action: 'cancel', effective_at: FUTURE_END },
    });
    await webhookModule.processEvent(cancelScheduled, cancelScheduled.event_id, cancelScheduled.occurred_at, { db });
    assert.equal(db.state.subscriptions.get(SUB_ID).cancel_at_period_end, true);
    assert.equal([...db.state.entitlements.values()][0].status, 'active');

    // Immediate cancellation revokes entitlement
    const cancelNow = makeSubEvent('subscription.canceled', {
      event_id: 'evt_cancel_now',
      occurred_at: new Date(Date.now() - 1000).toISOString(),
      status: 'canceled',
      ends_at: new Date(Date.now() - 1500).toISOString(),
    });
    await webhookModule.processEvent(cancelNow, cancelNow.event_id, cancelNow.occurred_at, { db });
    assert.equal([...db.state.entitlements.values()][0].status, 'revoked');

    // Full approved refund via Paddle Billing adjustment.created revokes purchase and subscription entitlement
    const db2 = createMockSupabase();
    await webhookModule.processEvent(makeSubEvent('subscription.activated', { event_id: 'evt_a2' }), 'evt_a2', OCCURRED_SUB, { db: db2 });
    await webhookModule.processEvent(makeTxnEvent({ event_id: 'evt_t2' }), 'evt_t2', OCCURRED_TXN, { db: db2, paddle: { getSubscription: async () => makeSubEvent('subscription.activated').data } });
    const refundEvt = {
      event_id: 'evt_refund',
      event_type: 'adjustment.created',
      occurred_at: new Date().toISOString(),
      data: {
        id: 'adj_refund_1',
        transaction_id: TXN_ID,
        subscription_id: SUB_ID,
        customer_id: CTM_ID,
        action: 'refund',
        status: 'approved',
        type: 'full',
        items: [{ id: 'adjitm_1', item_id: 'txnitm_1', type: 'full' }],
      },
    };
    await webhookModule.processEvent(refundEvt, refundEvt.event_id, refundEvt.occurred_at, { db: db2 });
    assert.equal(db2.state.purchases.get(TXN_ID).status, 'refunded');
    assert.equal([...db2.state.entitlements.values()][0].status, 'revoked');
  });

});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Sync Reconciliation & Account State Matrix Tests
// ─────────────────────────────────────────────────────────────────────────────

describe('2. Reconciliation (/api/entitlements/sync) & Account States (/api/account)', () => {

  test('Sync recovers missing purchase + subscription + Pro entitlement from live Paddle API', async () => {
    const userObj = { id: USER_ID, email: 'tester@gmail.com', email_confirmed_at: '2026-11-20T16:48:58Z' };
    const db = createMockSupabase({ users: { valid_jwt: userObj } });
    const liveSub = makeSubEvent('subscription.activated', {
      management_urls: { update_payment_method: 'https://sandbox-customer.paddle.com/update', cancel: 'https://sandbox-customer.paddle.com/cancel' },
    }).data;
    const liveTxn = makeTxnEvent().data;

    const paddle = {
      getTransaction: async () => liveTxn,
      getSubscription: async () => liveSub,
      getCustomer: async () => ({ id: CTM_ID, email: 'tester@gmail.com' }),
      listCustomersByEmail: async () => [{ id: CTM_ID, email: 'tester@gmail.com' }],
      listSubscriptionsByCustomer: async () => [liveSub],
      listTransactionsByCustomer: async () => [liveTxn],
    };

    const res = await invokeHandler(
      (req, r) => syncModule.syncUserEntitlements(req, r, { db, paddle }),
      { method: 'POST', headers: { authorization: 'Bearer valid_jwt' }, body: {} }
    );

    assert.equal(res.status, 200);
    assert.equal(res.body.tier, 'pro');
    assert.equal(res.body.synced, true);
    assert.equal(db.state.subscriptions.size, 1);
    assert.equal(db.state.purchases.size, 1);
    assert.equal(db.state.entitlements.size, 1);

    const verified = verifyEntitlementToken(res.body.token);
    assert.equal(verified.valid, true);
    assert.equal(verified.claims.tier, 'pro');
    assert.equal(res.body.account.entitlement.plan, 'pro_monthly');
    assert.equal(res.body.account.management.available, true);
  });

  test('buildAccountSummary handles Free, Pro Monthly, Pro Annual, Lifetime, Canceled-at-Period-End, Expired, Paused, and Sync Pending accurately', () => {
    const user = { id: USER_ID, email: 'tester@gmail.com', email_confirmed_at: '2026-11-20T00:00:00Z' };
    const profile = { id: USER_ID, display_id: 'VV-6U6QYRVC', email: 'tester@gmail.com', is_confirmed: true };
    const now = new Date('2026-11-28T00:00:00Z');
    const future = '2026-12-28T00:00:00Z';
    const past = '2026-11-01T00:00:00Z';

    // 1. Free Plan (never invents numeric quota)
    const freeSummary = buildAccountSummary({
      user, profile,
      effective: { tier: 'free', is_lifetime: false, valid_until: null },
      now,
    });
    assert.equal(freeSummary.entitlement.plan, 'free');
    assert.equal(freeSummary.entitlement.badge_label, 'FREE');
    assert.equal(freeSummary.quota.unlimited, false);
    assert.equal(freeSummary.quota.tracked_on_server, false);
    assert.equal(freeSummary.quota.weekly_limit, null);

    // 2. Pro Monthly (ephemeral portal session model -> management.available = true even with zero stored URLs)
    const proMonthly = buildAccountSummary({
      user, profile,
      effective: { tier: 'pro', is_lifetime: false, valid_until: future, source_id: SUB_ID },
      subscriptions: [{ id: SUB_ID, status: 'active', billing_cycle: 'monthly', current_period_end: future, cancel_at_period_end: false }],
      now,
    });
    assert.equal(proMonthly.entitlement.plan, 'pro_monthly');
    assert.equal(proMonthly.entitlement.renewal_date, future);
    assert.equal(proMonthly.management.available, true);
    assert.equal(proMonthly.management.uses_portal_session_api, true);
    assert.equal(proMonthly.management.update_payment_method_url, null);
    assert.equal(proMonthly.management.cancel_url, null);

    // 3. Pro Annual (never trusts or reflects stored management_urls)
    const proAnnual = buildAccountSummary({
      user, profile,
      effective: { tier: 'pro', is_lifetime: false, valid_until: '2027-11-28T00:00:00Z', source_id: SUB_ID },
      subscriptions: [{
        id: SUB_ID, status: 'active', billing_cycle: 'annual',
        current_period_end: '2027-11-28T00:00:00Z', cancel_at_period_end: false,
        management_urls: { cancel: 'https://sandbox-customer.paddle.com/cancel' },
      }],
      now,
    });
    assert.equal(proAnnual.entitlement.plan, 'pro_annual');
    assert.equal(proAnnual.entitlement.billing_interval, 'annual');
    assert.equal(proAnnual.management.available, true);
    assert.equal(proAnnual.management.update_payment_method_url, null);
    assert.equal(proAnnual.management.cancel_url, null);

    // 4. Lifetime Member (permanent access, no renewal date, no manage link)
    const lifetime = buildAccountSummary({
      user, profile,
      effective: { tier: 'pro', is_lifetime: true, valid_until: null, source_id: TXN_ID },
      now,
    });
    assert.equal(lifetime.entitlement.plan, 'lifetime');
    assert.equal(lifetime.entitlement.badge_label, 'LIFETIME');
    assert.equal(lifetime.entitlement.renewal_date, null);
    assert.equal(lifetime.management.available, false);

    // 5. Canceled at period end (retains Pro access until paid-through date)
    const canceledPeriodEnd = buildAccountSummary({
      user, profile,
      effective: { tier: 'pro', is_lifetime: false, valid_until: future, source_id: SUB_ID },
      subscriptions: [{ id: SUB_ID, status: 'active', billing_cycle: 'monthly', current_period_end: future, cancel_at_period_end: true }],
      now,
    });
    assert.equal(canceledPeriodEnd.entitlement.tier, 'pro');
    assert.equal(canceledPeriodEnd.entitlement.status, 'canceled_at_period_end');
    assert.equal(canceledPeriodEnd.entitlement.access_end_date, future);
    assert.equal(canceledPeriodEnd.entitlement.renewal_date, null);

    // 6. Expired subscription -> Free, no Pro access
    const expired = buildAccountSummary({
      user, profile,
      effective: { tier: 'free', is_lifetime: false, valid_until: null },
      subscriptions: [{ id: SUB_ID, status: 'canceled', billing_cycle: 'monthly', current_period_end: past, cancel_at_period_end: true }],
      now,
    });
    assert.equal(expired.entitlement.tier, 'free');
    assert.equal(expired.entitlement.status, 'canceled');

    // 7. Paused subscription -> Free
    const paused = buildAccountSummary({
      user, profile,
      effective: { tier: 'free', is_lifetime: false, valid_until: null },
      subscriptions: [{ id: SUB_ID, status: 'paused', billing_cycle: 'monthly', current_period_end: future }],
      now,
    });
    assert.equal(paused.entitlement.tier, 'free');
    assert.equal(paused.entitlement.status, 'paused');

    // 8. Completed purchase awaiting entitlement -> sync_pending
    const syncPending = buildAccountSummary({
      user, profile,
      effective: { tier: 'free', is_lifetime: false, valid_until: null },
      purchases: [{ id: TXN_ID, status: 'completed', amount_cents: 27795, currency: 'INR' }],
      now,
    });
    assert.equal(syncPending.entitlement.tier, 'free');
    assert.equal(syncPending.sync_state, 'sync_pending');
  });

  test('GET /api/account returns 401 without token and 200 for authenticated user', async () => {
    const userObj = { id: USER_ID, email: 'tester@gmail.com', email_confirmed_at: '2026-11-20T00:00:00Z' };
    const db = createMockSupabase({ users: { valid_jwt: userObj } });

    const unauth = await invokeHandler((req, r) => accountModule.getAccount(req, r, { db }), { method: 'GET' });
    assert.equal(unauth.status, 401);

    const ok = await invokeHandler((req, r) => accountModule.getAccount(req, r, { db }), {
      method: 'GET',
      headers: { authorization: 'Bearer valid_jwt' },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.authenticated, true);
    assert.equal(ok.body.entitlement.plan, 'free');
  });

});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Phase B Frontend Account UI & SEO Invariants
// ─────────────────────────────────────────────────────────────────────────────

describe('3. Phase B Account UI, Checkout Success States & Invariants', () => {
  const ROOT = path.join(__dirname, '..');

  test('account.html exists with complete favicon stack, theme-color, and auth/account scripts', () => {
    const html = fs.readFileSync(path.join(ROOT, 'account.html'), 'utf8');
    assert.ok(html.includes('href="/favicon.ico"'));
    assert.ok(html.includes('href="/favicon-48x48.png"'));
    assert.ok(html.includes('href="/favicon-96x96.png"'));
    assert.ok(html.includes('href="/favicon-192x192.png"'));
    assert.ok(html.includes('href="/apple-touch-icon.png"'));
    assert.ok(html.includes('name="theme-color" content="#f5192e"'));
    assert.ok(html.includes('href="/site.webmanifest"'));
    assert.ok(!html.includes('rel="icon" href="logo.png"'));
    assert.ok(html.includes('/js/valvoice-account.js'));
    assert.ok(html.includes('/js/valvoice-auth.js'));
  });

  test('vercel.json includes /account rewrite while preserving existing config', () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8'));
    assert.equal(cfg.framework, null);
    assert.ok(cfg.rewrites.some(r => r.source === '/account' && r.destination === '/account.html'));
    assert.ok(cfg.rewrites.some(r => r.source === '/checkout/success' && r.destination === '/checkout/success.html'));
  });

  test('checkout/success.html implements verifying, pending synchronization, activated, and attention states without client entitlement spoofing', () => {
    const html = fs.readFileSync(path.join(ROOT, 'checkout', 'success.html'), 'utf8');
    assert.ok(html.includes('showVerifying'));
    assert.ok(html.includes('showPending'));
    assert.ok(html.includes('showSuccess'));
    assert.ok(html.includes('showError'));
    assert.ok(html.includes('Recheck Status'));
    assert.ok(html.includes('Payment Received, Awaiting Entitlement Synchronization'));
    assert.ok(html.includes('Pro Access Activated'));
    assert.ok(!html.includes('Sync pending — your payment is confirmed and will be processed shortly'));
    assert.ok(!html.includes('localStorage.setItem'));
  });

  test('valvoice-account.js derives state from /api/account and /api/entitlements/sync and gates Manage Subscription on management.available', () => {
    const src = fs.readFileSync(path.join(ROOT, 'js', 'valvoice-account.js'), 'utf8');
    assert.ok(src.includes('/api/account'));
    assert.ok(src.includes('/api/entitlements/sync'));
    assert.ok(src.includes('mgmt?.available'));
    assert.ok(!src.includes('localStorage.setItem'));
    assert.ok(!src.includes('localStorage.getItem'));
  });

  test('style.css includes responsive account menu and membership card styles', () => {
    const css = fs.readFileSync(path.join(ROOT, 'style.css'), 'utf8');
    assert.ok(css.includes('.vv-account-trigger'));
    assert.ok(css.includes('.vv-account-dropdown'));
    assert.ok(css.includes('.vv-badge-pro'));
    assert.ok(css.includes('.vv-badge-lifetime'));
    assert.ok(css.includes('.vv-account-hero-card'));
  });

  test('header spacing, responsive mobile drawer, and top-right account trigger prevent overlap and email truncation', () => {
    const css = fs.readFileSync(path.join(ROOT, 'style.css'), 'utf8');
    const accountJs = fs.readFileSync(path.join(ROOT, 'js', 'valvoice-account.js'), 'utf8');

    // Header flex container has explicit gap and nav links stay single-line
    assert.match(css, /\.header-container\s*\{[^}]*gap:\s*clamp\(/is);
    assert.match(css, /nav\s+a\s*\{[^}]*white-space:\s*nowrap/is);
    assert.match(css, /\.vv-auth-indicator\s*\{[^}]*margin-right:\s*0/is);
    // Tablet/mobile drawer collapses cleanly by 992px before horizontal crowding
    const media992Block = css.slice(css.indexOf('@media (max-width: 992px)'), css.indexOf('@media (max-width: 600px)'));
    assert.match(media992Block, /nav\s+ul\s*\{[^}]*display:\s*none/is);
    assert.match(media992Block, /\.mobile-menu-btn\s*\{[^}]*display:\s*inline-flex/is);
    // Dropdown email wraps cleanly instead of clipping off-card, and mobile dropdown avoids left-edge clip
    assert.match(css, /\.vv-dropdown-email\s*\{[^}]*white-space:\s*normal/is);
    const media560Block = css.slice(css.indexOf('@media (max-width: 560px)'));
    assert.match(media560Block, /\.vv-account-dropdown\s*\{[^}]*right:\s*-48px/is);

    // Compact top-right trigger avoids long raw email truncation in navbar while preserving full email in title/dropdown
    assert.ok(accountJs.includes('>Account</span>'));
    assert.ok(accountJs.includes('title="Signed in as ${escapeHtml(email)}"'));
    assert.ok(!accountJs.includes("text: 'CHECKING'"));
  });

  test('Webhook and sync enrichment preserve non-USD currency, billed_at, invoice_id, and purchase_financials', async () => {
    const userObj = { id: USER_ID, email: 'eur@example.com', email_confirmed_at: '2026-11-20T16:48:58Z' };
    const db = createMockSupabase({ users: { valid_eur_jwt: userObj } });
    const subEvt = makeSubEvent('subscription.activated', { event_id: 'evt_eur_sub' });
    await webhookModule.processEvent(subEvt, subEvt.event_id, subEvt.occurred_at, { db });

    const basePaid = makeTxnEvent({
      event_id: 'evt_eur_paid',
      event_type: 'transaction.paid',
      occurred_at: '2026-11-21T00:00:00Z',
      currency: 'EUR',
      total: '450',
      status: 'paid',
    });
    const paidEvt = {
      ...basePaid,
      data: {
        ...basePaid.data,
        currency_code: 'EUR',
        details: { totals: { subtotal: '450', total: '450', currency_code: 'EUR' } },
      },
    };
    await webhookModule.processEvent(paidEvt, paidEvt.event_id, paidEvt.occurred_at, {
      db,
      paddle: { getSubscription: async () => subEvt.data },
    });

    const baseDone = makeTxnEvent({
      event_id: 'evt_eur_done',
      event_type: 'transaction.completed',
      occurred_at: '2026-11-21T00:01:00Z',
      currency: 'EUR',
      total: '450',
      status: 'completed',
    });
    const completedEvt = {
      ...baseDone,
      data: {
        ...baseDone.data,
        currency_code: 'EUR',
        billed_at: '2026-11-21T00:00:15Z',
        invoice_id: 'inv_eur_1',
        details: {
          totals: { subtotal: '450', discount: '0', tax: '0', total: '450', fee: '40', earnings: '410', currency_code: 'EUR' },
          payout_totals: { total: '475', fee: '42', earnings: '433', currency_code: 'USD', exchange_rate: '1.05500000', fee_rate: '0.050000' },
        },
      },
    };
    await webhookModule.processEvent(completedEvt, completedEvt.event_id, completedEvt.occurred_at, {
      db,
      paddle: { getSubscription: async () => subEvt.data },
    });

    const purch = db.state.purchases.get(TXN_ID);
    const fin = db.state.purchase_financials.get(TXN_ID);
    assert.equal(purch.currency, 'EUR');
    assert.equal(purch.amount_cents, 450);
    assert.equal(purch.billed_at, '2026-11-21T00:00:15Z');
    assert.equal(purch.invoice_id, 'inv_eur_1');
    assert.equal(fin.transaction_currency, 'EUR');
    assert.equal(fin.earnings_cents, 410);
    assert.equal(fin.payout_earnings_cents, 433);
  });

  test('Upstream Supabase/Paddle 4xx and timeouts return sanitized 502/503 without leaking paths while local 4xx stay intact', async () => {
    const invokeWrapped = (handler) => new Promise((resolve) => {
      const req = { method: 'POST', url: '/api/webhooks/paddle', headers: {} };
      const headers = {};
      let body = '';
      const res = {
        statusCode: 200,
        setHeader(k, v) { headers[k.toLowerCase()] = v; },
        end(chunk) {
          if (chunk) body += chunk;
          resolve({ status: res.statusCode, headers, body: JSON.parse(body), raw: body });
        },
      };
      withErrorHandling(handler)(req, res);
    });

    const origErr = console.error;
    const logged = [];
    console.error = (...args) => logged.push(args);
    try {
      // Upstream Supabase 403 -> sanitized 502 (does not leak internal REST RPC path or status 403)
      const supa403Res = await invokeWrapped(async () => {
        throw Object.assign(
          new Error('[Supabase] HTTP 403 on POST /rest/v1/rpc/reclaim_or_claim_webhook_event'),
          { status: 403, isUpstreamError: true, upstreamService: 'supabase' }
        );
      });
      assert.equal(supa403Res.status, 502);
      assert.equal(supa403Res.body.error, 'Upstream service unavailable. Please try again shortly.');
      assert.ok(!supa403Res.raw.includes('/rest/v1/rpc'));
      assert.ok(!supa403Res.raw.includes('Supabase'));

      // Upstream Paddle 429/timeout -> sanitized 503
      const paddleTimeoutRes = await invokeWrapped(async () => {
        throw Object.assign(
          new Error('[Paddle] Request timeout: GET /subscriptions/sub_secret'),
          { isTimeout: true, isUpstreamError: true, upstreamService: 'paddle', code: 'PADDLE_TIMEOUT' }
        );
      });
      assert.equal(paddleTimeoutRes.status, 503);
      assert.equal(paddleTimeoutRes.body.code, 'PADDLE_TIMEOUT');
      assert.ok(!paddleTimeoutRes.raw.includes('sub_secret'));

      // Intentional local client 400/401/403/404/409 remain intact
      for (const localStatus of [400, 401, 403, 404, 409]) {
        const localRes = await invokeWrapped(async () => {
          throw Object.assign(new Error(`Validation error ${localStatus}`), { status: localStatus });
        });
        assert.equal(localRes.status, localStatus);
        assert.equal(localRes.body.error, `Validation error ${localStatus}`);
      }

      // Server-side console.error captured sanitized upstream status details for ops
      assert.ok(logged.length >= 2);
      assert.equal(logged[0][1].upstreamStatus, 403);
      assert.equal(logged[0][1].upstreamService, 'supabase');
    } finally {
      console.error = origErr;
    }
  });

  test('Adjustment lookup failure during transaction.completed marks event failed and succeeds on retry', async () => {
    const db = createMockSupabase();
    let failAdjustments = true;
    const baseQuery = db.query.bind(db);
    db.query = async (table, method, queryStr, body, prefer) => {
      if (table === 'adjustments' && method === 'GET' && failAdjustments) {
        throw Object.assign(new Error('[Supabase] HTTP 503 on GET /rest/v1/adjustments'), {
          status: 503,
          isUpstreamError: true,
          upstreamService: 'supabase',
        });
      }
      return baseQuery(table, method, queryStr, body, prefer);
    };

    const subEvt = makeSubEvent('subscription.activated', { event_id: 'evt_adj_sub' });
    const txnEvt = makeTxnEvent({ event_id: 'evt_adj_fail', occurred_at: '2026-11-21T00:01:00Z' });

    await assert.rejects(
      () => webhookModule.processEvent(txnEvt, txnEvt.event_id, txnEvt.occurred_at, {
        db,
        paddle: { getSubscription: async () => subEvt.data },
      }),
      /HTTP 503/
    );
    assert.equal(db.state.webhook_events.get('evt_adj_fail').status, 'failed');
    assert.equal(db.state.entitlements.size, 0);

    // Next retry succeeds once adjustments query recovers
    failAdjustments = false;
    const retryRes = await webhookModule.processEvent(txnEvt, txnEvt.event_id, txnEvt.occurred_at, {
      db,
      paddle: { getSubscription: async () => subEvt.data },
    });
    assert.equal(retryRes.status, 'processed');
    assert.equal(db.state.webhook_events.get('evt_adj_fail').attempts, 2);
    assert.equal(db.state.entitlements.size, 1);
  });

  test('ensureParentSubscriptionForTransaction failure retries cleanly while preserving stale and conflict outcomes', async () => {
    const db = createMockSupabase();
    const baseRpc = db.rpc.bind(db);
    let mode = 'unapplied_failure';
    db.rpc = async (fn, params) => {
      if (fn === 'apply_subscription_state') {
        if (mode === 'unapplied_failure') {
          return [{ applied: false, outcome: 'unexpected_lock_failure', subscription_id: params.p_subscription_id }];
        }
        if (mode === 'stale') {
          return [{ applied: false, outcome: 'stale_paddle_updated_ignored', subscription_id: params.p_subscription_id }];
        }
        if (mode === 'conflict') {
          return [{ applied: false, outcome: 'ownership_conflict', subscription_id: params.p_subscription_id, resolved_user_id: USER_ID }];
        }
      }
      return baseRpc(fn, params);
    };

    const subEvt = makeSubEvent('subscription.activated', { event_id: 'evt_parent_sub' });
    const txnEvt = makeTxnEvent({ event_id: 'evt_parent_fail', occurred_at: '2026-11-21T00:01:00Z' });

    // 1. Unexpected non-applied RPC result must fail & trigger webhook retry (never silently 'processed')
    await assert.rejects(
      () => webhookModule.processEvent(txnEvt, txnEvt.event_id, txnEvt.occurred_at, {
        db,
        paddle: { getSubscription: async () => subEvt.data },
      }),
      /could not be applied/
    );
    assert.equal(db.state.webhook_events.get('evt_parent_fail').status, 'failed');
    assert.equal(db.state.purchases.size, 0);

    // 2. Ownership conflict is preserved cleanly with ownership_conflict diagnostic (no silent Pro or infinite retry)
    mode = 'conflict';
    const conflictRes = await webhookModule.processEvent(txnEvt, txnEvt.event_id, txnEvt.occurred_at, {
      db,
      paddle: { getSubscription: async () => subEvt.data },
    });
    assert.equal(conflictRes.status, 'processed');
    assert.equal(conflictRes.diagnostic, 'ownership_conflict');
    assert.equal(db.state.purchases.size, 0);

    // 3. Legitimate stale outcome (on an existing parent subscription) preserves purchase persistence with diagnostic
    db.state.subscriptions.set(subEvt.data.id, {
      id: subEvt.data.id,
      user_id: USER_ID,
      customer_id: subEvt.data.customer_id,
      status: 'active',
      current_period_end: subEvt.data.current_billing_period.ends_at,
    });
    mode = 'stale';
    const staleTxnEvt = makeTxnEvent({ event_id: 'evt_parent_stale', id: 'txn_01stale_parent', occurred_at: '2026-11-21T00:02:00Z' });
    const staleRes = await webhookModule.processEvent(staleTxnEvt, staleTxnEvt.event_id, staleTxnEvt.occurred_at, {
      db,
      paddle: { getSubscription: async () => subEvt.data },
    });
    assert.equal(staleRes.status, 'processed');
    assert.equal(staleRes.diagnostic, 'parent_sub:stale_paddle_updated_ignored');
    assert.equal(db.state.purchases.has('txn_01stale_parent'), true);
  });

  test('Unresolvable Lifetime purchase creates open orphan record and resolves upon /api/entitlements/claim', async () => {
    const db = createMockSupabase();
    const billingEmail = 'unlinked-buyer@example.com';
    const txn = makeTxnEvent({
      event_id: 'evt_life_unlinked',
      subscription_id: null,
      custom_data: null,
      price_id: 'pri_01lifetime_test',
      customer_id: 'ctm_01unlinked_life',
    });

    const res = await webhookModule.processEvent(txn, txn.event_id, txn.occurred_at, {
      db,
      paddle: { getCustomer: async () => ({ id: 'ctm_01unlinked_life', email: billingEmail }) },
    });
    assert.equal(res.status, 'processed');
    assert.equal(res.diagnostic, 'unresolvable_user');
    assert.equal(db.state.purchases.get(TXN_ID).user_id, null);
    assert.equal(db.state.entitlements.size, 0);

    const orphansOpen = [...db.state.orphaned_billing_records.values()];
    assert.equal(orphansOpen.length, 1);
    assert.equal(orphansOpen[0].entity_type, 'purchase');
    assert.equal(orphansOpen[0].paddle_transaction_id, TXN_ID);
    assert.equal(orphansOpen[0].orphan_reason, 'unresolvable_user');
    assert.equal(orphansOpen[0].resolution_status, 'open');

    // User subsequently signs up with the matching confirmed email and claims via /api/entitlements/claim
    db.state.profiles.set(USER_ID, {
      id: USER_ID,
      display_id: 'VV-ORPHANFIX',
      email: billingEmail,
      is_confirmed: true,
    });
    db.verifyUserToken = async () => ({
      id: USER_ID,
      email: billingEmail,
      email_confirmed_at: '2026-12-15T00:00:00Z',
    });

    const claimResp = await new Promise((resolve) => {
      const req = {
        method: 'POST',
        url: '/api/entitlements/claim',
        headers: { authorization: 'Bearer mock_jwt' },
        on(ev, cb) {
          if (ev === 'data') cb(Buffer.from(JSON.stringify({ transaction_id: TXN_ID })));
          if (ev === 'end') cb();
        },
      };
      let raw = '';
      const resObj = {
        statusCode: 200,
        setHeader() {},
        end(c) {
          if (c) raw += c;
          resolve({ status: resObj.statusCode, body: JSON.parse(raw) });
        },
      };
      claimModule.claimPurchase(req, resObj, {
        db,
        paddle: {
          getTransaction: async () => ({
            ...txn.data,
            customer: { email: billingEmail },
            adjustments: [],
          }),
          getCustomer: async () => ({ id: 'ctm_01unlinked_life', email: billingEmail }),
          getPrice: async () => ({ id: 'pri_01lifetime_test', product_id: PROD_ID }),
        },
      });
    });

    assert.equal(claimResp.status, 200);
    assert.equal(claimResp.body.claimed, true);
    assert.equal(claimResp.body.tier, 'pro');
    assert.equal(claimResp.body.is_lifetime, true);

    const orphansAfter = [...db.state.orphaned_billing_records.values()];
    assert.equal(orphansAfter.length, 1);
    assert.equal(orphansAfter[0].resolution_status, 'resolved');
    assert.equal(orphansAfter[0].resolved_by, 'claim_endpoint');
  });
});
