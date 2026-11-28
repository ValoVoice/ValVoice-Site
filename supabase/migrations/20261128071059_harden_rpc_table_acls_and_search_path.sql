-- ==============================================================================
-- ValVoice Production Security Hardening Migration
-- Target: Supabase PostgreSQL (Postgres 17+)
-- Scope:
--   1. Revoke PUBLIC/anon/authenticated EXECUTE on all 6 custom app functions;
--      preserve service_role EXECUTE strictly on the 3 backend RPC functions.
--   2. Harden table ACLs: retain SELECT-only for authenticated on the 4 user
--      tables, revoke TRUNCATE/REFERENCES/TRIGGER/MAINTAIN, keep webhook_events
--      inaccessible to browser roles, and preserve full service_role access.
--   3. Pin search_path = '' on all 6 custom application functions.
--   4. Harden postgres default privileges in schema public so future tables,
--      sequences, and functions do not inherit browser-role privileges.
--   5. Reload PostgREST schema cache so revoked endpoints update immediately.
-- Invariants preserved:
--   - Supabase-managed public.rls_auto_enable() and supabase_admin defaults untouched.
--   - All existing RLS policies and triggers preserved intact.
--   - No existing data modified.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Function Execution Hardening (RPC Least Privilege)
-- ------------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.ensure_profile(uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ensure_profile(uuid)
    TO service_role;

REVOKE ALL ON FUNCTION public.get_effective_entitlement(uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_effective_entitlement(uuid)
    TO service_role;

REVOKE ALL ON FUNCTION public.claim_webhook_event(
    character varying, character varying, jsonb, timestamp with time zone
)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_webhook_event(
    character varying, character varying, jsonb, timestamp with time zone
)
    TO service_role;

REVOKE ALL ON FUNCTION public.generate_unique_display_id()
    FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.handle_auth_user_change()
    FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION public.set_updated_at()
    FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 2. Table ACL Hardening (SELECT-only for authenticated on user tables)
-- ------------------------------------------------------------------------------
REVOKE ALL ON TABLE
    public.profiles,
    public.subscriptions,
    public.purchases,
    public.entitlements,
    public.webhook_events
FROM PUBLIC, anon, authenticated;

GRANT SELECT ON TABLE
    public.profiles,
    public.subscriptions,
    public.purchases,
    public.entitlements
TO authenticated;

GRANT ALL ON TABLE
    public.profiles,
    public.subscriptions,
    public.purchases,
    public.entitlements,
    public.webhook_events
TO service_role;

-- ------------------------------------------------------------------------------
-- 3. Pin Empty Search Path on All Six Custom Application Functions
-- ------------------------------------------------------------------------------
ALTER FUNCTION public.generate_unique_display_id() SET search_path = '';
ALTER FUNCTION public.set_updated_at() SET search_path = '';
ALTER FUNCTION public.ensure_profile(uuid) SET search_path = '';
ALTER FUNCTION public.handle_auth_user_change() SET search_path = '';
ALTER FUNCTION public.get_effective_entitlement(uuid) SET search_path = '';
ALTER FUNCTION public.claim_webhook_event(
    character varying, character varying, jsonb, timestamp with time zone
) SET search_path = '';

-- ------------------------------------------------------------------------------
-- 4. Default Privileges Remediation (postgres-created objects in schema public)
-- ------------------------------------------------------------------------------
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    GRANT ALL ON TABLES TO service_role;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    GRANT ALL ON SEQUENCES TO service_role;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    REVOKE ALL ON FUNCTIONS FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- 5. Refresh PostgREST Schema & Privilege Cache
-- ------------------------------------------------------------------------------
NOTIFY pgrst, 'reload schema';
