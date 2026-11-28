# ValVoice — Phase 1 Billing Integrity Rollback & Consumption Runbook

**Migration:** `supabase/migrations/20261128174112_billing_integrity.sql`  
**Target Supabase Project:** `giwjoatdiuktvvkvouuj` (`ValVoice`, Postgres 17)  
**Vercel Project:** `prj_oRqEBUhBRiLTvnLdpaQUp9OnULFa` (`valorant_voice`, `https://valvoice.app/`)  
**GitHub Repository:** `ValoVoice/ValVoice-Site` (`main`)

> [!CAUTION]
> **Do not execute rollback SQL unless an active incident justifies it and the project owner explicitly approves.**
> Never blindly drop `public.billing_customers`, `public.adjustments`, `public.orphaned_billing_records`, or `public.reconciliation_runs` if production rows have been populated after deployment. When post-deployment billing or adjustment records exist, **prefer a forward corrective migration** (e.g., patching a function or relaxing a constraint) over destructive `DROP TABLE` rollback.

---

## 1. Rollback Layer Distinction

| Layer | Mechanism | What It Affects | What It Does **Not** Affect |
|---|---|---|---|
| **Database Rollback** | Forward corrective migration (`supabase db push --remote`) **or** owner-approved inverse SQL + `supabase migration repair --status reverted 20261128174112 --remote` | Postgres tables, columns, constraints, indexes, triggers, RLS, ACLs, and RPC functions in `giwjoatdiuktvvkvouuj` | Git history, Vercel application code, Paddle Sandbox state |
| **Git Commit Revert** | Create a revert commit on `ValoVoice/ValVoice-Site` `main` via GitHub API (`ValVoice <valorantvoiceofficials@gmail.com>`) | Repository files (`supabase/migrations/`, `tests/`, docs); triggers a new Vercel build | Live Supabase schema/data until a new migration runs |
| **Vercel Deployment Rollback** | Instant rollback to prior `READY` `isRollbackCandidate: true` deployment (`dpl_FxL7qgPJCqXL7n5p9XX5wCy5khga`) via Vercel Dashboard/MCP | Live serverless API routes (`api/**/*.js`) and static site assets on `valvoice.app` | Supabase database schema, `supabase_migrations.schema_migrations`, or stored billing rows |

> **Zero-Downtime Phase 1 Guarantee:** Because `20261128174112_billing_integrity.sql` is strictly additive and preserves `claim_webhook_event`, `ensure_profile`, `get_effective_entitlement(uuid)`, existing columns, and `20261128071059` ACLs, existing Vercel production endpoints continue working without needing a Vercel rollback.

---

## 2. Pre-Rollback Data-Preservation Checklist

Before running any destructive inverse DDL:

1. **Snapshot newly populated tables** (export to secure operator backup if row count > 0):
   ```sql
   SELECT
     (SELECT count(*) FROM public.billing_customers) AS billing_customers_cnt,
     (SELECT count(*) FROM public.adjustments) AS adjustments_cnt,
     (SELECT count(*) FROM public.orphaned_billing_records) AS orphans_cnt,
     (SELECT count(*) FROM public.reconciliation_runs) AS recon_cnt,
     (SELECT count(*) FROM public.subscriptions WHERE current_period_start IS NULL OR current_period_end IS NULL) AS null_period_subs_cnt;
   ```
2. **Verify protected production baseline rows remain untouched:**
   - Manual Pro grant: `public.entitlements.id = '89cd17eb-0271-402f-93ee-3a27b2786620'`
   - Historical Nov 20 webhooks: `evt_01m7x32nh2tvqy9za8k0b9jwee`, `evt_01m7x32nh2yhh95931t6vcztcp`, `evt_01m7x32peyfqsefdmqkr4he14p`
3. **If `billing_customers_cnt > 0`, `adjustments_cnt > 0`, `orphans_cnt > 0`, or `null_period_subs_cnt > 0`:**
   **STOP.** Use a forward corrective migration instead of dropping tables or re-adding `NOT NULL` constraints.

---

## 3. Exact Inverse SQL (Owner-Approved Incident Rollback Only)

Execute inside a single reviewed transaction (and confirm `null_period_subs_cnt = 0` before restoring `NOT NULL` on `public.subscriptions`):

```sql
BEGIN;

-- ---------------------------------------------------------------------------
-- 3.1 Drop New Triggers & Helper Trigger Functions
-- ---------------------------------------------------------------------------
DROP TRIGGER IF EXISTS trg_subscriptions_user_orphan ON public.subscriptions;
DROP TRIGGER IF EXISTS trg_subscriptions_01_ownership_guard ON public.subscriptions;
DROP TRIGGER IF EXISTS trg_billing_customers_01_lifecycle ON public.billing_customers;
DROP TRIGGER IF EXISTS trg_billing_customers_updated_at ON public.billing_customers;
DROP TRIGGER IF EXISTS trg_adjustments_updated_at ON public.adjustments;
DROP TRIGGER IF EXISTS trg_orphaned_billing_records_updated_at ON public.orphaned_billing_records;
DROP TRIGGER IF EXISTS trg_reconciliation_runs_updated_at ON public.reconciliation_runs;

DROP FUNCTION IF EXISTS public.handle_subscription_user_orphan();
DROP FUNCTION IF EXISTS public.handle_subscription_ownership_guard();
DROP FUNCTION IF EXISTS public.handle_billing_customer_lifecycle();

-- ---------------------------------------------------------------------------
-- 3.2 Drop New Transactional RPCs
-- ---------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.apply_purchase_and_adjustment(
    character varying, character varying, uuid, character varying, character varying,
    integer, character varying, character varying, character varying, character varying,
    boolean, character varying, text, timestamp with time zone, timestamp with time zone,
    character varying, character varying, character varying, character varying, text,
    integer, character varying, jsonb, jsonb, timestamp with time zone, timestamp with time zone,
    character varying, boolean
);

DROP FUNCTION IF EXISTS public.apply_subscription_state(
    character varying, character varying, uuid, character varying, character varying,
    character varying, character varying, character varying, timestamp with time zone,
    timestamp with time zone, boolean, timestamp with time zone, timestamp with time zone,
    jsonb, timestamp with time zone, timestamp with time zone, jsonb, boolean, boolean, boolean
);

DROP FUNCTION IF EXISTS public.reclaim_or_claim_webhook_event(
    character varying, character varying, jsonb, timestamp with time zone, integer
);

-- ---------------------------------------------------------------------------
-- 3.3 Restore Prior `get_effective_entitlement(uuid)` & Hardened Privileges
--     (Preserves 20261128071059 search_path = '' and service_role-only ACLs)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_effective_entitlement(p_user_id UUID)
RETURNS TABLE (
    tier VARCHAR(32),
    is_lifetime BOOLEAN,
    valid_until TIMESTAMPTZ,
    status VARCHAR(32),
    source_type VARCHAR(32),
    source_id VARCHAR(64)
) AS $$
BEGIN
    RETURN QUERY
    SELECT e.tier, e.is_lifetime, e.valid_until, e.status, e.source_type, e.source_id
    FROM public.entitlements e
    WHERE e.user_id = p_user_id
      AND e.status = 'active'
      AND e.is_lifetime = TRUE
    LIMIT 1;

    IF FOUND THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT e.tier, e.is_lifetime, e.valid_until, e.status, e.source_type, e.source_id
    FROM public.entitlements e
    WHERE e.user_id = p_user_id
      AND e.status = 'active'
      AND e.is_lifetime = FALSE
      AND (e.valid_until IS NULL OR e.valid_until > TIMEZONE('utc'::text, NOW()))
    ORDER BY e.valid_until DESC
    LIMIT 1;

    IF FOUND THEN
        RETURN;
    END IF;

    RETURN QUERY
    SELECT
        'free'::VARCHAR(32) AS tier,
        FALSE AS is_lifetime,
        NULL::TIMESTAMPTZ AS valid_until,
        'active'::VARCHAR(32) AS status,
        'default'::VARCHAR(32) AS source_type,
        NULL::VARCHAR(64) AS source_id;
END;
$$ LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '';

REVOKE ALL ON FUNCTION public.get_effective_entitlement(uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_effective_entitlement(uuid)
    TO service_role;

-- ---------------------------------------------------------------------------
-- 3.4 Remove New Indexes & Constraints on Existing Tables
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS public.uq_entitlements_paddle_source;
ALTER TABLE public.entitlements
    DROP CONSTRAINT IF EXISTS chk_entitlements_non_lifetime_expiry;

DROP INDEX IF EXISTS public.idx_subscriptions_last_paddle_updated_at;
ALTER TABLE public.subscriptions
    DROP CONSTRAINT IF EXISTS chk_subscriptions_status,
    DROP CONSTRAINT IF EXISTS chk_subscriptions_billing_cycle;

-- Guard: only restore NOT NULL if zero NULL rows exist (fails closed otherwise)
DO $$
BEGIN
    IF EXISTS (
        SELECT 1 FROM public.subscriptions
        WHERE current_period_start IS NULL OR current_period_end IS NULL
    ) THEN
        RAISE EXCEPTION 'Cannot restore NOT NULL on subscriptions period columns while NULL rows exist';
    END IF;
END $$;

ALTER TABLE public.subscriptions
    ALTER COLUMN current_period_start SET NOT NULL,
    ALTER COLUMN current_period_end SET NOT NULL;

ALTER TABLE public.subscriptions
    DROP COLUMN IF EXISTS last_paddle_updated_at,
    DROP COLUMN IF EXISTS scheduled_change,
    DROP COLUMN IF EXISTS paused_at;

ALTER TABLE public.purchases
    DROP COLUMN IF EXISTS last_paddle_updated_at,
    DROP COLUMN IF EXISTS last_event_occurred_at;

-- ---------------------------------------------------------------------------
-- 3.5 Remove New Tables & Their Indexes (ONLY after verifying empty/exported)
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS public.idx_adjustments_status_occurred;
DROP INDEX IF EXISTS public.idx_adjustments_user_id;
DROP INDEX IF EXISTS public.idx_adjustments_customer_id;
DROP INDEX IF EXISTS public.idx_adjustments_subscription_id;
DROP INDEX IF EXISTS public.idx_adjustments_purchase_id;
DROP INDEX IF EXISTS public.idx_adjustments_transaction_id;
DROP TABLE IF EXISTS public.adjustments;

DROP INDEX IF EXISTS public.idx_reconciliation_runs_started_at;
DROP TABLE IF EXISTS public.reconciliation_runs;

DROP INDEX IF EXISTS public.idx_orphaned_billing_customer;
DROP INDEX IF EXISTS public.idx_orphaned_billing_original_user;
DROP INDEX IF EXISTS public.idx_orphaned_billing_status_detected;
DROP INDEX IF EXISTS public.uq_orphaned_billing_open_cust;
DROP INDEX IF EXISTS public.uq_orphaned_billing_open_txn;
DROP INDEX IF EXISTS public.uq_orphaned_billing_open_sub;
DROP TABLE IF EXISTS public.orphaned_billing_records;

DROP INDEX IF EXISTS public.idx_billing_customers_orphaned_at;
DROP INDEX IF EXISTS public.idx_billing_customers_email_lower;
DROP INDEX IF EXISTS public.idx_billing_customers_deleted_user_id;
DROP TABLE IF EXISTS public.billing_customers;

-- ---------------------------------------------------------------------------
-- 3.6 Re-verify Hardened 20261128071059 Table ACLs & Reload PostgREST Cache
-- ---------------------------------------------------------------------------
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

NOTIFY pgrst, 'reload schema';

COMMIT;
```

---

## 4. Migration-History Recovery Procedure

After executing and verifying the inverse SQL above (when doing a full rollback rather than a forward corrective migration):

1. Mark version `20261128174112` reverted in Supabase's remote migration ledger:
   ```powershell
   supabase migration repair --status reverted 20261128174112 --remote
   ```
2. Verify remote migration history matches local migrations:
   ```powershell
   supabase migration list --remote
   ```
   Expected remote versions: `20261115000000`, `20261128071059`.
3. Revert the Git commit on `ValoVoice/ValVoice-Site` `main` via GitHub API (using `ValVoice <valorantvoiceofficials@gmail.com>`) so local `supabase/migrations/` does not re-apply `20261128174112` on the next `supabase db push`.
4. Verify Supabase Security Advisors (`get_advisors` `security`) and run `npm test`.

---

## 5. How Phase 1 RPCs Will Be Consumed in Phase 2

1. **`public.reclaim_or_claim_webhook_event(p_event_id, p_event_type, p_payload, p_occurred_at, p_stale_after_seconds)`**
   - **Consumer:** `api/webhooks/paddle.js` (`processEvent`) replacing the 3-step `claim_webhook_event` + `GET` + `PATCH` sequence.
   - **Contract:**
     - `'claimed'`, `'reclaimed_failed'`, `'reclaimed_stale'` -> proceed with `dispatchEvent(...)`.
     - `'already_processed'` -> return HTTP `200 { status: 'skipped_duplicate' }`.
     - `'in_progress'` -> throw HTTP `503` (`EVENT_IN_PROGRESS`) so Paddle retries.

2. **`public.apply_subscription_state(...)`**
   - **Consumers:** `api/webhooks/paddle.js` (`subscription.created`, `subscription.trialing`, `subscription.activated`, `subscription.imported`, `subscription.updated`, `subscription.canceled`, `subscription.paused`, `subscription.resumed`, `subscription.past_due`), `api/entitlements/sync.js` (`reconcileLiveSubscription`), and `api/entitlements/claim.js`.
   - **Contract:**
     - Webhook handlers pass `p_event_occurred_at = occurredAt` and `p_allow_equal_timestamp = TRUE` for concurrent lifecycle transitions (`subscription.activated`, `subscription.resumed`, `subscription.canceled`, `subscription.paused`).
     - `sync.js` passes `p_event_occurred_at = NULL` and `p_paddle_updated_at = liveSub.updated_at` (never polluting `last_event_occurred_at` with wall-clock `now()`).
     - `subscription.resumed` / `subscription.activated` pass `p_allow_reactivate_revoked = TRUE` (blocked inside SQL if latest purchase is `refunded`/`disputed`); `subscription.updated` / `sync` pass `p_allow_reactivate_revoked = FALSE`.
     - `canceled` and `paused` subscriptions pass `current_period_start = NULL, current_period_end = NULL` cleanly without throwing.

3. **`public.apply_purchase_and_adjustment(...)`**
   - **Consumers:** `api/webhooks/paddle.js` (`transaction.completed`, `transaction.paid`, `adjustment.created`, `adjustment.updated`) and `api/entitlements/sync.js` (`reconcileLiveTransaction` with `?include=adjustments`).
   - **Contract:**
     - `transaction.completed`: passes `p_adjustment_id = NULL`, `p_purchase_status = 'completed'`, `p_entitlement_effect = isLifetime ? 'grant_lifetime' : 'none'`.
     - `adjustment.created` / `adjustment.updated`: always persists the adjustment in `public.adjustments` (even when `pending_approval`, `partial`, `tax`, `credit`, `rejected`, or when no local `purchases` row exists), and sets `p_purchase_status` / `p_entitlement_effect` (`'none'`, `'revoke'`, or `'restore_from_reversal'`) strictly from the fixed `evaluateAdjustment` (`items[].type`, `status === 'approved' | 'reversed'`, `action`).
