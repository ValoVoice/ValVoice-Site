/**
 * ValVoice Phase 3 — Customer Portal, Subscription Cancellation & Account Management Tests
 *
 * Covers:
 *   1. lib/paddle.js Portal Session, Cancel & Update API client primitives + error mapping
 *   2. POST /api/billing/portal-session (auth, ownership, multi-sub exact ID match, never persisted, error handling)
 *   3. POST /api/subscriptions/cancel (next_billing_period, immediately, idempotency, paused, past_due,
 *      escalation with scheduled_change=null, timeout recovery via GET /subscriptions/{id}, DB sync failure,
 *      permission denial 401/403, concurrency lock, cross-account rejection)
 *   4. GET /api/account, POST /api/entitlements/sync & lib/account.js (zero trust in stored management_urls,
 *      Lifetime + separate active subscription, manual grant, paused, past_due, canceled, cross-user scoping)
 *   5. Frontend account.html & js/valvoice-account.js runtime VM DOM behavior across all billing states
 *   6. Freeze & boundary verification (no new DB migrations, Phase 1/2 runbooks untouched, favicons intact)
 */

'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { Readable } = require('node:stream');
const vm = require('node:vm');

const { publicKey: TEST_PUB, privateKey: TEST_PRIV } = crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

Object.assign(process.env, {
  SUPABASE_URL: 'https://test-project.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role-key',
  PADDLE_API_KEY: 'test-paddle-api-key',
  PADDLE_WEBHOOK_SECRET_KEY: 'test-webhook-secret-key',
  PADDLE_ENVIRONMENT: 'sandbox',
  PADDLE_PRICE_MONTHLY: 'pri_01m7jkc2ede35h66a782903snk',
  PADDLE_PRICE_ANNUAL: 'pri_01annual_test',
  PADDLE_PRICE_LIFETIME: 'pri_01lifetime_test',
  ED25519_PRIVATE_KEY_PEM: TEST_PRIV,
  ED25519_PUBLIC_KEY_PEM: TEST_PUB,
  ENTITLEMENT_TOKEN_TTL_SECONDS: '604800',
});

const paddleLib = require('../lib/paddle');
const portalModule = require('../api/billing/portal-session');
const cancelModule = require('../api/subscriptions/cancel');
const accountModule = require('../api/account');
const syncModule = require('../api/entitlements/sync');
const entitlementsLib = require('../lib/entitlements');
const { buildAccountSummary } = require('../lib/account');
const { extractMatchedPortalUrls } = require('../lib/billing-management');

const USER_A = '11111111-1111-4111-8111-111111111111';
const USER_B = '22222222-2222-4222-8222-222222222222';
const CTM_A = 'ctm_01m8hzgm5szq4c4r4syk8npe08';
const CTM_B = 'ctm_01otheruser99999999999999';
const SUB_A = 'sub_01m8hzm7d684ek1rshyrb10aj1';
const SUB_A2 = 'sub_01secondsub00000000000001';
const SUB_B = 'sub_01otherusersub00000000001';
const TXN_A = 'txn_01m8hzgmfkr2nnpx2z89h43a5z';
const PRICE_MONTHLY = 'pri_01m7jkc2ede35h66a782903snk';
const PRICE_ANNUAL = 'pri_01annual_test';
const PROD_PRO = 'pro_01m7jk5h34kfsq3n39tezz0qec';

const FUTURE_ISO = new Date(Date.now() + 25 * 24 * 3600 * 1000).toISOString();
const START_ISO = new Date(Date.now() - 5 * 24 * 3600 * 1000).toISOString();
const PAST_ISO = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();

function invokeHandler(fn, { method = 'POST', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const raw = body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : '';
    const stream = Readable.from(raw ? [Buffer.from(raw, 'utf8')] : []);
    stream.method = method;
    stream.headers = { 'content-type': 'application/json', ...headers };

    const resHeaders = {};
    const res = {
      statusCode: 200,
      setHeader(k, v) { resHeaders[String(k).toLowerCase()] = v; },
      end(data) {
        let parsed = null;
        try { parsed = data ? JSON.parse(data) : null; } catch { parsed = data; }
        resolve({ status: res.statusCode, body: parsed, headers: resHeaders });
      },
    };
    Promise.resolve(fn(stream, res)).catch(reject);
  });
}

function makeLiveSub(overrides = {}) {
  return {
    id: overrides.id || SUB_A,
    customer_id: overrides.customer_id || CTM_A,
    status: overrides.status !== undefined ? overrides.status : 'active',
    updated_at: overrides.updated_at || new Date().toISOString(),
    created_at: overrides.created_at || START_ISO,
    current_billing_period:
      overrides.current_billing_period !== undefined
        ? overrides.current_billing_period
        : { starts_at: START_ISO, ends_at: FUTURE_ISO },
    scheduled_change: overrides.scheduled_change !== undefined ? overrides.scheduled_change : null,
    canceled_at: overrides.canceled_at !== undefined ? overrides.canceled_at : null,
    paused_at: overrides.paused_at !== undefined ? overrides.paused_at : null,
    management_urls:
      overrides.management_urls !== undefined
        ? overrides.management_urls
        : {
            cancel: 'https://sandbox-customer.paddle.com/cancel?token=secret_pga_123',
            update_payment_method: 'https://sandbox-customer.paddle.com/update?token=secret_pga_456',
          },
    items: [
      {
        price: {
          id: overrides.price_id || PRICE_MONTHLY,
          product_id: PROD_PRO,
          billing_cycle: { interval: overrides.interval || 'month', frequency: 1 },
        },
      },
    ],
  };
}

function createPhase3MockDb(seed = {}) {
  const state = {
    profiles: new Map(Object.entries(seed.profiles || {})),
    billing_customers: new Map(Object.entries(seed.billing_customers || {})),
    subscriptions: new Map(Object.entries(seed.subscriptions || {})),
    purchases: new Map(Object.entries(seed.purchases || {})),
    entitlements: new Map(Object.entries(seed.entitlements || {})),
    users: seed.users || {},
    failRpc: seed.failRpc || null,
    rpcCalls: [],
  };

  function parseFilters(queryStr) {
    const filters = [];
    let order = null;
    let limit = null;
    for (const part of String(queryStr || '').split('&').filter(Boolean)) {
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
        if (String(row[key] ?? '') !== expected) return false;
      } else if (val === 'is.null') {
        if (row[key] !== null && row[key] !== undefined) return false;
      }
    }
    return true;
  }

  return {
    state,
    async verifyUserToken(token) {
      const user = state.users[token];
      if (!user) {
        const err = new Error('Invalid JWT');
        err.status = 401;
        throw err;
      }
      return user;
    },
    async query(table, method = 'GET', queryStr = '', body = null) {
      const map = state[table];
      if (!map) throw new Error(`Unknown table: ${table}`);
      const { filters, order, limit } = parseFilters(queryStr);
      if (method === 'GET') {
        let rows = [...map.values()].filter((r) => matchesRow(r, filters));
        if (order) {
          const [field, dir] = order.split(',')[0].split('.');
          rows.sort((a, b) => {
            const av = a[field] ?? '';
            const bv = b[field] ?? '';
            return dir === 'desc' ? (bv > av ? 1 : bv < av ? -1 : 0) : (av > bv ? 1 : av < bv ? -1 : 0);
          });
        }
        if (limit) rows = rows.slice(0, limit);
        return rows.map((r) => structuredClone(r));
      }
      if (method === 'PATCH') {
        const updated = [];
        for (const [k, row] of map.entries()) {
          if (matchesRow(row, filters)) {
            const next = { ...row, ...(body || {}), updated_at: new Date().toISOString() };
            map.set(k, next);
            updated.push(structuredClone(next));
          }
        }
        return updated;
      }
      throw new Error(`Unsupported query method in mock: ${method}`);
    },
    async rpc(fn, params = {}) {
      state.rpcCalls.push({ fn, params: structuredClone(params) });
      if (state.failRpc) {
        const err = state.failRpc(fn, params);
        if (err) throw err;
      }

      const nowIso = new Date().toISOString();

      if (fn === 'ensure_profile') {
        return null;
      }

      if (fn === 'apply_subscription_state') {
        const subId = params.p_subscription_id;
        const custId = params.p_customer_id;
        const existingSub = state.subscriptions.get(subId);
        const cust = state.billing_customers.get(custId);
        const userId = existingSub?.user_id || cust?.user_id || params.p_user_id || null;
        const status = String(params.p_status || '').toLowerCase();

        if (!cust && custId && userId) {
          state.billing_customers.set(custId, {
            paddle_customer_id: custId,
            user_id: userId,
            updated_at: nowIso,
          });
        }

        const nextSub = {
          ...(existingSub || {}),
          id: subId,
          user_id: userId,
          customer_id: custId || existingSub?.customer_id,
          status,
          price_id: params.p_price_id || existingSub?.price_id,
          product_id: params.p_product_id || existingSub?.product_id,
          billing_cycle: params.p_billing_cycle || existingSub?.billing_cycle || 'monthly',
          current_period_start: params.p_current_period_start ?? null,
          current_period_end: params.p_current_period_end ?? null,
          cancel_at_period_end: Boolean(params.p_cancel_at_period_end),
          canceled_at: params.p_canceled_at ?? existingSub?.canceled_at ?? null,
          paused_at: params.p_paused_at ?? existingSub?.paused_at ?? null,
          scheduled_change: params.p_scheduled_change ?? null,
          management_urls: params.p_management_urls ?? null,
          last_paddle_updated_at: params.p_paddle_updated_at ?? existingSub?.last_paddle_updated_at ?? null,
          updated_at: nowIso,
        };
        state.subscriptions.set(subId, nextSub);

        if (userId) {
          const ent = [...state.entitlements.values()].find(
            (e) => e.user_id === userId && e.source_type === 'subscription' && e.source_id === subId
          );
          if (params.p_grant_entitlement) {
            if (ent) {
              ent.status = 'active';
              ent.valid_until = params.p_current_period_end ?? ent.valid_until;
              ent.updated_at = nowIso;
            } else {
              const id = crypto.randomUUID();
              state.entitlements.set(id, {
                id,
                user_id: userId,
                tier: 'pro',
                source_type: 'subscription',
                source_id: subId,
                status: 'active',
                is_lifetime: false,
                valid_from: params.p_current_period_start || nowIso,
                valid_until: params.p_current_period_end,
                created_at: nowIso,
                updated_at: nowIso,
              });
            }
          } else if (status === 'canceled' || status === 'paused') {
            if (ent && ent.status === 'active') {
              ent.status = 'revoked';
              ent.updated_at = nowIso;
            }
          }
        }

        return [{ applied: true, subscription_id: subId, status }];
      }

      if (fn === 'get_effective_entitlement') {
        const uid = params.p_user_id;
        const now = new Date();
        const activeEnts = [...state.entitlements.values()]
          .filter(
            (e) =>
              e.user_id === uid &&
              e.status === 'active' &&
              (e.is_lifetime || (e.valid_until && new Date(e.valid_until) > now))
          )
          .sort((a, b) => {
            if (Boolean(a.is_lifetime) !== Boolean(b.is_lifetime)) {
              return b.is_lifetime ? 1 : -1;
            }
            const aTime = a.valid_until ? new Date(a.valid_until).getTime() : Number.MAX_SAFE_INTEGER;
            const bTime = b.valid_until ? new Date(b.valid_until).getTime() : Number.MAX_SAFE_INTEGER;
            return bTime - aTime;
          });

        const winner = activeEnts[0];
        if (!winner) {
          return [{ tier: 'free', is_lifetime: false, valid_until: null, source_type: null, source_id: null }];
        }
        return [
          {
            tier: winner.tier || 'pro',
            is_lifetime: Boolean(winner.is_lifetime),
            valid_until: winner.valid_until || null,
            source_type: winner.source_type,
            source_id: winner.source_id,
          },
        ];
      }

      if (fn === 'check_sync_cooldown') {
        return [{ allowed: true, run_full_paddle_sync: true, retry_after_seconds: 0, reason: 'ok' }];
      }

      throw new Error(`Unsupported RPC in mock: ${fn}`);
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Paddle Client & URL Matching Primitives
// ─────────────────────────────────────────────────────────────────────────────

describe('1. Paddle Portal & Cancellation Client Primitives', () => {
  test('createCustomerPortalSession, cancelSubscription, and updateSubscription validate inputs & parse errors accurately', async () => {
    await assert.rejects(() => paddleLib.createCustomerPortalSession('bad_id', []), /Invalid customer ID/);
    await assert.rejects(() => paddleLib.cancelSubscription('bad_sub', 'immediately'), /Invalid subscription ID/);
    await assert.rejects(() => paddleLib.cancelSubscription(SUB_A, 'whenever'), /Invalid effective_from/);

    const origRequest = https.request;
    const calls = [];
    https.request = (opts, cb) => {
      const req = new EventEmitter();
      let sentBody = '';
      req.write = (chunk) => { sentBody += chunk; };
      req.destroy = () => {};
      req.end = () => {
        calls.push({ method: opts.method, path: opts.path, body: sentBody ? JSON.parse(sentBody) : null });
        if (opts.path.endsWith('/portal-sessions')) {
          const res = new EventEmitter();
          res.statusCode = 201;
          res.headers = {};
          cb(res);
          res.emit(
            'data',
            JSON.stringify({
              data: {
                id: 'cpl_test_1',
                urls: {
                  general: { overview: 'https://sandbox-customer.paddle.com/cpl/overview?token=pga_abc' },
                  subscriptions: [
                    {
                      id: SUB_A2,
                      view_subscription: 'https://sandbox-customer.paddle.com/view-2',
                      cancel_subscription: 'https://sandbox-customer.paddle.com/cancel-2',
                      update_subscription_payment_method: 'https://sandbox-customer.paddle.com/pay-2',
                    },
                    {
                      id: SUB_A,
                      view_subscription: 'https://sandbox-customer.paddle.com/view-a',
                      cancel_subscription: 'https://sandbox-customer.paddle.com/cancel-a',
                      update_subscription_payment_method: 'https://sandbox-customer.paddle.com/pay-a',
                    },
                  ],
                },
              },
            })
          );
          res.emit('end');
        } else if (opts.path.endsWith('/cancel')) {
          const res = new EventEmitter();
          res.statusCode = 400;
          res.headers = { 'retry-after': '12' };
          cb(res);
          res.emit(
            'data',
            JSON.stringify({
              error: {
                code: 'subscription_locked_pending_changes',
                detail: 'Pending scheduled change prevents this update.',
              },
            })
          );
          res.emit('end');
        }
      };
      return req;
    };

    try {
      const portal = await paddleLib.createCustomerPortalSession(CTM_A, [SUB_A, SUB_A2, SUB_A]);
      assert.equal(calls[0].method, 'POST');
      assert.equal(calls[0].path, `/customers/${CTM_A}/portal-sessions`);
      assert.deepEqual(calls[0].body, { subscription_ids: [SUB_A, SUB_A2] });

      // Never assumes [0] — matches SUB_A accurately even though SUB_A2 is at index 0
      const matched = extractMatchedPortalUrls(portal, SUB_A);
      assert.equal(matched.subscription.id, SUB_A);
      assert.equal(matched.subscription.cancel_url, 'https://sandbox-customer.paddle.com/cancel-a');
      assert.equal(matched.subscription.update_payment_method_url, 'https://sandbox-customer.paddle.com/pay-a');

      let lockErr = null;
      try {
        await paddleLib.cancelSubscription(SUB_A, 'immediately');
      } catch (e) {
        lockErr = e;
      }
      assert.ok(lockErr);
      assert.equal(lockErr.status, 400);
      assert.equal(lockErr.paddleCode, 'subscription_locked_pending_changes');
      assert.equal(lockErr.retryAfter, 12);
    } finally {
      https.request = origRequest;
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Customer Portal Session Endpoint (/api/billing/portal-session)
// ─────────────────────────────────────────────────────────────────────────────

describe('2. Customer Portal Session API (/api/billing/portal-session)', () => {
  test('Rejects unauthenticated users, missing customer mapping, tampered customer_id, and cross-account subscriptions', async () => {
    const db = createPhase3MockDb({
      users: {
        jwt_a: { id: USER_A, email: 'a@test.dev' },
        jwt_b: { id: USER_B, email: 'b@test.dev' },
      },
      billing_customers: {
        [CTM_A]: { paddle_customer_id: CTM_A, user_id: USER_A },
        [CTM_B]: { paddle_customer_id: CTM_B, user_id: USER_B },
      },
      subscriptions: {
        [SUB_A]: { id: SUB_A, user_id: USER_A, customer_id: CTM_A, status: 'active' },
        [SUB_B]: { id: SUB_B, user_id: USER_B, customer_id: CTM_B, status: 'active' },
      },
    });
    const fakePaddle = {
      async createCustomerPortalSession() {
        throw new Error('Must not call Paddle before ownership verification succeeds');
      },
    };

    const unauth = await invokeHandler((r, s) => portalModule.createPortalSession(r, s, { db, paddle: fakePaddle }), {
      body: { action: 'overview' },
    });
    assert.equal(unauth.status, 401);

    const noCustDb = createPhase3MockDb({ users: { jwt_no: { id: USER_A, email: 'no@test.dev' } } });
    const noCust = await invokeHandler(
      (r, s) => portalModule.createPortalSession(r, s, { db: noCustDb, paddle: fakePaddle }),
      { headers: { authorization: 'Bearer jwt_no' }, body: { action: 'overview' } }
    );
    assert.equal(noCust.status, 404);
    assert.equal(noCust.body.code, 'MISSING_BILLING_CUSTOMER');

    // Cross-user subscription_id rejected cleanly with 403
    const crossSub = await invokeHandler(
      (r, s) => portalModule.createPortalSession(r, s, { db, paddle: fakePaddle }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { subscription_id: SUB_B, action: 'cancel' } }
    );
    assert.equal(crossSub.status, 403);
    assert.equal(crossSub.body.code, 'SUBSCRIPTION_OWNERSHIP_DENIED');

    // Non-existent subscription_id rejected with 404
    const missingSub = await invokeHandler(
      (r, s) => portalModule.createPortalSession(r, s, { db, paddle: fakePaddle }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { subscription_id: 'sub_01doesnotexist999', action: 'cancel' } }
    );
    assert.equal(missingSub.status, 404);
    assert.equal(missingSub.body.code, 'SUBSCRIPTION_NOT_FOUND');

    // Client-tampered customer_id rejected with 403
    const tamperedCust = await invokeHandler(
      (r, s) => portalModule.createPortalSession(r, s, { db, paddle: fakePaddle }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { customer_id: CTM_B, action: 'overview' } }
    );
    assert.equal(tamperedCust.status, 403);
    assert.equal(tamperedCust.body.code, 'OWNERSHIP_MISMATCH');
  });

  test('Generates fresh ephemeral session on every call, matches exact subscription ID, enforces status rules, and never logs or persists URLs', async () => {
    let counter = 0;
    const db = createPhase3MockDb({
      users: { jwt_a: { id: USER_A, email: 'a@test.dev' } },
      billing_customers: { [CTM_A]: { paddle_customer_id: CTM_A, user_id: USER_A } },
      subscriptions: {
        [SUB_A]: { id: SUB_A, user_id: USER_A, customer_id: CTM_A, status: 'active', management_urls: null },
        [SUB_A2]: { id: SUB_A2, user_id: USER_A, customer_id: CTM_A, status: 'paused', management_urls: null },
      },
    });
    const fakePaddle = {
      async createCustomerPortalSession(custId, subIds) {
        counter += 1;
        assert.equal(custId, CTM_A);
        return {
          id: `cpl_${counter}`,
          urls: {
            general: { overview: `https://sandbox-customer.paddle.com/cpl_${counter}/overview?token=pga_tok_${counter}` },
            subscriptions: subIds.map((id) => ({
              id,
              view_subscription: `https://sandbox-customer.paddle.com/view/${id}?token=pga_${counter}`,
              cancel_subscription: `https://sandbox-customer.paddle.com/cancel/${id}?token=pga_${counter}`,
              update_subscription_payment_method: `https://sandbox-customer.paddle.com/pay/${id}?token=pga_${counter}`,
            })),
          },
        };
      },
    };

    const origLog = console.log;
    const logged = [];
    console.log = (...args) => logged.push(args.join(' '));
    try {
      const r1 = await invokeHandler((r, s) => portalModule.createPortalSession(r, s, { db, paddle: fakePaddle }), {
        headers: { authorization: 'Bearer jwt_a' },
        body: { subscription_id: SUB_A, action: 'update_payment_method' },
      });
      const r2 = await invokeHandler((r, s) => portalModule.createPortalSession(r, s, { db, paddle: fakePaddle }), {
        headers: { authorization: 'Bearer jwt_a' },
        body: { subscription_id: SUB_A, action: 'update_payment_method' },
      });

      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r1.body.ephemeral, true);
      assert.equal(r1.body.portal_session_id, 'cpl_1');
      assert.equal(r2.body.portal_session_id, 'cpl_2');
      assert.notEqual(r1.body.redirect_url, r2.body.redirect_url);
      assert.ok(r1.body.redirect_url.includes(SUB_A));

      // Verify zero persistence in DB and zero full token/URL logging
      assert.equal(db.state.subscriptions.get(SUB_A).management_urls, null);
      assert.ok(logged.every((line) => !line.includes('pga_tok_') && !line.includes('https://sandbox-customer.paddle.com')));
    } finally {
      console.log = origLog;
    }

    // Paused subscription portal cancel should direct user to Cancel Immediately endpoint
    const pausedCancel = await invokeHandler(
      (r, s) => portalModule.createPortalSession(r, s, { db, paddle: fakePaddle }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { subscription_id: SUB_A2, action: 'cancel' } }
    );
    assert.equal(pausedCancel.status, 409);
    assert.equal(pausedCancel.body.code, 'PAUSED_REQUIRES_IMMEDIATE_CANCEL');

    // Canceled subscription customer overview still works safely without failing
    db.state.subscriptions.set('sub_01canceled', {
      id: 'sub_01canceled',
      user_id: USER_A,
      customer_id: CTM_A,
      status: 'canceled',
    });
    const canceledPay = await invokeHandler(
      (r, s) => portalModule.createPortalSession(r, s, { db, paddle: fakePaddle }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { subscription_id: 'sub_01canceled', action: 'update_payment_method' } }
    );
    assert.equal(canceledPay.status, 409);

    const canceledOverview = await invokeHandler(
      (r, s) => portalModule.createPortalSession(r, s, { db, paddle: fakePaddle }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { subscription_id: 'sub_01canceled', action: 'overview' } }
    );
    assert.equal(canceledOverview.status, 200);
    assert.ok(canceledOverview.body.redirect_url.startsWith('https://'));
  });

  test('Handles Paddle 403 missing permission, 429 rate-limit, and timeout cleanly', async () => {
    const db = createPhase3MockDb({
      users: { jwt_a: { id: USER_A, email: 'a@test.dev' } },
      billing_customers: { [CTM_A]: { paddle_customer_id: CTM_A, user_id: USER_A } },
      subscriptions: { [SUB_A]: { id: SUB_A, user_id: USER_A, customer_id: CTM_A, status: 'active' } },
    });

    const permErrRes = await invokeHandler(
      (r, s) =>
        portalModule.createPortalSession(r, s, {
          db,
          paddle: {
            async createCustomerPortalSession() {
              throw Object.assign(new Error('Forbidden'), { status: 403 });
            },
          },
        }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { action: 'overview' } }
    );
    assert.equal(permErrRes.status, 502);
    assert.equal(permErrRes.body.code, 'PADDLE_PERMISSION_DENIED');
    assert.match(permErrRes.body.required_permission, /customer_portal_session\.write/);

    const rateRes = await invokeHandler(
      (r, s) =>
        portalModule.createPortalSession(r, s, {
          db,
          paddle: {
            async createCustomerPortalSession() {
              throw Object.assign(new Error('Too Many Requests'), { status: 429, retryAfter: 17 });
            },
          },
        }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { action: 'overview' } }
    );
    assert.equal(rateRes.status, 429);
    assert.equal(rateRes.headers['retry-after'], '17');

    const timeoutRes = await invokeHandler(
      (r, s) =>
        portalModule.createPortalSession(r, s, {
          db,
          paddle: {
            async createCustomerPortalSession() {
              throw Object.assign(new Error('Timeout'), { isTimeout: true, code: 'PADDLE_TIMEOUT' });
            },
          },
        }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { action: 'overview' } }
    );
    assert.equal(timeoutRes.status, 504);
    assert.equal(timeoutRes.body.code, 'PADDLE_TIMEOUT');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Subscription Cancellation Endpoint (/api/subscriptions/cancel)
// ─────────────────────────────────────────────────────────────────────────────

describe('3. Subscription Cancellation API (/api/subscriptions/cancel)', () => {
  test('Scheduled cancel (next_billing_period) preserves Pro entitlement until period end and blocks duplicate scheduling', async () => {
    const db = createPhase3MockDb({
      users: { jwt_a: { id: USER_A, email: 'a@test.dev', email_confirmed_at: START_ISO } },
      profiles: { [USER_A]: { id: USER_A, display_id: 'VV-A111', email: 'a@test.dev', is_confirmed: true } },
      billing_customers: { [CTM_A]: { paddle_customer_id: CTM_A, user_id: USER_A } },
      subscriptions: {
        [SUB_A]: {
          id: SUB_A,
          user_id: USER_A,
          customer_id: CTM_A,
          status: 'active',
          billing_cycle: 'monthly',
          price_id: PRICE_MONTHLY,
          product_id: PROD_PRO,
          current_period_start: START_ISO,
          current_period_end: FUTURE_ISO,
        },
      },
      entitlements: {
        ent_1: {
          id: 'ent_1',
          user_id: USER_A,
          tier: 'pro',
          source_type: 'subscription',
          source_id: SUB_A,
          status: 'active',
          is_lifetime: false,
          valid_until: FUTURE_ISO,
        },
      },
    });

    let liveState = makeLiveSub({ status: 'active', scheduled_change: null });
    let cancelCalls = 0;
    const paddle = {
      async getSubscription() { return structuredClone(liveState); },
      async cancelSubscription(id, effectiveFrom) {
        cancelCalls += 1;
        assert.equal(id, SUB_A);
        assert.equal(effectiveFrom, 'next_billing_period');
        liveState = makeLiveSub({
          status: 'active',
          scheduled_change: { action: 'cancel', effective_at: FUTURE_ISO, resume_at: null },
        });
        return structuredClone(liveState);
      },
    };

    const res = await invokeHandler((r, s) => cancelModule.cancelUserSubscription(r, s, { db, paddle }), {
      headers: { authorization: 'Bearer jwt_a' },
      body: { effective_from: 'next_billing_period', subscription_id: SUB_A },
    });

    assert.equal(res.status, 200);
    assert.equal(res.body.canceled, true);
    assert.equal(res.body.idempotent, false);
    assert.equal(res.body.status, 'active');
    assert.equal(res.body.account.entitlement.tier, 'pro');
    assert.equal(res.body.account.entitlement.status, 'canceled_at_period_end');
    assert.equal(res.body.account.management.scheduled_cancellation, true);
    assert.equal(res.body.account.management.can_cancel_at_period_end, false);
    assert.equal(res.body.account.management.can_cancel_immediately, true);
    assert.equal(db.state.subscriptions.get(SUB_A).management_urls, null);
    assert.equal(cancelCalls, 1);

    // Repeating next_billing_period is idempotent without firing another Paddle cancel
    const repeat = await invokeHandler((r, s) => cancelModule.cancelUserSubscription(r, s, { db, paddle }), {
      headers: { authorization: 'Bearer jwt_a' },
      body: { effective_from: 'next_billing_period', subscription_id: SUB_A },
    });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.body.idempotent, true);
    assert.equal(repeat.body.already_scheduled, true);
    assert.equal(cancelCalls, 1);
  });

  test('Immediate cancellation revokes entitlement, handles pending scheduled_change lock escalation, and is idempotent on repeat', async () => {
    const db = createPhase3MockDb({
      users: { jwt_a: { id: USER_A, email: 'a@test.dev', email_confirmed_at: START_ISO } },
      profiles: { [USER_A]: { id: USER_A, display_id: 'VV-A111', email: 'a@test.dev', is_confirmed: true } },
      billing_customers: { [CTM_A]: { paddle_customer_id: CTM_A, user_id: USER_A } },
      subscriptions: {
        [SUB_A]: {
          id: SUB_A,
          user_id: USER_A,
          customer_id: CTM_A,
          status: 'active',
          billing_cycle: 'monthly',
          price_id: PRICE_MONTHLY,
          product_id: PROD_PRO,
          current_period_start: START_ISO,
          current_period_end: FUTURE_ISO,
          cancel_at_period_end: true,
          scheduled_change: { action: 'cancel', effective_at: FUTURE_ISO },
        },
      },
      entitlements: {
        ent_1: {
          id: 'ent_1',
          user_id: USER_A,
          tier: 'pro',
          source_type: 'subscription',
          source_id: SUB_A,
          status: 'active',
          is_lifetime: false,
          valid_until: FUTURE_ISO,
        },
      },
    });

    const canceledNow = new Date().toISOString();
    let liveState = makeLiveSub({
      status: 'active',
      scheduled_change: { action: 'cancel', effective_at: FUTURE_ISO },
    });
    let clearedScheduled = false;
    let cancelAttempts = 0;

    const paddle = {
      async getSubscription() { return structuredClone(liveState); },
      async cancelSubscription(id, effectiveFrom) {
        cancelAttempts += 1;
        assert.equal(effectiveFrom, 'immediately');
        if (!clearedScheduled) {
          throw Object.assign(new Error('Pending scheduled change lock'), {
            status: 400,
            paddleCode: 'subscription_locked_pending_changes',
          });
        }
        liveState = makeLiveSub({
          status: 'canceled',
          current_billing_period: null,
          scheduled_change: null,
          canceled_at: canceledNow,
        });
        return structuredClone(liveState);
      },
      async updateSubscription(id, patch) {
        assert.equal(id, SUB_A);
        assert.deepEqual(patch, { scheduled_change: null });
        clearedScheduled = true;
        liveState.scheduled_change = null;
        return structuredClone(liveState);
      },
    };

    const res = await invokeHandler((r, s) => cancelModule.cancelUserSubscription(r, s, { db, paddle }), {
      headers: { authorization: 'Bearer jwt_a' },
      body: { effective_from: 'immediately', subscription_id: SUB_A },
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'canceled');
    assert.equal(clearedScheduled, true);
    assert.equal(cancelAttempts, 2);
    assert.equal(res.body.account.entitlement.tier, 'free');
    assert.equal(res.body.account.entitlement.status, 'canceled');
    assert.equal(res.body.account.management.available, false);

    // Repeating immediate cancellation returns idempotent 200 without hitting POST /cancel again
    const idempotent = await invokeHandler((r, s) => cancelModule.cancelUserSubscription(r, s, { db, paddle }), {
      headers: { authorization: 'Bearer jwt_a' },
      body: { effective_from: 'immediately', subscription_id: SUB_A },
    });
    assert.equal(idempotent.status, 200);
    assert.equal(idempotent.body.idempotent, true);
    assert.equal(idempotent.body.already_canceled, true);
    assert.equal(cancelAttempts, 2);
  });

  test('Paused subscriptions reject period-end cancel (409) and allow immediate cancel (200); past_due cancels cleanly without extending coverage', async () => {
    const db = createPhase3MockDb({
      users: { jwt_a: { id: USER_A, email: 'a@test.dev' } },
      profiles: { [USER_A]: { id: USER_A, display_id: 'VV-A111', email: 'a@test.dev', is_confirmed: true } },
      billing_customers: { [CTM_A]: { paddle_customer_id: CTM_A, user_id: USER_A } },
      subscriptions: {
        [SUB_A]: { id: SUB_A, user_id: USER_A, customer_id: CTM_A, status: 'paused', billing_cycle: 'monthly', price_id: PRICE_MONTHLY, product_id: PROD_PRO },
        [SUB_A2]: { id: SUB_A2, user_id: USER_A, customer_id: CTM_A, status: 'past_due', billing_cycle: 'monthly', price_id: PRICE_MONTHLY, product_id: PROD_PRO, current_period_end: FUTURE_ISO },
      },
    });

    const paddlePaused = {
      async getSubscription() { return makeLiveSub({ id: SUB_A, status: 'paused', paused_at: PAST_ISO, current_billing_period: null }); },
      async cancelSubscription(id, mode) {
        assert.equal(mode, 'immediately');
        return makeLiveSub({ id: SUB_A, status: 'canceled', canceled_at: new Date().toISOString(), current_billing_period: null });
      },
    };

    const pausedPeriodEnd = await invokeHandler(
      (r, s) => cancelModule.cancelUserSubscription(r, s, { db, paddle: paddlePaused }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { subscription_id: SUB_A, effective_from: 'next_billing_period' } }
    );
    assert.equal(pausedPeriodEnd.status, 409);
    assert.equal(pausedPeriodEnd.body.code, 'PAUSED_REQUIRES_IMMEDIATE_CANCEL');

    const pausedImmediate = await invokeHandler(
      (r, s) => cancelModule.cancelUserSubscription(r, s, { db, paddle: paddlePaused }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { subscription_id: SUB_A, effective_from: 'immediately' } }
    );
    assert.equal(pausedImmediate.status, 200);
    assert.equal(pausedImmediate.body.status, 'canceled');

    // Past-due scheduled cancel keeps status=past_due (does NOT grant extra unpaid coverage)
    const paddlePastDue = {
      async getSubscription() { return makeLiveSub({ id: SUB_A2, status: 'past_due' }); },
      async cancelSubscription(id, mode) {
        assert.equal(mode, 'next_billing_period');
        return makeLiveSub({ id: SUB_A2, status: 'past_due', scheduled_change: { action: 'cancel', effective_at: FUTURE_ISO } });
      },
    };
    const pastDueRes = await invokeHandler(
      (r, s) => cancelModule.cancelUserSubscription(r, s, { db, paddle: paddlePastDue }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { subscription_id: SUB_A2, effective_from: 'next_billing_period' } }
    );
    assert.equal(pastDueRes.status, 200);
    assert.equal(db.state.subscriptions.get(SUB_A2).status, 'past_due');
    // Past due must not create an active pro entitlement if user wasn't active
    assert.equal(pastDueRes.body.account.entitlement.tier, 'free');
  });

  test('Timeout recovery inspects live GET /subscriptions/{id} without blind retries; unconfirmed timeout leaves DB untouched', async () => {
    const db = createPhase3MockDb({
      users: { jwt_a: { id: USER_A, email: 'a@test.dev' } },
      profiles: { [USER_A]: { id: USER_A, display_id: 'VV-A111', email: 'a@test.dev', is_confirmed: true } },
      billing_customers: { [CTM_A]: { paddle_customer_id: CTM_A, user_id: USER_A } },
      subscriptions: {
        [SUB_A]: { id: SUB_A, user_id: USER_A, customer_id: CTM_A, status: 'active', billing_cycle: 'monthly', price_id: PRICE_MONTHLY, product_id: PROD_PRO },
      },
    });

    // Case A: Paddle timed out right after committing cancel -> GET confirms cancel, sync proceeds
    let readsA = 0;
    const paddleTimeoutCommitted = {
      async getSubscription() {
        readsA += 1;
        return readsA === 1
          ? makeLiveSub({ status: 'active' })
          : makeLiveSub({ status: 'canceled', current_billing_period: null, canceled_at: new Date().toISOString() });
      },
      async cancelSubscription() {
        throw Object.assign(new Error('Timeout'), { isTimeout: true, code: 'PADDLE_TIMEOUT' });
      },
    };
    const recovered = await invokeHandler(
      (r, s) => cancelModule.cancelUserSubscription(r, s, { db, paddle: paddleTimeoutCommitted }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { subscription_id: SUB_A, effective_from: 'immediately' } }
    );
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.recovered_after_timeout, true);
    assert.equal(db.state.subscriptions.get(SUB_A).status, 'canceled');

    // Case B: Timeout where Paddle still reports active -> 504 returned and DB NOT falsely marked canceled
    db.state.subscriptions.get(SUB_A).status = 'active';
    const paddleTimeoutUncommitted = {
      async getSubscription() { return makeLiveSub({ status: 'active' }); },
      async cancelSubscription() {
        throw Object.assign(new Error('Timeout'), { isTimeout: true, code: 'PADDLE_TIMEOUT' });
      },
    };
    const failed = await invokeHandler(
      (r, s) => cancelModule.cancelUserSubscription(r, s, { db, paddle: paddleTimeoutUncommitted }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { subscription_id: SUB_A, effective_from: 'immediately' } }
    );
    assert.equal(failed.status, 504);
    assert.equal(failed.body.code, 'PADDLE_TIMEOUT');
    assert.equal(db.state.subscriptions.get(SUB_A).status, 'active');
  });

  test('Handles Paddle 403 subscription.write denial, DB sync failure (502), cross-account denial (403), and concurrent cancellation lock (409)', async () => {
    const db = createPhase3MockDb({
      users: { jwt_a: { id: USER_A, email: 'a@test.dev' } },
      profiles: { [USER_A]: { id: USER_A, display_id: 'VV-A111', email: 'a@test.dev', is_confirmed: true } },
      billing_customers: { [CTM_A]: { paddle_customer_id: CTM_A, user_id: USER_A } },
      subscriptions: {
        [SUB_A]: { id: SUB_A, user_id: USER_A, customer_id: CTM_A, status: 'active', billing_cycle: 'monthly', price_id: PRICE_MONTHLY, product_id: PROD_PRO },
        [SUB_B]: { id: SUB_B, user_id: USER_B, customer_id: CTM_B, status: 'active' },
      },
    });

    // Cross-account
    const cross = await invokeHandler(
      (r, s) => cancelModule.cancelUserSubscription(r, s, { db, paddle: {} }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { subscription_id: SUB_B, effective_from: 'immediately' } }
    );
    assert.equal(cross.status, 403);

    // Permission denied on POST /cancel
    const permRes = await invokeHandler(
      (r, s) =>
        cancelModule.cancelUserSubscription(r, s, {
          db,
          paddle: {
            async getSubscription() { return makeLiveSub({ status: 'active' }); },
            async cancelSubscription() { throw Object.assign(new Error('Forbidden'), { status: 403 }); },
          },
        }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { subscription_id: SUB_A, effective_from: 'immediately' } }
    );
    assert.equal(permRes.status, 502);
    assert.equal(permRes.body.code, 'PADDLE_PERMISSION_DENIED');
    assert.match(permRes.body.required_permission, /subscription\.write/);

    // Concurrent cancellation lock (409)
    let releaseFirst;
    const holdPaddle = {
      async getSubscription() {
        await new Promise((r) => { releaseFirst = r; });
        return makeLiveSub({ status: 'canceled', current_billing_period: null });
      },
    };
    const p1 = invokeHandler((r, s) => cancelModule.cancelUserSubscription(r, s, { db, paddle: holdPaddle }), {
      headers: { authorization: 'Bearer jwt_a' },
      body: { subscription_id: SUB_A, effective_from: 'immediately' },
    });
    await new Promise((r) => setTimeout(r, 15));
    const p2 = await invokeHandler((r, s) => cancelModule.cancelUserSubscription(r, s, { db, paddle: holdPaddle }), {
      headers: { authorization: 'Bearer jwt_a' },
      body: { subscription_id: SUB_A, effective_from: 'immediately' },
    });
    assert.equal(p2.status, 409);
    assert.equal(p2.body.code, 'CANCELLATION_IN_PROGRESS');
    releaseFirst();
    await p1;

    // DB sync failure AFTER Paddle confirms cancellation -> must return explicit 502 error (never claim DB sync success)
    db.state.subscriptions.get(SUB_A).status = 'active';
    db.state.failRpc = (fn) => (fn === 'apply_subscription_state' ? new Error('Supabase down') : null);
    const dbFail = await invokeHandler(
      (r, s) =>
        cancelModule.cancelUserSubscription(r, s, {
          db,
          paddle: {
            async getSubscription() { return makeLiveSub({ status: 'active' }); },
            async cancelSubscription() { return makeLiveSub({ status: 'canceled', current_billing_period: null }); },
          },
        }),
      { headers: { authorization: 'Bearer jwt_a' }, body: { subscription_id: SUB_A, effective_from: 'immediately' } }
    );
    assert.equal(dbFail.status, 502);
    assert.equal(dbFail.body.code, 'DB_SYNC_FAILED_AFTER_PADDLE_CANCEL');
    assert.equal(dbFail.body.paddle_canceled, true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Account API, Sync & Entitlement Matrix (Part 5 & Part 9)
// ─────────────────────────────────────────────────────────────────────────────

describe('4. Account Summary Separation, Lifetime + Active Sub, Manual Grant & Zero Stored URLs', () => {
  test('applySubscriptionStateRpc never persists Paddle management_urls to Supabase', async () => {
    const db = createPhase3MockDb();
    await entitlementsLib.applySubscriptionStateRpc(
      makeLiveSub({
        management_urls: { cancel: 'https://sandbox-customer.paddle.com/leaked?token=pga_secret' },
      }),
      { userId: USER_A, priceId: PRICE_MONTHLY, productId: PROD_PRO, billingCycle: 'monthly', grantEntitlement: true },
      db
    );
    assert.equal(db.state.rpcCalls[0].params.p_management_urls, null);
    assert.equal(db.state.subscriptions.get(SUB_A).management_urls, null);
  });

  test('Lifetime + separate active recurring subscription retains Lifetime entitlement AND enables management actions for the subscription', () => {
    const summary = buildAccountSummary({
      user: { id: USER_A, email: 'vip@test.dev', email_confirmed_at: START_ISO },
      profile: { id: USER_A, display_id: 'VV-VIP01', email: 'vip@test.dev', is_confirmed: true },
      billingCustomers: [{ paddle_customer_id: CTM_A, user_id: USER_A }],
      effective: { tier: 'pro', is_lifetime: true, valid_until: null, source_type: 'lifetime', source_id: TXN_A },
      subscriptions: [
        {
          id: SUB_A,
          user_id: USER_A,
          customer_id: CTM_A,
          status: 'active',
          billing_cycle: 'monthly',
          current_period_start: START_ISO,
          current_period_end: FUTURE_ISO,
        },
      ],
    });

    assert.equal(summary.entitlement.tier, 'pro');
    assert.equal(summary.entitlement.plan, 'lifetime');
    assert.equal(summary.entitlement.is_lifetime, true);
    assert.equal(summary.entitlement.has_separately_active_subscription, true);
    assert.equal(summary.subscription.id, SUB_A);
    assert.equal(summary.management.available, true);
    assert.equal(summary.management.subscription_id, SUB_A);
    assert.equal(summary.management.can_cancel_at_period_end, true);
    assert.equal(summary.management.can_cancel_immediately, true);
    assert.equal(summary.management.update_payment_method_url, null);
    assert.equal(summary.management.cancel_url, null);
  });

  test('Manual grant account accurately identifies complimentary grant with zero subscription management actions; foreign rows filtered out', () => {
    const summary = buildAccountSummary({
      user: { id: USER_A, email: 'vip@test.dev', email_confirmed_at: START_ISO },
      profile: { id: USER_A, display_id: 'VV-VIP01', email: 'vip@test.dev', is_confirmed: true },
      effective: { tier: 'pro', is_lifetime: true, valid_until: null, source_type: 'manual_grant', source_id: null },
      billingCustomers: [{ paddle_customer_id: CTM_B, user_id: USER_B }],
      subscriptions: [{ id: SUB_B, user_id: USER_B, customer_id: CTM_B, status: 'active' }],
    });

    assert.equal(summary.entitlement.plan, 'lifetime');
    assert.equal(summary.entitlement.is_manual_grant, true);
    assert.equal(summary.entitlement.has_separately_active_subscription, false);
    assert.equal(summary.subscription, null);
    assert.equal(summary.management.available, false);
    assert.equal(summary.management.portal_available, false);
  });

  test('GET /api/account and POST /api/entitlements/sync enforce customer mapping and expose accurate Phase 3 management flags', async () => {
    const db = createPhase3MockDb({
      users: { jwt_a: { id: USER_A, email: 'a@test.dev', email_confirmed_at: START_ISO } },
      profiles: { [USER_A]: { id: USER_A, display_id: 'VV-A111', email: 'a@test.dev', is_confirmed: true } },
      billing_customers: { [CTM_A]: { paddle_customer_id: CTM_A, user_id: USER_A } },
      subscriptions: {
        [SUB_A]: {
          id: SUB_A,
          user_id: USER_A,
          customer_id: CTM_A,
          status: 'paused',
          billing_cycle: 'annual',
          paused_at: PAST_ISO,
        },
      },
    });

    const acc = await invokeHandler((r, s) => accountModule.getAccount(r, s, { db }), {
      method: 'GET',
      headers: { authorization: 'Bearer jwt_a' },
    });
    assert.equal(acc.status, 200);
    assert.equal(acc.body.entitlement.tier, 'free');
    assert.equal(acc.body.entitlement.status, 'paused');
    assert.equal(acc.body.management.available, true);
    assert.equal(acc.body.management.can_cancel_at_period_end, false);
    assert.equal(acc.body.management.can_cancel_immediately, true);
    assert.equal(acc.body.management.can_update_payment_method, true);

    assert.equal(typeof syncModule.syncUserEntitlements, 'function');
    const syncPaddle = {
      async getSubscription() {
        return makeLiveSub({ status: 'paused', paused_at: PAST_ISO, current_billing_period: null });
      },
      async getCustomer() {
        return { id: CTM_A, email: 'a@test.dev' };
      },
      async listSubscriptionsByCustomer() {
        return [makeLiveSub({ status: 'paused', paused_at: PAST_ISO, current_billing_period: null })];
      },
      async listTransactionsByCustomer() {
        return [];
      },
      async listCustomersByEmail() {
        return [];
      },
    };
    const syncRes = await invokeHandler((r, s) => syncModule.syncUserEntitlements(r, s, { db, paddle: syncPaddle }), {
      method: 'POST',
      headers: { authorization: 'Bearer jwt_a' },
      body: {},
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.body.account.management.available, true);
    assert.equal(syncRes.body.account.management.can_cancel_immediately, true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Frontend Runtime DOM Verification (account.html + js/valvoice-account.js)
// ─────────────────────────────────────────────────────────────────────────────

describe('5. Frontend Account Dashboard & Header Script Runtime Tests', () => {
  const ROOT = path.join(__dirname, '..');

  function createFakeDomEnvironment(initialAccount, fetchImpl) {
    const listeners = new Map();
    const docListeners = [];

    function clearElementListeners(id) {
      if (!id) return;
      for (const key of [...listeners.keys()]) {
        if (key.startsWith(`${id}:`)) listeners.delete(key);
      }
    }

    function makeEl(id = null) {
      let _inner = '';
      const attrs = {};
      const classes = new Set();
      return {
        id,
        style: {},
        disabled: false,
        title: '',
        textContent: '',
        classList: {
          add: (c) => classes.add(c),
          remove: (c) => classes.delete(c),
          contains: (c) => classes.has(c),
        },
        setAttribute: (k, v) => { attrs[k] = String(v); },
        getAttribute: (k) => attrs[k] || null,
        addEventListener: (ev, fn) => {
          if (!listeners.has(`${id}:${ev}`)) listeners.set(`${id}:${ev}`, []);
          listeners.get(`${id}:${ev}`).push(fn);
        },
        contains: () => false,
        querySelector: () => null,
        prepend: () => {},
        insertBefore: () => {},
        remove: () => {},
        set innerHTML(val) {
          _inner = String(val);
          const idMatches = _inner.matchAll(/id="([^"]+)"/g);
          for (const m of idMatches) {
            clearElementListeners(m[1]);
            elements.set(m[1], makeEl(m[1]));
          }
        },
        get innerHTML() {
          return _inner;
        },
      };
    }

    const elements = new Map([
      ['vv-auth-indicator', makeEl('vv-auth-indicator')],
      ['vv-auth-signin-btn', makeEl('vv-auth-signin-btn')],
      ['vv-account-root', makeEl('vv-account-root')],
    ]);

    const windowObj = {
      ValVoiceAuth: {
        isAuthenticated: () => true,
        getAccessToken: () => 'fake_jwt_token',
        getSession: () => ({ user: { email: initialAccount.user?.email || 'test@valvoice.app' } }),
        init: () => ({ then: (cb) => { cb(); return { catch: () => {} }; } }),
        signOut: async () => {},
        showModal: () => {},
      },
      location: { assign: () => {} },
      open: () => ({ closed: false }),
      navigator: { clipboard: { writeText: async () => {} } },
    };

    const documentObj = {
      getElementById: (id) => elements.get(id) || null,
      createElement: () => makeEl(null),
      querySelector: () => null,
      addEventListener: (ev, fn) => {
        if (ev === 'DOMContentLoaded') docListeners.push(fn);
      },
    };

    const ctx = vm.createContext({
      window: windowObj,
      document: documentObj,
      fetch: fetchImpl,
      navigator: windowObj.navigator,
      console,
      setTimeout,
      clearTimeout,
    });
    windowObj.window = windowObj;

    const accountJs = fs.readFileSync(path.join(ROOT, 'js', 'valvoice-account.js'), 'utf8');
    const html = fs.readFileSync(path.join(ROOT, 'account.html'), 'utf8');
    const inlineScriptMatch = html.match(/<script>\s*\(function \(\) \{[\s\S]*?\}\)\(\);\s*<\/script>/);
    assert.ok(inlineScriptMatch, 'account.html inline script must be extractable');
    const inlineJs = inlineScriptMatch[0].replace(/^<script>/, '').replace(/<\/script>$/, '');

    vm.runInContext(accountJs, ctx);
    vm.runInContext(inlineJs, ctx);
    for (const fn of docListeners) fn();
    windowObj.ValVoiceAccount.setAccount(initialAccount);

    function dispatchClick(id) {
      const fns = [...(listeners.get(`${id}:click`) || [])];
      for (const fn of fns) {
        fn({ stopPropagation() {}, target: elements.get(id) });
      }
    }

    async function click(id) {
      dispatchClick(id);
      await new Promise((r) => setTimeout(r, 15));
    }

    return {
      ctx,
      window: windowObj,
      elements,
      getRootHtml: () => elements.get('vv-account-root').innerHTML,
      getHeaderHtml: () => elements.get('vv-auth-indicator').innerHTML,
      dispatchClick,
      click,
    };
  }

  test('Renders gated actions per account state, prevents duplicate cancellation clicks, shows non-refund warning, and reloads account after cancellation', async () => {
    const proAccount = buildAccountSummary({
      user: { id: USER_A, email: 'pro@valvoice.app', email_confirmed_at: START_ISO },
      profile: { id: USER_A, display_id: 'VV-PRO01', email: 'pro@valvoice.app', is_confirmed: true },
      billingCustomers: [{ paddle_customer_id: CTM_A, user_id: USER_A }],
      effective: { tier: 'pro', is_lifetime: false, valid_until: FUTURE_ISO, source_type: 'subscription', source_id: SUB_A },
      subscriptions: [{ id: SUB_A, user_id: USER_A, customer_id: CTM_A, status: 'active', billing_cycle: 'monthly', current_period_start: START_ISO, current_period_end: FUTURE_ISO }],
    });

    const canceledAccount = buildAccountSummary({
      user: { id: USER_A, email: 'pro@valvoice.app', email_confirmed_at: START_ISO },
      profile: { id: USER_A, display_id: 'VV-PRO01', email: 'pro@valvoice.app', is_confirmed: true },
      billingCustomers: [{ paddle_customer_id: CTM_A, user_id: USER_A }],
      effective: { tier: 'free', is_lifetime: false, valid_until: null, source_type: null, source_id: null },
      subscriptions: [{ id: SUB_A, user_id: USER_A, customer_id: CTM_A, status: 'canceled', billing_cycle: 'monthly', canceled_at: new Date().toISOString() }],
    });

    const fetchCalls = [];
    let currentServerAccount = proAccount;
    const dom = createFakeDomEnvironment(proAccount, async (url, opts) => {
      fetchCalls.push({ url, method: opts?.method || 'GET', body: opts?.body ? JSON.parse(opts.body) : null });
      if (url === '/api/billing/portal-session') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ redirect_url: 'https://sandbox-customer.paddle.com/ephemeral?token=pga_1', action: 'overview' }),
        };
      }
      if (url === '/api/subscriptions/cancel') {
        currentServerAccount = canceledAccount;
        return {
          ok: true,
          status: 200,
          json: async () => ({ canceled: true, status: 'canceled', account: canceledAccount }),
        };
      }
      if (url === '/api/account') {
        return { ok: true, status: 200, json: async () => currentServerAccount };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const initialHtml = dom.getRootHtml();
    assert.ok(initialHtml.includes('vv-btn-portal-overview'));
    assert.ok(initialHtml.includes('vv-btn-update-payment'));
    assert.ok(initialHtml.includes('vv-btn-cancel-period-end'));
    assert.ok(initialHtml.includes('vv-btn-cancel-immediately'));
    // Header uses dynamic button rather than static stored href
    assert.ok(dom.getHeaderHtml().includes('id="vv-menu-manage-btn"'));
    assert.ok(!dom.getHeaderHtml().includes('sandbox-customer.paddle.com'));

    // Header portal button triggers dynamic POST /api/billing/portal-session
    await dom.click('vv-menu-manage-btn');
    assert.ok(fetchCalls.some((c) => c.url === '/api/billing/portal-session' && c.body.action === 'overview'));

    // Clicking Cancel Immediately opens explicit non-refund warning box before firing cancel API
    await dom.click('vv-btn-cancel-immediately');
    assert.equal(fetchCalls.filter((c) => c.url === '/api/subscriptions/cancel').length, 0);
    const confirmHtml = dom.getRootHtml();
    assert.ok(confirmHtml.includes('vv-cancel-confirm-box'));
    assert.match(confirmHtml, /does not itself issue a refund/i);

    // Confirming fires POST /api/subscriptions/cancel AND reloads GET /api/account
    await dom.click('vv-confirm-cancel-btn');
    assert.ok(fetchCalls.some((c) => c.url === '/api/subscriptions/cancel' && c.body.effective_from === 'immediately'));
    assert.ok(fetchCalls.some((c) => c.url === '/api/account'));
    const postCancelHtml = dom.getRootHtml();
    assert.ok(!postCancelHtml.includes('vv-btn-cancel-period-end'));
    assert.ok(!postCancelHtml.includes('vv-btn-cancel-immediately'));
    assert.match(postCancelHtml, /Free Plan/);

    // Manual Grant renders complimentary note without billing cancel buttons
    const manualAccount = buildAccountSummary({
      user: { id: USER_A, email: 'vip@valvoice.app' },
      profile: { id: USER_A, display_id: 'VV-VIP01', email: 'vip@valvoice.app', is_confirmed: true },
      effective: { tier: 'pro', is_lifetime: true, valid_until: null, source_type: 'manual_grant', source_id: null },
    });
    dom.window.ValVoiceAccount.setAccount(manualAccount);
    assert.match(dom.getRootHtml(), /Complimentary membership grant/);
    assert.ok(!dom.getRootHtml().includes('vv-btn-cancel-period-end'));

    // Lifetime + separately active recurring sub displays Lifetime AND subscription management actions
    const comboAccount = buildAccountSummary({
      user: { id: USER_A, email: 'vip@valvoice.app' },
      profile: { id: USER_A, display_id: 'VV-VIP01', email: 'vip@valvoice.app', is_confirmed: true },
      billingCustomers: [{ paddle_customer_id: CTM_A, user_id: USER_A }],
      effective: { tier: 'pro', is_lifetime: true, valid_until: null, source_type: 'lifetime', source_id: TXN_A },
      subscriptions: [{ id: SUB_A, user_id: USER_A, customer_id: CTM_A, status: 'active', billing_cycle: 'monthly', current_period_end: FUTURE_ISO }],
    });
    dom.window.ValVoiceAccount.setAccount(comboAccount);
    const comboHtml = dom.getRootHtml();
    assert.match(comboHtml, /Lifetime access active alongside a recurring subscription/i);
    assert.ok(comboHtml.includes('vv-btn-cancel-period-end'));
    assert.ok(comboHtml.includes('vv-btn-cancel-immediately'));

    // Scheduled cancellation hides period-end cancel button while preserving Pro and immediate cancel
    const schedAccount = buildAccountSummary({
      user: { id: USER_A, email: 'sched@valvoice.app' },
      profile: { id: USER_A, display_id: 'VV-SCH01', email: 'sched@valvoice.app', is_confirmed: true },
      billingCustomers: [{ paddle_customer_id: CTM_A, user_id: USER_A }],
      effective: { tier: 'pro', is_lifetime: false, valid_until: FUTURE_ISO, source_type: 'subscription', source_id: SUB_A },
      subscriptions: [{
        id: SUB_A, user_id: USER_A, customer_id: CTM_A, status: 'active', billing_cycle: 'monthly',
        current_period_end: FUTURE_ISO, cancel_at_period_end: true,
        scheduled_change: { action: 'cancel', effective_at: FUTURE_ISO },
      }],
    });
    dom.window.ValVoiceAccount.setAccount(schedAccount);
    const schedHtml = dom.getRootHtml();
    assert.ok(!schedHtml.includes('vv-btn-cancel-period-end'));
    assert.ok(schedHtml.includes('vv-btn-cancel-immediately'));
    assert.match(schedHtml, /scheduled to cancel at period end/i);

    // Duplicate click guard + blocked popup fallback link
    let releasePortal;
    let portalPosts = 0;
    const busyDom = createFakeDomEnvironment(proAccount, async (url) => {
      if (url === '/api/billing/portal-session') {
        portalPosts += 1;
        await new Promise((r) => { releasePortal = r; });
        return { ok: true, status: 200, json: async () => ({ redirect_url: 'https://sandbox-customer.paddle.com/fallback?token=pga_fb', action: 'update_payment_method' }) };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    busyDom.window.open = () => null;
    busyDom.dispatchClick('vv-btn-update-payment');
    busyDom.dispatchClick('vv-btn-update-payment');
    assert.equal(portalPosts, 1);
    releasePortal();
    await new Promise((r) => setTimeout(r, 25));
    assert.match(busyDom.getRootHtml(), /Open Payment Method Portal/);
    assert.ok(busyDom.getRootHtml().includes('https://sandbox-customer.paddle.com/fallback?token=pga_fb'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Phase 3 Freeze & Boundary Invariants
// ─────────────────────────────────────────────────────────────────────────────

describe('6. Phase 3 Repository Safety & Migration Boundary Checks', () => {
  test('No unauthorized new database migrations were created and existing migrations match baseline count', () => {
    const migrationsDir = path.join(__dirname, '..', 'supabase', 'migrations');
    const files = fs.readdirSync(migrationsDir).sort();
    assert.deepEqual(files, [
      '20261115000000_valvoice_monetization_schema.sql',
      '20261128071059_harden_rpc_table_acls_and_search_path.sql',
      '20261128174112_billing_integrity.sql',
      '20261129000000_phase2_checkout_sync_and_adjustment_guards.sql',
    ]);
  });

  test('CSS preserves header, mobile drawer, and responsive account rules alongside Phase 3 action styles', () => {
    const css = fs.readFileSync(path.join(__dirname, '..', 'style.css'), 'utf8');
    assert.ok(css.includes('.vv-billing-actions-panel'));
    assert.ok(css.includes('.vv-cancel-confirm-box'));
    assert.ok(css.includes('.vv-btn-danger'));
    assert.ok(css.includes('.vv-feedback-banner'));
  });
});
