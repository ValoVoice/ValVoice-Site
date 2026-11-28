-- ==============================================================================
-- ValVoice Phase 1: Billing Integrity Database Foundations
-- Target: Supabase PostgreSQL (Postgres 17+)
-- Scope (Additive & Zero-Downtime):
--   A. Stable Paddle customer mapping (`public.billing_customers`) with
--      1:1 user binding, cross-account protection, and deleted-user audit trail.
--   B. Subscription lifecycle hardening on `public.subscriptions`: nullable
--      `current_period_start` / `current_period_end` for canceled/paused states,
--      `paused_at`, `scheduled_change`, `last_paddle_updated_at`, validated status
--      & billing_cycle checks, and deleted-user orphan capture.
--   C. Adjustment & refund ledger (`public.adjustments`) + `purchases`
--      `last_event_occurred_at` / `last_paddle_updated_at`, preserving full
--      Paddle adjustment traceability independently of local purchase deletion
--      (NO `ON DELETE CASCADE`; nullable `purchase_id` uses `ON DELETE SET NULL`).
--   D. Entitlement integrity: duplicate-checked source-level partial unique
--      index on `(source_type, source_id)` for `'subscription'` and `'lifetime'`
--      (excluding `'manual_grant'`), non-lifetime expiration CHECK constraint,
--      and hardened `public.get_effective_entitlement(uuid)` (`NULLS LAST`,
--      rejects invalid non-lifetime NULL expiry rows).
--   E. Atomic transactional `service_role` RPC foundations (`search_path = ''`):
--      1. `public.reclaim_or_claim_webhook_event(...)`
--      2. `public.apply_subscription_state(...)`
--      3. `public.apply_purchase_and_adjustment(...)`
--   F. Orphaned billing tracking (`public.orphaned_billing_records`) and
--      reconciliation telemetry foundation (`public.reconciliation_runs`).
--
-- Security Invariants Preserved:
--   - All new tables enable RLS with zero browser (`anon`/`authenticated`) access.
--   - All custom functions pin `search_path = ''` and use schema-qualified refs.
--   - EXECUTE is revoked from `PUBLIC`, `anon`, and `authenticated`; `service_role`
--     receives EXECUTE strictly on backend RPCs (never trigger functions).
--   - `public.rls_auto_enable()`, `20261128071059` ACLs, manual Pro grant
--     `89cd17eb-0271-402f-93ee-3a27b2786620`, and the 3 historical Nov 20
--     `webhook_events` rows remain untouched.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- A. Stable Paddle Customer Mapping (`public.billing_customers`)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.billing_customers (
    paddle_customer_id VARCHAR(64) PRIMARY KEY,
    user_id UUID UNIQUE REFERENCES auth.users(id) ON DELETE SET NULL,
    email VARCHAR(255),
    deleted_user_id UUID,
    orphaned_at TIMESTAMPTZ,
    orphan_reason VARCHAR(64),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW())
);

CREATE INDEX IF NOT EXISTS idx_billing_customers_deleted_user_id
    ON public.billing_customers(deleted_user_id)
    WHERE deleted_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_customers_email_lower
    ON public.billing_customers(LOWER(email))
    WHERE email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_billing_customers_orphaned_at
    ON public.billing_customers(orphaned_at)
    WHERE orphaned_at IS NOT NULL;

-- Captures deleted_user_id & orphan metadata when auth.users deletion triggers
-- ON DELETE SET NULL, and prohibits cross-account reassignment.
CREATE OR REPLACE FUNCTION public.handle_billing_customer_lifecycle()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF OLD.user_id IS NOT NULL AND NEW.user_id IS NULL THEN
        IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = OLD.user_id) THEN
            NEW.deleted_user_id := COALESCE(NEW.deleted_user_id, OLD.user_id);
            NEW.orphaned_at := COALESCE(NEW.orphaned_at, TIMEZONE('utc'::text, NOW()));
            NEW.orphan_reason := COALESCE(NEW.orphan_reason, 'auth_user_deleted');
        END IF;
    END IF;

    IF OLD.user_id IS NOT NULL AND NEW.user_id IS NOT NULL AND NEW.user_id <> OLD.user_id THEN
        RAISE EXCEPTION 'Cross-account reassignment of billing_customers (%) from % to % is prohibited',
            OLD.paddle_customer_id, OLD.user_id, NEW.user_id;
    END IF;

    IF OLD.deleted_user_id IS NOT NULL AND NEW.user_id IS NOT NULL AND NEW.user_id <> OLD.deleted_user_id THEN
        RAISE EXCEPTION 'Cannot reassign deleted-user billing_customers (%) from deleted user % to %',
            OLD.paddle_customer_id, OLD.deleted_user_id, NEW.user_id;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_billing_customers_01_lifecycle ON public.billing_customers;
CREATE TRIGGER trg_billing_customers_01_lifecycle
    BEFORE UPDATE ON public.billing_customers
    FOR EACH ROW EXECUTE FUNCTION public.handle_billing_customer_lifecycle();

DROP TRIGGER IF EXISTS trg_billing_customers_updated_at ON public.billing_customers;
CREATE TRIGGER trg_billing_customers_updated_at
    BEFORE UPDATE ON public.billing_customers
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.billing_customers ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "No public access to billing customers" ON public.billing_customers;
CREATE POLICY "No public access to billing customers"
    ON public.billing_customers
    FOR ALL
    TO authenticated, anon
    USING (FALSE)
    WITH CHECK (FALSE);

REVOKE ALL ON TABLE public.billing_customers FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.billing_customers TO service_role;

REVOKE ALL ON FUNCTION public.handle_billing_customer_lifecycle()
    FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- F. Orphaned Billing Records & Reconciliation Runs Foundations
--    (Created before subscription triggers so trigger compilation resolves refs)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.orphaned_billing_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    entity_type VARCHAR(32) NOT NULL DEFAULT 'subscription',
    paddle_subscription_id VARCHAR(64),
    paddle_customer_id VARCHAR(64),
    paddle_transaction_id VARCHAR(64),
    original_user_id UUID, -- Deliberately not an FK so deleted auth.users IDs survive
    detected_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    orphan_reason VARCHAR(64) NOT NULL,
    resolution_status VARCHAR(32) NOT NULL DEFAULT 'open',
    resolved_at TIMESTAMPTZ,
    resolved_by TEXT,
    resolution_notes TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    CONSTRAINT chk_orphaned_billing_entity_type CHECK (
        entity_type IN ('subscription', 'customer', 'purchase', 'entitlement')
    ),
    CONSTRAINT chk_orphaned_billing_resolution_status CHECK (
        resolution_status IN ('open', 'acknowledged', 'resolved', 'canceled_in_paddle', 'ignored')
    ),
    CONSTRAINT chk_orphaned_billing_has_identifier CHECK (
        paddle_subscription_id IS NOT NULL
        OR paddle_customer_id IS NOT NULL
        OR paddle_transaction_id IS NOT NULL
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_orphaned_billing_open_sub
    ON public.orphaned_billing_records(paddle_subscription_id, orphan_reason)
    WHERE resolution_status = 'open' AND paddle_subscription_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_orphaned_billing_open_txn
    ON public.orphaned_billing_records(paddle_transaction_id, orphan_reason)
    WHERE resolution_status = 'open' AND paddle_subscription_id IS NULL AND paddle_transaction_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_orphaned_billing_open_cust
    ON public.orphaned_billing_records(paddle_customer_id, orphan_reason)
    WHERE resolution_status = 'open' AND paddle_subscription_id IS NULL AND paddle_transaction_id IS NULL AND paddle_customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orphaned_billing_status_detected
    ON public.orphaned_billing_records(resolution_status, detected_at DESC);

CREATE INDEX IF NOT EXISTS idx_orphaned_billing_original_user
    ON public.orphaned_billing_records(original_user_id)
    WHERE original_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_orphaned_billing_customer
    ON public.orphaned_billing_records(paddle_customer_id)
    WHERE paddle_customer_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_orphaned_billing_records_updated_at ON public.orphaned_billing_records;
CREATE TRIGGER trg_orphaned_billing_records_updated_at
    BEFORE UPDATE ON public.orphaned_billing_records
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.orphaned_billing_records ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "No public access to orphaned billing records" ON public.orphaned_billing_records;
CREATE POLICY "No public access to orphaned billing records"
    ON public.orphaned_billing_records
    FOR ALL
    TO authenticated, anon
    USING (FALSE)
    WITH CHECK (FALSE);

REVOKE ALL ON TABLE public.orphaned_billing_records FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.orphaned_billing_records TO service_role;

CREATE TABLE IF NOT EXISTS public.reconciliation_runs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    started_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    finished_at TIMESTAMPTZ,
    status VARCHAR(32) NOT NULL DEFAULT 'running',
    dry_run BOOLEAN NOT NULL DEFAULT FALSE,
    cursor_watermark TIMESTAMPTZ,
    events_recovered INTEGER NOT NULL DEFAULT 0,
    subscriptions_checked INTEGER NOT NULL DEFAULT 0,
    purchases_checked INTEGER NOT NULL DEFAULT 0,
    adjustments_synced INTEGER NOT NULL DEFAULT 0,
    orphans_detected INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    summary JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    CONSTRAINT chk_reconciliation_runs_status CHECK (
        status IN ('running', 'completed', 'failed', 'partial')
    )
);

CREATE INDEX IF NOT EXISTS idx_reconciliation_runs_started_at
    ON public.reconciliation_runs(started_at DESC);

DROP TRIGGER IF EXISTS trg_reconciliation_runs_updated_at ON public.reconciliation_runs;
CREATE TRIGGER trg_reconciliation_runs_updated_at
    BEFORE UPDATE ON public.reconciliation_runs
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.reconciliation_runs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "No public access to reconciliation runs" ON public.reconciliation_runs;
CREATE POLICY "No public access to reconciliation runs"
    ON public.reconciliation_runs
    FOR ALL
    TO authenticated, anon
    USING (FALSE)
    WITH CHECK (FALSE);

REVOKE ALL ON TABLE public.reconciliation_runs FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.reconciliation_runs TO service_role;

-- ------------------------------------------------------------------------------
-- B. Subscription Schema Improvements (`public.subscriptions`)
-- ------------------------------------------------------------------------------
ALTER TABLE public.subscriptions
    ALTER COLUMN current_period_start DROP NOT NULL,
    ALTER COLUMN current_period_end DROP NOT NULL;

ALTER TABLE public.subscriptions
    ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS scheduled_change JSONB,
    ADD COLUMN IF NOT EXISTS last_paddle_updated_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_subscriptions_last_paddle_updated_at
    ON public.subscriptions(last_paddle_updated_at)
    WHERE last_paddle_updated_at IS NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_subscriptions_status'
          AND conrelid = 'public.subscriptions'::regclass
    ) THEN
        ALTER TABLE public.subscriptions
            ADD CONSTRAINT chk_subscriptions_status
            CHECK (status IN ('active', 'trialing', 'past_due', 'paused', 'canceled'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_subscriptions_billing_cycle'
          AND conrelid = 'public.subscriptions'::regclass
    ) THEN
        ALTER TABLE public.subscriptions
            ADD CONSTRAINT chk_subscriptions_billing_cycle
            CHECK (billing_cycle IN ('monthly', 'annual'));
    END IF;
END $$;

-- Automatically captures an orphaned billing record if auth.users deletion sets
-- subscriptions.user_id to NULL, and blocks cross-account reassignment.
CREATE OR REPLACE FUNCTION public.handle_subscription_ownership_guard()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF OLD.user_id IS NOT NULL AND NEW.user_id IS NOT NULL AND NEW.user_id <> OLD.user_id THEN
        RAISE EXCEPTION 'Cross-account reassignment of subscription (%) from % to % is prohibited',
            OLD.id, OLD.user_id, NEW.user_id;
    END IF;

    RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.handle_subscription_user_orphan()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    IF OLD.user_id IS NOT NULL AND NEW.user_id IS NULL THEN
        IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = OLD.user_id) THEN
            INSERT INTO public.orphaned_billing_records (
                entity_type,
                paddle_subscription_id,
                paddle_customer_id,
                original_user_id,
                detected_at,
                orphan_reason,
                resolution_status,
                metadata
            )
            VALUES (
                'subscription',
                NEW.id,
                NEW.customer_id,
                OLD.user_id,
                TIMEZONE('utc'::text, NOW()),
                'auth_user_deleted',
                'open',
                pg_catalog.jsonb_build_object(
                    'subscription_status', NEW.status,
                    'billing_cycle', NEW.billing_cycle,
                    'price_id', NEW.price_id,
                    'current_period_end', NEW.current_period_end
                )
            )
            ON CONFLICT (paddle_subscription_id, orphan_reason)
                WHERE resolution_status = 'open' AND paddle_subscription_id IS NOT NULL
            DO UPDATE SET
                detected_at = TIMEZONE('utc'::text, NOW()),
                paddle_customer_id = COALESCE(EXCLUDED.paddle_customer_id, public.orphaned_billing_records.paddle_customer_id),
                metadata = public.orphaned_billing_records.metadata || EXCLUDED.metadata,
                updated_at = TIMEZONE('utc'::text, NOW());
        END IF;
    END IF;

    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_subscriptions_01_ownership_guard ON public.subscriptions;
CREATE TRIGGER trg_subscriptions_01_ownership_guard
    BEFORE UPDATE OF user_id ON public.subscriptions
    FOR EACH ROW EXECUTE FUNCTION public.handle_subscription_ownership_guard();

DROP TRIGGER IF EXISTS trg_subscriptions_user_orphan ON public.subscriptions;
CREATE TRIGGER trg_subscriptions_user_orphan
    AFTER UPDATE OF user_id ON public.subscriptions
    FOR EACH ROW EXECUTE FUNCTION public.handle_subscription_user_orphan();

REVOKE ALL ON FUNCTION public.handle_subscription_ownership_guard()
    FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.handle_subscription_user_orphan()
    FROM PUBLIC, anon, authenticated, service_role;

-- ------------------------------------------------------------------------------
-- C. Purchase Ordering Metadata & Adjustment/Refund History (`public.adjustments`)
-- ------------------------------------------------------------------------------
ALTER TABLE public.purchases
    ADD COLUMN IF NOT EXISTS last_event_occurred_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_paddle_updated_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS public.adjustments (
    id VARCHAR(64) PRIMARY KEY, -- Paddle adjustment ID (adj_...)
    transaction_id VARCHAR(64) NOT NULL, -- Paddle txn_... preserved independently of local purchase row
    purchase_id VARCHAR(64) REFERENCES public.purchases(id) ON DELETE SET NULL, -- Nullable local FK (never CASCADE)
    subscription_id VARCHAR(64), -- Paddle sub_... (nullable, preserved independently)
    customer_id VARCHAR(64), -- Paddle ctm_...
    user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    action VARCHAR(48) NOT NULL,
    status VARCHAR(32) NOT NULL,
    adjustment_type VARCHAR(32) NOT NULL DEFAULT 'unknown',
    reason TEXT,
    amount_cents INTEGER,
    currency VARCHAR(3),
    occurred_at TIMESTAMPTZ,
    paddle_created_at TIMESTAMPTZ,
    paddle_updated_at TIMESTAMPTZ,
    raw_items JSONB NOT NULL DEFAULT '[]'::jsonb,
    totals JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    CONSTRAINT chk_adjustments_action CHECK (
        action IN (
            'refund',
            'credit',
            'credit_reverse',
            'chargeback',
            'chargeback_reverse',
            'chargeback_warning',
            'chargeback_warning_reverse'
        )
    ),
    CONSTRAINT chk_adjustments_status CHECK (
        status IN ('pending_approval', 'approved', 'rejected', 'reversed')
    ),
    CONSTRAINT chk_adjustments_type CHECK (
        adjustment_type IN ('full', 'partial', 'tax', 'proration', 'mixed', 'unknown')
    )
);

CREATE INDEX IF NOT EXISTS idx_adjustments_transaction_id
    ON public.adjustments(transaction_id);

CREATE INDEX IF NOT EXISTS idx_adjustments_purchase_id
    ON public.adjustments(purchase_id)
    WHERE purchase_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_adjustments_subscription_id
    ON public.adjustments(subscription_id)
    WHERE subscription_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_adjustments_customer_id
    ON public.adjustments(customer_id)
    WHERE customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_adjustments_user_id
    ON public.adjustments(user_id)
    WHERE user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_adjustments_status_occurred
    ON public.adjustments(status, occurred_at DESC);

DROP TRIGGER IF EXISTS trg_adjustments_updated_at ON public.adjustments;
CREATE TRIGGER trg_adjustments_updated_at
    BEFORE UPDATE ON public.adjustments
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.adjustments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "No public access to adjustments" ON public.adjustments;
CREATE POLICY "No public access to adjustments"
    ON public.adjustments
    FOR ALL
    TO authenticated, anon
    USING (FALSE)
    WITH CHECK (FALSE);

REVOKE ALL ON TABLE public.adjustments FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.adjustments TO service_role;

-- ------------------------------------------------------------------------------
-- D. Entitlement Integrity & `get_effective_entitlement(uuid)` Fix
-- ------------------------------------------------------------------------------
DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM public.entitlements e
        WHERE e.source_type IN ('subscription', 'lifetime')
          AND e.source_id IS NOT NULL
        GROUP BY e.source_type, e.source_id
        HAVING COUNT(*) > 1
    ) THEN
        RAISE EXCEPTION 'Duplicate subscription/lifetime entitlement rows detected; resolve before creating uq_entitlements_paddle_source';
    END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_entitlements_paddle_source
    ON public.entitlements(source_type, source_id)
    WHERE source_type IN ('subscription', 'lifetime')
      AND source_id IS NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_entitlements_non_lifetime_expiry'
          AND conrelid = 'public.entitlements'::regclass
    ) THEN
        ALTER TABLE public.entitlements
            ADD CONSTRAINT chk_entitlements_non_lifetime_expiry
            CHECK (is_lifetime = TRUE OR valid_until IS NOT NULL);
    END IF;
END $$;

CREATE OR REPLACE FUNCTION public.get_effective_entitlement(p_user_id UUID)
RETURNS TABLE (
    tier VARCHAR(32),
    is_lifetime BOOLEAN,
    valid_until TIMESTAMPTZ,
    status VARCHAR(32),
    source_type VARCHAR(32),
    source_id VARCHAR(64)
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
    -- 1. Active lifetime entitlement takes highest priority
    RETURN QUERY
    SELECT e.tier, e.is_lifetime, e.valid_until, e.status, e.source_type, e.source_id
    FROM public.entitlements e
    WHERE e.user_id = p_user_id
      AND e.status = 'active'
      AND e.is_lifetime = TRUE
    ORDER BY e.created_at DESC, e.id DESC
    LIMIT 1;

    IF FOUND THEN
        RETURN;
    END IF;

    -- 2. Active non-lifetime entitlement requires a valid non-null future expiration
    RETURN QUERY
    SELECT e.tier, e.is_lifetime, e.valid_until, e.status, e.source_type, e.source_id
    FROM public.entitlements e
    WHERE e.user_id = p_user_id
      AND e.status = 'active'
      AND e.is_lifetime = FALSE
      AND e.valid_until IS NOT NULL
      AND e.valid_until > TIMEZONE('utc'::text, NOW())
    ORDER BY e.valid_until DESC NULLS LAST, e.updated_at DESC
    LIMIT 1;

    IF FOUND THEN
        RETURN;
    END IF;

    -- 3. Default to Free tier when no active Pro entitlement qualifies
    RETURN QUERY
    SELECT
        'free'::VARCHAR(32) AS tier,
        FALSE AS is_lifetime,
        NULL::TIMESTAMPTZ AS valid_until,
        'active'::VARCHAR(32) AS status,
        'default'::VARCHAR(32) AS source_type,
        NULL::VARCHAR(64) AS source_id;
END;
$$;

REVOKE ALL ON FUNCTION public.get_effective_entitlement(uuid)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_effective_entitlement(uuid)
    TO service_role;

-- ------------------------------------------------------------------------------
-- E. Atomic Transactional PostgreSQL RPC Foundations
-- ------------------------------------------------------------------------------

-- E.1: Atomic webhook claim, duplicate protection, failed retry & stale lock recovery
CREATE OR REPLACE FUNCTION public.reclaim_or_claim_webhook_event(
    p_event_id VARCHAR(64),
    p_event_type VARCHAR(64),
    p_payload JSONB,
    p_occurred_at TIMESTAMPTZ,
    p_stale_after_seconds INTEGER DEFAULT 35
)
RETURNS TABLE (
    claim_outcome VARCHAR(32),
    event_status VARCHAR(32),
    claim_attempts INTEGER,
    lock_updated_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_event_id VARCHAR(64) := NULLIF(TRIM(p_event_id), '');
    v_event_type VARCHAR(64) := NULLIF(TRIM(p_event_type), '');
    v_stale_seconds INTEGER := GREATEST(COALESCE(p_stale_after_seconds, 35), 1);
    v_now TIMESTAMPTZ := TIMEZONE('utc'::text, NOW());
    v_existing public.webhook_events%ROWTYPE;
    v_existing_found BOOLEAN := FALSE;
    v_status VARCHAR(32);
    v_attempts INTEGER;
    v_lock_updated_at TIMESTAMPTZ;
    v_iter INTEGER := 0;
BEGIN
    IF v_event_id IS NULL OR v_event_type IS NULL THEN
        RAISE EXCEPTION 'p_event_id and p_event_type are required';
    END IF;

    WHILE v_iter < 2 LOOP
        v_iter := v_iter + 1;

        INSERT INTO public.webhook_events (
            event_id,
            event_type,
            payload,
            status,
            attempts,
            occurred_at,
            received_at,
            updated_at
        )
        VALUES (
            v_event_id,
            v_event_type,
            COALESCE(p_payload, '{}'::jsonb),
            'processing',
            1,
            p_occurred_at,
            v_now,
            v_now
        )
        ON CONFLICT (event_id) DO NOTHING
        RETURNING status, attempts, updated_at
        INTO v_status, v_attempts, v_lock_updated_at;

        IF FOUND THEN
            RETURN QUERY SELECT 'claimed'::VARCHAR(32), v_status, v_attempts, v_lock_updated_at;
            RETURN;
        END IF;

        SELECT w.*
        INTO v_existing
        FROM public.webhook_events w
        WHERE w.event_id = v_event_id
        FOR UPDATE;

        v_existing_found := FOUND;

        IF NOT v_existing_found THEN
            -- Concurrent inserter rolled back before lock; retry insert once.
            CONTINUE;
        END IF;

        IF v_existing.status IN ('processed', 'ignored') THEN
            RETURN QUERY SELECT
                'already_processed'::VARCHAR(32),
                v_existing.status,
                v_existing.attempts,
                v_existing.updated_at;
            RETURN;
        END IF;

        IF v_existing.status = 'failed' THEN
            UPDATE public.webhook_events w
            SET status = 'processing',
                attempts = w.attempts + 1,
                event_type = COALESCE(v_event_type, w.event_type),
                payload = COALESCE(p_payload, w.payload),
                occurred_at = COALESCE(p_occurred_at, w.occurred_at),
                error_message = NULL,
                updated_at = v_now
            WHERE w.event_id = v_event_id
            RETURNING w.status, w.attempts, w.updated_at
            INTO v_status, v_attempts, v_lock_updated_at;

            RETURN QUERY SELECT 'reclaimed_failed'::VARCHAR(32), v_status, v_attempts, v_lock_updated_at;
            RETURN;
        END IF;

        IF v_existing.status = 'processing' THEN
            IF v_existing.updated_at < (v_now - pg_catalog.make_interval(secs => v_stale_seconds)) THEN
                UPDATE public.webhook_events w
                SET status = 'processing',
                    attempts = w.attempts + 1,
                    event_type = COALESCE(v_event_type, w.event_type),
                    payload = COALESCE(p_payload, w.payload),
                    occurred_at = COALESCE(p_occurred_at, w.occurred_at),
                    error_message = NULL,
                    updated_at = v_now
                WHERE w.event_id = v_event_id
                RETURNING w.status, w.attempts, w.updated_at
                INTO v_status, v_attempts, v_lock_updated_at;

                RETURN QUERY SELECT 'reclaimed_stale'::VARCHAR(32), v_status, v_attempts, v_lock_updated_at;
                RETURN;
            END IF;

            RETURN QUERY SELECT
                'in_progress'::VARCHAR(32),
                v_existing.status,
                v_existing.attempts,
                v_existing.updated_at;
            RETURN;
        END IF;

        RETURN QUERY SELECT
            'in_progress'::VARCHAR(32),
            v_existing.status,
            v_existing.attempts,
            v_existing.updated_at;
        RETURN;
    END LOOP;

    RAISE EXCEPTION 'Unable to claim or inspect webhook event % after concurrent retry', v_event_id;
END;
$$;

REVOKE ALL ON FUNCTION public.reclaim_or_claim_webhook_event(
    character varying, character varying, jsonb, timestamp with time zone, integer
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reclaim_or_claim_webhook_event(
    character varying, character varying, jsonb, timestamp with time zone, integer
) TO service_role;

-- E.2: Atomic subscription state + customer mapping + entitlement synchronization
CREATE OR REPLACE FUNCTION public.apply_subscription_state(
    p_subscription_id VARCHAR(64),
    p_customer_id VARCHAR(64),
    p_user_id UUID DEFAULT NULL,
    p_customer_email VARCHAR(255) DEFAULT NULL,
    p_status VARCHAR(32) DEFAULT 'active',
    p_billing_cycle VARCHAR(16) DEFAULT 'monthly',
    p_price_id VARCHAR(64) DEFAULT NULL,
    p_product_id VARCHAR(64) DEFAULT NULL,
    p_current_period_start TIMESTAMPTZ DEFAULT NULL,
    p_current_period_end TIMESTAMPTZ DEFAULT NULL,
    p_cancel_at_period_end BOOLEAN DEFAULT FALSE,
    p_canceled_at TIMESTAMPTZ DEFAULT NULL,
    p_paused_at TIMESTAMPTZ DEFAULT NULL,
    p_scheduled_change JSONB DEFAULT NULL,
    p_event_occurred_at TIMESTAMPTZ DEFAULT NULL,
    p_paddle_updated_at TIMESTAMPTZ DEFAULT NULL,
    p_management_urls JSONB DEFAULT NULL,
    p_grant_entitlement BOOLEAN DEFAULT TRUE,
    p_allow_equal_timestamp BOOLEAN DEFAULT FALSE,
    p_allow_reactivate_revoked BOOLEAN DEFAULT FALSE
)
RETURNS TABLE (
    applied BOOLEAN,
    outcome VARCHAR(48),
    subscription_id VARCHAR(64),
    resolved_user_id UUID,
    subscription_status VARCHAR(32),
    entitlement_status VARCHAR(32),
    orphaned BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_sub_id VARCHAR(64) := NULLIF(TRIM(p_subscription_id), '');
    v_cust_id VARCHAR(64) := NULLIF(TRIM(p_customer_id), '');
    v_email VARCHAR(255) := NULLIF(LOWER(TRIM(p_customer_email)), '');
    v_status VARCHAR(32) := LOWER(COALESCE(NULLIF(TRIM(p_status), ''), 'active'));
    v_cycle VARCHAR(16) := LOWER(COALESCE(NULLIF(TRIM(p_billing_cycle), ''), 'monthly'));
    v_price_id VARCHAR(64) := NULLIF(TRIM(p_price_id), '');
    v_product_id VARCHAR(64) := NULLIF(TRIM(p_product_id), '');
    v_now TIMESTAMPTZ := TIMEZONE('utc'::text, NOW());

    v_cust public.billing_customers%ROWTYPE;
    v_cust_found BOOLEAN := FALSE;
    v_sub public.subscriptions%ROWTYPE;
    v_sub_found BOOLEAN := FALSE;
    v_ent public.entitlements%ROWTYPE;
    v_ent_found BOOLEAN := FALSE;
    v_other_cust_id VARCHAR(64);

    v_candidate_user_id UUID := NULL;
    v_deleted_candidate_id UUID := NULL;
    v_effective_user_id UUID := NULL;
    v_user_exists BOOLEAN := FALSE;

    v_scheduled_action TEXT;
    v_cancel_at_period_end BOOLEAN;
    v_next_period_start TIMESTAMPTZ;
    v_next_period_end TIMESTAMPTZ;
    v_next_canceled_at TIMESTAMPTZ;
    v_next_paused_at TIMESTAMPTZ;
    v_next_event_ts TIMESTAMPTZ;
    v_next_paddle_upd TIMESTAMPTZ;
    v_next_price_id VARCHAR(64);
    v_next_product_id VARCHAR(64);
    v_next_ent_status VARCHAR(32) := NULL;
    v_has_open_dispute_or_refund BOOLEAN := FALSE;
    v_is_orphaned BOOLEAN := FALSE;
    v_orphan_reason VARCHAR(64) := NULL;
BEGIN
    IF v_sub_id IS NULL OR v_cust_id IS NULL THEN
        RAISE EXCEPTION 'p_subscription_id and p_customer_id are required';
    END IF;

    IF v_status NOT IN ('active', 'trialing', 'past_due', 'paused', 'canceled') THEN
        RAISE EXCEPTION 'Unsupported Paddle subscription status: %', v_status;
    END IF;

    IF v_cycle NOT IN ('monthly', 'annual') THEN
        RAISE EXCEPTION 'Unsupported subscription billing_cycle: %', v_cycle;
    END IF;

    -- Consistent lock acquisition order: billing_customers -> subscriptions -> entitlements
    SELECT bc.* INTO v_cust
    FROM public.billing_customers bc
    WHERE bc.paddle_customer_id = v_cust_id
    FOR UPDATE;
    v_cust_found := FOUND;

    SELECT s.* INTO v_sub
    FROM public.subscriptions s
    WHERE s.id = v_sub_id
    FOR UPDATE;
    v_sub_found := FOUND;

    SELECT e.* INTO v_ent
    FROM public.entitlements e
    WHERE e.source_type = 'subscription'
      AND e.source_id = v_sub_id
    FOR UPDATE;
    v_ent_found := FOUND;

    -- Validate candidate user existence without failing on deleted auth.users
    IF p_user_id IS NOT NULL THEN
        SELECT EXISTS(SELECT 1 FROM auth.users u WHERE u.id = p_user_id) INTO v_user_exists;
        IF v_user_exists THEN
            v_candidate_user_id := p_user_id;
        ELSE
            v_deleted_candidate_id := p_user_id;
        END IF;
    END IF;

    -- Cross-account ownership conflict checks (never silently reassign across users)
    IF v_sub_found AND v_sub.user_id IS NOT NULL AND p_user_id IS NOT NULL AND p_user_id <> v_sub.user_id THEN
        INSERT INTO public.orphaned_billing_records (
            entity_type, paddle_subscription_id, paddle_customer_id, original_user_id,
            detected_at, orphan_reason, resolution_status, metadata
        )
        VALUES (
            'subscription', v_sub_id, v_cust_id, v_sub.user_id,
            v_now, 'ownership_conflict', 'open',
            pg_catalog.jsonb_build_object(
                'conflicting_user_id', p_user_id,
                'source', 'subscriptions',
                'incoming_status', v_status
            )
        )
        ON CONFLICT (paddle_subscription_id, orphan_reason)
            WHERE resolution_status = 'open' AND paddle_subscription_id IS NOT NULL
        DO UPDATE SET
            detected_at = v_now,
            metadata = public.orphaned_billing_records.metadata || EXCLUDED.metadata,
            updated_at = v_now;

        RETURN QUERY SELECT
            FALSE, 'ownership_conflict'::VARCHAR(48), v_sub_id,
            v_sub.user_id, v_sub.status,
            CASE WHEN v_ent_found THEN v_ent.status ELSE NULL END,
            TRUE;
        RETURN;
    END IF;

    IF v_cust_found AND v_cust.user_id IS NOT NULL AND p_user_id IS NOT NULL AND p_user_id <> v_cust.user_id THEN
        INSERT INTO public.orphaned_billing_records (
            entity_type, paddle_subscription_id, paddle_customer_id, original_user_id,
            detected_at, orphan_reason, resolution_status, metadata
        )
        VALUES (
            'subscription', v_sub_id, v_cust_id, v_cust.user_id,
            v_now, 'ownership_conflict', 'open',
            pg_catalog.jsonb_build_object(
                'conflicting_user_id', p_user_id,
                'source', 'billing_customers',
                'incoming_status', v_status
            )
        )
        ON CONFLICT (paddle_subscription_id, orphan_reason)
            WHERE resolution_status = 'open' AND paddle_subscription_id IS NOT NULL
        DO UPDATE SET
            detected_at = v_now,
            metadata = public.orphaned_billing_records.metadata || EXCLUDED.metadata,
            updated_at = v_now;

        RETURN QUERY SELECT
            FALSE, 'ownership_conflict'::VARCHAR(48), v_sub_id,
            v_cust.user_id,
            CASE WHEN v_sub_found THEN v_sub.status ELSE NULL END,
            CASE WHEN v_ent_found THEN v_ent.status ELSE NULL END,
            TRUE;
        RETURN;
    END IF;

    IF v_cust_found AND v_cust.deleted_user_id IS NOT NULL AND v_cust.user_id IS NULL
       AND p_user_id IS NOT NULL AND p_user_id <> v_cust.deleted_user_id THEN
        INSERT INTO public.orphaned_billing_records (
            entity_type, paddle_subscription_id, paddle_customer_id, original_user_id,
            detected_at, orphan_reason, resolution_status, metadata
        )
        VALUES (
            'subscription', v_sub_id, v_cust_id, v_cust.deleted_user_id,
            v_now, 'ownership_conflict', 'open',
            pg_catalog.jsonb_build_object(
                'conflicting_user_id', p_user_id,
                'source', 'billing_customers_deleted_owner',
                'incoming_status', v_status
            )
        )
        ON CONFLICT (paddle_subscription_id, orphan_reason)
            WHERE resolution_status = 'open' AND paddle_subscription_id IS NOT NULL
        DO UPDATE SET
            detected_at = v_now,
            metadata = public.orphaned_billing_records.metadata || EXCLUDED.metadata,
            updated_at = v_now;

        RETURN QUERY SELECT
            FALSE, 'ownership_conflict'::VARCHAR(48), v_sub_id,
            NULL::UUID,
            CASE WHEN v_sub_found THEN v_sub.status ELSE NULL END,
            CASE WHEN v_ent_found THEN v_ent.status ELSE NULL END,
            TRUE;
        RETURN;
    END IF;

    -- Resolve effective user (preferring verified live existing owner)
    v_effective_user_id := COALESCE(
        CASE WHEN v_sub_found THEN v_sub.user_id ELSE NULL END,
        CASE WHEN v_cust_found THEN v_cust.user_id ELSE NULL END,
        v_candidate_user_id
    );

    IF v_effective_user_id IS NOT NULL THEN
        SELECT EXISTS(SELECT 1 FROM auth.users u WHERE u.id = v_effective_user_id) INTO v_user_exists;
        IF NOT v_user_exists THEN
            v_deleted_candidate_id := COALESCE(v_deleted_candidate_id, v_effective_user_id);
            v_effective_user_id := NULL;
        END IF;
    END IF;

    IF v_ent_found AND v_effective_user_id IS NOT NULL AND v_ent.user_id <> v_effective_user_id THEN
        INSERT INTO public.orphaned_billing_records (
            entity_type, paddle_subscription_id, paddle_customer_id, original_user_id,
            detected_at, orphan_reason, resolution_status, metadata
        )
        VALUES (
            'subscription', v_sub_id, v_cust_id, v_ent.user_id,
            v_now, 'ownership_conflict', 'open',
            pg_catalog.jsonb_build_object(
                'conflicting_user_id', v_effective_user_id,
                'source', 'entitlements',
                'incoming_status', v_status
            )
        )
        ON CONFLICT (paddle_subscription_id, orphan_reason)
            WHERE resolution_status = 'open' AND paddle_subscription_id IS NOT NULL
        DO UPDATE SET
            detected_at = v_now,
            metadata = public.orphaned_billing_records.metadata || EXCLUDED.metadata,
            updated_at = v_now;

        RETURN QUERY SELECT
            FALSE, 'ownership_conflict'::VARCHAR(48), v_sub_id,
            v_ent.user_id,
            CASE WHEN v_sub_found THEN v_sub.status ELSE NULL END,
            v_ent.status,
            TRUE;
        RETURN;
    END IF;

    -- Synchronize billing_customers 1:1 mapping safely without crashing on duplicate customer IDs
    IF v_cust_found THEN
        IF v_cust.user_id IS NULL AND v_cust.deleted_user_id IS NULL AND v_effective_user_id IS NOT NULL THEN
            SELECT bc.paddle_customer_id INTO v_other_cust_id
            FROM public.billing_customers bc
            WHERE bc.user_id = v_effective_user_id
              AND bc.paddle_customer_id <> v_cust_id
            FOR UPDATE;

            IF FOUND THEN
                UPDATE public.billing_customers bc
                SET email = COALESCE(v_email, bc.email),
                    orphaned_at = COALESCE(bc.orphaned_at, v_now),
                    orphan_reason = COALESCE(bc.orphan_reason, 'duplicate_customer_for_user')
                WHERE bc.paddle_customer_id = v_cust_id;

                INSERT INTO public.orphaned_billing_records (
                    entity_type, paddle_subscription_id, paddle_customer_id, original_user_id,
                    detected_at, orphan_reason, resolution_status, metadata
                )
                VALUES (
                    'customer', v_sub_id, v_cust_id, v_effective_user_id,
                    v_now, 'duplicate_customer_for_user', 'open',
                    pg_catalog.jsonb_build_object('existing_customer_id', v_other_cust_id)
                )
                ON CONFLICT (paddle_subscription_id, orphan_reason)
                    WHERE resolution_status = 'open' AND paddle_subscription_id IS NOT NULL
                DO NOTHING;
            ELSE
                UPDATE public.billing_customers bc
                SET user_id = v_effective_user_id,
                    email = COALESCE(v_email, bc.email)
                WHERE bc.paddle_customer_id = v_cust_id;
            END IF;
        ELSIF v_email IS NOT NULL AND v_email IS DISTINCT FROM v_cust.email THEN
            UPDATE public.billing_customers bc
            SET email = v_email
            WHERE bc.paddle_customer_id = v_cust_id;
        END IF;
    ELSE
        IF v_effective_user_id IS NOT NULL THEN
            SELECT bc.paddle_customer_id INTO v_other_cust_id
            FROM public.billing_customers bc
            WHERE bc.user_id = v_effective_user_id
            FOR UPDATE;

            IF FOUND THEN
                INSERT INTO public.billing_customers (
                    paddle_customer_id, user_id, email, orphaned_at, orphan_reason
                )
                VALUES (
                    v_cust_id, NULL, v_email, v_now, 'duplicate_customer_for_user'
                )
                ON CONFLICT (paddle_customer_id) DO NOTHING;

                INSERT INTO public.orphaned_billing_records (
                    entity_type, paddle_subscription_id, paddle_customer_id, original_user_id,
                    detected_at, orphan_reason, resolution_status, metadata
                )
                VALUES (
                    'customer', v_sub_id, v_cust_id, v_effective_user_id,
                    v_now, 'duplicate_customer_for_user', 'open',
                    pg_catalog.jsonb_build_object('existing_customer_id', v_other_cust_id)
                )
                ON CONFLICT (paddle_subscription_id, orphan_reason)
                    WHERE resolution_status = 'open' AND paddle_subscription_id IS NOT NULL
                DO NOTHING;
            ELSE
                INSERT INTO public.billing_customers (
                    paddle_customer_id, user_id, email
                )
                VALUES (
                    v_cust_id, v_effective_user_id, v_email
                )
                ON CONFLICT (paddle_customer_id) DO NOTHING;
            END IF;
        ELSE
            INSERT INTO public.billing_customers (
                paddle_customer_id, user_id, email, deleted_user_id, orphaned_at, orphan_reason
            )
            VALUES (
                v_cust_id,
                NULL,
                v_email,
                v_deleted_candidate_id,
                CASE WHEN v_deleted_candidate_id IS NOT NULL THEN v_now ELSE NULL END,
                CASE WHEN v_deleted_candidate_id IS NOT NULL THEN 'auth_user_deleted' ELSE NULL END
            )
            ON CONFLICT (paddle_customer_id) DO NOTHING;
        END IF;
    END IF;

    -- Out-of-order / equal-timestamp protection
    IF v_sub_found AND p_event_occurred_at IS NOT NULL AND v_sub.last_event_occurred_at IS NOT NULL THEN
        IF p_event_occurred_at < v_sub.last_event_occurred_at THEN
            RETURN QUERY SELECT
                FALSE, 'stale_ignored'::VARCHAR(48), v_sub_id,
                v_effective_user_id, v_sub.status,
                CASE WHEN v_ent_found THEN v_ent.status ELSE NULL END,
                FALSE;
            RETURN;
        END IF;

        IF p_event_occurred_at = v_sub.last_event_occurred_at THEN
            IF v_sub.status = 'canceled' AND v_status <> 'canceled' THEN
                RETURN QUERY SELECT
                    FALSE, 'stale_terminal_ignored'::VARCHAR(48), v_sub_id,
                    v_effective_user_id, v_sub.status,
                    CASE WHEN v_ent_found THEN v_ent.status ELSE NULL END,
                    FALSE;
                RETURN;
            END IF;

            IF v_sub.status = 'active' AND v_status = 'trialing' THEN
                RETURN QUERY SELECT
                    FALSE, 'stale_downgrade_ignored'::VARCHAR(48), v_sub_id,
                    v_effective_user_id, v_sub.status,
                    CASE WHEN v_ent_found THEN v_ent.status ELSE NULL END,
                    FALSE;
                RETURN;
            END IF;

            IF NOT p_allow_equal_timestamp
               AND v_sub.status = v_status
               AND v_sub.scheduled_change IS NOT DISTINCT FROM p_scheduled_change
               AND v_sub.current_period_end IS NOT DISTINCT FROM p_current_period_end THEN
                -- Same timestamp & identical state: ensure active entitlement exists if applicable, else no-op
                IF v_status = 'active' AND p_grant_entitlement AND v_effective_user_id IS NOT NULL
                   AND COALESCE(p_current_period_end, v_sub.current_period_end) IS NOT NULL
                   AND COALESCE(p_current_period_end, v_sub.current_period_end) > v_now
                   AND (NOT v_ent_found OR v_ent.status <> 'revoked' OR p_allow_reactivate_revoked) THEN
                    INSERT INTO public.entitlements (
                        user_id, tier, source_type, source_id, status, is_lifetime,
                        valid_from, valid_until, last_verified_at
                    )
                    VALUES (
                        v_effective_user_id, 'pro', 'subscription', v_sub_id, 'active', FALSE,
                        COALESCE(p_current_period_start, v_sub.current_period_start, v_now),
                        COALESCE(p_current_period_end, v_sub.current_period_end),
                        v_now
                    )
                    ON CONFLICT (source_type, source_id)
                        WHERE source_type IN ('subscription', 'lifetime') AND source_id IS NOT NULL
                    DO UPDATE SET
                        status = 'active',
                        is_lifetime = FALSE,
                        valid_until = EXCLUDED.valid_until,
                        last_verified_at = v_now,
                        updated_at = v_now
                    WHERE public.entitlements.user_id = v_effective_user_id;

                    RETURN QUERY SELECT
                        TRUE, 'equal_ts_entitlement_synced'::VARCHAR(48), v_sub_id,
                        v_effective_user_id, v_sub.status, 'active'::VARCHAR(32), FALSE;
                    RETURN;
                END IF;

                RETURN QUERY SELECT
                    FALSE, 'equal_timestamp_noop'::VARCHAR(48), v_sub_id,
                    v_effective_user_id, v_sub.status,
                    CASE WHEN v_ent_found THEN v_ent.status ELSE NULL END,
                    FALSE;
                RETURN;
            END IF;
        END IF;
    END IF;

    -- Require price/product when creating a brand-new subscription row
    v_next_price_id := COALESCE(v_price_id, CASE WHEN v_sub_found THEN v_sub.price_id ELSE NULL END);
    v_next_product_id := COALESCE(v_product_id, CASE WHEN v_sub_found THEN v_sub.product_id ELSE NULL END);
    IF v_next_price_id IS NULL OR v_next_product_id IS NULL THEN
        RAISE EXCEPTION 'p_price_id and p_product_id are required for subscription %', v_sub_id;
    END IF;

    v_scheduled_action := LOWER(COALESCE(p_scheduled_change->>'action', ''));
    v_cancel_at_period_end := CASE
        WHEN v_status = 'canceled' THEN COALESCE(p_cancel_at_period_end, FALSE)
        ELSE (v_scheduled_action = 'cancel') OR COALESCE(p_cancel_at_period_end, FALSE)
    END;

    -- Canceled & paused Paddle subscriptions naturally have NULL current_billing_period
    IF v_status IN ('canceled', 'paused') THEN
        v_next_period_start := p_current_period_start;
        v_next_period_end := p_current_period_end;
    ELSE
        v_next_period_start := COALESCE(p_current_period_start, CASE WHEN v_sub_found THEN v_sub.current_period_start ELSE NULL END);
        v_next_period_end := COALESCE(p_current_period_end, CASE WHEN v_sub_found THEN v_sub.current_period_end ELSE NULL END);
    END IF;

    v_next_canceled_at := CASE
        WHEN v_status = 'canceled' THEN COALESCE(p_canceled_at, CASE WHEN v_sub_found THEN v_sub.canceled_at ELSE NULL END, p_event_occurred_at, v_now)
        ELSE COALESCE(p_canceled_at, CASE WHEN v_sub_found THEN v_sub.canceled_at ELSE NULL END)
    END;

    v_next_paused_at := CASE
        WHEN v_status = 'paused' THEN COALESCE(p_paused_at, CASE WHEN v_sub_found THEN v_sub.paused_at ELSE NULL END, p_event_occurred_at, v_now)
        WHEN v_status = 'active' THEN NULL
        ELSE COALESCE(p_paused_at, CASE WHEN v_sub_found THEN v_sub.paused_at ELSE NULL END)
    END;

    v_next_event_ts := CASE
        WHEN p_event_occurred_at IS NULL THEN CASE WHEN v_sub_found THEN v_sub.last_event_occurred_at ELSE NULL END
        WHEN NOT v_sub_found OR v_sub.last_event_occurred_at IS NULL THEN p_event_occurred_at
        ELSE GREATEST(v_sub.last_event_occurred_at, p_event_occurred_at)
    END;

    v_next_paddle_upd := CASE
        WHEN p_paddle_updated_at IS NULL THEN CASE WHEN v_sub_found THEN v_sub.last_paddle_updated_at ELSE NULL END
        WHEN NOT v_sub_found OR v_sub.last_paddle_updated_at IS NULL THEN p_paddle_updated_at
        ELSE GREATEST(v_sub.last_paddle_updated_at, p_paddle_updated_at)
    END;

    INSERT INTO public.subscriptions (
        id,
        user_id,
        customer_id,
        status,
        plan_tier,
        billing_cycle,
        price_id,
        product_id,
        current_period_start,
        current_period_end,
        cancel_at_period_end,
        canceled_at,
        paused_at,
        scheduled_change,
        last_event_occurred_at,
        last_paddle_updated_at,
        management_urls
    )
    VALUES (
        v_sub_id,
        v_effective_user_id,
        v_cust_id,
        v_status,
        'pro',
        v_cycle,
        v_next_price_id,
        v_next_product_id,
        v_next_period_start,
        v_next_period_end,
        v_cancel_at_period_end,
        v_next_canceled_at,
        v_next_paused_at,
        p_scheduled_change,
        v_next_event_ts,
        v_next_paddle_upd,
        p_management_urls
    )
    ON CONFLICT (id) DO UPDATE SET
        user_id = COALESCE(public.subscriptions.user_id, EXCLUDED.user_id),
        customer_id = EXCLUDED.customer_id,
        status = EXCLUDED.status,
        billing_cycle = EXCLUDED.billing_cycle,
        price_id = EXCLUDED.price_id,
        product_id = EXCLUDED.product_id,
        current_period_start = EXCLUDED.current_period_start,
        current_period_end = EXCLUDED.current_period_end,
        cancel_at_period_end = EXCLUDED.cancel_at_period_end,
        canceled_at = EXCLUDED.canceled_at,
        paused_at = EXCLUDED.paused_at,
        scheduled_change = EXCLUDED.scheduled_change,
        last_event_occurred_at = EXCLUDED.last_event_occurred_at,
        last_paddle_updated_at = EXCLUDED.last_paddle_updated_at,
        management_urls = COALESCE(EXCLUDED.management_urls, public.subscriptions.management_urls);

    -- Synchronize entitlement inside the same transaction
    IF v_effective_user_id IS NOT NULL THEN
        IF v_status = 'active' AND p_grant_entitlement THEN
            IF v_next_period_end IS NOT NULL AND v_next_period_end > v_now THEN
                IF v_ent_found AND v_ent.status = 'revoked' THEN
                    -- Check specifically whether the latest purchase row is refunded/disputed
                    SELECT COALESCE(
                        (
                            SELECT p.status IN ('refunded', 'disputed')
                            FROM public.purchases p
                            WHERE p.subscription_id = v_sub_id
                            ORDER BY p.created_at DESC, p.id DESC
                            LIMIT 1
                        ),
                        FALSE
                    ) INTO v_has_open_dispute_or_refund;

                    IF p_allow_reactivate_revoked AND NOT v_has_open_dispute_or_refund THEN
                        UPDATE public.entitlements e
                        SET status = 'active',
                            is_lifetime = FALSE,
                            valid_until = v_next_period_end,
                            last_verified_at = v_now
                        WHERE e.id = v_ent.id;
                        v_next_ent_status := 'active';
                    ELSE
                        v_next_ent_status := v_ent.status;
                    END IF;
                ELSE
                    INSERT INTO public.entitlements (
                        user_id, tier, source_type, source_id, status, is_lifetime,
                        valid_from, valid_until, last_verified_at
                    )
                    VALUES (
                        v_effective_user_id, 'pro', 'subscription', v_sub_id, 'active', FALSE,
                        COALESCE(v_next_period_start, v_now),
                        v_next_period_end,
                        v_now
                    )
                    ON CONFLICT (source_type, source_id)
                        WHERE source_type IN ('subscription', 'lifetime') AND source_id IS NOT NULL
                    DO UPDATE SET
                        status = 'active',
                        is_lifetime = FALSE,
                        valid_until = EXCLUDED.valid_until,
                        last_verified_at = v_now
                    WHERE public.entitlements.user_id = v_effective_user_id;
                    v_next_ent_status := 'active';
                END IF;
            ELSIF v_ent_found AND v_ent.status = 'active' THEN
                UPDATE public.entitlements e
                SET status = 'expired',
                    last_verified_at = v_now
                WHERE e.id = v_ent.id;
                v_next_ent_status := 'expired';
            ELSIF v_ent_found THEN
                v_next_ent_status := v_ent.status;
            END IF;
        ELSIF v_status = 'past_due' THEN
            -- Never extend valid_until into an unpaid billing cycle; only expire overdue entitlements
            IF v_ent_found AND v_ent.status = 'active' THEN
                IF v_ent.valid_until IS NULL OR v_ent.valid_until <= v_now THEN
                    UPDATE public.entitlements e
                    SET status = 'expired',
                        last_verified_at = v_now
                    WHERE e.id = v_ent.id;
                    v_next_ent_status := 'expired';
                ELSE
                    UPDATE public.entitlements e
                    SET last_verified_at = v_now
                    WHERE e.id = v_ent.id;
                    v_next_ent_status := 'active';
                END IF;
            ELSIF v_ent_found THEN
                v_next_ent_status := v_ent.status;
            END IF;
        ELSIF v_status IN ('paused', 'canceled') THEN
            IF v_ent_found AND v_ent.status = 'active' THEN
                v_next_ent_status := CASE
                    WHEN v_ent.valid_until IS NOT NULL AND v_ent.valid_until <= v_now THEN 'expired'
                    ELSE 'revoked'
                END;
                UPDATE public.entitlements e
                SET status = v_next_ent_status,
                    last_verified_at = v_now
                WHERE e.id = v_ent.id;
            ELSIF v_ent_found THEN
                v_next_ent_status := v_ent.status;
            END IF;
        ELSIF v_ent_found THEN
            v_next_ent_status := v_ent.status;
        END IF;
    ELSIF v_ent_found THEN
        v_next_ent_status := v_ent.status;
    END IF;

    -- Record or resolve orphaned subscription state
    IF v_effective_user_id IS NULL AND (
        v_deleted_candidate_id IS NOT NULL
        OR (v_cust_found AND v_cust.deleted_user_id IS NOT NULL)
        OR v_status IN ('active', 'trialing', 'past_due')
    ) THEN
        v_is_orphaned := TRUE;
        v_orphan_reason := CASE
            WHEN v_deleted_candidate_id IS NOT NULL OR (v_cust_found AND v_cust.deleted_user_id IS NOT NULL)
                THEN 'auth_user_deleted'
            ELSE 'unresolvable_user'
        END;

        INSERT INTO public.orphaned_billing_records (
            entity_type, paddle_subscription_id, paddle_customer_id, original_user_id,
            detected_at, orphan_reason, resolution_status, metadata
        )
        VALUES (
            'subscription',
            v_sub_id,
            v_cust_id,
            COALESCE(v_deleted_candidate_id, CASE WHEN v_cust_found THEN v_cust.deleted_user_id ELSE NULL END),
            v_now,
            v_orphan_reason,
            'open',
            pg_catalog.jsonb_build_object(
                'subscription_status', v_status,
                'billing_cycle', v_cycle,
                'price_id', v_next_price_id,
                'current_period_end', v_next_period_end
            )
        )
        ON CONFLICT (paddle_subscription_id, orphan_reason)
            WHERE resolution_status = 'open' AND paddle_subscription_id IS NOT NULL
        DO UPDATE SET
            detected_at = v_now,
            paddle_customer_id = EXCLUDED.paddle_customer_id,
            original_user_id = COALESCE(public.orphaned_billing_records.original_user_id, EXCLUDED.original_user_id),
            metadata = public.orphaned_billing_records.metadata || EXCLUDED.metadata,
            updated_at = v_now;
    ELSIF v_effective_user_id IS NOT NULL THEN
        UPDATE public.orphaned_billing_records obr
        SET resolution_status = 'resolved',
            resolved_at = v_now,
            resolved_by = 'apply_subscription_state',
            resolution_notes = COALESCE(obr.resolution_notes, 'Subscription owner resolved to live user')
        WHERE obr.paddle_subscription_id = v_sub_id
          AND obr.resolution_status = 'open'
          AND obr.orphan_reason = 'unresolvable_user';
    END IF;

    RETURN QUERY SELECT
        TRUE,
        'applied'::VARCHAR(48),
        v_sub_id,
        v_effective_user_id,
        v_status,
        v_next_ent_status,
        v_is_orphaned;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_subscription_state(
    character varying, character varying, uuid, character varying, character varying,
    character varying, character varying, character varying, timestamp with time zone,
    timestamp with time zone, boolean, timestamp with time zone, timestamp with time zone,
    jsonb, timestamp with time zone, timestamp with time zone, jsonb, boolean, boolean, boolean
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_subscription_state(
    character varying, character varying, uuid, character varying, character varying,
    character varying, character varying, character varying, timestamp with time zone,
    timestamp with time zone, boolean, timestamp with time zone, timestamp with time zone,
    jsonb, timestamp with time zone, timestamp with time zone, jsonb, boolean, boolean, boolean
) TO service_role;

-- E.3: Atomic purchase + adjustment ledger + entitlement updates
CREATE OR REPLACE FUNCTION public.apply_purchase_and_adjustment(
    p_transaction_id VARCHAR(64),
    p_customer_id VARCHAR(64) DEFAULT NULL,
    p_user_id UUID DEFAULT NULL,
    p_customer_email VARCHAR(255) DEFAULT NULL,
    p_subscription_id VARCHAR(64) DEFAULT NULL,
    p_amount_cents INTEGER DEFAULT NULL,
    p_currency VARCHAR(3) DEFAULT NULL,
    p_purchase_status VARCHAR(32) DEFAULT NULL,
    p_product_id VARCHAR(64) DEFAULT NULL,
    p_price_id VARCHAR(64) DEFAULT NULL,
    p_is_lifetime BOOLEAN DEFAULT FALSE,
    p_invoice_number VARCHAR(64) DEFAULT NULL,
    p_receipt_url TEXT DEFAULT NULL,
    p_event_occurred_at TIMESTAMPTZ DEFAULT NULL,
    p_paddle_updated_at TIMESTAMPTZ DEFAULT NULL,
    p_adjustment_id VARCHAR(64) DEFAULT NULL,
    p_adjustment_action VARCHAR(48) DEFAULT NULL,
    p_adjustment_status VARCHAR(32) DEFAULT NULL,
    p_adjustment_type VARCHAR(32) DEFAULT NULL,
    p_adjustment_reason TEXT DEFAULT NULL,
    p_adjustment_amount_cents INTEGER DEFAULT NULL,
    p_adjustment_currency VARCHAR(3) DEFAULT NULL,
    p_adjustment_items JSONB DEFAULT '[]'::jsonb,
    p_adjustment_totals JSONB DEFAULT NULL,
    p_adjustment_created_at TIMESTAMPTZ DEFAULT NULL,
    p_adjustment_updated_at TIMESTAMPTZ DEFAULT NULL,
    p_entitlement_effect VARCHAR(32) DEFAULT 'none',
    p_revoke_subscription_entitlement BOOLEAN DEFAULT FALSE
)
RETURNS TABLE (
    applied BOOLEAN,
    outcome VARCHAR(48),
    transaction_id VARCHAR(64),
    adjustment_id VARCHAR(64),
    resolved_user_id UUID,
    purchase_status VARCHAR(32),
    adjustment_status VARCHAR(32),
    entitlement_status VARCHAR(32)
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_txn_id VARCHAR(64) := NULLIF(TRIM(p_transaction_id), '');
    v_cust_id VARCHAR(64) := NULLIF(TRIM(p_customer_id), '');
    v_sub_id VARCHAR(64) := NULLIF(TRIM(p_subscription_id), '');
    v_email VARCHAR(255) := NULLIF(LOWER(TRIM(p_customer_email)), '');
    v_adj_id VARCHAR(64) := NULLIF(TRIM(p_adjustment_id), '');
    v_adj_action VARCHAR(48) := NULLIF(LOWER(TRIM(p_adjustment_action)), '');
    v_adj_status VARCHAR(32) := NULLIF(LOWER(TRIM(p_adjustment_status)), '');
    v_adj_type VARCHAR(32) := LOWER(COALESCE(NULLIF(TRIM(p_adjustment_type), ''), 'unknown'));
    v_req_purchase_status VARCHAR(32) := NULLIF(LOWER(TRIM(p_purchase_status)), '');
    v_ent_effect VARCHAR(32) := LOWER(COALESCE(NULLIF(TRIM(p_entitlement_effect), ''), 'none'));
    v_now TIMESTAMPTZ := TIMEZONE('utc'::text, NOW());

    v_cust public.billing_customers%ROWTYPE;
    v_cust_found BOOLEAN := FALSE;
    v_sub public.subscriptions%ROWTYPE;
    v_sub_found BOOLEAN := FALSE;
    v_purchase public.purchases%ROWTYPE;
    v_purchase_found BOOLEAN := FALSE;
    v_adj public.adjustments%ROWTYPE;
    v_adj_found BOOLEAN := FALSE;
    v_ent_life public.entitlements%ROWTYPE;
    v_ent_life_found BOOLEAN := FALSE;
    v_ent_sub public.entitlements%ROWTYPE;
    v_ent_sub_found BOOLEAN := FALSE;
    v_other_cust_id VARCHAR(64);

    v_candidate_user_id UUID := NULL;
    v_deleted_candidate_id UUID := NULL;
    v_effective_user_id UUID := NULL;
    v_user_exists BOOLEAN := FALSE;

    v_resolved_sub_id VARCHAR(64) := NULL;
    v_resolved_cust_id VARCHAR(64) := NULL;
    v_final_purchase_status VARCHAR(32) := NULL;
    v_final_adj_status VARCHAR(32) := NULL;
    v_final_ent_status VARCHAR(32) := NULL;
    v_purchase_stale BOOLEAN := FALSE;
    v_adj_idempotent BOOLEAN := FALSE;
    v_has_other_disputed_purchase BOOLEAN := FALSE;
    v_next_event_ts TIMESTAMPTZ;
    v_next_paddle_upd TIMESTAMPTZ;
BEGIN
    IF v_txn_id IS NULL THEN
        RAISE EXCEPTION 'p_transaction_id is required';
    END IF;

    IF v_ent_effect NOT IN ('none', 'grant_lifetime', 'revoke', 'restore_from_reversal') THEN
        RAISE EXCEPTION 'Unsupported p_entitlement_effect: %', v_ent_effect;
    END IF;

    IF v_adj_id IS NOT NULL AND (v_adj_action IS NULL OR v_adj_status IS NULL) THEN
        RAISE EXCEPTION 'p_adjustment_action and p_adjustment_status are required when p_adjustment_id is supplied';
    END IF;

    -- Consistent lock order: billing_customers -> subscriptions -> purchases -> adjustments -> entitlements
    IF v_cust_id IS NOT NULL THEN
        SELECT bc.* INTO v_cust
        FROM public.billing_customers bc
        WHERE bc.paddle_customer_id = v_cust_id
        FOR UPDATE;
        v_cust_found := FOUND;
    END IF;

    IF v_sub_id IS NOT NULL THEN
        SELECT s.* INTO v_sub
        FROM public.subscriptions s
        WHERE s.id = v_sub_id
        FOR UPDATE;
        v_sub_found := FOUND;
    END IF;

    SELECT p.* INTO v_purchase
    FROM public.purchases p
    WHERE p.id = v_txn_id
    FOR UPDATE;
    v_purchase_found := FOUND;

    IF v_sub_id IS NULL AND v_purchase_found AND v_purchase.subscription_id IS NOT NULL THEN
        SELECT s.* INTO v_sub
        FROM public.subscriptions s
        WHERE s.id = v_purchase.subscription_id
        FOR UPDATE;
        v_sub_found := FOUND;
    END IF;

    v_resolved_sub_id := COALESCE(v_sub_id, CASE WHEN v_purchase_found THEN v_purchase.subscription_id ELSE NULL END);
    v_resolved_cust_id := COALESCE(v_cust_id, CASE WHEN v_purchase_found THEN v_purchase.customer_id ELSE NULL END, CASE WHEN v_sub_found THEN v_sub.customer_id ELSE NULL END);

    IF NOT v_cust_found AND v_resolved_cust_id IS NOT NULL THEN
        SELECT bc.* INTO v_cust
        FROM public.billing_customers bc
        WHERE bc.paddle_customer_id = v_resolved_cust_id
        FOR UPDATE;
        v_cust_found := FOUND;
    END IF;

    IF v_adj_id IS NOT NULL THEN
        SELECT a.* INTO v_adj
        FROM public.adjustments a
        WHERE a.id = v_adj_id
        FOR UPDATE;
        v_adj_found := FOUND;
    END IF;

    SELECT e.* INTO v_ent_life
    FROM public.entitlements e
    WHERE e.source_type = 'lifetime'
      AND e.source_id = v_txn_id
    FOR UPDATE;
    v_ent_life_found := FOUND;

    IF v_resolved_sub_id IS NOT NULL THEN
        SELECT e.* INTO v_ent_sub
        FROM public.entitlements e
        WHERE e.source_type = 'subscription'
          AND e.source_id = v_resolved_sub_id
        FOR UPDATE;
        v_ent_sub_found := FOUND;
    END IF;

    -- Validate candidate user existence without failing on deleted auth.users
    IF p_user_id IS NOT NULL THEN
        SELECT EXISTS(SELECT 1 FROM auth.users u WHERE u.id = p_user_id) INTO v_user_exists;
        IF v_user_exists THEN
            v_candidate_user_id := p_user_id;
        ELSE
            v_deleted_candidate_id := p_user_id;
        END IF;
    END IF;

    -- Ownership conflict detection
    IF v_purchase_found AND v_purchase.user_id IS NOT NULL AND p_user_id IS NOT NULL AND p_user_id <> v_purchase.user_id THEN
        INSERT INTO public.orphaned_billing_records (
            entity_type, paddle_subscription_id, paddle_customer_id, paddle_transaction_id,
            original_user_id, detected_at, orphan_reason, resolution_status, metadata
        )
        VALUES (
            'purchase', v_resolved_sub_id, v_resolved_cust_id, v_txn_id,
            v_purchase.user_id, v_now, 'ownership_conflict', 'open',
            pg_catalog.jsonb_build_object('conflicting_user_id', p_user_id, 'source', 'purchases')
        )
        ON CONFLICT DO NOTHING;

        RETURN QUERY SELECT
            FALSE, 'ownership_conflict'::VARCHAR(48), v_txn_id, v_adj_id,
            v_purchase.user_id, v_purchase.status,
            CASE WHEN v_adj_found THEN v_adj.status ELSE NULL END,
            CASE WHEN v_ent_life_found THEN v_ent_life.status ELSE NULL END;
        RETURN;
    END IF;

    IF v_cust_found AND v_cust.user_id IS NOT NULL AND p_user_id IS NOT NULL AND p_user_id <> v_cust.user_id THEN
        INSERT INTO public.orphaned_billing_records (
            entity_type, paddle_subscription_id, paddle_customer_id, paddle_transaction_id,
            original_user_id, detected_at, orphan_reason, resolution_status, metadata
        )
        VALUES (
            'purchase', v_resolved_sub_id, v_resolved_cust_id, v_txn_id,
            v_cust.user_id, v_now, 'ownership_conflict', 'open',
            pg_catalog.jsonb_build_object('conflicting_user_id', p_user_id, 'source', 'billing_customers')
        )
        ON CONFLICT DO NOTHING;

        RETURN QUERY SELECT
            FALSE, 'ownership_conflict'::VARCHAR(48), v_txn_id, v_adj_id,
            v_cust.user_id,
            CASE WHEN v_purchase_found THEN v_purchase.status ELSE NULL END,
            CASE WHEN v_adj_found THEN v_adj.status ELSE NULL END,
            CASE WHEN v_ent_life_found THEN v_ent_life.status ELSE NULL END;
        RETURN;
    END IF;

    IF v_cust_found AND v_cust.deleted_user_id IS NOT NULL AND v_cust.user_id IS NULL
       AND p_user_id IS NOT NULL AND p_user_id <> v_cust.deleted_user_id THEN
        INSERT INTO public.orphaned_billing_records (
            entity_type, paddle_subscription_id, paddle_customer_id, paddle_transaction_id,
            original_user_id, detected_at, orphan_reason, resolution_status, metadata
        )
        VALUES (
            'purchase', v_resolved_sub_id, v_resolved_cust_id, v_txn_id,
            v_cust.deleted_user_id, v_now, 'ownership_conflict', 'open',
            pg_catalog.jsonb_build_object('conflicting_user_id', p_user_id, 'source', 'billing_customers_deleted_owner')
        )
        ON CONFLICT DO NOTHING;

        RETURN QUERY SELECT
            FALSE, 'ownership_conflict'::VARCHAR(48), v_txn_id, v_adj_id,
            NULL::UUID,
            CASE WHEN v_purchase_found THEN v_purchase.status ELSE NULL END,
            CASE WHEN v_adj_found THEN v_adj.status ELSE NULL END,
            CASE WHEN v_ent_life_found THEN v_ent_life.status ELSE NULL END;
        RETURN;
    END IF;

    v_effective_user_id := COALESCE(
        CASE WHEN v_purchase_found THEN v_purchase.user_id ELSE NULL END,
        CASE WHEN v_sub_found THEN v_sub.user_id ELSE NULL END,
        CASE WHEN v_cust_found THEN v_cust.user_id ELSE NULL END,
        CASE WHEN v_ent_life_found THEN v_ent_life.user_id ELSE NULL END,
        CASE WHEN v_ent_sub_found THEN v_ent_sub.user_id ELSE NULL END,
        v_candidate_user_id
    );

    IF v_effective_user_id IS NOT NULL THEN
        SELECT EXISTS(SELECT 1 FROM auth.users u WHERE u.id = v_effective_user_id) INTO v_user_exists;
        IF NOT v_user_exists THEN
            v_deleted_candidate_id := COALESCE(v_deleted_candidate_id, v_effective_user_id);
            v_effective_user_id := NULL;
        END IF;
    END IF;

    IF v_ent_life_found AND v_effective_user_id IS NOT NULL AND v_ent_life.user_id <> v_effective_user_id THEN
        INSERT INTO public.orphaned_billing_records (
            entity_type, paddle_subscription_id, paddle_customer_id, paddle_transaction_id,
            original_user_id, detected_at, orphan_reason, resolution_status, metadata
        )
        VALUES (
            'purchase', v_resolved_sub_id, v_resolved_cust_id, v_txn_id,
            v_ent_life.user_id, v_now, 'ownership_conflict', 'open',
            pg_catalog.jsonb_build_object('conflicting_user_id', v_effective_user_id, 'source', 'entitlements_lifetime')
        )
        ON CONFLICT DO NOTHING;

        RETURN QUERY SELECT
            FALSE, 'ownership_conflict'::VARCHAR(48), v_txn_id, v_adj_id,
            v_ent_life.user_id,
            CASE WHEN v_purchase_found THEN v_purchase.status ELSE NULL END,
            CASE WHEN v_adj_found THEN v_adj.status ELSE NULL END,
            v_ent_life.status;
        RETURN;
    END IF;

    -- Safely register/enrich billing_customers when customer_id is known
    IF v_resolved_cust_id IS NOT NULL THEN
        IF v_cust_found THEN
            IF v_cust.user_id IS NULL AND v_cust.deleted_user_id IS NULL AND v_effective_user_id IS NOT NULL THEN
                SELECT bc.paddle_customer_id INTO v_other_cust_id
                FROM public.billing_customers bc
                WHERE bc.user_id = v_effective_user_id
                  AND bc.paddle_customer_id <> v_resolved_cust_id
                FOR UPDATE;

                IF NOT FOUND THEN
                    UPDATE public.billing_customers bc
                    SET user_id = v_effective_user_id,
                        email = COALESCE(v_email, bc.email)
                    WHERE bc.paddle_customer_id = v_resolved_cust_id;
                END IF;
            ELSIF v_email IS NOT NULL AND v_email IS DISTINCT FROM v_cust.email THEN
                UPDATE public.billing_customers bc
                SET email = v_email
                WHERE bc.paddle_customer_id = v_resolved_cust_id;
            END IF;
        ELSE
            IF v_effective_user_id IS NOT NULL THEN
                SELECT bc.paddle_customer_id INTO v_other_cust_id
                FROM public.billing_customers bc
                WHERE bc.user_id = v_effective_user_id
                FOR UPDATE;

                IF FOUND THEN
                    INSERT INTO public.billing_customers (
                        paddle_customer_id, user_id, email, orphaned_at, orphan_reason
                    )
                    VALUES (
                        v_resolved_cust_id, NULL, v_email, v_now, 'duplicate_customer_for_user'
                    )
                    ON CONFLICT (paddle_customer_id) DO NOTHING;
                ELSE
                    INSERT INTO public.billing_customers (
                        paddle_customer_id, user_id, email
                    )
                    VALUES (
                        v_resolved_cust_id, v_effective_user_id, v_email
                    )
                    ON CONFLICT (paddle_customer_id) DO NOTHING;
                END IF;
            ELSE
                INSERT INTO public.billing_customers (
                    paddle_customer_id, user_id, email, deleted_user_id, orphaned_at, orphan_reason
                )
                VALUES (
                    v_resolved_cust_id,
                    NULL,
                    v_email,
                    v_deleted_candidate_id,
                    CASE WHEN v_deleted_candidate_id IS NOT NULL THEN v_now ELSE NULL END,
                    CASE WHEN v_deleted_candidate_id IS NOT NULL THEN 'auth_user_deleted' ELSE NULL END
                )
                ON CONFLICT (paddle_customer_id) DO NOTHING;
            END IF;
        END IF;
    END IF;

    -- Adjustment stale/regression check BEFORE mutating adjustment or purchase
    IF v_adj_found THEN
        IF p_event_occurred_at IS NOT NULL AND v_adj.occurred_at IS NOT NULL AND p_event_occurred_at < v_adj.occurred_at THEN
            RETURN QUERY SELECT
                FALSE, 'stale_adjustment_ignored'::VARCHAR(48), v_txn_id, v_adj_id,
                v_effective_user_id,
                CASE WHEN v_purchase_found THEN v_purchase.status ELSE NULL END,
                v_adj.status,
                CASE WHEN v_ent_life_found THEN v_ent_life.status WHEN v_ent_sub_found THEN v_ent_sub.status ELSE NULL END;
            RETURN;
        END IF;

        IF v_adj.status IN ('approved', 'rejected', 'reversed') AND v_adj_status = 'pending_approval' THEN
            RETURN QUERY SELECT
                FALSE, 'stale_adjustment_regression_ignored'::VARCHAR(48), v_txn_id, v_adj_id,
                v_effective_user_id,
                CASE WHEN v_purchase_found THEN v_purchase.status ELSE NULL END,
                v_adj.status,
                CASE WHEN v_ent_life_found THEN v_ent_life.status WHEN v_ent_sub_found THEN v_ent_sub.status ELSE NULL END;
            RETURN;
        END IF;

        IF v_adj.status = v_adj_status
           AND v_adj.action = v_adj_action
           AND v_adj.adjustment_type IS NOT DISTINCT FROM v_adj_type THEN
            v_adj_idempotent := TRUE;
        END IF;
    END IF;

    -- Purchase ordering check
    IF v_purchase_found AND p_event_occurred_at IS NOT NULL AND v_purchase.last_event_occurred_at IS NOT NULL
       AND p_event_occurred_at < v_purchase.last_event_occurred_at THEN
        v_purchase_stale := TRUE;
    END IF;

    -- Persist or update purchase record (never discards historical fields)
    IF v_purchase_found THEN
        IF NOT v_purchase_stale THEN
            v_final_purchase_status := COALESCE(v_req_purchase_status, v_purchase.status);
            -- Never let a delayed purchase-only upsert overwrite refunded/disputed back to completed
            IF v_adj_id IS NULL AND v_purchase.status IN ('refunded', 'disputed') AND v_final_purchase_status = 'completed' THEN
                v_final_purchase_status := v_purchase.status;
            END IF;

            v_next_event_ts := CASE
                WHEN p_event_occurred_at IS NULL THEN v_purchase.last_event_occurred_at
                WHEN v_purchase.last_event_occurred_at IS NULL THEN p_event_occurred_at
                ELSE GREATEST(v_purchase.last_event_occurred_at, p_event_occurred_at)
            END;
            v_next_paddle_upd := CASE
                WHEN p_paddle_updated_at IS NULL THEN v_purchase.last_paddle_updated_at
                WHEN v_purchase.last_paddle_updated_at IS NULL THEN p_paddle_updated_at
                ELSE GREATEST(v_purchase.last_paddle_updated_at, p_paddle_updated_at)
            END;

            UPDATE public.purchases p
            SET user_id = COALESCE(p.user_id, v_effective_user_id),
                customer_email = COALESCE(v_email, p.customer_email),
                status = v_final_purchase_status,
                invoice_number = COALESCE(NULLIF(TRIM(p_invoice_number), ''), p.invoice_number),
                receipt_url = COALESCE(NULLIF(TRIM(p_receipt_url), ''), p.receipt_url),
                last_event_occurred_at = v_next_event_ts,
                last_paddle_updated_at = v_next_paddle_upd
            WHERE p.id = v_txn_id;
        ELSE
            v_final_purchase_status := v_purchase.status;
        END IF;
    ELSIF p_price_id IS NOT NULL AND p_product_id IS NOT NULL AND v_resolved_cust_id IS NOT NULL THEN
        IF v_resolved_sub_id IS NOT NULL AND NOT v_sub_found THEN
            RAISE EXCEPTION 'Parent subscription % must exist before inserting purchase %', v_resolved_sub_id, v_txn_id;
        END IF;

        v_final_purchase_status := COALESCE(v_req_purchase_status, 'completed');

        INSERT INTO public.purchases (
            id,
            user_id,
            customer_id,
            customer_email,
            subscription_id,
            amount_cents,
            currency,
            status,
            product_id,
            price_id,
            is_lifetime,
            invoice_number,
            receipt_url,
            last_event_occurred_at,
            last_paddle_updated_at
        )
        VALUES (
            v_txn_id,
            v_effective_user_id,
            v_resolved_cust_id,
            v_email,
            v_resolved_sub_id,
            COALESCE(p_amount_cents, 0),
            UPPER(COALESCE(NULLIF(TRIM(p_currency), ''), 'USD')),
            v_final_purchase_status,
            p_product_id,
            p_price_id,
            COALESCE(p_is_lifetime, FALSE),
            NULLIF(TRIM(p_invoice_number), ''),
            NULLIF(TRIM(p_receipt_url), ''),
            p_event_occurred_at,
            p_paddle_updated_at
        );

        v_purchase_found := TRUE;

        -- Retroactively link any out-of-order adjustment rows for this Paddle transaction
        UPDATE public.adjustments a
        SET purchase_id = v_txn_id,
            user_id = COALESCE(a.user_id, v_effective_user_id)
        WHERE a.transaction_id = v_txn_id
          AND a.purchase_id IS NULL;
    END IF;

    -- Persist adjustment ledger independently of local purchase presence
    IF v_adj_id IS NOT NULL THEN
        v_final_adj_status := v_adj_status;

        INSERT INTO public.adjustments (
            id,
            transaction_id,
            purchase_id,
            subscription_id,
            customer_id,
            user_id,
            action,
            status,
            adjustment_type,
            reason,
            amount_cents,
            currency,
            occurred_at,
            paddle_created_at,
            paddle_updated_at,
            raw_items,
            totals
        )
        VALUES (
            v_adj_id,
            v_txn_id,
            CASE WHEN v_purchase_found THEN v_txn_id ELSE NULL END,
            v_resolved_sub_id,
            v_resolved_cust_id,
            v_effective_user_id,
            v_adj_action,
            v_adj_status,
            v_adj_type,
            p_adjustment_reason,
            p_adjustment_amount_cents,
            CASE WHEN p_adjustment_currency IS NOT NULL THEN UPPER(SUBSTRING(TRIM(p_adjustment_currency) FROM 1 FOR 3)) ELSE NULL END,
            COALESCE(p_event_occurred_at, p_adjustment_updated_at, p_adjustment_created_at, v_now),
            p_adjustment_created_at,
            p_adjustment_updated_at,
            COALESCE(p_adjustment_items, '[]'::jsonb),
            p_adjustment_totals
        )
        ON CONFLICT (id) DO UPDATE SET
            purchase_id = COALESCE(public.adjustments.purchase_id, EXCLUDED.purchase_id),
            subscription_id = COALESCE(EXCLUDED.subscription_id, public.adjustments.subscription_id),
            customer_id = COALESCE(EXCLUDED.customer_id, public.adjustments.customer_id),
            user_id = COALESCE(public.adjustments.user_id, EXCLUDED.user_id),
            action = EXCLUDED.action,
            status = EXCLUDED.status,
            adjustment_type = EXCLUDED.adjustment_type,
            reason = COALESCE(EXCLUDED.reason, public.adjustments.reason),
            amount_cents = COALESCE(EXCLUDED.amount_cents, public.adjustments.amount_cents),
            currency = COALESCE(EXCLUDED.currency, public.adjustments.currency),
            occurred_at = GREATEST(public.adjustments.occurred_at, EXCLUDED.occurred_at),
            paddle_updated_at = COALESCE(EXCLUDED.paddle_updated_at, public.adjustments.paddle_updated_at),
            raw_items = CASE
                WHEN pg_catalog.jsonb_typeof(EXCLUDED.raw_items) = 'array'
                     AND pg_catalog.jsonb_array_length(EXCLUDED.raw_items) > 0
                THEN EXCLUDED.raw_items
                ELSE public.adjustments.raw_items
            END,
            totals = COALESCE(EXCLUDED.totals, public.adjustments.totals);
    END IF;

    -- Entitlement side effects (only when not stale at purchase level)
    IF v_effective_user_id IS NOT NULL AND NOT v_purchase_stale THEN
        IF v_ent_effect = 'grant_lifetime' THEN
            IF COALESCE(v_final_purchase_status, 'completed') = 'completed' THEN
                IF v_ent_life_found AND v_ent_life.status = 'revoked' THEN
                    v_final_ent_status := 'revoked';
                ELSE
                    INSERT INTO public.entitlements (
                        user_id, tier, source_type, source_id, status, is_lifetime,
                        valid_from, valid_until, last_verified_at
                    )
                    VALUES (
                        v_effective_user_id, 'pro', 'lifetime', v_txn_id, 'active', TRUE,
                        v_now, NULL, v_now
                    )
                    ON CONFLICT (source_type, source_id)
                        WHERE source_type IN ('subscription', 'lifetime') AND source_id IS NOT NULL
                    DO UPDATE SET
                        status = 'active',
                        is_lifetime = TRUE,
                        valid_until = NULL,
                        last_verified_at = v_now
                    WHERE public.entitlements.user_id = v_effective_user_id;
                    v_final_ent_status := 'active';
                END IF;
            END IF;
        ELSIF v_ent_effect = 'revoke' THEN
            IF v_ent_life_found AND v_ent_life.status = 'active' THEN
                UPDATE public.entitlements e
                SET status = 'revoked',
                    last_verified_at = v_now
                WHERE e.id = v_ent_life.id;
                v_final_ent_status := 'revoked';
            ELSIF v_ent_life_found THEN
                v_final_ent_status := v_ent_life.status;
            END IF;

            IF p_revoke_subscription_entitlement AND v_ent_sub_found AND v_ent_sub.status = 'active' THEN
                UPDATE public.entitlements e
                SET status = 'revoked',
                    last_verified_at = v_now
                WHERE e.id = v_ent_sub.id;
                v_final_ent_status := 'revoked';
            ELSIF p_revoke_subscription_entitlement AND v_ent_sub_found THEN
                v_final_ent_status := COALESCE(v_final_ent_status, v_ent_sub.status);
            END IF;
        ELSIF v_ent_effect = 'restore_from_reversal' THEN
            IF v_ent_life_found AND v_ent_life.status = 'revoked'
               AND COALESCE(v_final_purchase_status, 'completed') = 'completed' THEN
                UPDATE public.entitlements e
                SET status = 'active',
                    last_verified_at = v_now
                WHERE e.id = v_ent_life.id;
                v_final_ent_status := 'active';
            END IF;

            IF v_resolved_sub_id IS NOT NULL AND v_sub_found AND v_sub.status = 'active'
               AND v_sub.current_period_end IS NOT NULL AND v_sub.current_period_end > v_now THEN
                SELECT EXISTS (
                    SELECT 1 FROM public.purchases p
                    WHERE p.subscription_id = v_resolved_sub_id
                      AND p.id <> v_txn_id
                      AND p.status IN ('refunded', 'disputed')
                ) INTO v_has_other_disputed_purchase;

                IF NOT v_has_other_disputed_purchase AND v_ent_sub_found AND v_ent_sub.status = 'revoked' THEN
                    UPDATE public.entitlements e
                    SET status = 'active',
                        valid_until = v_sub.current_period_end,
                        last_verified_at = v_now
                    WHERE e.id = v_ent_sub.id;
                    v_final_ent_status := 'active';
                END IF;
            END IF;
        ELSE
            v_final_ent_status := CASE
                WHEN v_ent_life_found THEN v_ent_life.status
                WHEN v_ent_sub_found THEN v_ent_sub.status
                ELSE NULL
            END;
        END IF;
    END IF;

    -- Log deleted-user orphan if a transaction arrived for a deleted Supabase account
    IF v_effective_user_id IS NULL AND v_deleted_candidate_id IS NOT NULL THEN
        INSERT INTO public.orphaned_billing_records (
            entity_type, paddle_subscription_id, paddle_customer_id, paddle_transaction_id,
            original_user_id, detected_at, orphan_reason, resolution_status, metadata
        )
        VALUES (
            'purchase', v_resolved_sub_id, v_resolved_cust_id, v_txn_id,
            v_deleted_candidate_id, v_now, 'auth_user_deleted', 'open',
            pg_catalog.jsonb_build_object(
                'adjustment_id', v_adj_id,
                'purchase_status', v_final_purchase_status,
                'adjustment_action', v_adj_action
            )
        )
        ON CONFLICT DO NOTHING;
    END IF;

    RETURN QUERY SELECT
        TRUE,
        CASE
            WHEN v_purchase_stale THEN 'adjustment_applied_purchase_stale'
            WHEN v_adj_idempotent THEN 'idempotent_adjustment'
            ELSE 'applied'
        END::VARCHAR(48),
        v_txn_id,
        v_adj_id,
        v_effective_user_id,
        v_final_purchase_status,
        v_final_adj_status,
        v_final_ent_status;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_purchase_and_adjustment(
    character varying, character varying, uuid, character varying, character varying,
    integer, character varying, character varying, character varying, character varying,
    boolean, character varying, text, timestamp with time zone, timestamp with time zone,
    character varying, character varying, character varying, character varying, text,
    integer, character varying, jsonb, jsonb, timestamp with time zone, timestamp with time zone,
    character varying, boolean
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_purchase_and_adjustment(
    character varying, character varying, uuid, character varying, character varying,
    integer, character varying, character varying, character varying, character varying,
    boolean, character varying, text, timestamp with time zone, timestamp with time zone,
    character varying, character varying, character varying, character varying, text,
    integer, character varying, jsonb, jsonb, timestamp with time zone, timestamp with time zone,
    character varying, boolean
) TO service_role;

-- ------------------------------------------------------------------------------
-- Refresh PostgREST Schema & Privilege Cache
-- ------------------------------------------------------------------------------
NOTIFY pgrst, 'reload schema';
