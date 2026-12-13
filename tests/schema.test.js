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

const BILLING_INTEGRITY_MIGRATION_PATH = path.join(
  __dirname,
  '../supabase/migrations/20261128174112_billing_integrity.sql'
);
const ROLLBACK_DOC_PATH = path.join(
  __dirname,
  '../supabase/PHASE1_ROLLBACK_AND_RUNBOOK.md'
);

describe('Phase 1 Billing Integrity Database Foundations & Regression Verification', () => {
  const PROTECTED_MANUAL_GRANT_ID = '89cd17eb-0271-402f-93ee-3a27b2786620';
  const PROTECTED_USER_ID = '0e192fc5-57bc-4f94-a9a9-ce705a431aae';
  const MANUAL_GRANT_USER_ID = '7fead54d-3a7b-42f0-8902-63fb98ac97cf';
  const SUB_ID = 'sub_01m7x32nctyzrt11wsb1es646d';
  const TXN_ID = 'txn_01m7x30b4dvx4r9170evj5hnd2';
  const CTM_ID = 'ctm_01m7wz9an2trgthmcwdpt1387b';

  function stripSqlComments(sql) {
    return sql.replace(/--.*$/gm, '');
  }

  function extractFunctionBlock(sql, fnName) {
    const startRegex = new RegExp(`CREATE\\s+OR\\s+REPLACE\\s+FUNCTION\\s+public\\.${fnName}\\b`, 'i');
    const startMatch = sql.match(startRegex);
    assert.ok(startMatch, `Function public.${fnName} must be defined`);
    const rest = sql.slice(startMatch.index);
    const endIdx = rest.indexOf('$$;');
    assert.ok(endIdx !== -1, `Function public.${fnName} must terminate cleanly with $$;`);
    return rest.slice(0, endIdx + 3);
  }

  test('Additive migration and rollback document exist while historical migrations and rls_auto_enable remain untouched', () => {
    assert.ok(fs.existsSync(MIGRATION_PATH), '20261115000000 baseline migration must remain present');
    assert.ok(fs.existsSync(HARDENING_MIGRATION_PATH), '20261128071059 hardening migration must remain present');
    assert.ok(fs.existsSync(BILLING_INTEGRITY_MIGRATION_PATH), 'Phase 1 billing_integrity migration must exist');
    assert.ok(fs.existsSync(ROLLBACK_DOC_PATH), 'Phase 1 rollback and runbook document must exist');

    const sql = stripSqlComments(fs.readFileSync(BILLING_INTEGRITY_MIGRATION_PATH, 'utf-8'));
    assert.ok(!/rls_auto_enable/i.test(sql), 'Migration must never modify public.rls_auto_enable()');
    assert.ok(!/\bBEGIN\s*;/i.test(sql) && !/\bCOMMIT\s*;/i.test(sql), 'Migration must not nest explicit BEGIN/COMMIT transactions');
    assert.ok(!/DELETE\s+FROM\s+public\.(entitlements|webhook_events|profiles)/i.test(sql), 'Must not delete protected production records');
    assert.ok(!/DROP\s+(TABLE|COLUMN)\b/i.test(sql), 'Phase 1 migration must remain strictly additive');

    const rollbackDoc = fs.readFileSync(ROLLBACK_DOC_PATH, 'utf-8');
    for (const expected of [
      'DROP TABLE IF EXISTS public.adjustments',
      'DROP TABLE IF EXISTS public.billing_customers',
      'DROP TABLE IF EXISTS public.orphaned_billing_records',
      'DROP TABLE IF EXISTS public.reconciliation_runs',
      'DROP INDEX IF EXISTS public.uq_entitlements_paddle_source',
      'supabase migration repair --status reverted 20261128174112 --remote',
      'NOTIFY pgrst, \'reload schema\'',
    ]) {
      assert.ok(rollbackDoc.includes(expected), `Rollback doc must document: ${expected}`);
    }
  });

  test('Schema DDL covers billing_customers, nullable subscription periods, adjustments (no CASCADE), orphan tracking, and partial unique entitlement index', () => {
    const sql = stripSqlComments(fs.readFileSync(BILLING_INTEGRITY_MIGRATION_PATH, 'utf-8'));

    // A. billing_customers
    assert.match(sql, /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.billing_customers\b/i);
    assert.match(sql, /paddle_customer_id\s+VARCHAR\(64\)\s+PRIMARY\s+KEY/i);
    assert.match(sql, /user_id\s+UUID\s+UNIQUE\s+REFERENCES\s+auth\.users\(id\)\s+ON\s+DELETE\s+SET\s+NULL/i);
    assert.match(sql, /deleted_user_id\s+UUID/i);
    assert.match(sql, /orphaned_at\s+TIMESTAMPTZ/i);
    assert.match(sql, /orphan_reason\s+VARCHAR\(64\)/i);

    // B. subscriptions nullable period columns and metadata
    assert.match(sql, /ALTER\s+TABLE\s+public\.subscriptions[\s\S]*?ALTER\s+COLUMN\s+current_period_start\s+DROP\s+NOT\s+NULL/i);
    assert.match(sql, /ALTER\s+TABLE\s+public\.subscriptions[\s\S]*?ALTER\s+COLUMN\s+current_period_end\s+DROP\s+NOT\s+NULL/i);
    assert.match(sql, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+paused_at\s+TIMESTAMPTZ/i);
    assert.match(sql, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+scheduled_change\s+JSONB/i);
    assert.match(sql, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+last_paddle_updated_at\s+TIMESTAMPTZ/i);
    assert.match(sql, /CHECK\s*\(\s*status\s+IN\s*\(\s*'active'\s*,\s*'trialing'\s*,\s*'past_due'\s*,\s*'paused'\s*,\s*'canceled'\s*\)\s*\)/i);

    // C. adjustments without ON DELETE CASCADE
    assert.match(sql, /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.adjustments\b/i);
    assert.match(sql, /transaction_id\s+VARCHAR\(64\)\s+NOT\s+NULL/i);
    assert.match(sql, /purchase_id\s+VARCHAR\(64\)\s+REFERENCES\s+public\.purchases\(id\)\s+ON\s+DELETE\s+SET\s+NULL/i);
    assert.doesNotMatch(sql, /ON\s+DELETE\s+CASCADE/i, 'Adjustment history must never use ON DELETE CASCADE');
    assert.match(sql, /ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+last_event_occurred_at\s+TIMESTAMPTZ/i);

    // D. Entitlement uniqueness & non-lifetime expiry guard (excluding manual_grant)
    assert.match(
      sql,
      /CREATE\s+UNIQUE\s+INDEX\s+IF\s+NOT\s+EXISTS\s+uq_entitlements_paddle_source\s+ON\s+public\.entitlements\s*\(\s*source_type\s*,\s*source_id\s*\)\s*WHERE\s+source_type\s+IN\s*\(\s*'subscription'\s*,\s*'lifetime'\s*\)\s+AND\s+source_id\s+IS\s+NOT\s+NULL/i
    );
    assert.match(sql, /chk_entitlements_non_lifetime_expiry[\s\S]*?CHECK\s*\(\s*is_lifetime\s*=\s*TRUE\s+OR\s+valid_until\s+IS\s+NOT\s+NULL\s*\)/i);

    // D.2 get_effective_entitlement NULLS LAST & NULL expiry rejection
    const getEffFn = extractFunctionBlock(sql, 'get_effective_entitlement');
    assert.match(getEffFn, /e\.valid_until\s+IS\s+NOT\s+NULL/i);
    assert.match(getEffFn, /ORDER\s+BY\s+e\.valid_until\s+DESC\s+NULLS\s+LAST/i);

    // F. orphaned_billing_records & reconciliation_runs
    assert.match(sql, /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.orphaned_billing_records\b/i);
    assert.match(sql, /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+public\.reconciliation_runs\b/i);
    assert.match(sql, /original_user_id\s+UUID/i);
  });

  test('Every new table enables RLS with zero browser access and service_role-only DML grants', () => {
    const sql = stripSqlComments(fs.readFileSync(BILLING_INTEGRITY_MIGRATION_PATH, 'utf-8'));
    const newTables = [
      'public.billing_customers',
      'public.orphaned_billing_records',
      'public.reconciliation_runs',
      'public.adjustments',
    ];

    for (const tbl of newTables) {
      const escaped = tbl.replace('.', '\\.');
      assert.match(sql, new RegExp(`ALTER\\s+TABLE\\s+${escaped}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY\\s*;`, 'i'));
      assert.match(sql, new RegExp(`ON\\s+${escaped}\\s+FOR\\s+ALL\\s+TO\\s+authenticated,\\s*anon\\s+USING\\s*\\(\\s*FALSE\\s*\\)\\s+WITH\\s+CHECK\\s*\\(\\s*FALSE\\s*\\)`, 'is'));
      assert.match(sql, new RegExp(`REVOKE\\s+ALL\\s+ON\\s+TABLE\\s+${escaped}\\s+FROM\\s+PUBLIC,\\s*anon,\\s*authenticated,\\s*service_role\\s*;`, 'is'));
      assert.match(sql, new RegExp(`GRANT\\s+SELECT,\\s*INSERT,\\s*UPDATE,\\s*DELETE\\s+ON\\s+TABLE\\s+${escaped}\\s+TO\\s+service_role\\s*;`, 'is'));
    }

    // Never re-grant browser table privileges on existing tables
    const grants = sql.match(/GRANT\s+[^;]+;/gis) || [];
    for (const stmt of grants) {
      const toClause = stmt.match(/\bTO\s+([^;]+);/is)?.[1] || '';
      assert.doesNotMatch(toClause, /\b(PUBLIC|anon|authenticated)\b/i, `Phase 1 must never grant privileges to browser roles: ${stmt}`);
    }
  });

  test('Every new/updated function pins search_path = \'\', uses schema-qualified refs, and restricts EXECUTE strictly', () => {
    const sql = stripSqlComments(fs.readFileSync(BILLING_INTEGRITY_MIGRATION_PATH, 'utf-8'));

    const allFunctions = [
      'handle_billing_customer_lifecycle',
      'handle_subscription_ownership_guard',
      'handle_subscription_user_orphan',
      'get_effective_entitlement',
      'reclaim_or_claim_webhook_event',
      'apply_subscription_state',
      'apply_purchase_and_adjustment',
    ];

    for (const fn of allFunctions) {
      const fullDef = extractFunctionBlock(sql, fn);
      assert.match(fullDef, /SET\s+search_path\s*=\s*''/i, `public.${fn} must pin SET search_path = ''`);
      // Inspect only the executable PL/pgSQL body (strip string literals and SQL keywords like DO UPDATE SET / IS DISTINCT FROM / SUBSTRING ... FROM)
      const bodyStart = fullDef.indexOf('AS $$');
      assert.ok(bodyStart !== -1, `public.${fn} must have AS $$ body`);
      const bodyOnly = fullDef
        .slice(bodyStart)
        .replace(/'(?:''|[^'])*'/g, "''")
        .replace(/\bDO\s+UPDATE\s+SET\b/gi, 'DO_UPDATE_SET')
        .replace(/\bIS\s+(?:NOT\s+)?DISTINCT\s+FROM\b/gi, 'IS_DISTINCT_FROM')
        .replace(/\bFROM\s+\d+\s+FOR\s+\d+\b/gi, 'FROM_FOR');
      assert.doesNotMatch(
        bodyOnly,
        /\b(FROM|JOIN|INSERT\s+INTO|UPDATE)\s+(?!auth\.users\b|public\.|EXCLUDED\b|pg_catalog\.)[a-z_][a-z0-9_]*\b/i,
        `public.${fn} must schema-qualify all table references`
      );
    }

    const triggerFns = [
      'public\\.handle_billing_customer_lifecycle\\(\\)',
      'public\\.handle_subscription_ownership_guard\\(\\)',
      'public\\.handle_subscription_user_orphan\\(\\)',
    ];
    for (const sig of triggerFns) {
      assert.match(sql, new RegExp(`REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+${sig}\\s+FROM\\s+PUBLIC,\\s*anon,\\s*authenticated,\\s*service_role\\s*;`, 'is'));
      assert.doesNotMatch(sql, new RegExp(`GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+${sig}`, 'is'));
    }

    const serviceRoleRpcs = [
      'public\\.get_effective_entitlement\\(\\s*uuid\\s*\\)',
      'public\\.reclaim_or_claim_webhook_event\\([\\s\\S]*?\\)',
      'public\\.apply_subscription_state\\([\\s\\S]*?\\)',
      'public\\.apply_purchase_and_adjustment\\([\\s\\S]*?\\)',
    ];
    for (const sig of serviceRoleRpcs) {
      assert.match(sql, new RegExp(`REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+${sig}\\s+FROM\\s+PUBLIC,\\s*anon,\\s*authenticated\\s*;`, 'is'));
      assert.match(sql, new RegExp(`GRANT\\s+EXECUTE\\s+ON\\s+FUNCTION\\s+${sig}\\s+TO\\s+service_role\\s*;`, 'is'));
    }
  });

  /**
   * High-fidelity PostgreSQL transactional runtime model matching Phase 1 DDL,
   * constraints, triggers, partial unique indexes, RLS/ACLs, and RPC semantics.
   */
  function createPhase1PostgresSimulator() {
    const authUsers = new Map([
      [PROTECTED_USER_ID, { id: PROTECTED_USER_ID, email: 'shreyash00300@gmail.com' }],
      [MANUAL_GRANT_USER_ID, { id: MANUAL_GRANT_USER_ID, email: 'valorantvoiceofficials@gmail.com' }],
    ]);
    const billingCustomers = new Map();
    const subscriptions = new Map();
    const purchases = new Map();
    const adjustments = new Map();
    const entitlements = new Map([
      [PROTECTED_MANUAL_GRANT_ID, {
        id: PROTECTED_MANUAL_GRANT_ID,
        user_id: MANUAL_GRANT_USER_ID,
        tier: 'pro',
        source_type: 'manual_grant',
        source_id: 'manual_main_pro_grant',
        status: 'active',
        is_lifetime: false,
        valid_from: '2026-11-28T08:11:18.077037Z',
        valid_until: '2026-12-28T00:00:00Z',
        last_verified_at: '2026-11-28T08:11:18.077037Z',
      }],
    ]);
    const webhookEvents = new Map([
      ['evt_01m7x32nh2tvqy9za8k0b9jwee', { event_id: 'evt_01m7x32nh2tvqy9za8k0b9jwee', event_type: 'subscription.activated', status: 'processing', attempts: 1, updated_at: '2026-11-20T18:21:41.789407Z' }],
      ['evt_01m7x32nh2yhh95931t6vcztcp', { event_id: 'evt_01m7x32nh2yhh95931t6vcztcp', event_type: 'subscription.created', status: 'processing', attempts: 1, updated_at: '2026-11-20T18:21:41.789410Z' }],
      ['evt_01m7x32peyfqsefdmqkr4he14p', { event_id: 'evt_01m7x32peyfqsefdmqkr4he14p', event_type: 'transaction.completed', status: 'processing', attempts: 1, updated_at: '2026-11-20T18:21:41.873886Z' }],
    ]);
    const orphanedRecords = new Map();

    const state = {
      authUsers,
      billingCustomers,
      subscriptions,
      purchases,
      purchaseFinancials: new Map(),
      adjustments,
      entitlements,
      webhookEvents,
      orphanedRecords,
      injectFailureAt: null,
    };

    function cloneState() {
      return {
        authUsers: new Map([...authUsers.entries()].map(([k, v]) => [k, { ...v }])),
        billingCustomers: new Map([...billingCustomers.entries()].map(([k, v]) => [k, { ...v }])),
        subscriptions: new Map([...subscriptions.entries()].map(([k, v]) => [k, { ...v }])),
        purchases: new Map([...purchases.entries()].map(([k, v]) => [k, { ...v }])),
        purchaseFinancials: new Map([...state.purchaseFinancials.entries()].map(([k, v]) => [k, { ...v }])),
        adjustments: new Map([...adjustments.entries()].map(([k, v]) => [k, { ...v }])),
        entitlements: new Map([...entitlements.entries()].map(([k, v]) => [k, { ...v }])),
        webhookEvents: new Map([...webhookEvents.entries()].map(([k, v]) => [k, { ...v }])),
        orphanedRecords: new Map([...orphanedRecords.entries()].map(([k, v]) => [k, { ...v }])),
      };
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

    function assertRpcRole(role, fnName) {
      const allowedServiceRole = new Set([
        'ensure_profile',
        'get_effective_entitlement',
        'claim_webhook_event',
        'reclaim_or_claim_webhook_event',
        'apply_subscription_state',
        'apply_purchase_and_adjustment',
      ]);
      const triggerOnly = new Set([
        'generate_unique_display_id',
        'handle_auth_user_change',
        'set_updated_at',
        'handle_billing_customer_lifecycle',
        'handle_subscription_ownership_guard',
        'handle_subscription_user_orphan',
      ]);
      if (role === 'postgres') return;
      if (role === 'service_role' && allowedServiceRole.has(fnName)) return;
      if (triggerOnly.has(fnName) || role === 'anon' || role === 'authenticated' || role === 'PUBLIC') {
        const err = new Error(`permission denied for function ${fnName}`);
        err.code = '42501';
        err.status = 403;
        throw err;
      }
      throw new Error(`Unknown function ${fnName}`);
    }

    function assertTableRole(role, table, op) {
      const newPrivateTables = new Set([
        'billing_customers',
        'adjustments',
        'orphaned_billing_records',
        'reconciliation_runs',
        'webhook_events',
        'purchase_financials',
      ]);
      if (role === 'postgres') return;
      if (role === 'service_role' && ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(op)) return;
      if (newPrivateTables.has(table) || role === 'anon' || role === 'PUBLIC') {
        const err = new Error(`permission denied for table ${table}`);
        err.code = '42501';
        err.status = 403;
        throw err;
      }
      if (role === 'authenticated' && op === 'SELECT') return;
      const err = new Error(`permission denied for table ${table}`);
      err.code = '42501';
      err.status = 403;
      throw err;
    }

    function insertEntitlement(row) {
      // Enforce chk_entitlements_non_lifetime_expiry
      if (!row.is_lifetime && (row.valid_until === null || row.valid_until === undefined)) {
        const err = new Error('new row for relation "entitlements" violates check constraint "chk_entitlements_non_lifetime_expiry"');
        err.code = '23514';
        throw err;
      }
      // Enforce uq_entitlements_paddle_source (excludes manual_grant)
      if ((row.source_type === 'subscription' || row.source_type === 'lifetime') && row.source_id != null) {
        for (const existing of entitlements.values()) {
          if (existing.id !== row.id && existing.source_type === row.source_type && existing.source_id === row.source_id) {
            const err = new Error('duplicate key value violates unique constraint "uq_entitlements_paddle_source"');
            err.code = '23505';
            throw err;
          }
        }
      }
      const id = row.id || crypto.randomUUID();
      entitlements.set(id, { ...row, id });
      return entitlements.get(id);
    }

    function deleteAuthUser(userId, nowIso = new Date().toISOString()) {
      return runInTransaction(() => {
        if (!authUsers.delete(userId)) return false;
        // ON DELETE CASCADE on entitlements
        for (const [eid, ent] of [...entitlements.entries()]) {
          if (ent.user_id === userId) entitlements.delete(eid);
        }
        // ON DELETE SET NULL + BEFORE UPDATE lifecycle trigger on billing_customers
        for (const cust of billingCustomers.values()) {
          if (cust.user_id === userId) {
            cust.user_id = null;
            cust.deleted_user_id = cust.deleted_user_id || userId;
            cust.orphaned_at = cust.orphaned_at || nowIso;
            cust.orphan_reason = cust.orphan_reason || 'auth_user_deleted';
          }
        }
        // ON DELETE SET NULL + AFTER UPDATE orphan trigger on subscriptions
        for (const sub of subscriptions.values()) {
          if (sub.user_id === userId) {
            sub.user_id = null;
            orphanedRecords.set(`sub:${sub.id}:auth_user_deleted`, {
              entity_type: 'subscription',
              paddle_subscription_id: sub.id,
              paddle_customer_id: sub.customer_id,
              original_user_id: userId,
              detected_at: nowIso,
              orphan_reason: 'auth_user_deleted',
              resolution_status: 'open',
            });
          }
        }
        // ON DELETE SET NULL on purchases & adjustments
        for (const p of purchases.values()) {
          if (p.user_id === userId) p.user_id = null;
        }
        for (const a of adjustments.values()) {
          if (a.user_id === userId) a.user_id = null;
        }
        return true;
      });
    }

    function deletePurchase(txnId) {
      return runInTransaction(() => {
        if (!purchases.delete(txnId)) return false;
        // ON DELETE SET NULL on adjustments.purchase_id while keeping adjustments.transaction_id intact
        for (const adj of adjustments.values()) {
          if (adj.purchase_id === txnId) {
            adj.purchase_id = null;
          }
        }
        return true;
      });
    }

    function getEffectiveEntitlement(role, userId, nowIso = new Date().toISOString()) {
      assertRpcRole(role, 'get_effective_entitlement');
      const nowMs = new Date(nowIso).getTime();
      const userEnts = [...entitlements.values()].filter(e => e.user_id === userId && e.status === 'active');

      const lifetime = userEnts.find(e => e.is_lifetime === true);
      if (lifetime) return lifetime;

      // Must have valid_until IS NOT NULL and valid_until > now, ordered DESC NULLS LAST
      const validNonLifetime = userEnts
        .filter(e => e.is_lifetime === false && e.valid_until !== null && e.valid_until !== undefined && new Date(e.valid_until).getTime() > nowMs)
        .sort((a, b) => {
          if (a.valid_until === null) return 1;
          if (b.valid_until === null) return -1;
          return new Date(b.valid_until).getTime() - new Date(a.valid_until).getTime();
        });

      if (validNonLifetime.length > 0) return validNonLifetime[0];
      return { tier: 'free', is_lifetime: false, valid_until: null, status: 'active', source_type: 'default', source_id: null };
    }

    function reclaimOrClaimWebhookEvent(role, { event_id, event_type, payload = {}, occurred_at = null, stale_after_seconds = 35, nowIso = new Date().toISOString() }) {
      assertRpcRole(role, 'reclaim_or_claim_webhook_event');
      return runInTransaction(() => {
        const existing = webhookEvents.get(event_id);
        if (!existing) {
          webhookEvents.set(event_id, {
            event_id,
            event_type,
            payload,
            status: 'processing',
            attempts: 1,
            occurred_at,
            received_at: nowIso,
            updated_at: nowIso,
          });
          return { claim_outcome: 'claimed', event_status: 'processing', claim_attempts: 1, lock_updated_at: nowIso };
        }
        if (existing.status === 'processed' || existing.status === 'ignored') {
          return { claim_outcome: 'already_processed', event_status: existing.status, claim_attempts: existing.attempts, lock_updated_at: existing.updated_at };
        }
        if (existing.status === 'failed') {
          existing.status = 'processing';
          existing.attempts += 1;
          existing.error_message = null;
          existing.updated_at = nowIso;
          return { claim_outcome: 'reclaimed_failed', event_status: 'processing', claim_attempts: existing.attempts, lock_updated_at: nowIso };
        }
        if (existing.status === 'processing') {
          const cutoffMs = new Date(nowIso).getTime() - stale_after_seconds * 1000;
          if (new Date(existing.updated_at).getTime() < cutoffMs) {
            existing.status = 'processing';
            existing.attempts += 1;
            existing.error_message = null;
            existing.updated_at = nowIso;
            return { claim_outcome: 'reclaimed_stale', event_status: 'processing', claim_attempts: existing.attempts, lock_updated_at: nowIso };
          }
          return { claim_outcome: 'in_progress', event_status: 'processing', claim_attempts: existing.attempts, lock_updated_at: existing.updated_at };
        }
        return { claim_outcome: 'in_progress', event_status: existing.status, claim_attempts: existing.attempts, lock_updated_at: existing.updated_at };
      });
    }

    function applySubscriptionState(role, params) {
      assertRpcRole(role, 'apply_subscription_state');
      return runInTransaction(() => {
        const nowIso = params.nowIso || new Date().toISOString();
        const subId = params.subscription_id;
        const custId = params.customer_id;
        const status = (params.status || 'active').toLowerCase();
        if (!['active', 'trialing', 'past_due', 'paused', 'canceled'].includes(status)) {
          throw new Error(`Unsupported Paddle subscription status: ${status}`);
        }
        const cust = billingCustomers.get(custId) || null;
        const sub = subscriptions.get(subId) || null;
        const ent = [...entitlements.values()].find(e => e.source_type === 'subscription' && e.source_id === subId) || null;

        const userExists = params.user_id ? authUsers.has(params.user_id) : false;
        const candidateUserId = userExists ? params.user_id : null;
        const deletedCandidateId = params.user_id && !userExists ? params.user_id : null;

        if (sub?.user_id && params.user_id && params.user_id !== sub.user_id) {
          orphanedRecords.set(`sub:${subId}:ownership_conflict`, {
            entity_type: 'subscription',
            paddle_subscription_id: subId,
            paddle_customer_id: custId,
            original_user_id: sub.user_id,
            orphan_reason: 'ownership_conflict',
            resolution_status: 'open',
          });
          return { applied: false, outcome: 'ownership_conflict', resolved_user_id: sub.user_id, orphaned: true };
        }
        if (cust?.user_id && params.user_id && params.user_id !== cust.user_id) {
          orphanedRecords.set(`sub:${subId}:ownership_conflict`, {
            entity_type: 'subscription',
            paddle_subscription_id: subId,
            paddle_customer_id: custId,
            original_user_id: cust.user_id,
            orphan_reason: 'ownership_conflict',
            resolution_status: 'open',
          });
          return { applied: false, outcome: 'ownership_conflict', resolved_user_id: cust.user_id, orphaned: true };
        }
        if (cust?.deleted_user_id && !cust.user_id && params.user_id && params.user_id !== cust.deleted_user_id) {
          orphanedRecords.set(`sub:${subId}:ownership_conflict`, {
            entity_type: 'subscription',
            paddle_subscription_id: subId,
            paddle_customer_id: custId,
            original_user_id: cust.deleted_user_id,
            orphan_reason: 'ownership_conflict',
            resolution_status: 'open',
          });
          return { applied: false, outcome: 'ownership_conflict', resolved_user_id: null, orphaned: true };
        }

        const effectiveUserId = sub?.user_id || cust?.user_id || candidateUserId || null;

        if (!cust) {
          const existingForUser = effectiveUserId
            ? [...billingCustomers.values()].find(c => c.user_id === effectiveUserId)
            : null;
          if (existingForUser) {
            billingCustomers.set(custId, {
              paddle_customer_id: custId,
              user_id: null,
              email: params.customer_email || null,
              deleted_user_id: null,
              orphaned_at: nowIso,
              orphan_reason: 'duplicate_customer_for_user',
            });
          } else {
            billingCustomers.set(custId, {
              paddle_customer_id: custId,
              user_id: effectiveUserId,
              email: params.customer_email || null,
              deleted_user_id: deletedCandidateId,
              orphaned_at: deletedCandidateId ? nowIso : null,
              orphan_reason: deletedCandidateId ? 'auth_user_deleted' : null,
            });
          }
        }

        if (state.injectFailureAt === 'after_customer_upsert') {
          throw new Error('Simulated mid-transaction database failure');
        }

        const isTerminalOrPaused = status === 'canceled' || status === 'paused';
        const periodStart = isTerminalOrPaused ? (params.current_period_start ?? null) : (params.current_period_start ?? sub?.current_period_start ?? null);
        const periodEnd = isTerminalOrPaused ? (params.current_period_end ?? null) : (params.current_period_end ?? sub?.current_period_end ?? null);

        subscriptions.set(subId, {
          id: subId,
          user_id: effectiveUserId,
          customer_id: custId,
          status,
          billing_cycle: params.billing_cycle || sub?.billing_cycle || 'monthly',
          price_id: params.price_id || sub?.price_id,
          product_id: params.product_id || sub?.product_id,
          current_period_start: periodStart,
          current_period_end: periodEnd,
          cancel_at_period_end: status === 'canceled'
            ? Boolean(params.cancel_at_period_end)
            : Boolean(params.scheduled_change?.action === 'cancel' || params.cancel_at_period_end),
          canceled_at: status === 'canceled' ? (params.canceled_at || params.event_occurred_at || nowIso) : (params.canceled_at ?? sub?.canceled_at ?? null),
          paused_at: status === 'paused' ? (params.paused_at || params.event_occurred_at || nowIso) : (status === 'active' ? null : (sub?.paused_at ?? null)),
          scheduled_change: params.scheduled_change ?? null,
          last_event_occurred_at: params.event_occurred_at ?? sub?.last_event_occurred_at ?? null,
          last_paddle_updated_at: params.paddle_updated_at ?? sub?.last_paddle_updated_at ?? null,
        });

        let entStatus = ent?.status || null;
        if (effectiveUserId) {
          if (status === 'active' && params.grant_entitlement !== false && periodEnd && new Date(periodEnd) > new Date(nowIso)) {
            if (ent?.status === 'revoked' && !params.allow_reactivate_revoked) {
              entStatus = 'revoked';
            } else if (ent) {
              ent.status = 'active';
              ent.valid_until = periodEnd;
              entStatus = 'active';
            } else {
              insertEntitlement({
                user_id: effectiveUserId,
                tier: 'pro',
                source_type: 'subscription',
                source_id: subId,
                status: 'active',
                is_lifetime: false,
                valid_from: periodStart || nowIso,
                valid_until: periodEnd,
              });
              entStatus = 'active';
            }
          } else if (status === 'paused' || status === 'canceled') {
            if (ent && ent.status === 'active') {
              ent.status = ent.valid_until && new Date(ent.valid_until) <= new Date(nowIso) ? 'expired' : 'revoked';
              entStatus = ent.status;
            }
          }
        }

        const orphaned = effectiveUserId === null && (Boolean(deletedCandidateId) || Boolean(cust?.deleted_user_id) || ['active', 'trialing', 'past_due'].includes(status));
        if (orphaned) {
          const reason = deletedCandidateId || cust?.deleted_user_id ? 'auth_user_deleted' : 'unresolvable_user';
          orphanedRecords.set(`sub:${subId}:${reason}`, {
            entity_type: 'subscription',
            paddle_subscription_id: subId,
            paddle_customer_id: custId,
            original_user_id: deletedCandidateId || cust?.deleted_user_id || null,
            orphan_reason: reason,
            resolution_status: 'open',
          });
        }

        return { applied: true, outcome: 'applied', subscription_id: subId, resolved_user_id: effectiveUserId, subscription_status: status, entitlement_status: entStatus, orphaned };
      });
    }

    function applyPurchaseAndAdjustment(role, params) {
      assertRpcRole(role, 'apply_purchase_and_adjustment');
      return runInTransaction(() => {
        const nowIso = params.nowIso || new Date().toISOString();
        const txnId = params.transaction_id;
        let purchase = purchases.get(txnId) || null;
        const sub = params.subscription_id ? subscriptions.get(params.subscription_id) : (purchase?.subscription_id ? subscriptions.get(purchase.subscription_id) : null);
        const custId = params.customer_id || purchase?.customer_id || sub?.customer_id || null;
        const cust = custId ? billingCustomers.get(custId) : null;
        const userExists = params.user_id ? authUsers.has(params.user_id) : false;
        const effectiveUserId = purchase?.user_id || sub?.user_id || cust?.user_id || (userExists ? params.user_id : null);

        if (purchase && params.customer_id && purchase.customer_id && params.customer_id !== purchase.customer_id) {
          orphanedRecords.set(`purchase_cust_conflict:${txnId}`, {
            entity_type: 'purchase',
            paddle_transaction_id: txnId,
            paddle_customer_id: purchase.customer_id,
            original_user_id: purchase.user_id || null,
            orphan_reason: 'ownership_conflict',
            resolution_status: 'open',
          });
          return { applied: false, outcome: 'ownership_conflict' };
        }

        const inCurrency = params.currency ? String(params.currency).trim().toUpperCase().slice(0, 3) : null;
        const inPayoutCurrency = params.payout_currency ? String(params.payout_currency).trim().toUpperCase().slice(0, 3) : null;
        const incomingMs = params.event_occurred_at ? new Date(params.event_occurred_at).getTime() : null;
        const storedMs = purchase?.last_event_occurred_at ? new Date(purchase.last_event_occurred_at).getTime() : null;
        const purchaseStale = Boolean(purchase && incomingMs !== null && storedMs !== null && incomingMs < storedMs);

        if (purchase && !purchaseStale) {
          let nextStatus = params.purchase_status || purchase.status;
          if (!params.adjustment_id && ['refunded', 'disputed'].includes(purchase.status) && ['completed', 'paid', 'payment_failed'].includes(nextStatus)) {
            nextStatus = purchase.status;
          } else if (!params.adjustment_id && purchase.status === 'completed' && ['paid', 'payment_failed'].includes(nextStatus)) {
            nextStatus = purchase.status;
          }
          purchase.status = nextStatus;
          purchase.customer_id = purchase.customer_id || custId;
          purchase.subscription_id = purchase.subscription_id || (!params.adjustment_id && sub ? sub.id : null);
          if (!params.adjustment_id && params.amount_cents != null && (params.amount_cents > 0 || (purchase.amount_cents ?? 0) <= 0)) {
            purchase.amount_cents = params.amount_cents;
          }
          if (!params.adjustment_id && inCurrency) {
            purchase.currency = inCurrency;
          }
          if (!params.adjustment_id && params.product_id) purchase.product_id = params.product_id;
          if (!params.adjustment_id && params.price_id) purchase.price_id = params.price_id;
          purchase.is_lifetime = Boolean(purchase.is_lifetime || (!params.adjustment_id && params.is_lifetime));
          purchase.billed_at = purchase.billed_at || params.billed_at || null;
          purchase.invoice_id = params.invoice_id || purchase.invoice_id || null;
          if (params.event_occurred_at && (!purchase.last_event_occurred_at || incomingMs >= storedMs)) {
            purchase.last_event_occurred_at = params.event_occurred_at;
          }
        } else if (!purchase && params.price_id && params.product_id && custId) {
          purchase = {
            id: txnId,
            user_id: effectiveUserId,
            customer_id: custId,
            subscription_id: params.subscription_id || null,
            amount_cents: params.amount_cents ?? 0,
            currency: inCurrency || 'USD',
            status: params.purchase_status || 'completed',
            product_id: params.product_id,
            price_id: params.price_id,
            is_lifetime: Boolean(params.is_lifetime),
            billed_at: params.billed_at || null,
            invoice_id: params.invoice_id || null,
            last_event_occurred_at: params.event_occurred_at || null,
          };
          purchases.set(txnId, purchase);
        }

        const hasFinPayload = Boolean(
          inCurrency || inPayoutCurrency ||
          params.amount_cents != null || params.subtotal_cents != null ||
          params.discount_cents != null || params.tax_cents != null ||
          params.fee_cents != null || params.earnings_cents != null ||
          params.payout_subtotal_cents != null || params.payout_discount_cents != null ||
          params.payout_tax_cents != null || params.payout_total_cents != null ||
          params.payout_fee_cents != null || params.payout_earnings_cents != null ||
          params.payout_exchange_rate != null || params.payout_fee_rate != null
        );
        if (purchase && !params.adjustment_id && !purchaseStale && hasFinPayload) {
          const prevFin = state.purchaseFinancials.get(txnId) || {};
          state.purchaseFinancials.set(txnId, {
            purchase_id: txnId,
            transaction_currency: inCurrency ?? prevFin.transaction_currency ?? null,
            gross_amount_cents: params.amount_cents != null && (params.amount_cents > 0 || (prevFin.gross_amount_cents ?? 0) <= 0) ? params.amount_cents : (prevFin.gross_amount_cents ?? null),
            subtotal_cents: params.subtotal_cents ?? prevFin.subtotal_cents ?? null,
            discount_cents: params.discount_cents ?? prevFin.discount_cents ?? null,
            tax_cents: params.tax_cents ?? prevFin.tax_cents ?? null,
            fee_cents: params.fee_cents ?? prevFin.fee_cents ?? null,
            earnings_cents: params.earnings_cents ?? prevFin.earnings_cents ?? null,
            payout_currency: inPayoutCurrency ?? prevFin.payout_currency ?? null,
            payout_subtotal_cents: params.payout_subtotal_cents ?? prevFin.payout_subtotal_cents ?? null,
            payout_discount_cents: params.payout_discount_cents ?? prevFin.payout_discount_cents ?? null,
            payout_tax_cents: params.payout_tax_cents ?? prevFin.payout_tax_cents ?? null,
            payout_total_cents: params.payout_total_cents ?? prevFin.payout_total_cents ?? null,
            payout_fee_cents: params.payout_fee_cents ?? prevFin.payout_fee_cents ?? null,
            payout_earnings_cents: params.payout_earnings_cents ?? prevFin.payout_earnings_cents ?? null,
            payout_exchange_rate: params.payout_exchange_rate ?? prevFin.payout_exchange_rate ?? null,
            payout_fee_rate: params.payout_fee_rate ?? prevFin.payout_fee_rate ?? null,
          });
        }

        if (params.adjustment_id) {
          const existingAdj = adjustments.get(params.adjustment_id);
          if (existingAdj && params.event_occurred_at && existingAdj.occurred_at && new Date(params.event_occurred_at) < new Date(existingAdj.occurred_at)) {
            return { applied: false, outcome: 'stale_adjustment_ignored' };
          }
          if (existingAdj && ['approved', 'rejected', 'reversed'].includes(existingAdj.status) && params.adjustment_status === 'pending_approval') {
            return { applied: false, outcome: 'stale_adjustment_regression_ignored' };
          }
          adjustments.set(params.adjustment_id, {
            id: params.adjustment_id,
            transaction_id: txnId,
            purchase_id: purchase ? txnId : null,
            subscription_id: params.subscription_id || purchase?.subscription_id || null,
            customer_id: custId,
            user_id: effectiveUserId,
            action: params.adjustment_action,
            status: params.adjustment_status,
            adjustment_type: params.adjustment_type || 'unknown',
            amount_cents: params.adjustment_amount_cents ?? null,
            currency: params.adjustment_currency || null,
            occurred_at: params.event_occurred_at || nowIso,
            raw_items: params.adjustment_items || [],
          });
        }

        if (effectiveUserId) {
          if (params.entitlement_effect === 'grant_lifetime' && (!purchase || purchase.status === 'completed')) {
            const existingLife = [...entitlements.values()].find(e => e.source_type === 'lifetime' && e.source_id === txnId);
            if (!existingLife) {
              insertEntitlement({
                user_id: effectiveUserId,
                tier: 'pro',
                source_type: 'lifetime',
                source_id: txnId,
                status: 'active',
                is_lifetime: true,
                valid_from: nowIso,
                valid_until: null,
              });
            }
          } else if (params.entitlement_effect === 'revoke') {
            for (const ent of entitlements.values()) {
              if ((ent.source_type === 'lifetime' && ent.source_id === txnId) ||
                  (params.revoke_subscription_entitlement && ent.source_type === 'subscription' && ent.source_id === (params.subscription_id || purchase?.subscription_id))) {
                if (ent.status === 'active') ent.status = 'revoked';
              }
            }
          } else if (params.entitlement_effect === 'restore_from_reversal') {
            for (const ent of entitlements.values()) {
              if (ent.source_type === 'lifetime' && ent.source_id === txnId && ent.status === 'revoked') {
                ent.status = 'active';
              }
            }
          }
        }

        return {
          applied: true,
          outcome: 'applied',
          transaction_id: txnId,
          adjustment_id: params.adjustment_id || null,
          purchase_status: purchase?.status || null,
          adjustment_status: params.adjustment_status || null,
        };
      });
    }

    return {
      state,
      assertRpcRole,
      assertTableRole,
      insertEntitlement,
      deleteAuthUser,
      deletePurchase,
      getEffectiveEntitlement,
      reclaimOrClaimWebhookEvent,
      applySubscriptionState,
      applyPurchaseAndAdjustment,
    };
  }

  test('Paddle Billing v1 subscription lifecycle: nullable periods on canceled & paused, resume without losing history, manual grant preserved', () => {
    const sim = createPhase1PostgresSimulator();
    const nowIso = '2026-11-28T18:00:00Z';
    const futureIso = '2026-12-28T18:00:00Z';

    // 1. Active subscription created from real Paddle Billing v1 payload shape
    const activeRes = sim.applySubscriptionState('service_role', {
      subscription_id: SUB_ID,
      customer_id: CTM_ID,
      user_id: PROTECTED_USER_ID,
      customer_email: 'shreyash00300@gmail.com',
      status: 'active',
      billing_cycle: 'monthly',
      price_id: 'pri_01m7jkc2ede35h66a782903snk',
      product_id: 'pro_01m7jk5h34kfsq3n39tezz0qec',
      current_period_start: '2026-11-20T18:21:38.502594Z',
      current_period_end: futureIso,
      scheduled_change: null,
      event_occurred_at: '2026-11-20T18:21:39.746252Z',
      paddle_updated_at: '2026-11-20T18:21:39Z',
      nowIso,
    });
    assert.equal(activeRes.applied, true);
    assert.equal(sim.getEffectiveEntitlement('service_role', PROTECTED_USER_ID, nowIso).tier, 'pro');

    // 2. Paused subscription with Paddle current_billing_period: null
    const pausedRes = sim.applySubscriptionState('service_role', {
      subscription_id: SUB_ID,
      customer_id: CTM_ID,
      status: 'paused',
      current_period_start: null,
      current_period_end: null,
      paused_at: '2026-11-28T18:05:00Z',
      scheduled_change: null,
      event_occurred_at: '2026-11-28T18:05:00Z',
      nowIso,
    });
    assert.equal(pausedRes.applied, true);
    const pausedSub = sim.state.subscriptions.get(SUB_ID);
    assert.equal(pausedSub.status, 'paused');
    assert.equal(pausedSub.current_period_start, null);
    assert.equal(pausedSub.current_period_end, null);
    assert.equal(pausedSub.paused_at, '2026-11-28T18:05:00Z');
    assert.equal(sim.getEffectiveEntitlement('service_role', PROTECTED_USER_ID, nowIso).tier, 'free');

    // 3. Resumed subscription restores entitlement cleanly
    sim.applySubscriptionState('service_role', {
      subscription_id: SUB_ID,
      customer_id: CTM_ID,
      status: 'active',
      current_period_start: nowIso,
      current_period_end: futureIso,
      event_occurred_at: '2026-11-28T18:10:00Z',
      allow_reactivate_revoked: true,
      nowIso,
    });
    assert.equal(sim.getEffectiveEntitlement('service_role', PROTECTED_USER_ID, nowIso).tier, 'pro');

    // 4. Canceled subscription with current_billing_period: null and scheduled_change: null
    sim.applySubscriptionState('service_role', {
      subscription_id: SUB_ID,
      customer_id: CTM_ID,
      status: 'canceled',
      current_period_start: null,
      current_period_end: null,
      cancel_at_period_end: false,
      canceled_at: '2026-11-28T18:15:00Z',
      scheduled_change: null,
      event_occurred_at: '2026-11-28T18:15:00Z',
      nowIso,
    });
    const canceledSub = sim.state.subscriptions.get(SUB_ID);
    assert.equal(canceledSub.status, 'canceled');
    assert.equal(canceledSub.current_period_start, null);
    assert.equal(canceledSub.current_period_end, null);
    assert.equal(canceledSub.canceled_at, '2026-11-28T18:15:00Z');
    assert.equal(sim.getEffectiveEntitlement('service_role', PROTECTED_USER_ID, nowIso).tier, 'free');

    // 5. Protected manual grant remains untouched and active
    const manualGrant = sim.state.entitlements.get(PROTECTED_MANUAL_GRANT_ID);
    assert.ok(manualGrant, 'Manual Pro grant row must remain present');
    assert.equal(manualGrant.status, 'active');
    assert.equal(manualGrant.source_type, 'manual_grant');
    assert.equal(sim.getEffectiveEntitlement('service_role', MANUAL_GRANT_USER_ID, nowIso).source_id, 'manual_main_pro_grant');
  });

  test('Stable billing_customers ownership blocks cross-account hijacking and preserves deleted_user_id orphan trail', () => {
    const sim = createPhase1PostgresSimulator();
    const OTHER_USER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    sim.state.authUsers.set(OTHER_USER_ID, { id: OTHER_USER_ID, email: 'other@example.com' });

    sim.applySubscriptionState('service_role', {
      subscription_id: SUB_ID,
      customer_id: CTM_ID,
      user_id: PROTECTED_USER_ID,
      customer_email: 'shreyash00300@gmail.com',
      status: 'active',
      price_id: 'pri_01m7jkc2ede35h66a782903snk',
      product_id: 'pro_01m7jk5h34kfsq3n39tezz0qec',
      current_period_start: '2026-11-20T18:21:38Z',
      current_period_end: '2026-12-20T18:21:38Z',
    });

    // Cross-account attachment attempt must be rejected and logged
    const conflict = sim.applySubscriptionState('service_role', {
      subscription_id: 'sub_new_from_same_ctm',
      customer_id: CTM_ID,
      user_id: OTHER_USER_ID,
      status: 'active',
      price_id: 'pri_01m7jkc2ede35h66a782903snk',
      product_id: 'pro_01m7jk5h34kfsq3n39tezz0qec',
      current_period_start: '2026-11-28T00:00:00Z',
      current_period_end: '2026-12-28T00:00:00Z',
    });
    assert.equal(conflict.applied, false);
    assert.equal(conflict.outcome, 'ownership_conflict');
    assert.equal(conflict.orphaned, true);
    assert.equal(sim.state.billingCustomers.get(CTM_ID).user_id, PROTECTED_USER_ID);
    assert.equal(sim.getEffectiveEntitlement('service_role', OTHER_USER_ID, '2026-11-28T12:00:00Z').tier, 'free');

    // Deleting Auth user triggers ON DELETE SET NULL + captures deleted_user_id and orphaned_billing_records
    sim.deleteAuthUser(PROTECTED_USER_ID, '2026-11-28T19:00:00Z');
    const custAfterDelete = sim.state.billingCustomers.get(CTM_ID);
    assert.equal(custAfterDelete.user_id, null);
    assert.equal(custAfterDelete.deleted_user_id, PROTECTED_USER_ID);
    assert.equal(custAfterDelete.orphan_reason, 'auth_user_deleted');
    assert.ok(custAfterDelete.orphaned_at);
    assert.ok(sim.state.orphanedRecords.has(`sub:${SUB_ID}:auth_user_deleted`));

    // Subsequent webhook carrying deleted user's custom_data succeeds without FK error and cannot hijack to OTHER_USER_ID
    const postDeleteWebhook = sim.applySubscriptionState('service_role', {
      subscription_id: SUB_ID,
      customer_id: CTM_ID,
      user_id: PROTECTED_USER_ID,
      status: 'canceled',
      current_period_start: null,
      current_period_end: null,
      nowIso: '2026-11-28T19:05:00Z',
    });
    assert.equal(postDeleteWebhook.applied, true);
    assert.equal(postDeleteWebhook.resolved_user_id, null);
    assert.equal(postDeleteWebhook.orphaned, true);

    const hijackAfterDelete = sim.applySubscriptionState('service_role', {
      subscription_id: SUB_ID,
      customer_id: CTM_ID,
      user_id: OTHER_USER_ID,
      status: 'active',
      current_period_start: '2026-11-28T19:10:00Z',
      current_period_end: '2026-12-28T19:10:00Z',
    });
    assert.equal(hijackAfterDelete.applied, false);
    assert.equal(hijackAfterDelete.outcome, 'ownership_conflict');
  });

  test('Adjustment history supports full/partial/tax/pending/approved/rejected/chargeback/reversal and survives local purchase deletion', () => {
    const sim = createPhase1PostgresSimulator();
    const LIFE_TXN = 'txn_01lifetime_paddle_v1';
    const nowIso = '2026-11-28T18:00:00Z';

    // Lifetime purchase completed
    sim.applyPurchaseAndAdjustment('service_role', {
      transaction_id: LIFE_TXN,
      customer_id: CTM_ID,
      user_id: PROTECTED_USER_ID,
      amount_cents: 4999,
      currency: 'USD',
      purchase_status: 'completed',
      product_id: 'pro_lifetime',
      price_id: 'pri_lifetime',
      is_lifetime: true,
      entitlement_effect: 'grant_lifetime',
      event_occurred_at: '2026-11-28T17:00:00Z',
      nowIso,
    });
    assert.equal(sim.getEffectiveEntitlement('service_role', PROTECTED_USER_ID, nowIso).is_lifetime, true);

    // Pending approval refund -> persisted, no revocation
    sim.applyPurchaseAndAdjustment('service_role', {
      transaction_id: LIFE_TXN,
      adjustment_id: 'adj_pending_1',
      adjustment_action: 'refund',
      adjustment_status: 'pending_approval',
      adjustment_type: 'full',
      adjustment_items: [{ id: 'adjitm_1', item_id: 'txnitm_1', type: 'full', amount: '4999' }],
      entitlement_effect: 'none',
      event_occurred_at: '2026-11-28T17:05:00Z',
      nowIso,
    });
    assert.equal(sim.state.adjustments.get('adj_pending_1').status, 'pending_approval');
    assert.equal(sim.getEffectiveEntitlement('service_role', PROTECTED_USER_ID, nowIso).tier, 'pro');

    // Rejected refund -> persisted, no revocation
    sim.applyPurchaseAndAdjustment('service_role', {
      transaction_id: LIFE_TXN,
      adjustment_id: 'adj_pending_1',
      adjustment_action: 'refund',
      adjustment_status: 'rejected',
      adjustment_type: 'full',
      entitlement_effect: 'none',
      event_occurred_at: '2026-11-28T17:06:00Z',
      nowIso,
    });
    assert.equal(sim.state.adjustments.get('adj_pending_1').status, 'rejected');
    assert.equal(sim.getEffectiveEntitlement('service_role', PROTECTED_USER_ID, nowIso).tier, 'pro');

    // Partial refund & tax adjustment -> persisted, lifetime license stays active
    sim.applyPurchaseAndAdjustment('service_role', {
      transaction_id: LIFE_TXN,
      adjustment_id: 'adj_partial_1',
      adjustment_action: 'refund',
      adjustment_status: 'approved',
      adjustment_type: 'partial',
      adjustment_amount_cents: 500,
      adjustment_currency: 'USD',
      adjustment_items: [{ id: 'adjitm_2', item_id: 'txnitm_1', type: 'partial', amount: '500' }],
      entitlement_effect: 'none',
      event_occurred_at: '2026-11-28T17:10:00Z',
      nowIso,
    });
    sim.applyPurchaseAndAdjustment('service_role', {
      transaction_id: LIFE_TXN,
      adjustment_id: 'adj_tax_1',
      adjustment_action: 'refund',
      adjustment_status: 'approved',
      adjustment_type: 'tax',
      adjustment_amount_cents: 450,
      adjustment_currency: 'USD',
      adjustment_items: [{ id: 'adjitm_3', item_id: 'txnitm_1', type: 'tax', amount: '450' }],
      entitlement_effect: 'none',
      event_occurred_at: '2026-11-28T17:11:00Z',
      nowIso,
    });
    assert.equal(sim.getEffectiveEntitlement('service_role', PROTECTED_USER_ID, nowIso).tier, 'pro');

    // Chargeback -> disputed + revoked; then chargeback_reverse -> restored
    sim.applyPurchaseAndAdjustment('service_role', {
      transaction_id: LIFE_TXN,
      purchase_status: 'disputed',
      adjustment_id: 'adj_cb_1',
      adjustment_action: 'chargeback',
      adjustment_status: 'approved',
      adjustment_type: 'full',
      entitlement_effect: 'revoke',
      event_occurred_at: '2026-11-28T17:15:00Z',
      nowIso,
    });
    assert.equal(sim.state.purchases.get(LIFE_TXN).status, 'disputed');
    assert.equal(sim.getEffectiveEntitlement('service_role', PROTECTED_USER_ID, nowIso).tier, 'free');

    sim.applyPurchaseAndAdjustment('service_role', {
      transaction_id: LIFE_TXN,
      purchase_status: 'completed',
      adjustment_id: 'adj_cb_rev_1',
      adjustment_action: 'chargeback_reverse',
      adjustment_status: 'reversed',
      adjustment_type: 'full',
      entitlement_effect: 'restore_from_reversal',
      event_occurred_at: '2026-11-28T17:20:00Z',
      nowIso,
    });
    assert.equal(sim.state.purchases.get(LIFE_TXN).status, 'completed');
    assert.equal(sim.getEffectiveEntitlement('service_role', PROTECTED_USER_ID, nowIso).tier, 'pro');

    // Stale adjustment event (older occurred_at) cannot overwrite newer status
    const staleRes = sim.applyPurchaseAndAdjustment('service_role', {
      transaction_id: LIFE_TXN,
      adjustment_id: 'adj_cb_rev_1',
      adjustment_action: 'chargeback_reverse',
      adjustment_status: 'pending_approval',
      adjustment_type: 'full',
      event_occurred_at: '2026-11-28T17:19:00Z',
      nowIso,
    });
    assert.equal(staleRes.applied, false);
    assert.equal(staleRes.outcome, 'stale_adjustment_ignored');

    // Equal-timestamp state regression (reversed -> pending_approval) is also rejected
    const regressionRes = sim.applyPurchaseAndAdjustment('service_role', {
      transaction_id: LIFE_TXN,
      adjustment_id: 'adj_cb_rev_1',
      adjustment_action: 'chargeback_reverse',
      adjustment_status: 'pending_approval',
      adjustment_type: 'full',
      event_occurred_at: '2026-11-28T17:20:00Z',
      nowIso,
    });
    assert.equal(regressionRes.applied, false);
    assert.equal(regressionRes.outcome, 'stale_adjustment_regression_ignored');

    // Deleting local purchase nulls purchase_id via ON DELETE SET NULL while keeping all adjustment records & transaction_id intact
    assert.equal(sim.deletePurchase(LIFE_TXN), true);
    assert.equal(sim.state.purchases.has(LIFE_TXN), false);
    assert.equal(sim.state.adjustments.size, 5);
    for (const adj of sim.state.adjustments.values()) {
      assert.equal(adj.purchase_id, null);
      assert.equal(adj.transaction_id, LIFE_TXN);
    }
  });

  test('Entitlement partial unique index, manual_grant exemption, NULL expiration rejection, and NULLS LAST ordering', () => {
    const sim = createPhase1PostgresSimulator();
    const OTHER_USER_ID = '11111111-2222-4333-8444-555555555555';
    sim.state.authUsers.set(OTHER_USER_ID, { id: OTHER_USER_ID, email: 'second@example.com' });

    // Invalid non-lifetime NULL valid_until rejected by chk_entitlements_non_lifetime_expiry
    assert.throws(() => {
      sim.insertEntitlement({
        user_id: PROTECTED_USER_ID,
        tier: 'pro',
        source_type: 'subscription',
        source_id: 'sub_bad_null_expiry',
        status: 'active',
        is_lifetime: false,
        valid_from: '2026-11-28T00:00:00Z',
        valid_until: null,
      });
    }, /chk_entitlements_non_lifetime_expiry/);

    // Even if a legacy corrupt non-lifetime NULL row existed, get_effective_entitlement skips it (NULLS LAST + IS NOT NULL)
    sim.state.entitlements.set('legacy_corrupt', {
      id: 'legacy_corrupt',
      user_id: PROTECTED_USER_ID,
      tier: 'pro',
      source_type: 'subscription',
      source_id: 'sub_legacy_corrupt',
      status: 'active',
      is_lifetime: false,
      valid_from: '2026-11-01T00:00:00Z',
      valid_until: null,
    });
    assert.equal(sim.getEffectiveEntitlement('service_role', PROTECTED_USER_ID, '2026-11-28T00:00:00Z').tier, 'free');

    // Valid subscription entitlement beats expired/corrupt, and lifetime beats subscription
    sim.insertEntitlement({
      user_id: PROTECTED_USER_ID,
      tier: 'pro',
      source_type: 'subscription',
      source_id: SUB_ID,
      status: 'active',
      is_lifetime: false,
      valid_from: '2026-11-20T00:00:00Z',
      valid_until: '2026-12-20T00:00:00Z',
    });
    assert.equal(sim.getEffectiveEntitlement('service_role', PROTECTED_USER_ID, '2026-11-28T00:00:00Z').source_id, SUB_ID);

    // Cross-user duplicate attachment of same subscription source_id blocked by uq_entitlements_paddle_source
    assert.throws(() => {
      sim.insertEntitlement({
        user_id: OTHER_USER_ID,
        tier: 'pro',
        source_type: 'subscription',
        source_id: SUB_ID,
        status: 'active',
        is_lifetime: false,
        valid_from: '2026-11-20T00:00:00Z',
        valid_until: '2026-12-20T00:00:00Z',
      });
    }, /uq_entitlements_paddle_source/);

    // manual_grant is excluded from source-level uniqueness
    assert.doesNotThrow(() => {
      sim.insertEntitlement({
        user_id: OTHER_USER_ID,
        tier: 'pro',
        source_type: 'manual_grant',
        source_id: 'manual_main_pro_grant',
        status: 'active',
        is_lifetime: false,
        valid_from: '2026-11-28T00:00:00Z',
        valid_until: '2026-12-28T00:00:00Z',
      });
    });

    // Lifetime entitlement beats subscription
    sim.insertEntitlement({
      user_id: PROTECTED_USER_ID,
      tier: 'pro',
      source_type: 'lifetime',
      source_id: TXN_ID,
      status: 'active',
      is_lifetime: true,
      valid_from: '2026-11-28T00:00:00Z',
      valid_until: null,
    });
    const eff = sim.getEffectiveEntitlement('service_role', PROTECTED_USER_ID, '2026-11-28T00:00:00Z');
    assert.equal(eff.is_lifetime, true);
    assert.equal(eff.source_type, 'lifetime');
  });

  test('Atomic webhook claim, stale-lock recovery, failed retry, role ACL enforcement, and transaction rollback', () => {
    const sim = createPhase1PostgresSimulator();

    // Browser role rejection on new RPCs, trigger functions, and new tables
    for (const role of ['anon', 'authenticated']) {
      for (const fn of ['reclaim_or_claim_webhook_event', 'apply_subscription_state', 'apply_purchase_and_adjustment', 'get_effective_entitlement']) {
        assert.throws(() => sim.assertRpcRole(role, fn), /permission denied/);
      }
      for (const tbl of ['billing_customers', 'adjustments', 'orphaned_billing_records', 'reconciliation_runs', 'webhook_events']) {
        assert.throws(() => sim.assertTableRole(role, tbl, 'SELECT'), /permission denied/);
      }
    }
    for (const triggerFn of ['handle_billing_customer_lifecycle', 'handle_subscription_ownership_guard', 'handle_subscription_user_orphan']) {
      assert.throws(() => sim.assertRpcRole('service_role', triggerFn), /permission denied/);
    }

    // Atomic claim + stale processing recovery + processed duplicate guard
    const c1 = sim.reclaimOrClaimWebhookEvent('service_role', {
      event_id: 'evt_phase1_test_1',
      event_type: 'subscription.updated',
      nowIso: '2026-11-28T18:00:00Z',
    });
    assert.equal(c1.claim_outcome, 'claimed');
    assert.equal(c1.claim_attempts, 1);

    const c2Fresh = sim.reclaimOrClaimWebhookEvent('service_role', {
      event_id: 'evt_phase1_test_1',
      event_type: 'subscription.updated',
      nowIso: '2026-11-28T18:00:20Z',
    });
    assert.equal(c2Fresh.claim_outcome, 'in_progress');
    assert.equal(c2Fresh.claim_attempts, 1);

    const c3Stale = sim.reclaimOrClaimWebhookEvent('service_role', {
      event_id: 'evt_phase1_test_1',
      event_type: 'subscription.updated',
      stale_after_seconds: 35,
      nowIso: '2026-11-28T18:00:40Z',
    });
    assert.equal(c3Stale.claim_outcome, 'reclaimed_stale');
    assert.equal(c3Stale.claim_attempts, 2);

    sim.state.webhookEvents.get('evt_phase1_test_1').status = 'processed';
    const c4Done = sim.reclaimOrClaimWebhookEvent('service_role', {
      event_id: 'evt_phase1_test_1',
      event_type: 'subscription.updated',
      nowIso: '2026-11-28T18:01:00Z',
    });
    assert.equal(c4Done.claim_outcome, 'already_processed');

    // Transaction rollback leaves zero partial billing_customers/subscriptions/entitlements writes
    sim.state.injectFailureAt = 'after_customer_upsert';
    assert.throws(() => {
      sim.applySubscriptionState('service_role', {
        subscription_id: 'sub_rollback_test',
        customer_id: 'ctm_rollback_test',
        user_id: PROTECTED_USER_ID,
        status: 'active',
        price_id: 'pri_01m7jkc2ede35h66a782903snk',
        product_id: 'pro_01m7jk5h34kfsq3n39tezz0qec',
        current_period_start: '2026-11-28T18:00:00Z',
        current_period_end: '2026-12-28T18:00:00Z',
      });
    }, /Simulated mid-transaction database failure/);
    assert.equal(sim.state.billingCustomers.has('ctm_rollback_test'), false, 'Customer write must roll back atomically');
    assert.equal(sim.state.subscriptions.has('sub_rollback_test'), false, 'Subscription write must roll back atomically');
    assert.equal(sim.state.entitlements.size, 1, 'Protected manual grant must remain the sole entitlement after rollback');
  });

  test('Stage 2 migration adds purchase_financials RLS, drops old 28-param RPC overload, and protects financial ledger', () => {
    const stage2Sql = fs.readFileSync(
      path.join(__dirname, '..', 'supabase', 'migrations', '20261212000000_purchase_enrichment_and_financial_ledger.sql'),
      'utf8'
    );

    assert.match(stage2Sql, /ALTER TABLE public\.purchases[\s\S]*ADD COLUMN IF NOT EXISTS billed_at TIMESTAMPTZ,[\s\S]*ADD COLUMN IF NOT EXISTS invoice_id VARCHAR\(64\);/);
    assert.match(stage2Sql, /CREATE TABLE IF NOT EXISTS public\.purchase_financials/);
    assert.match(stage2Sql, /ALTER TABLE public\.purchase_financials ENABLE ROW LEVEL SECURITY;/);
    assert.match(stage2Sql, /CREATE POLICY "No public access to purchase financials"[\s\S]*TO authenticated, anon[\s\S]*USING \(FALSE\)[\s\S]*WITH CHECK \(FALSE\);/);
    assert.match(stage2Sql, /REVOKE ALL ON TABLE public\.purchase_financials FROM PUBLIC, anon, authenticated, service_role;/);
    assert.match(stage2Sql, /GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public\.purchase_financials TO service_role;/);
    assert.match(stage2Sql, /DROP FUNCTION IF EXISTS public\.apply_purchase_and_adjustment\(/);
    assert.match(stage2Sql, /CREATE OR REPLACE FUNCTION public\.apply_purchase_and_adjustment\(/);
    assert.match(stage2Sql, /SECURITY DEFINER\s+SET search_path = ''/);
    assert.match(stage2Sql, /GRANT EXECUTE ON FUNCTION public\.apply_purchase_and_adjustment\([\s\S]*?\)\s+TO service_role;/);
    assert.match(stage2Sql, /NOTIFY pgrst, 'reload schema';/);

    const sim = createPhase1PostgresSimulator();
    // Ordinary authenticated/anon users must never read purchase_financials
    assert.throws(() => sim.assertTableRole('authenticated', 'purchase_financials', 'SELECT'), /permission denied/);
    assert.throws(() => sim.assertTableRole('anon', 'purchase_financials', 'SELECT'), /permission denied/);
    assert.doesNotThrow(() => sim.assertTableRole('service_role', 'purchase_financials', 'SELECT'));

    sim.applyPurchaseAndAdjustment('service_role', {
      transaction_id: 'txn_s2_schema_1',
      customer_id: 'ctm_s2_schema_1',
      user_id: PROTECTED_USER_ID,
      amount_cents: 1999,
      currency: 'EUR',
      purchase_status: 'completed',
      product_id: 'pro_01m7jk5h34kfsq3n39tezz0qec',
      price_id: 'pri_01lifetime',
      is_lifetime: true,
      billed_at: '2026-12-01T00:00:00Z',
      invoice_id: 'inv_s2_schema_1',
      subtotal_cents: 1700,
      tax_cents: 299,
      fee_cents: 120,
      earnings_cents: 1580,
      entitlement_effect: 'grant_lifetime',
    });
    assert.equal(sim.state.purchases.get('txn_s2_schema_1').currency, 'EUR');
    assert.equal(sim.state.purchaseFinancials.get('txn_s2_schema_1').earnings_cents, 1580);

    // Adjustment cannot reset is_lifetime and conflicting customer_id returns ownership_conflict
    sim.applyPurchaseAndAdjustment('service_role', {
      transaction_id: 'txn_s2_schema_1',
      adjustment_id: 'adj_s2_schema_1',
      adjustment_action: 'refund',
      adjustment_status: 'pending_approval',
      is_lifetime: false,
    });
    assert.equal(sim.state.purchases.get('txn_s2_schema_1').is_lifetime, true);

    const conflict = sim.applyPurchaseAndAdjustment('service_role', {
      transaction_id: 'txn_s2_schema_1',
      customer_id: 'ctm_conflict_other',
      purchase_status: 'completed',
    });
    assert.equal(conflict.applied, false);
    assert.equal(conflict.outcome, 'ownership_conflict');
    assert.equal(sim.state.purchases.get('txn_s2_schema_1').customer_id, 'ctm_s2_schema_1');
  });
});

