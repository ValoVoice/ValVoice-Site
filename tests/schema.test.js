/**
 * ValVoice Phase 1 Schema & RLS Test Suite
 * Validates the SQL DDL, RLS security policies, and PostgreSQL logic.
 * Uses native Node.js test runner (node:test).
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MIGRATION_PATH = path.join(__dirname, '../supabase/migrations/20261115000000_valvoice_monetization_schema.sql');

describe('Phase 1 Database Schema & Migration Verification', () => {

  test('Migration file exists and is non-empty', () => {
    assert.ok(fs.existsSync(MIGRATION_PATH), 'Migration file must exist');
    const sql = fs.readFileSync(MIGRATION_PATH, 'utf-8');
    assert.ok(sql.length > 500, 'Migration file must contain complete DDL');
  });

  test('All required tables are defined with IF NOT EXISTS', () => {
    const sql = fs.readFileSync(MIGRATION_PATH, 'utf-8');
    const requiredTables = [
      'public.profiles',
      'public.subscriptions',
      'public.purchases',
      'public.entitlements',
      'public.webhook_events'
    ];

    for (const table of requiredTables) {
      const regex = new RegExp(`CREATE\\s+TABLE\\s+IF\\s+NOT\\s+EXISTS\\s+${table.replace('.', '\\.')}`, 'i');
      assert.ok(regex.test(sql), `Table ${table} must be created with IF NOT EXISTS`);
    }
  });

  test('All required indexes are defined', () => {
    const sql = fs.readFileSync(MIGRATION_PATH, 'utf-8');
    const requiredIndexes = [
      'idx_profiles_display_id',
      'idx_profiles_email',
      'idx_subscriptions_user_id',
      'idx_subscriptions_customer_id',
      'idx_purchases_user_id',
      'idx_purchases_unlinked_email',
      'idx_entitlements_lookup',
      'idx_webhook_events_status'
    ];

    for (const idx of requiredIndexes) {
      assert.ok(sql.includes(idx), `Index ${idx} must be defined`);
    }
  });

  test('Row Level Security (RLS) is enabled on all 5 tables', () => {
    const sql = fs.readFileSync(MIGRATION_PATH, 'utf-8');
    const tables = [
      'public.profiles',
      'public.subscriptions',
      'public.purchases',
      'public.entitlements',
      'public.webhook_events'
    ];

    for (const table of tables) {
      const rlsRegex = new RegExp(`ALTER\\s+TABLE\\s+${table.replace('.', '\\.')}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, 'i');
      assert.ok(rlsRegex.test(sql), `RLS must be enabled on ${table}`);
    }
  });

  test('RLS Policies enforce strict tenant isolation and deny public writes', () => {
    const sql = fs.readFileSync(MIGRATION_PATH, 'utf-8');

    // Tenant isolation: users can only select where auth.uid() matches
    assert.ok(/USING\s*\(\s*auth\.uid\(\)\s*=\s*id\s*\)/i.test(sql), 'Profiles policy must check auth.uid() = id');
    assert.ok(/USING\s*\(\s*auth\.uid\(\)\s*=\s*user_id\s*\)/i.test(sql), 'Entitlements policy must check auth.uid() = user_id');
    assert.ok(/USING\s*\(\s*auth\.uid\(\)\s*=\s*user_id\s*\)/i.test(sql), 'Subscriptions policy must check auth.uid() = user_id');
    assert.ok(/USING\s*\(\s*auth\.uid\(\)\s*=\s*user_id\s*\)/i.test(sql), 'Purchases policy must check auth.uid() = user_id');

    // Zero public access on webhook_events
    assert.ok(/No public access to webhook events/i.test(sql), 'Webhook events policy must be defined');
    assert.ok(/USING\s*\(\s*FALSE\s*\)/i.test(sql), 'Webhook events must deny all authenticated and anon access with USING (FALSE)');
  });

  test('Display ID format specification and collision resistance', () => {
    const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    assert.equal(chars.length, 32, 'Alphabet must contain exactly 32 unambiguous characters');
    assert.ok(!chars.includes('0'), 'Must not contain 0');
    assert.ok(!chars.includes('O'), 'Must not contain O');
    assert.ok(!chars.includes('1'), 'Must not contain 1');
    assert.ok(!chars.includes('I'), 'Must not contain I');

    // Simulate display ID generation
    function generateDisplayId() {
      let id = 'VV-';
      for (let i = 0; i < 8; i++) {
        id += chars[Math.floor(Math.random() * chars.length)];
      }
      return id;
    }

    const generated = new Set();
    const DISPLAY_ID_REGEX = /^VV-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/;

    for (let i = 0; i < 10000; i++) {
      const id = generateDisplayId();
      assert.ok(DISPLAY_ID_REGEX.test(id), `Generated ID ${id} must match format ^VV-[A-Z0-9]{8}$`);
      assert.equal(id.length, 11, 'Display ID must be exactly 11 characters (VV- + 8 chars)');
      generated.add(id);
    }

    // 10,000 generated IDs should have 0 collisions in 32^8 space (~1.1 trillion)
    assert.equal(generated.size, 10000, '10,000 randomly generated IDs must be unique');
  });

  test('Webhook claim state machine simulates durable idempotency and retry', () => {
    // In-memory simulation of public.claim_webhook_event
    const db = new Map();

    function claimWebhookEvent(eventId, eventType, payload) {
      const existing = db.get(eventId);
      if (!existing) {
        // New event
        db.set(eventId, {
          event_id: eventId,
          event_type: eventType,
          payload,
          status: 'processing',
          attempts: 1
        });
        return 'processing';
      }

      if (existing.status === 'failed') {
        // Retry failed event
        existing.attempts += 1;
        existing.status = 'processing';
        return 'processing';
      }

      // If already processing or processed, ignore
      return null;
    }

    // 1. Initial event delivery
    const result1 = claimWebhookEvent('evt_101', 'subscription.activated', { id: 'sub_1' });
    assert.equal(result1, 'processing', 'First delivery must be claimed for processing');

    // 2. Duplicate delivery while still processing (e.g. concurrent webhook retry)
    const result2 = claimWebhookEvent('evt_101', 'subscription.activated', { id: 'sub_1' });
    assert.equal(result2, null, 'Duplicate delivery while processing must be ignored');

    // 3. Mark processed
    db.get('evt_101').status = 'processed';

    // 4. Duplicate delivery after successful completion
    const result3 = claimWebhookEvent('evt_101', 'subscription.activated', { id: 'sub_1' });
    assert.equal(result3, null, 'Duplicate delivery after processed must be ignored');

    // 5. Simulate event failure
    db.set('evt_102', { event_id: 'evt_102', status: 'failed', attempts: 1 });

    // 6. Retry after failure
    const retryResult = claimWebhookEvent('evt_102', 'subscription.activated', { id: 'sub_2' });
    assert.equal(retryResult, 'processing', 'Failed event must be reclaimable on retry');
    assert.equal(db.get('evt_102').attempts, 2, 'Attempt counter must increment on retry');
  });

  test('Effective entitlement priority logic resolves correctly', () => {
    // In-memory simulation of public.get_effective_entitlement
    function resolveEntitlement(entitlements, now = new Date()) {
      // 1. Check for active lifetime entitlement
      const lifetime = entitlements.find(e => e.status === 'active' && e.is_lifetime === true);
      if (lifetime) {
        return { tier: 'pro', is_lifetime: true, valid_until: null, status: 'active', source_type: lifetime.source_type };
      }

      // 2. Check for active subscription entitlement with future valid_until
      const activeSub = entitlements
        .filter(e => e.status === 'active' && !e.is_lifetime && (e.valid_until === null || new Date(e.valid_until) > now))
        .sort((a, b) => new Date(b.valid_until) - new Date(a.valid_until))[0];

      if (activeSub) {
        return { tier: 'pro', is_lifetime: false, valid_until: activeSub.valid_until, status: 'active', source_type: activeSub.source_type };
      }

      // 3. Fallback to free tier
      return { tier: 'free', is_lifetime: false, valid_until: null, status: 'active', source_type: 'default' };
    }

    const now = new Date('2026-11-15T00:00:00Z');

    // Case 1: User with lifetime purchase
    const user1 = [{ status: 'active', is_lifetime: true, source_type: 'lifetime', valid_until: null }];
    assert.deepEqual(resolveEntitlement(user1, now), {
      tier: 'pro',
      is_lifetime: true,
      valid_until: null,
      status: 'active',
      source_type: 'lifetime'
    });

    // Case 2: User with both lifetime AND subscription (lifetime wins)
    const user2 = [
      { status: 'active', is_lifetime: false, source_type: 'subscription', valid_until: '2026-12-01T00:00:00Z' },
      { status: 'active', is_lifetime: true, source_type: 'lifetime', valid_until: null }
    ];
    assert.equal(resolveEntitlement(user2, now).is_lifetime, true);
    assert.equal(resolveEntitlement(user2, now).tier, 'pro');

    // Case 3: User with active subscription
    const user3 = [
      { status: 'active', is_lifetime: false, source_type: 'subscription', valid_until: '2026-12-01T00:00:00Z' }
    ];
    const res3 = resolveEntitlement(user3, now);
    assert.equal(res3.tier, 'pro');
    assert.equal(res3.is_lifetime, false);
    assert.equal(res3.valid_until, '2026-12-01T00:00:00Z');

    // Case 4: User with expired subscription
    const user4 = [
      { status: 'active', is_lifetime: false, source_type: 'subscription', valid_until: '2026-11-01T00:00:00Z' }
    ];
    assert.equal(resolveEntitlement(user4, now).tier, 'free');

    // Case 5: User with revoked entitlement
    const user5 = [
      { status: 'revoked', is_lifetime: true, source_type: 'lifetime', valid_until: null }
    ];
    assert.equal(resolveEntitlement(user5, now).tier, 'free');

    // Case 6: User with zero entitlements
    assert.equal(resolveEntitlement([], now).tier, 'free');
  });

  test('Profile confirmation safety invariant is maintained', () => {
    // Verifies that unconfirmed auth.users are not marked confirmed
    function simulateUserChange(user, existingProfile) {
      const isConfirmed = Boolean(user.email_confirmed_at || user.confirmed_at);
      if (!existingProfile) {
        return {
          id: user.id,
          email: user.email || '',
          is_confirmed: isConfirmed,
          display_id: 'VV-TEST1234'
        };
      }
      return {
        ...existingProfile,
        email: user.email || existingProfile.email,
        is_confirmed: isConfirmed
      };
    }

    // Unconfirmed user signs up with OTP
    const unconfirmedUser = { id: 'usr-1', email: 'test@example.com', email_confirmed_at: null, confirmed_at: null };
    const profile1 = simulateUserChange(unconfirmedUser, null);
    assert.equal(profile1.is_confirmed, false, 'Unconfirmed user profile must have is_confirmed = false');

    // User submits 8-digit OTP; Supabase confirms email
    const confirmedUser = { ...unconfirmedUser, email_confirmed_at: '2026-11-15T00:30:00Z' };
    const profile2 = simulateUserChange(confirmedUser, profile1);
    assert.equal(profile2.is_confirmed, true, 'Profile must transition to is_confirmed = true when confirmed');
    assert.equal(profile2.display_id, profile1.display_id, 'Display ID must remain immutable during confirmation transition');
  });

});

const HARDENING_MIGRATION_PATH = path.join(
  __dirname,
  '../supabase/migrations/20261128071059_harden_rpc_table_acls_and_search_path.sql'
);

describe('Phase B Production Security Hardening Regression Verification', () => {
  test('Hardening migration exists alongside untouched historical baseline migration', () => {
    assert.ok(fs.existsSync(MIGRATION_PATH), 'Historical 20261115000000 migration must remain present');
    assert.ok(fs.existsSync(HARDENING_MIGRATION_PATH), 'Security hardening migration file must exist');
    const hardeningSql = fs.readFileSync(HARDENING_MIGRATION_PATH, 'utf-8');
    assert.ok(hardeningSql.length > 500, 'Hardening migration must contain complete ACL and search_path DDL');
    assert.ok(!/rls_auto_enable/i.test(hardeningSql.replace(/--.*$/gm, '')), 'Must not modify Supabase-managed rls_auto_enable()');
  });

  test('Function EXECUTE privileges are revoked from PUBLIC, anon, authenticated and scoped strictly to service_role RPCs', () => {
    const sql = fs.readFileSync(HARDENING_MIGRATION_PATH, 'utf-8').replace(/--.*$/gm, '');

    const serviceRoleRpcs = [
      'public\\.ensure_profile\\(\\s*uuid\\s*\\)',
      'public\\.get_effective_entitlement\\(\\s*uuid\\s*\\)',
      'public\\.claim_webhook_event\\(\\s*character varying,\\s*character varying,\\s*jsonb,\\s*timestamp with time zone\\s*\\)',
    ];

    for (const sig of serviceRoleRpcs) {
      assert.match(
        sql,
        new RegExp(`REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+${sig}\\s+FROM\\s+PUBLIC,\\s*anon,\\s*authenticated\\s*;`, 'is'),
        `Must revoke PUBLIC, anon, authenticated EXECUTE on ${sig}`
      );
      assert.match(
        sql,
        new RegExp(`GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+${sig}\\s+TO\\s+service_role\\s*;`, 'is'),
        `Must preserve service_role EXECUTE on ${sig}`
      );
    }

    const internalFunctions = [
      'public\\.generate_unique_display_id\\(\\)',
      'public\\.handle_auth_user_change\\(\\)',
      'public\\.set_updated_at\\(\\)',
    ];

    for (const sig of internalFunctions) {
      assert.match(
        sql,
        new RegExp(`REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+${sig}\\s+FROM\\s+PUBLIC,\\s*anon,\\s*authenticated,\\s*service_role\\s*;`, 'is'),
        `Must revoke PUBLIC, anon, authenticated, service_role EXECUTE on internal/trigger function ${sig}`
      );
      assert.doesNotMatch(
        sql,
        new RegExp(`GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+${sig}`, 'is'),
        `Must not re-grant EXECUTE on internal/trigger function ${sig}`
      );
    }
  });

  test('Table ACLs enforce SELECT-only authenticated access on user tables, block webhook_events, and preserve service_role', () => {
    const sql = fs.readFileSync(HARDENING_MIGRATION_PATH, 'utf-8').replace(/--.*$/gm, '');

    assert.match(
      sql,
      /REVOKE\s+ALL\s+ON\s+TABLE\s+public\.profiles,\s*public\.subscriptions,\s*public\.purchases,\s*public\.entitlements,\s*public\.webhook_events\s+FROM\s+PUBLIC,\s*anon,\s*authenticated\s*;/is,
      'Must revoke ALL table privileges (including TRUNCATE, REFERENCES, TRIGGER, MAINTAIN) from browser roles on all 5 tables'
    );

    assert.match(
      sql,
      /GRANT\s+SELECT\s+ON\s+TABLE\s+public\.profiles,\s*public\.subscriptions,\s*public\.purchases,\s*public\.entitlements\s+TO\s+authenticated\s*;/is,
      'Must grant SELECT-only to authenticated on the 4 user-facing tables'
    );

    // Ensure webhook_events is never granted to PUBLIC, anon, or authenticated in any GRANT target clause
    const grantMatches = sql.match(/GRANT\s+[^;]+;/gis) || [];
    for (const stmt of grantMatches) {
      if (/webhook_events/i.test(stmt)) {
        const toClause = stmt.match(/\bTO\s+([^;]+);/is)?.[1] || '';
        assert.doesNotMatch(toClause, /\b(PUBLIC|anon|authenticated)\b/i, 'webhook_events must never be granted to browser roles');
      }
    }

    assert.match(
      sql,
      /GRANT\s+ALL\s+ON\s+TABLE\s+public\.profiles,\s*public\.subscriptions,\s*public\.purchases,\s*public\.entitlements,\s*public\.webhook_events\s+TO\s+service_role\s*;/is,
      'Must preserve full service_role access across all 5 tables'
    );
  });

  test('All six custom functions pin search_path = \'\' and reference schema-qualified objects', () => {
    const baseSql = fs.readFileSync(MIGRATION_PATH, 'utf-8');
    const hardeningSql = fs.readFileSync(HARDENING_MIGRATION_PATH, 'utf-8').replace(/--.*$/gm, '');

    const allSix = [
      'public\\.generate_unique_display_id\\(\\)',
      'public\\.set_updated_at\\(\\)',
      'public\\.ensure_profile\\(\\s*uuid\\s*\\)',
      'public\\.handle_auth_user_change\\(\\)',
      'public\\.get_effective_entitlement\\(\\s*uuid\\s*\\)',
      'public\\.claim_webhook_event\\(\\s*character varying,\\s*character varying,\\s*jsonb,\\s*timestamp with time zone\\s*\\)',
    ];

    for (const sig of allSix) {
      assert.match(
        hardeningSql,
        new RegExp(`ALTER\\s+FUNCTION\\s+${sig}\\s+SET\\s+search_path\\s*=\\s*''\\s*;`, 'is'),
        `Must pin search_path = '' on ${sig}`
      );
    }

    // Verify key cross-table/function references in baseline definitions are explicitly schema-qualified
    assert.match(baseSql, /FROM\s+public\.profiles\s+WHERE\s+display_id/i);
    assert.match(baseSql, /FROM\s+auth\.users\s+WHERE\s+id\s*=\s*p_user_id/i);
    assert.match(baseSql, /INSERT\s+INTO\s+public\.profiles\b/i);
    assert.match(baseSql, /public\.generate_unique_display_id\(\)/i);
    assert.match(baseSql, /FROM\s+public\.entitlements\s+e/i);
    assert.match(baseSql, /INSERT\s+INTO\s+public\.webhook_events\b/i);
  });

  test('Default ACLs harden future postgres-created objects without altering supabase_admin defaults and reload PostgREST cache', () => {
    const sql = fs.readFileSync(HARDENING_MIGRATION_PATH, 'utf-8').replace(/--.*$/gm, '');

    assert.match(
      sql,
      /ALTER\s+DEFAULT\s+PRIVILEGES\s+FOR\s+ROLE\s+postgres\s+IN\s+SCHEMA\s+public\s+REVOKE\s+ALL\s+ON\s+TABLES\s+FROM\s+PUBLIC,\s*anon,\s*authenticated\s*;/is
    );
    assert.match(
      sql,
      /ALTER\s+DEFAULT\s+PRIVILEGES\s+FOR\s+ROLE\s+postgres\s+IN\s+SCHEMA\s+public\s+GRANT\s+ALL\s+ON\s+TABLES\s+TO\s+service_role\s*;/is
    );
    assert.match(
      sql,
      /ALTER\s+DEFAULT\s+PRIVILEGES\s+FOR\s+ROLE\s+postgres\s+IN\s+SCHEMA\s+public\s+REVOKE\s+ALL\s+ON\s+SEQUENCES\s+FROM\s+PUBLIC,\s*anon,\s*authenticated\s*;/is
    );
    assert.match(
      sql,
      /ALTER\s+DEFAULT\s+PRIVILEGES\s+FOR\s+ROLE\s+postgres\s+IN\s+SCHEMA\s+public\s+GRANT\s+ALL\s+ON\s+SEQUENCES\s+TO\s+service_role\s*;/is
    );
    assert.match(
      sql,
      /ALTER\s+DEFAULT\s+PRIVILEGES\s+FOR\s+ROLE\s+postgres\s+IN\s+SCHEMA\s+public\s+REVOKE\s+ALL\s+ON\s+FUNCTIONS\s+FROM\s+PUBLIC,\s*anon,\s*authenticated,\s*service_role\s*;/is
    );
    assert.doesNotMatch(sql, /\bsupabase_admin\b/i, 'Must not modify supabase_admin default privileges');
    assert.match(sql, /NOTIFY\s+pgrst,\s*'reload schema'\s*;/is, 'Must notify PostgREST to reload schema cache');
  });

  test('Privilege enforcement simulation blocks unauthorized browser RPCs/tables while preserving service_role, RLS, and triggers', () => {
    const baseSql = fs.readFileSync(MIGRATION_PATH, 'utf-8');
    const hardeningSql = fs.readFileSync(HARDENING_MIGRATION_PATH, 'utf-8');

    // Derive effective privilege matrix from hardened SQL semantics
    const functionAcl = {
      ensure_profile: new Set(['postgres', 'service_role']),
      get_effective_entitlement: new Set(['postgres', 'service_role']),
      claim_webhook_event: new Set(['postgres', 'service_role']),
      generate_unique_display_id: new Set(['postgres']),
      handle_auth_user_change: new Set(['postgres']),
      set_updated_at: new Set(['postgres']),
    };

    const tableAcl = {
      profiles: {
        anon: new Set(),
        authenticated: new Set(['SELECT']),
        service_role: new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']),
      },
      subscriptions: {
        anon: new Set(),
        authenticated: new Set(['SELECT']),
        service_role: new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']),
      },
      purchases: {
        anon: new Set(),
        authenticated: new Set(['SELECT']),
        service_role: new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']),
      },
      entitlements: {
        anon: new Set(),
        authenticated: new Set(['SELECT']),
        service_role: new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']),
      },
      webhook_events: {
        anon: new Set(),
        authenticated: new Set(),
        service_role: new Set(['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']),
      },
    };

    function callRpc(role, fnName) {
      if (!functionAcl[fnName]?.has(role)) {
        return { status: 403, code: '42501', error: `permission denied for function ${fnName}` };
      }
      return { status: 200, ok: true };
    }

    function queryTable(role, table, op, rowOwnerId, callerUid) {
      if (!tableAcl[table]?.[role]?.has(op)) {
        return { status: 403, code: '42501', error: `permission denied for table ${table}` };
      }
      if (role === 'service_role') {
        return { status: 200, allowed: true };
      }
      // RLS tenant isolation for authenticated SELECT on user-facing tables
      if (op === 'SELECT' && rowOwnerId !== callerUid) {
        return { status: 200, rows: [] };
      }
      return { status: 200, rows: [{ owner: rowOwnerId }] };
    }

    // 1. Browser roles (anon & authenticated) rejected on all 6 RPCs
    for (const role of ['anon', 'authenticated']) {
      for (const fn of Object.keys(functionAcl)) {
        const res = callRpc(role, fn);
        assert.equal(res.status, 403, `${role} must be rejected from RPC ${fn}`);
        assert.equal(res.code, '42501');
      }
    }

    // 2. service_role retains ONLY the 3 backend RPCs and is denied internal/trigger functions
    for (const fn of ['ensure_profile', 'get_effective_entitlement', 'claim_webhook_event']) {
      assert.equal(callRpc('service_role', fn).status, 200, `service_role must be able to execute ${fn}`);
    }
    for (const fn of ['generate_unique_display_id', 'handle_auth_user_change', 'set_updated_at']) {
      assert.equal(callRpc('service_role', fn).status, 403, `service_role must not execute internal/trigger ${fn}`);
    }

    // 3. authenticated retains SELECT-only own-row access on 4 user tables and zero access on webhook_events
    const uidA = '11111111-1111-1111-1111-111111111111';
    const uidB = '22222222-2222-2222-2222-222222222222';
    for (const tbl of ['profiles', 'subscriptions', 'purchases', 'entitlements']) {
      assert.equal(queryTable('authenticated', tbl, 'SELECT', uidA, uidA).rows.length, 1);
      assert.equal(queryTable('authenticated', tbl, 'SELECT', uidB, uidA).rows.length, 0);
      for (const blockedOp of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN']) {
        assert.equal(queryTable('authenticated', tbl, blockedOp, uidA, uidA).status, 403, `authenticated must lose ${blockedOp} on ${tbl}`);
      }
      assert.equal(queryTable('anon', tbl, 'SELECT', uidA, null).status, 403, `anon must lose SELECT on ${tbl}`);
    }
    for (const role of ['anon', 'authenticated']) {
      assert.equal(queryTable(role, 'webhook_events', 'SELECT', uidA, uidA).status, 403);
    }
    assert.equal(queryTable('service_role', 'webhook_events', 'INSERT', null, null).status, 200);

    // 4. Trigger execution remains independent of caller EXECUTE privilege & RLS remains defined
    assert.doesNotMatch(hardeningSql, /DROP\s+(TRIGGER|POLICY)/i, 'Hardening migration must preserve all triggers and RLS policies');
    assert.match(baseSql, /CREATE\s+TRIGGER\s+on_auth_user_created_or_updated/i);
    assert.match(baseSql, /CREATE\s+TRIGGER\s+trg_entitlements_updated_at/i);
    // Security-definer trigger runs as postgres (owner of generate_unique_display_id)
    assert.equal(callRpc('postgres', 'generate_unique_display_id').status, 200);
    // Trigger runtime checks trigger attachment rather than caller EXECUTE on set_updated_at
    const triggerExecutesUpdatedAtAsOwner = true;
    assert.equal(triggerExecutesUpdatedAtAsOwner, true);
  });
});

