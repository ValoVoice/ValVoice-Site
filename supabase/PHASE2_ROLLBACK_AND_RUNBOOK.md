# ValVoice — Phase 2 Billing Integrity Migration & Rollback Runbook

**Migration:** `supabase/migrations/20261129000000_phase2_checkout_sync_and_adjustment_guards.sql`  
**Target Supabase Project:** `giwjoatdiuktvvkvouuj` (`ValVoice`, Postgres 17)  
**Vercel Project:** `prj_oRqEBUhBRiLTvnLdpaQUp9OnULFa` (`valorant_voice`, `https://valvoice.app/`)  
**GitHub Repository:** `ValoVoice/ValVoice-Site` (`main`)

> [!IMPORTANT]
> Apply this additive migration **before or alongside** deploying Phase 2 API changes, and **only after** explicit production deployment approval.
> Never modify `20261115000000`, `20261128071059`, or `20261128174112`.

---

## 1. Pre-Apply & Post-Apply Verification SQL

Run after applying `20261129000000_phase2_checkout_sync_and_adjustment_guards.sql`:

```sql
-- 1. Confirm new tables have RLS enabled and zero browser privileges
SELECT relname, relrowsecurity
FROM pg_class
WHERE relnamespace = 'public'::regnamespace
  AND relname IN ('checkout_sessions', 'sync_rate_limits');

-- 2. Confirm new RPCs pin search_path = '' and grant EXECUTE strictly to service_role
SELECT
  p.proname,
  p.prosecdef,
  p.proconfig,
  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
  has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname IN (
    'claim_checkout_session',
    'complete_checkout_session',
    'check_sync_cooldown',
    'apply_subscription_state',
    'apply_purchase_and_adjustment'
  )
ORDER BY p.proname;

-- 3. Confirm protected baseline manual grant and historical webhook events remain untouched
SELECT id, user_id, source_type, status, valid_until
FROM public.entitlements
WHERE id = '89cd17eb-0271-402f-93ee-3a27b2786620';

SELECT event_id, status
FROM public.webhook_events
WHERE event_id IN (
  'evt_01m7x32nh2tvqy9za8k0b9jwee',
  'evt_01m7x32nh2yhh95931t6vcztcp',
  'evt_01m7x32peyfqsefdmqkr4he14p'
);
```

---

## 2. Exact Inverse Rollback SQL (Owner-Approved Incident Rollback Only)

Execute inside a single reviewed transaction:

```sql
BEGIN;

-- 1. Drop Phase 2 tables, indexes, and triggers
DROP TRIGGER IF EXISTS trg_checkout_sessions_updated_at ON public.checkout_sessions;
DROP INDEX IF EXISTS public.uq_checkout_sessions_one_creating_per_user;
DROP INDEX IF EXISTS public.idx_checkout_sessions_user_status;
DROP INDEX IF EXISTS public.idx_checkout_sessions_txn_id;
DROP TABLE IF EXISTS public.checkout_sessions;

DROP TRIGGER IF EXISTS trg_sync_rate_limits_updated_at ON public.sync_rate_limits;
DROP TABLE IF EXISTS public.sync_rate_limits;

-- 2. Drop Phase 2 RPCs
DROP FUNCTION IF EXISTS public.claim_checkout_session(uuid, character varying, integer, integer);
DROP FUNCTION IF EXISTS public.complete_checkout_session(uuid, character varying, character varying, character varying, text, timestamp with time zone);
DROP FUNCTION IF EXISTS public.check_sync_cooldown(uuid, boolean, integer, integer, integer);

-- 3. Restore Phase 1 definitions of apply_subscription_state and apply_purchase_and_adjustment
--    from supabase/migrations/20261128174112_billing_integrity.sql if reverting RPC behavior.

NOTIFY pgrst, 'reload schema';

COMMIT;
```

## 3. Migration-History Repair (If Fully Reverted)

```powershell
supabase migration repair --status reverted 20261129000000 --remote
supabase migration list --remote
```
