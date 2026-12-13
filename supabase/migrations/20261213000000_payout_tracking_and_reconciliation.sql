-- ==============================================================================
-- ValVoice Stage 3: Payout Tracking & Reconciliation Ledger
-- Target: Supabase PostgreSQL (Postgres 17+)
-- Scope (Strictly Additive on Top of Stage 2 `20261212000000`):
--   1. Extend `public.reconciliation_runs` with payout/report/mismatch counters
--      and `run_type` while preserving all existing Phase 1 columns and ACLs.
--   2. Create `public.payouts` (strictly `service_role`-only RLS and ACLs) to
--      track Paddle payout lifecycle (`unpaid`, `paid`), remittance references,
--      report tracking, and payout-level reconciliation status/discrepancies.
--   3. Create `public.payout_reconciliation_reports` (strictly `service_role`-only)
--      to track asynchronous Paddle `payout_reconciliation` report jobs across
--      `pending`, `ready`, `failed`, and `expired` states without duplicate requests.
--   4. Create `public.payout_movements` (strictly `service_role`-only) to store
--      granular balance movements from Paddle `payout_reconciliation` reports,
--      supporting multiple movements per payout/transaction, transaction and
--      adjustment attribution, and explicit non-attribution (`purchase_id IS NULL`)
--      for account-level movements (`swift_fee`, `rebate`, etc.).
--   5. Create `public.apply_payout_event(...)` and
--      `public.reconcile_payout_movements(...)` (`SECURITY DEFINER`,
--      `SET search_path = ''`, `service_role`-only `EXECUTE`).
--
-- Security Invariants Preserved:
--   - All new tables enable RLS with zero browser (`anon`/`authenticated`) access.
--   - All new functions pin `search_path = ''`, use schema-qualified refs, and
--     grant `EXECUTE` strictly to `service_role`.
--   - Historical migrations (`20261115000000`, `20261128071059`,
--     `20261128174112`, `20261129000000`, `20261212000000`) remain untouched.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Extend `public.reconciliation_runs` for Stage 3 Payout & Report Tracking
-- ------------------------------------------------------------------------------
ALTER TABLE public.reconciliation_runs
    ADD COLUMN IF NOT EXISTS run_type VARCHAR(32) NOT NULL DEFAULT 'general',
    ADD COLUMN IF NOT EXISTS scope_key VARCHAR(96) NOT NULL DEFAULT 'global',
    ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS payouts_synced INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS movements_synced INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS reports_requested INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS mismatches_detected INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS uq_reconciliation_runs_active_scope
    ON public.reconciliation_runs(scope_key)
    WHERE status = 'running';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'chk_reconciliation_runs_run_type'
          AND conrelid = 'public.reconciliation_runs'::regclass
    ) THEN
        ALTER TABLE public.reconciliation_runs
            ADD CONSTRAINT chk_reconciliation_runs_run_type
            CHECK (run_type IN ('general', 'payout_events', 'payout_reconciliation'));
    END IF;
END $$;

-- Atomic distributed lease/lock acquisition for serverless reconciliation runs
CREATE OR REPLACE FUNCTION public.claim_reconciliation_run(
    p_run_type VARCHAR(32) DEFAULT 'payout_reconciliation',
    p_scope_key VARCHAR(96) DEFAULT 'global',
    p_dry_run BOOLEAN DEFAULT FALSE,
    p_cursor_watermark TIMESTAMPTZ DEFAULT NULL,
    p_lease_seconds INTEGER DEFAULT 90
)
RETURNS TABLE (
    claimed BOOLEAN,
    run_id UUID,
    conflict_run_id UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_run_type VARCHAR(32) := LOWER(COALESCE(NULLIF(TRIM(p_run_type), ''), 'payout_reconciliation'));
    v_scope VARCHAR(96) := COALESCE(NULLIF(TRIM(p_scope_key), ''), 'global');
    v_lease_secs INTEGER := GREATEST(10, LEAST(COALESCE(p_lease_seconds, 90), 600));
    v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
    v_conflict UUID := NULL;
    v_new_id UUID := NULL;
BEGIN
    IF v_run_type NOT IN ('general', 'payout_events', 'payout_reconciliation') THEN
        RAISE EXCEPTION 'Unsupported run_type: %', v_run_type;
    END IF;

    -- Expire any timed-out running leases (e.g. serverless timeout) before checking active runs
    UPDATE public.reconciliation_runs r
    SET status = 'failed',
        finished_at = COALESCE(r.finished_at, v_now),
        error_message = COALESCE(r.error_message, 'reconciliation_lease_expired')
    WHERE r.status = 'running'
      AND r.lease_expires_at IS NOT NULL
      AND r.lease_expires_at < v_now;

    IF v_scope = 'global' THEN
        SELECT r.id INTO v_conflict
        FROM public.reconciliation_runs r
        WHERE r.status = 'running'
        ORDER BY r.started_at ASC
        LIMIT 1;
    ELSE
        SELECT r.id INTO v_conflict
        FROM public.reconciliation_runs r
        WHERE r.status = 'running'
          AND r.scope_key IN ('global', v_scope)
        ORDER BY r.started_at ASC
        LIMIT 1;
    END IF;

    IF v_conflict IS NOT NULL THEN
        RETURN QUERY SELECT FALSE, NULL::UUID, v_conflict;
        RETURN;
    END IF;

    BEGIN
        INSERT INTO public.reconciliation_runs (
            run_type,
            scope_key,
            started_at,
            lease_expires_at,
            status,
            dry_run,
            cursor_watermark
        )
        VALUES (
            v_run_type,
            v_scope,
            v_now,
            v_now + pg_catalog.make_interval(secs => v_lease_secs),
            'running',
            COALESCE(p_dry_run, FALSE),
            COALESCE(p_cursor_watermark, v_now)
        )
        RETURNING id INTO v_new_id;

        RETURN QUERY SELECT TRUE, v_new_id, NULL::UUID;
    EXCEPTION WHEN unique_violation THEN
        SELECT r.id INTO v_conflict
        FROM public.reconciliation_runs r
        WHERE r.status = 'running'
          AND r.scope_key IN ('global', v_scope)
        ORDER BY r.started_at ASC
        LIMIT 1;

        RETURN QUERY SELECT FALSE, NULL::UUID, v_conflict;
    END;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_reconciliation_run(
    character varying, character varying, boolean, timestamp with time zone, integer
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.claim_reconciliation_run(
    character varying, character varying, boolean, timestamp with time zone, integer
) TO service_role;

-- ------------------------------------------------------------------------------
-- 2. Service-Role-Only Payouts Table (`public.payouts`)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payouts (
    id VARCHAR(64) PRIMARY KEY, -- Paddle payout ID (payout_...)
    remittance_reference VARCHAR(64),
    status VARCHAR(32) NOT NULL, -- 'unpaid', 'paid'
    amount_cents BIGINT NOT NULL,
    currency VARCHAR(3) NOT NULL,
    payout_created_at TIMESTAMPTZ,
    payout_paid_at TIMESTAMPTZ,
    last_event_occurred_at TIMESTAMPTZ,
    report_id VARCHAR(64),
    report_status VARCHAR(32),
    report_requested_at TIMESTAMPTZ,
    report_expires_at TIMESTAMPTZ,
    report_attempt_count INTEGER NOT NULL DEFAULT 0,
    next_retry_at TIMESTAMPTZ,
    reconciled_at TIMESTAMPTZ,
    reconciliation_status VARCHAR(40) NOT NULL DEFAULT 'pending',
    reconciled_movement_count INTEGER NOT NULL DEFAULT 0,
    reconciled_total_cents BIGINT,
    discrepancy_cents BIGINT,
    reconciliation_notes TEXT,
    last_reconciliation_run_id UUID REFERENCES public.reconciliation_runs(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_payouts_status CHECK (
        status IN ('unpaid', 'paid')
    ),
    CONSTRAINT chk_payouts_amount_non_negative CHECK (
        amount_cents >= 0
    ),
    CONSTRAINT chk_payouts_report_status CHECK (
        report_status IS NULL OR report_status IN ('pending', 'ready', 'failed', 'expired')
    ),
    CONSTRAINT chk_payouts_reconciliation_status CHECK (
        reconciliation_status IN (
            'pending',
            'report_pending',
            'matched',
            'mismatch',
            'cross_currency_unverified',
            'failed'
        )
    )
);

CREATE INDEX IF NOT EXISTS idx_payouts_remittance_reference
    ON public.payouts(remittance_reference)
    WHERE remittance_reference IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payouts_reconciliation_status
    ON public.payouts(reconciliation_status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_payouts_report_id
    ON public.payouts(report_id)
    WHERE report_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_payouts_updated_at ON public.payouts;
CREATE TRIGGER trg_payouts_updated_at
    BEFORE UPDATE ON public.payouts
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.payouts ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "No public access to payouts" ON public.payouts;
CREATE POLICY "No public access to payouts"
    ON public.payouts
    FOR ALL
    TO authenticated, anon
    USING (FALSE)
    WITH CHECK (FALSE);

REVOKE ALL ON TABLE public.payouts FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.payouts TO service_role;

-- ------------------------------------------------------------------------------
-- 3. Service-Role-Only Asynchronous Report Tracking (`public.payout_reconciliation_reports`)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payout_reconciliation_reports (
    id VARCHAR(64) PRIMARY KEY, -- Paddle report ID (rep_...)
    payout_id VARCHAR(64) REFERENCES public.payouts(id) ON DELETE SET NULL,
    remittance_reference VARCHAR(64),
    report_type VARCHAR(48) NOT NULL DEFAULT 'payout_reconciliation',
    status VARCHAR(32) NOT NULL, -- 'pending', 'ready', 'failed', 'expired'
    filters JSONB NOT NULL DEFAULT '[]'::jsonb,
    row_count INTEGER,
    expires_at TIMESTAMPTZ,
    last_polled_at TIMESTAMPTZ,
    ingested_at TIMESTAMPTZ,
    error_message TEXT,
    reconciliation_run_id UUID REFERENCES public.reconciliation_runs(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_payout_reconciliation_reports_status CHECK (
        status IN ('pending', 'ready', 'failed', 'expired')
    )
);

CREATE INDEX IF NOT EXISTS idx_payout_reports_payout_id
    ON public.payout_reconciliation_reports(payout_id, created_at DESC)
    WHERE payout_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payout_reports_status_created
    ON public.payout_reconciliation_reports(status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payout_reports_remittance_reference
    ON public.payout_reconciliation_reports(remittance_reference)
    WHERE remittance_reference IS NOT NULL;

DROP TRIGGER IF EXISTS trg_payout_reconciliation_reports_updated_at ON public.payout_reconciliation_reports;
CREATE TRIGGER trg_payout_reconciliation_reports_updated_at
    BEFORE UPDATE ON public.payout_reconciliation_reports
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.payout_reconciliation_reports ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "No public access to payout reconciliation reports" ON public.payout_reconciliation_reports;
CREATE POLICY "No public access to payout reconciliation reports"
    ON public.payout_reconciliation_reports
    FOR ALL
    TO authenticated, anon
    USING (FALSE)
    WITH CHECK (FALSE);

REVOKE ALL ON TABLE public.payout_reconciliation_reports FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.payout_reconciliation_reports TO service_role;

-- ------------------------------------------------------------------------------
-- 4. Service-Role-Only Payout Movements Ledger (`public.payout_movements`)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.payout_movements (
    id VARCHAR(128) PRIMARY KEY, -- Paddle balance_movement_id or deterministic pmv_... hash
    payout_id VARCHAR(64) REFERENCES public.payouts(id) ON DELETE CASCADE,
    remittance_reference VARCHAR(64),
    report_id VARCHAR(64),
    transaction_id VARCHAR(64), -- Raw Paddle txn_... when transaction-linked (preserved even if purchase missing)
    purchase_id VARCHAR(64) REFERENCES public.purchases(id) ON DELETE SET NULL,
    paddle_adjustment_id VARCHAR(64), -- Raw Paddle adj_... when adjustment-linked
    adjustment_id VARCHAR(64) REFERENCES public.adjustments(id) ON DELETE SET NULL,
    movement_type VARCHAR(48) NOT NULL,
    is_account_level BOOLEAN NOT NULL DEFAULT FALSE,
    movement_occurred_at TIMESTAMPTZ,
    reason TEXT,
    transaction_currency VARCHAR(3),
    balance_currency VARCHAR(3) NOT NULL,
    payout_currency VARCHAR(3),
    exchange_rate NUMERIC(24, 14),
    base_exchange_rate NUMERIC(24, 14),
    exchange_margin_rate NUMERIC(24, 14),
    gross_transaction_cents BIGINT,
    gross_balance_cents BIGINT,
    subtotal_transaction_cents BIGINT,
    subtotal_balance_cents BIGINT,
    discount_transaction_cents BIGINT,
    discount_balance_cents BIGINT,
    tax_transaction_cents BIGINT,
    tax_balance_cents BIGINT,
    paddle_fee_balance_cents BIGINT,
    retained_fee_balance_cents BIGINT,
    fx_fee_balance_cents BIGINT,
    fx_fee_precision_adj_balance_cents BIGINT,
    chargeback_fee_balance_cents BIGINT,
    payout_rebates_and_fees_balance_cents BIGINT,
    movement_transaction_cents BIGINT,
    movement_balance_cents BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_payout_movements_account_level_no_purchase CHECK (
        NOT is_account_level OR purchase_id IS NULL
    )
);

CREATE INDEX IF NOT EXISTS idx_payout_movements_payout_id
    ON public.payout_movements(payout_id)
    WHERE payout_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payout_movements_remittance_reference
    ON public.payout_movements(remittance_reference)
    WHERE remittance_reference IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payout_movements_transaction_id
    ON public.payout_movements(transaction_id)
    WHERE transaction_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payout_movements_purchase_id
    ON public.payout_movements(purchase_id)
    WHERE purchase_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payout_movements_paddle_adjustment_id
    ON public.payout_movements(paddle_adjustment_id)
    WHERE paddle_adjustment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payout_movements_report_id
    ON public.payout_movements(report_id)
    WHERE report_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_payout_movements_updated_at ON public.payout_movements;
CREATE TRIGGER trg_payout_movements_updated_at
    BEFORE UPDATE ON public.payout_movements
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.payout_movements ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "No public access to payout movements" ON public.payout_movements;
CREATE POLICY "No public access to payout movements"
    ON public.payout_movements
    FOR ALL
    TO authenticated, anon
    USING (FALSE)
    WITH CHECK (FALSE);

REVOKE ALL ON TABLE public.payout_movements FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.payout_movements TO service_role;

-- ------------------------------------------------------------------------------
-- 5. Atomic Payout Event Persistence RPC (`public.apply_payout_event`)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_payout_event(
    p_payout_id VARCHAR(64),
    p_remittance_reference VARCHAR(64) DEFAULT NULL,
    p_status VARCHAR(32) DEFAULT NULL,
    p_amount_cents BIGINT DEFAULT NULL,
    p_currency VARCHAR(3) DEFAULT NULL,
    p_event_occurred_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS TABLE (
    applied BOOLEAN,
    outcome VARCHAR(48),
    payout_id VARCHAR(64),
    status VARCHAR(32),
    remittance_reference VARCHAR(64)
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_payout_id VARCHAR(64) := NULLIF(TRIM(p_payout_id), '');
    v_remit VARCHAR(64) := NULLIF(TRIM(p_remittance_reference), '');
    v_status VARCHAR(32) := NULLIF(LOWER(TRIM(p_status)), '');
    v_currency VARCHAR(3) := NULLIF(UPPER(SUBSTRING(TRIM(p_currency) FROM 1 FOR 3)), '');
    v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
    v_existing public.payouts%ROWTYPE;
    v_found BOOLEAN := FALSE;
    v_next_status VARCHAR(32);
    v_next_remit VARCHAR(64);
    v_next_amount BIGINT;
    v_next_currency VARCHAR(3);
    v_next_event_ts TIMESTAMPTZ;
BEGIN
    IF v_payout_id IS NULL THEN
        RAISE EXCEPTION 'p_payout_id is required';
    END IF;

    IF v_status IS NOT NULL AND v_status NOT IN ('unpaid', 'paid') THEN
        RAISE EXCEPTION 'Unsupported payout status: %', v_status;
    END IF;

    IF p_amount_cents IS NOT NULL AND p_amount_cents < 0 THEN
        RAISE EXCEPTION 'p_amount_cents cannot be negative';
    END IF;

    SELECT p.* INTO v_existing
    FROM public.payouts p
    WHERE p.id = v_payout_id
    FOR UPDATE;
    v_found := FOUND;

    IF v_found THEN
        -- Out-of-order delayed payout.created ('unpaid') arriving after payout.paid ('paid'):
        -- never regress status/amount/currency/last_event_occurred_at, but safely backfill
        -- missing payout_created_at and remittance_reference BEFORE stale-timestamp exit.
        IF v_existing.status = 'paid' AND v_status = 'unpaid' THEN
            v_next_remit := COALESCE(v_existing.remittance_reference, v_remit);

            UPDATE public.payouts p
            SET remittance_reference = COALESCE(p.remittance_reference, v_remit),
                payout_created_at = COALESCE(p.payout_created_at, p_event_occurred_at)
            WHERE p.id = v_payout_id;

            IF v_next_remit IS NOT NULL THEN
                UPDATE public.payout_movements pm
                SET payout_id = v_payout_id
                WHERE pm.remittance_reference = v_next_remit
                  AND pm.payout_id IS NULL;

                UPDATE public.payout_reconciliation_reports pr
                SET payout_id = v_payout_id
                WHERE pr.remittance_reference = v_next_remit
                  AND pr.payout_id IS NULL;
            END IF;

            RETURN QUERY SELECT
                FALSE,
                'stale_payout_regression_ignored'::VARCHAR(48),
                v_existing.id,
                v_existing.status,
                v_next_remit;
            RETURN;
        END IF;

        IF p_event_occurred_at IS NOT NULL
           AND v_existing.last_event_occurred_at IS NOT NULL
           AND p_event_occurred_at < v_existing.last_event_occurred_at THEN
            RETURN QUERY SELECT
                FALSE,
                'stale_payout_event_ignored'::VARCHAR(48),
                v_existing.id,
                v_existing.status,
                v_existing.remittance_reference;
            RETURN;
        END IF;

        v_next_status := COALESCE(v_status, v_existing.status);
        v_next_remit := COALESCE(v_remit, v_existing.remittance_reference);
        v_next_amount := COALESCE(p_amount_cents, v_existing.amount_cents);
        v_next_currency := COALESCE(v_currency, v_existing.currency);
        v_next_event_ts := CASE
            WHEN p_event_occurred_at IS NULL THEN v_existing.last_event_occurred_at
            WHEN v_existing.last_event_occurred_at IS NULL THEN p_event_occurred_at
            ELSE GREATEST(v_existing.last_event_occurred_at, p_event_occurred_at)
        END;

        IF v_existing.status = v_next_status
           AND v_existing.remittance_reference IS NOT DISTINCT FROM v_next_remit
           AND v_existing.amount_cents = v_next_amount
           AND v_existing.currency = v_next_currency THEN
            IF (p_event_occurred_at IS NOT NULL AND (
                v_existing.last_event_occurred_at IS NULL OR p_event_occurred_at > v_existing.last_event_occurred_at
            )) OR (v_existing.payout_created_at IS NULL AND v_status = 'unpaid' AND p_event_occurred_at IS NOT NULL)
               OR (v_existing.payout_paid_at IS NULL AND v_next_status = 'paid') THEN
                UPDATE public.payouts p
                SET payout_created_at = COALESCE(
                        p.payout_created_at,
                        CASE WHEN v_status = 'unpaid' THEN p_event_occurred_at ELSE NULL END
                    ),
                    payout_paid_at = COALESCE(
                        p.payout_paid_at,
                        CASE WHEN v_next_status = 'paid' THEN COALESCE(p_event_occurred_at, v_now) ELSE NULL END
                    ),
                    last_event_occurred_at = v_next_event_ts
                WHERE p.id = v_payout_id;
            END IF;

            RETURN QUERY SELECT
                TRUE,
                'idempotent_payout_event'::VARCHAR(48),
                v_existing.id,
                v_existing.status,
                v_existing.remittance_reference;
            RETURN;
        END IF;

        UPDATE public.payouts p
        SET status = v_next_status,
            remittance_reference = v_next_remit,
            amount_cents = v_next_amount,
            currency = v_next_currency,
            payout_created_at = COALESCE(
                p.payout_created_at,
                CASE WHEN v_status = 'unpaid' THEN p_event_occurred_at ELSE NULL END
            ),
            payout_paid_at = COALESCE(
                p.payout_paid_at,
                CASE WHEN v_next_status = 'paid' THEN COALESCE(p_event_occurred_at, v_now) ELSE NULL END
            ),
            last_event_occurred_at = v_next_event_ts
        WHERE p.id = v_payout_id;
    ELSE
        IF v_status IS NULL OR p_amount_cents IS NULL OR v_currency IS NULL THEN
            RAISE EXCEPTION 'p_status, p_amount_cents, and p_currency are required when inserting payout %', v_payout_id;
        END IF;

        v_next_status := v_status;
        v_next_remit := v_remit;

        INSERT INTO public.payouts (
            id,
            remittance_reference,
            status,
            amount_cents,
            currency,
            payout_created_at,
            payout_paid_at,
            last_event_occurred_at
        )
        VALUES (
            v_payout_id,
            v_next_remit,
            v_next_status,
            p_amount_cents,
            v_currency,
            CASE WHEN v_next_status = 'unpaid' THEN p_event_occurred_at ELSE NULL END,
            CASE WHEN v_next_status = 'paid' THEN COALESCE(p_event_occurred_at, v_now) ELSE NULL END,
            p_event_occurred_at
        );
    END IF;

    -- Backfill payout_id on any pre-existing movements or report records matching remittance_reference
    IF v_next_remit IS NOT NULL THEN
        UPDATE public.payout_movements pm
        SET payout_id = v_payout_id
        WHERE pm.remittance_reference = v_next_remit
          AND pm.payout_id IS NULL;

        UPDATE public.payout_reconciliation_reports pr
        SET payout_id = v_payout_id
        WHERE pr.remittance_reference = v_next_remit
          AND pr.payout_id IS NULL;
    END IF;

    RETURN QUERY SELECT
        TRUE,
        'applied'::VARCHAR(48),
        v_payout_id,
        v_next_status,
        v_next_remit;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_payout_event(
    character varying, character varying, character varying, bigint, character varying, timestamp with time zone
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.apply_payout_event(
    character varying, character varying, character varying, bigint, character varying, timestamp with time zone
) TO service_role;

-- ------------------------------------------------------------------------------
-- 6. Atomic Payout Reconciliation RPC (`public.reconcile_payout_movements`)
-- ------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reconcile_payout_movements(
    p_payout_id VARCHAR(64),
    p_report_id VARCHAR(64),
    p_remittance_reference VARCHAR(64) DEFAULT NULL,
    p_report_status VARCHAR(32) DEFAULT 'ready',
    p_report_expires_at TIMESTAMPTZ DEFAULT NULL,
    p_movements JSONB DEFAULT '[]'::jsonb,
    p_reconciliation_run_id UUID DEFAULT NULL
)
RETURNS TABLE (
    reconciled BOOLEAN,
    reconciliation_status VARCHAR(40),
    payout_id VARCHAR(64),
    report_id VARCHAR(64),
    movement_count INTEGER,
    reconciled_total_cents BIGINT,
    payout_amount_cents BIGINT,
    discrepancy_cents BIGINT,
    notes TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_payout_id VARCHAR(64) := NULLIF(TRIM(p_payout_id), '');
    v_report_id VARCHAR(64) := NULLIF(TRIM(p_report_id), '');
    v_remit VARCHAR(64) := NULLIF(TRIM(p_remittance_reference), '');
    v_report_status VARCHAR(32) := LOWER(COALESCE(NULLIF(TRIM(p_report_status), ''), 'ready'));
    v_now TIMESTAMPTZ := pg_catalog.clock_timestamp();
    v_payout public.payouts%ROWTYPE;
    v_item JSONB;
    v_mov_id VARCHAR(128);
    v_mov_remit VARCHAR(64);
    v_txn_id VARCHAR(64);
    v_purchase_id VARCHAR(64);
    v_paddle_adj_id VARCHAR(64);
    v_adj_fk_id VARCHAR(64);
    v_mov_type VARCHAR(48);
    v_is_acct BOOLEAN;
    v_txn_curr VARCHAR(3);
    v_bal_curr VARCHAR(3);
    v_payout_curr VARCHAR(3);
    v_ex_rate NUMERIC(24, 14);
    v_base_ex_rate NUMERIC(24, 14);
    v_margin_rate NUMERIC(24, 14);
    v_mov_ts TIMESTAMPTZ;
    v_mov_bal_cents BIGINT;
    v_mov_count INTEGER := 0;
    v_mov_total BIGINT := 0;
    v_curr_count INTEGER := 0;
    v_distinct_curr VARCHAR(3) := NULL;
    v_payout_curr_count INTEGER := 0;
    v_distinct_payout_curr VARCHAR(3) := NULL;
    v_discrepancy BIGINT := NULL;
    v_recon_status VARCHAR(40);
    v_notes TEXT := NULL;
    v_input_count INTEGER := 0;
    v_ingested_ids VARCHAR(128)[] := ARRAY[]::VARCHAR(128)[];
    v_superseded_count INTEGER := 0;
BEGIN
    IF v_payout_id IS NULL THEN
        RAISE EXCEPTION 'p_payout_id is required';
    END IF;
    IF v_report_id IS NULL THEN
        RAISE EXCEPTION 'p_report_id is required';
    END IF;
    IF v_report_status NOT IN ('pending', 'ready', 'failed', 'expired') THEN
        RAISE EXCEPTION 'Unsupported p_report_status: %', v_report_status;
    END IF;

    SELECT p.* INTO v_payout
    FROM public.payouts p
    WHERE p.id = v_payout_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Payout % does not exist', v_payout_id;
    END IF;

    v_remit := COALESCE(v_remit, v_payout.remittance_reference);

    IF pg_catalog.jsonb_typeof(p_movements) = 'array' THEN
        v_input_count := pg_catalog.jsonb_array_length(p_movements);
    END IF;

    INSERT INTO public.payout_reconciliation_reports (
        id,
        payout_id,
        remittance_reference,
        report_type,
        status,
        row_count,
        expires_at,
        last_polled_at,
        ingested_at,
        reconciliation_run_id
    )
    VALUES (
        v_report_id,
        v_payout_id,
        v_remit,
        'payout_reconciliation',
        v_report_status,
        v_input_count,
        p_report_expires_at,
        v_now,
        v_now,
        p_reconciliation_run_id
    )
    ON CONFLICT (id) DO UPDATE SET
        payout_id = COALESCE(EXCLUDED.payout_id, public.payout_reconciliation_reports.payout_id),
        remittance_reference = COALESCE(EXCLUDED.remittance_reference, public.payout_reconciliation_reports.remittance_reference),
        status = EXCLUDED.status,
        row_count = EXCLUDED.row_count,
        expires_at = COALESCE(EXCLUDED.expires_at, public.payout_reconciliation_reports.expires_at),
        last_polled_at = v_now,
        ingested_at = v_now,
        reconciliation_run_id = COALESCE(EXCLUDED.reconciliation_run_id, public.payout_reconciliation_reports.reconciliation_run_id);

    IF v_input_count > 0 THEN
        FOR v_item IN SELECT value FROM pg_catalog.jsonb_array_elements(p_movements)
        LOOP
            v_mov_id := NULLIF(TRIM(v_item->>'id'), '');
            IF v_mov_id IS NULL THEN
                RAISE EXCEPTION 'Each payout movement must specify a non-empty id';
            END IF;

            v_ingested_ids := pg_catalog.array_append(v_ingested_ids, v_mov_id);
            v_mov_remit := COALESCE(NULLIF(TRIM(v_item->>'remittance_reference'), ''), v_remit);
            v_mov_type := LOWER(COALESCE(NULLIF(TRIM(v_item->>'movement_type'), ''), 'unknown'));
            v_txn_id := NULLIF(TRIM(v_item->>'transaction_id'), '');
            v_paddle_adj_id := NULLIF(TRIM(v_item->>'paddle_adjustment_id'), '');
            v_bal_curr := NULLIF(UPPER(SUBSTRING(TRIM(v_item->>'balance_currency') FROM 1 FOR 3)), '');
            v_payout_curr := NULLIF(UPPER(SUBSTRING(TRIM(v_item->>'payout_currency') FROM 1 FOR 3)), '');
            v_txn_curr := NULLIF(UPPER(SUBSTRING(TRIM(v_item->>'transaction_currency') FROM 1 FOR 3)), '');
            v_mov_bal_cents := (v_item->>'movement_balance_cents')::BIGINT;

            IF v_bal_curr IS NULL OR v_mov_bal_cents IS NULL THEN
                RAISE EXCEPTION 'Movement % missing balance_currency or movement_balance_cents', v_mov_id;
            END IF;

            v_is_acct := COALESCE((v_item->>'is_account_level')::BOOLEAN, FALSE)
                OR v_txn_id IS NULL
                OR v_mov_type IN ('swift_fee', 'rebate');

            IF v_is_acct THEN
                v_purchase_id := NULL;
            ELSE
                SELECT pr.id INTO v_purchase_id
                FROM public.purchases pr
                WHERE pr.id = v_txn_id;
            END IF;

            IF v_paddle_adj_id IS NOT NULL THEN
                SELECT a.id INTO v_adj_fk_id
                FROM public.adjustments a
                WHERE a.id = v_paddle_adj_id;
            ELSE
                v_adj_fk_id := NULL;
            END IF;

            v_ex_rate := CASE
                WHEN NULLIF(TRIM(v_item->>'exchange_rate'), '') IS NOT NULL
                THEN (v_item->>'exchange_rate')::NUMERIC(24, 14)
                ELSE NULL
            END;
            v_base_ex_rate := CASE
                WHEN NULLIF(TRIM(v_item->>'base_exchange_rate'), '') IS NOT NULL
                THEN (v_item->>'base_exchange_rate')::NUMERIC(24, 14)
                ELSE NULL
            END;
            v_margin_rate := CASE
                WHEN NULLIF(TRIM(v_item->>'exchange_margin_rate'), '') IS NOT NULL
                THEN (v_item->>'exchange_margin_rate')::NUMERIC(24, 14)
                ELSE NULL
            END;
            v_mov_ts := CASE
                WHEN NULLIF(TRIM(v_item->>'movement_occurred_at'), '') IS NOT NULL
                THEN (v_item->>'movement_occurred_at')::TIMESTAMPTZ
                ELSE NULL
            END;

            INSERT INTO public.payout_movements (
                id,
                payout_id,
                remittance_reference,
                report_id,
                transaction_id,
                purchase_id,
                paddle_adjustment_id,
                adjustment_id,
                movement_type,
                is_account_level,
                movement_occurred_at,
                reason,
                transaction_currency,
                balance_currency,
                payout_currency,
                exchange_rate,
                base_exchange_rate,
                exchange_margin_rate,
                gross_transaction_cents,
                gross_balance_cents,
                subtotal_transaction_cents,
                subtotal_balance_cents,
                discount_transaction_cents,
                discount_balance_cents,
                tax_transaction_cents,
                tax_balance_cents,
                paddle_fee_balance_cents,
                retained_fee_balance_cents,
                fx_fee_balance_cents,
                fx_fee_precision_adj_balance_cents,
                chargeback_fee_balance_cents,
                payout_rebates_and_fees_balance_cents,
                movement_transaction_cents,
                movement_balance_cents
            )
            VALUES (
                v_mov_id,
                v_payout_id,
                v_mov_remit,
                v_report_id,
                v_txn_id,
                v_purchase_id,
                v_paddle_adj_id,
                v_adj_fk_id,
                v_mov_type,
                v_is_acct,
                v_mov_ts,
                NULLIF(TRIM(v_item->>'reason'), ''),
                v_txn_curr,
                v_bal_curr,
                v_payout_curr,
                v_ex_rate,
                v_base_ex_rate,
                v_margin_rate,
                (v_item->>'gross_transaction_cents')::BIGINT,
                (v_item->>'gross_balance_cents')::BIGINT,
                (v_item->>'subtotal_transaction_cents')::BIGINT,
                (v_item->>'subtotal_balance_cents')::BIGINT,
                (v_item->>'discount_transaction_cents')::BIGINT,
                (v_item->>'discount_balance_cents')::BIGINT,
                (v_item->>'tax_transaction_cents')::BIGINT,
                (v_item->>'tax_balance_cents')::BIGINT,
                (v_item->>'paddle_fee_balance_cents')::BIGINT,
                (v_item->>'retained_fee_balance_cents')::BIGINT,
                (v_item->>'fx_fee_balance_cents')::BIGINT,
                (v_item->>'fx_fee_precision_adj_balance_cents')::BIGINT,
                (v_item->>'chargeback_fee_balance_cents')::BIGINT,
                (v_item->>'payout_rebates_and_fees_balance_cents')::BIGINT,
                (v_item->>'movement_transaction_cents')::BIGINT,
                v_mov_bal_cents
            )
            ON CONFLICT (id) DO UPDATE SET
                payout_id = COALESCE(EXCLUDED.payout_id, public.payout_movements.payout_id),
                remittance_reference = COALESCE(EXCLUDED.remittance_reference, public.payout_movements.remittance_reference),
                report_id = EXCLUDED.report_id,
                transaction_id = COALESCE(EXCLUDED.transaction_id, public.payout_movements.transaction_id),
                purchase_id = CASE
                    WHEN EXCLUDED.is_account_level THEN NULL
                    ELSE COALESCE(public.payout_movements.purchase_id, EXCLUDED.purchase_id)
                END,
                paddle_adjustment_id = COALESCE(EXCLUDED.paddle_adjustment_id, public.payout_movements.paddle_adjustment_id),
                adjustment_id = COALESCE(public.payout_movements.adjustment_id, EXCLUDED.adjustment_id),
                movement_type = EXCLUDED.movement_type,
                is_account_level = EXCLUDED.is_account_level,
                movement_occurred_at = COALESCE(EXCLUDED.movement_occurred_at, public.payout_movements.movement_occurred_at),
                reason = COALESCE(EXCLUDED.reason, public.payout_movements.reason),
                transaction_currency = COALESCE(EXCLUDED.transaction_currency, public.payout_movements.transaction_currency),
                balance_currency = EXCLUDED.balance_currency,
                payout_currency = COALESCE(EXCLUDED.payout_currency, public.payout_movements.payout_currency),
                exchange_rate = COALESCE(EXCLUDED.exchange_rate, public.payout_movements.exchange_rate),
                base_exchange_rate = COALESCE(EXCLUDED.base_exchange_rate, public.payout_movements.base_exchange_rate),
                exchange_margin_rate = COALESCE(EXCLUDED.exchange_margin_rate, public.payout_movements.exchange_margin_rate),
                gross_transaction_cents = COALESCE(EXCLUDED.gross_transaction_cents, public.payout_movements.gross_transaction_cents),
                gross_balance_cents = COALESCE(EXCLUDED.gross_balance_cents, public.payout_movements.gross_balance_cents),
                subtotal_transaction_cents = COALESCE(EXCLUDED.subtotal_transaction_cents, public.payout_movements.subtotal_transaction_cents),
                subtotal_balance_cents = COALESCE(EXCLUDED.subtotal_balance_cents, public.payout_movements.subtotal_balance_cents),
                discount_transaction_cents = COALESCE(EXCLUDED.discount_transaction_cents, public.payout_movements.discount_transaction_cents),
                discount_balance_cents = COALESCE(EXCLUDED.discount_balance_cents, public.payout_movements.discount_balance_cents),
                tax_transaction_cents = COALESCE(EXCLUDED.tax_transaction_cents, public.payout_movements.tax_transaction_cents),
                tax_balance_cents = COALESCE(EXCLUDED.tax_balance_cents, public.payout_movements.tax_balance_cents),
                paddle_fee_balance_cents = COALESCE(EXCLUDED.paddle_fee_balance_cents, public.payout_movements.paddle_fee_balance_cents),
                retained_fee_balance_cents = COALESCE(EXCLUDED.retained_fee_balance_cents, public.payout_movements.retained_fee_balance_cents),
                fx_fee_balance_cents = COALESCE(EXCLUDED.fx_fee_balance_cents, public.payout_movements.fx_fee_balance_cents),
                fx_fee_precision_adj_balance_cents = COALESCE(EXCLUDED.fx_fee_precision_adj_balance_cents, public.payout_movements.fx_fee_precision_adj_balance_cents),
                chargeback_fee_balance_cents = COALESCE(EXCLUDED.chargeback_fee_balance_cents, public.payout_movements.chargeback_fee_balance_cents),
                payout_rebates_and_fees_balance_cents = COALESCE(EXCLUDED.payout_rebates_and_fees_balance_cents, public.payout_movements.payout_rebates_and_fees_balance_cents),
                movement_transaction_cents = COALESCE(EXCLUDED.movement_transaction_cents, public.payout_movements.movement_transaction_cents),
                movement_balance_cents = EXCLUDED.movement_balance_cents;
        END LOOP;
    END IF;

    -- Atomically supersede any prior movements for this payout that came from an
    -- older report or changed synthetic IDs, preventing double-counting on report regeneration.
    DELETE FROM public.payout_movements pm
    WHERE pm.payout_id = v_payout_id
      AND (
          pm.report_id IS DISTINCT FROM v_report_id
          OR NOT (pm.id = ANY(v_ingested_ids))
      );
    GET DIAGNOSTICS v_superseded_count = ROW_COUNT;

    SELECT
        COUNT(*)::INTEGER,
        COALESCE(SUM(pm.movement_balance_cents), 0)::BIGINT,
        COUNT(DISTINCT pm.balance_currency)::INTEGER,
        MAX(pm.balance_currency),
        COUNT(DISTINCT pm.payout_currency) FILTER (WHERE pm.payout_currency IS NOT NULL)::INTEGER,
        MAX(pm.payout_currency)
    INTO
        v_mov_count,
        v_mov_total,
        v_curr_count,
        v_distinct_curr,
        v_payout_curr_count,
        v_distinct_payout_curr
    FROM public.payout_movements pm
    WHERE pm.payout_id = v_payout_id;

    IF v_curr_count > 1 THEN
        v_recon_status := 'mismatch';
        v_discrepancy := NULL;
        v_notes := 'multiple_balance_currencies_in_payout_movements';
    ELSIF v_payout_curr_count > 1 THEN
        v_recon_status := 'mismatch';
        v_discrepancy := NULL;
        v_notes := 'multiple_payout_currencies_in_payout_movements';
    ELSIF v_distinct_payout_curr IS NOT NULL AND v_distinct_payout_curr IS DISTINCT FROM v_payout.currency THEN
        v_recon_status := 'mismatch';
        v_discrepancy := NULL;
        v_notes := pg_catalog.format(
            'payout_currency_mismatch:payout=%s,movements_payout=%s',
            v_payout.currency,
            v_distinct_payout_curr
        );
    ELSIF v_mov_count = 0 THEN
        v_discrepancy := 0 - v_payout.amount_cents;
        IF v_payout.amount_cents = 0 THEN
            v_recon_status := 'matched';
            v_notes := 'zero_amount_payout_with_zero_movements';
        ELSE
            v_recon_status := 'mismatch';
            v_notes := 'no_movements_for_nonzero_payout';
        END IF;
    ELSIF v_distinct_curr IS DISTINCT FROM v_payout.currency THEN
        IF v_distinct_payout_curr = v_payout.currency THEN
            v_recon_status := 'cross_currency_unverified';
            v_discrepancy := NULL;
            v_notes := pg_catalog.format(
                'balance_currency=%s differs from payout_currency=%s; report omits balance-to-payout FX rate',
                COALESCE(v_distinct_curr, 'NULL'),
                v_payout.currency
            );
        ELSE
            v_recon_status := 'mismatch';
            v_discrepancy := NULL;
            v_notes := pg_catalog.format(
                'currency_mismatch:payout=%s,movements=%s',
                v_payout.currency,
                COALESCE(v_distinct_curr, 'NULL')
            );
        END IF;
    ELSE
        v_discrepancy := v_mov_total - v_payout.amount_cents;
        IF v_discrepancy = 0 THEN
            v_recon_status := 'matched';
            v_notes := CASE WHEN v_superseded_count > 0
                THEN pg_catalog.format('superseded_prior_movements=%s', v_superseded_count)
                ELSE NULL
            END;
        ELSE
            v_recon_status := 'mismatch';
            v_notes := pg_catalog.format(
                'total_mismatch:payout=%s,movements=%s,diff=%s',
                v_payout.amount_cents,
                v_mov_total,
                v_discrepancy
            );
        END IF;
    END IF;

    UPDATE public.payouts p
    SET remittance_reference = COALESCE(p.remittance_reference, v_remit),
        report_id = v_report_id,
        report_status = v_report_status,
        report_expires_at = COALESCE(p_report_expires_at, p.report_expires_at),
        report_attempt_count = 0,
        next_retry_at = NULL,
        reconciled_at = v_now,
        reconciliation_status = v_recon_status,
        reconciled_movement_count = v_mov_count,
        reconciled_total_cents = v_mov_total,
        discrepancy_cents = v_discrepancy,
        reconciliation_notes = v_notes,
        last_reconciliation_run_id = COALESCE(p_reconciliation_run_id, p.last_reconciliation_run_id)
    WHERE p.id = v_payout_id;

    RETURN QUERY SELECT
        TRUE,
        v_recon_status,
        v_payout_id,
        v_report_id,
        v_mov_count,
        v_mov_total,
        v_payout.amount_cents,
        v_discrepancy,
        v_notes;
END;
$$;

REVOKE ALL ON FUNCTION public.reconcile_payout_movements(
    character varying, character varying, character varying, character varying, timestamp with time zone, jsonb, uuid
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.reconcile_payout_movements(
    character varying, character varying, character varying, character varying, timestamp with time zone, jsonb, uuid
) TO service_role;

-- ------------------------------------------------------------------------------
-- 7. Refresh PostgREST Schema & Privilege Cache
-- ------------------------------------------------------------------------------
NOTIFY pgrst, 'reload schema';

COMMIT;
