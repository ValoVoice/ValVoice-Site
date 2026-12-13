/**
 * POST /api/reconcile/payouts
 *
 * Server-to-server operational endpoint for Stage 3 payout event recovery and
 * asynchronous `payout_reconciliation` report processing.
 *
 * Security:
 *   - Strictly POST-only (no permissive browser CORS).
 *   - Requires Bearer token matching RECONCILIATION_SECRET or CRON_SECRET when configured,
 *     falling back to SUPABASE_SERVICE_ROLE_KEY only when neither dedicated secret is set.
 *   - Never accepts browser user JWTs or exposes secrets.
 */

'use strict';

const crypto = require('crypto');
const { validateEnv, env } = require('../../lib/env');
const defaultDb = require('../../lib/supabase');
const defaultPaddle = require('../../lib/paddle');
const { runPayoutReconciliationJob } = require('../../lib/payouts');
const { json, extractBearerToken, readRawBody, withErrorHandling } = require('../../lib/http');

validateEnv();

const ALLOWED_ACTIONS = new Set(['run', 'recover_events', 'reconcile_payout']);

function _timingSafeSecretMatch(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !provided || !expected) {
    return false;
  }
  const a = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function authorizeServiceRequest(req) {
  const token = extractBearerToken(req);
  if (!token) {
    throw Object.assign(new Error('Authorization Bearer token required'), { status: 401 });
  }

  const dedicatedSecrets = [
    process.env.RECONCILIATION_SECRET?.trim(),
    process.env.CRON_SECRET?.trim(),
  ].filter(Boolean);

  // Security hygiene: if a dedicated RECONCILIATION_SECRET or CRON_SECRET is
  // configured, do NOT accept SUPABASE_SERVICE_ROLE_KEY as a fallback Bearer token.
  const candidates = dedicatedSecrets.length > 0
    ? dedicatedSecrets
    : [env('SUPABASE_SERVICE_ROLE_KEY')].filter(Boolean);

  let matched = false;
  for (const candidate of candidates) {
    if (_timingSafeSecretMatch(token, candidate)) {
      matched = true;
    }
  }

  if (!matched) {
    throw Object.assign(new Error('Unauthorized service credentials'), { status: 403 });
  }
}

async function reconcilePayouts(req, res, deps = {}) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return json(res, 405, { error: 'Method not allowed' });
  }

  authorizeServiceRequest(req);

  const db = deps.db || defaultDb;
  const paddle = deps.paddle || defaultPaddle;
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();

  const raw = await readRawBody(req);
  let body = {};
  if (raw && raw.trim()) {
    try {
      body = JSON.parse(raw);
    } catch {
      throw Object.assign(new Error('Invalid JSON request body'), { status: 400 });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw Object.assign(new Error('Request body must be a JSON object'), { status: 400 });
    }
  }

  const action = typeof body.action === 'string' && body.action.trim()
    ? body.action.trim().toLowerCase()
    : 'run';
  if (!ALLOWED_ACTIONS.has(action)) {
    throw Object.assign(
      new Error(`Invalid action "${action}". Allowed: ${[...ALLOWED_ACTIONS].join(', ')}`),
      { status: 400 }
    );
  }

  const payoutId = typeof body.payout_id === 'string' && body.payout_id.trim()
    ? body.payout_id.trim()
    : null;
  if (payoutId && !payoutId.startsWith('payout_')) {
    throw Object.assign(new Error('Invalid payout_id format (expected payout_...)'), { status: 400 });
  }
  if (action === 'reconcile_payout' && !payoutId) {
    throw Object.assign(new Error('payout_id is required when action is reconcile_payout'), { status: 400 });
  }

  const from = typeof body.from === 'string' && body.from.trim() ? body.from.trim() : null;
  const to = typeof body.to === 'string' && body.to.trim() ? body.to.trim() : null;
  if (from && Number.isNaN(Date.parse(from))) {
    throw Object.assign(new Error('Invalid "from" ISO-8601 timestamp'), { status: 400 });
  }
  if (to && Number.isNaN(Date.parse(to))) {
    throw Object.assign(new Error('Invalid "to" ISO-8601 timestamp'), { status: 400 });
  }
  if (from && to && Date.parse(from) > Date.parse(to)) {
    throw Object.assign(new Error('"from" timestamp must not exceed "to" timestamp'), { status: 400 });
  }

  const result = await runPayoutReconciliationJob({
    db,
    paddle,
    action,
    payoutId,
    from,
    to,
    dryRun: Boolean(body.dry_run),
    nowMs,
  });

  return json(res, 200, result);
}

const handler = withErrorHandling(reconcilePayouts);
module.exports = handler;
module.exports.reconcilePayouts = reconcilePayouts;
module.exports.authorizeServiceRequest = authorizeServiceRequest;
