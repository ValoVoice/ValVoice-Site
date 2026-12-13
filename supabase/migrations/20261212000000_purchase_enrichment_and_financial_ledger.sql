-- ==============================================================================
-- ValVoice Stage 2: Purchase Record Enrichment & Financial Ledger
-- Target: Supabase PostgreSQL (Postgres 17+)
-- Scope (Strictly Additive on Top of Phase 2 `20261129000000`):
--   1. Add non-sensitive Paddle billing/invoice metadata columns (`billed_at`,
--      `invoice_id`) to `public.purchases` while preserving existing user-facing
--      RLS and `authenticated` SELECT access.
--   2. Create `public.purchase_financials` (strictly `service_role`-only RLS and
--      ACLs; zero `anon`/`authenticated` access) to store gross/subtotal/
--      discount/tax/fee/earnings and payout settlement currency/amounts/rates
--      without fabricating unavailable values.
--   3. Replace `public.apply_purchase_and_adjustment(...)` (dropping the prior
--      28-parameter overload in the same transaction to prevent PostgREST
--      PGRST203 ambiguity) to:
--        - Enforce purchase `customer_id` identity conflict protection.
--        - Safely backfill `subscription_id`, `amount_cents`, `currency`,
--          `product_id`, `price_id`, `is_lifetime`, `billed_at`, `invoice_id`,
--          `invoice_number`, and `receipt_url` on `UPDATE` without overwriting
--          richer values with NULL, blank, or non-authoritative zero values, and
--          without allowing adjustments to clear `is_lifetime = TRUE`.
--        - Upsert `public.purchase_financials` atomically on non-adjustment,
--          non-stale transaction events without fabricating zeroes.
--
-- Security Invariants Preserved:
--   - `public.purchase_financials` enables RLS with zero browser access.
--   - `public.apply_purchase_and_adjustment` uses `SECURITY DEFINER`, pinned
--     `SET search_path = ''`, schema-qualified references, and `EXECUTE`
--     granted strictly to `service_role`.
--   - Historical migrations (`20261115000000`, `20261128071059`,
--     `20261128174112`, `20261129000000`) remain untouched.
-- ==============================================================================

BEGIN;

-- ------------------------------------------------------------------------------
-- 1. Non-Sensitive Billing & Invoice Metadata on `public.purchases`
-- ------------------------------------------------------------------------------
ALTER TABLE public.purchases
    ADD COLUMN IF NOT EXISTS billed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS invoice_id VARCHAR(64);

-- ------------------------------------------------------------------------------
-- 2. Service-Role-Only Financial Ledger (`public.purchase_financials`)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.purchase_financials (
    purchase_id VARCHAR(64) PRIMARY KEY REFERENCES public.purchases(id) ON DELETE CASCADE,
    transaction_currency VARCHAR(3),
    gross_amount_cents INTEGER,
    subtotal_cents INTEGER,
    discount_cents INTEGER,
    tax_cents INTEGER,
    fee_cents INTEGER,
    earnings_cents INTEGER,
    payout_currency VARCHAR(3),
    payout_subtotal_cents INTEGER,
    payout_discount_cents INTEGER,
    payout_tax_cents INTEGER,
    payout_total_cents INTEGER,
    payout_fee_cents INTEGER,
    payout_earnings_cents INTEGER,
    payout_exchange_rate NUMERIC(18, 8),
    payout_fee_rate NUMERIC(10, 6),
    created_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW())
);

DROP TRIGGER IF EXISTS trg_purchase_financials_updated_at ON public.purchase_financials;
CREATE TRIGGER trg_purchase_financials_updated_at
    BEFORE UPDATE ON public.purchase_financials
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.purchase_financials ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "No public access to purchase financials" ON public.purchase_financials;
CREATE POLICY "No public access to purchase financials"
    ON public.purchase_financials
    FOR ALL
    TO authenticated, anon
    USING (FALSE)
    WITH CHECK (FALSE);

REVOKE ALL ON TABLE public.purchase_financials FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.purchase_financials TO service_role;

-- ------------------------------------------------------------------------------
-- 3. Drop Prior 28-Parameter Overload to Prevent PGRST203 Ambiguity
-- ------------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.apply_purchase_and_adjustment(
    character varying, character varying, uuid, character varying, character varying,
    integer, character varying, character varying, character varying, character varying,
    boolean, character varying, text, timestamp with time zone, timestamp with time zone,
    character varying, character varying, character varying, character varying, text,
    integer, character varying, jsonb, jsonb, timestamp with time zone, timestamp with time zone,
    character varying, boolean
);

-- ------------------------------------------------------------------------------
-- 4. Updated `public.apply_purchase_and_adjustment(...)`
-- ------------------------------------------------------------------------------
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
    p_is_lifetime BOOLEAN DEFAULT NULL,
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
    p_revoke_subscription_entitlement BOOLEAN DEFAULT FALSE,
    p_billed_at TIMESTAMPTZ DEFAULT NULL,
    p_invoice_id VARCHAR(64) DEFAULT NULL,
    p_subtotal_cents INTEGER DEFAULT NULL,
    p_discount_cents INTEGER DEFAULT NULL,
    p_tax_cents INTEGER DEFAULT NULL,
    p_fee_cents INTEGER DEFAULT NULL,
    p_earnings_cents INTEGER DEFAULT NULL,
    p_payout_currency VARCHAR(3) DEFAULT NULL,
    p_payout_subtotal_cents INTEGER DEFAULT NULL,
    p_payout_discount_cents INTEGER DEFAULT NULL,
    p_payout_tax_cents INTEGER DEFAULT NULL,
    p_payout_total_cents INTEGER DEFAULT NULL,
    p_payout_fee_cents INTEGER DEFAULT NULL,
    p_payout_earnings_cents INTEGER DEFAULT NULL,
    p_payout_exchange_rate NUMERIC(18, 8) DEFAULT NULL,
    p_payout_fee_rate NUMERIC(10, 6) DEFAULT NULL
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
    v_product_id VARCHAR(64) := NULLIF(TRIM(p_product_id), '');
    v_price_id VARCHAR(64) := NULLIF(TRIM(p_price_id), '');
    v_currency VARCHAR(3) := NULLIF(UPPER(SUBSTRING(TRIM(p_currency) FROM 1 FOR 3)), '');
    v_invoice_number VARCHAR(64) := NULLIF(TRIM(p_invoice_number), '');
    v_invoice_id VARCHAR(64) := NULLIF(TRIM(p_invoice_id), '');
    v_receipt_url TEXT := NULLIF(TRIM(p_receipt_url), '');
    v_payout_currency VARCHAR(3) := NULLIF(UPPER(SUBSTRING(TRIM(p_payout_currency) FROM 1 FOR 3)), '');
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
    v_has_preexisting_chargeback BOOLEAN := FALSE;
    v_has_preexisting_refund BOOLEAN := FALSE;
    v_next_event_ts TIMESTAMPTZ;
    v_next_paddle_upd TIMESTAMPTZ;
    v_has_financial_payload BOOLEAN := FALSE;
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
    v_resolved_cust_id := COALESCE(
        CASE WHEN v_purchase_found THEN NULLIF(TRIM(v_purchase.customer_id), '') ELSE NULL END,
        v_cust_id,
        CASE WHEN v_sub_found THEN NULLIF(TRIM(v_sub.customer_id), '') ELSE NULL END
    );

    -- Reject customer identity conflicts on an existing purchase instead of silently reassigning
    IF v_purchase_found AND NULLIF(TRIM(v_purchase.customer_id), '') IS NOT NULL
       AND v_cust_id IS NOT NULL AND v_cust_id <> v_purchase.customer_id THEN
        INSERT INTO public.orphaned_billing_records (
            entity_type, paddle_subscription_id, paddle_customer_id, paddle_transaction_id,
            original_user_id, detected_at, orphan_reason, resolution_status, metadata
        )
        VALUES (
            'purchase', v_resolved_sub_id, v_purchase.customer_id, v_txn_id,
            v_purchase.user_id, v_now, 'ownership_conflict', 'open',
            pg_catalog.jsonb_build_object(
                'conflicting_customer_id', v_cust_id,
                'existing_customer_id', v_purchase.customer_id,
                'source', 'purchases_customer_id'
            )
        )
        ON CONFLICT DO NOTHING;

        RETURN QUERY SELECT
            FALSE, 'ownership_conflict'::VARCHAR(48), v_txn_id, v_adj_id,
            v_purchase.user_id, v_purchase.status,
            CASE WHEN v_adj_found THEN v_adj.status ELSE NULL END,
            NULL::VARCHAR(32);
        RETURN;
    END IF;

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

    IF p_user_id IS NOT NULL THEN
        SELECT EXISTS(SELECT 1 FROM auth.users u WHERE u.id = p_user_id) INTO v_user_exists;
        IF v_user_exists THEN
            v_candidate_user_id := p_user_id;
        ELSE
            v_deleted_candidate_id := p_user_id;
        END IF;
    END IF;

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

    IF v_purchase_found AND p_event_occurred_at IS NOT NULL AND v_purchase.last_event_occurred_at IS NOT NULL
       AND p_event_occurred_at < v_purchase.last_event_occurred_at THEN
        v_purchase_stale := TRUE;
    END IF;

    IF v_purchase_found THEN
        IF NOT v_purchase_stale THEN
            v_final_purchase_status := COALESCE(v_req_purchase_status, v_purchase.status);
            -- Never let a non-adjustment event regress refunded/disputed back to completed/paid/payment_failed,
            -- or regress completed back to paid/payment_failed.
            IF v_adj_id IS NULL THEN
                IF v_purchase.status IN ('refunded', 'disputed') AND v_final_purchase_status IN ('completed', 'paid', 'payment_failed') THEN
                    v_final_purchase_status := v_purchase.status;
                ELSIF v_purchase.status = 'completed' AND v_final_purchase_status IN ('paid', 'payment_failed') THEN
                    v_final_purchase_status := v_purchase.status;
                END IF;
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
                customer_id = COALESCE(NULLIF(TRIM(p.customer_id), ''), v_resolved_cust_id),
                customer_email = COALESCE(v_email, p.customer_email),
                subscription_id = COALESCE(
                    p.subscription_id,
                    CASE WHEN v_adj_id IS NULL AND v_sub_found THEN v_resolved_sub_id ELSE NULL END
                ),
                amount_cents = CASE
                    WHEN v_adj_id IS NULL AND p_amount_cents IS NOT NULL
                         AND (p_amount_cents > 0 OR COALESCE(p.amount_cents, 0) <= 0)
                    THEN p_amount_cents
                    ELSE p.amount_cents
                END,
                currency = CASE
                    WHEN v_adj_id IS NULL AND v_currency IS NOT NULL THEN v_currency
                    ELSE p.currency
                END,
                status = v_final_purchase_status,
                product_id = CASE
                    WHEN v_adj_id IS NULL AND v_product_id IS NOT NULL THEN v_product_id
                    ELSE p.product_id
                END,
                price_id = CASE
                    WHEN v_adj_id IS NULL AND v_price_id IS NOT NULL THEN v_price_id
                    ELSE p.price_id
                END,
                is_lifetime = (p.is_lifetime OR (v_adj_id IS NULL AND COALESCE(p_is_lifetime, FALSE))),
                invoice_number = COALESCE(v_invoice_number, p.invoice_number),
                invoice_id = COALESCE(v_invoice_id, p.invoice_id),
                receipt_url = COALESCE(v_receipt_url, p.receipt_url),
                billed_at = COALESCE(p.billed_at, p_billed_at),
                last_event_occurred_at = v_next_event_ts,
                last_paddle_updated_at = v_next_paddle_upd
            WHERE p.id = v_txn_id;
        ELSE
            v_final_purchase_status := v_purchase.status;
        END IF;
    ELSIF v_price_id IS NOT NULL AND v_product_id IS NOT NULL AND v_resolved_cust_id IS NOT NULL THEN
        IF v_resolved_sub_id IS NOT NULL AND NOT v_sub_found THEN
            RAISE EXCEPTION 'Parent subscription % must exist before inserting purchase %', v_resolved_sub_id, v_txn_id;
        END IF;

        v_final_purchase_status := COALESCE(v_req_purchase_status, 'completed');

        -- Guard against delayed transaction.completed arriving after an out-of-order chargeback or full refund
        IF v_adj_id IS NULL AND v_final_purchase_status IN ('completed', 'paid') THEN
            SELECT EXISTS (
                SELECT 1 FROM public.adjustments a
                WHERE a.transaction_id = v_txn_id
                  AND a.action = 'chargeback'
                  AND a.status = 'approved'
                  AND NOT (
                      pg_catalog.jsonb_typeof(a.raw_items) = 'array'
                      AND pg_catalog.jsonb_array_length(a.raw_items) > 0
                      AND NOT EXISTS (
                          SELECT 1 FROM pg_catalog.jsonb_array_elements(a.raw_items) it
                          WHERE LOWER(COALESCE(it->>'type', '')) <> 'tax'
                      )
                  )
            ) INTO v_has_preexisting_chargeback;

            SELECT EXISTS (
                SELECT 1 FROM public.adjustments a
                WHERE a.transaction_id = v_txn_id
                  AND a.action = 'refund'
                  AND a.status = 'approved'
                  AND a.adjustment_type NOT IN ('partial', 'tax', 'proration')
                  AND NOT (
                      pg_catalog.jsonb_typeof(a.raw_items) = 'array'
                      AND pg_catalog.jsonb_array_length(a.raw_items) > 0
                      AND NOT EXISTS (
                          SELECT 1 FROM pg_catalog.jsonb_array_elements(a.raw_items) it
                          WHERE LOWER(COALESCE(it->>'type', '')) <> 'tax'
                      )
                  )
            ) INTO v_has_preexisting_refund;

            IF v_has_preexisting_chargeback THEN
                v_final_purchase_status := 'disputed';
            ELSIF v_has_preexisting_refund THEN
                v_final_purchase_status := 'refunded';
            END IF;
        END IF;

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
            invoice_id,
            receipt_url,
            billed_at,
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
            COALESCE(v_currency, 'USD'),
            v_final_purchase_status,
            v_product_id,
            v_price_id,
            COALESCE(p_is_lifetime, FALSE),
            v_invoice_number,
            v_invoice_id,
            v_receipt_url,
            p_billed_at,
            p_event_occurred_at,
            p_paddle_updated_at
        );

        v_purchase_found := TRUE;

        UPDATE public.adjustments a
        SET purchase_id = v_txn_id,
            user_id = COALESCE(a.user_id, v_effective_user_id)
        WHERE a.transaction_id = v_txn_id
          AND a.purchase_id IS NULL;
    END IF;

    -- Upsert private financial ledger only for non-adjustment, non-stale purchase events
    v_has_financial_payload := (
        v_currency IS NOT NULL
        OR p_amount_cents IS NOT NULL
        OR p_subtotal_cents IS NOT NULL
        OR p_discount_cents IS NOT NULL
        OR p_tax_cents IS NOT NULL
        OR p_fee_cents IS NOT NULL
        OR p_earnings_cents IS NOT NULL
        OR v_payout_currency IS NOT NULL
        OR p_payout_subtotal_cents IS NOT NULL
        OR p_payout_discount_cents IS NOT NULL
        OR p_payout_tax_cents IS NOT NULL
        OR p_payout_total_cents IS NOT NULL
        OR p_payout_fee_cents IS NOT NULL
        OR p_payout_earnings_cents IS NOT NULL
        OR p_payout_exchange_rate IS NOT NULL
        OR p_payout_fee_rate IS NOT NULL
    );

    IF v_purchase_found AND v_adj_id IS NULL AND NOT v_purchase_stale AND v_has_financial_payload THEN
        INSERT INTO public.purchase_financials (
            purchase_id,
            transaction_currency,
            gross_amount_cents,
            subtotal_cents,
            discount_cents,
            tax_cents,
            fee_cents,
            earnings_cents,
            payout_currency,
            payout_subtotal_cents,
            payout_discount_cents,
            payout_tax_cents,
            payout_total_cents,
            payout_fee_cents,
            payout_earnings_cents,
            payout_exchange_rate,
            payout_fee_rate
        )
        VALUES (
            v_txn_id,
            v_currency,
            p_amount_cents,
            p_subtotal_cents,
            p_discount_cents,
            p_tax_cents,
            p_fee_cents,
            p_earnings_cents,
            v_payout_currency,
            p_payout_subtotal_cents,
            p_payout_discount_cents,
            p_payout_tax_cents,
            p_payout_total_cents,
            p_payout_fee_cents,
            p_payout_earnings_cents,
            p_payout_exchange_rate,
            p_payout_fee_rate
        )
        ON CONFLICT (purchase_id) DO UPDATE SET
            transaction_currency = COALESCE(EXCLUDED.transaction_currency, public.purchase_financials.transaction_currency),
            gross_amount_cents = CASE
                WHEN EXCLUDED.gross_amount_cents IS NOT NULL
                     AND (EXCLUDED.gross_amount_cents > 0 OR COALESCE(public.purchase_financials.gross_amount_cents, 0) <= 0)
                THEN EXCLUDED.gross_amount_cents
                ELSE public.purchase_financials.gross_amount_cents
            END,
            subtotal_cents = COALESCE(EXCLUDED.subtotal_cents, public.purchase_financials.subtotal_cents),
            discount_cents = COALESCE(EXCLUDED.discount_cents, public.purchase_financials.discount_cents),
            tax_cents = COALESCE(EXCLUDED.tax_cents, public.purchase_financials.tax_cents),
            fee_cents = COALESCE(EXCLUDED.fee_cents, public.purchase_financials.fee_cents),
            earnings_cents = COALESCE(EXCLUDED.earnings_cents, public.purchase_financials.earnings_cents),
            payout_currency = COALESCE(EXCLUDED.payout_currency, public.purchase_financials.payout_currency),
            payout_subtotal_cents = COALESCE(EXCLUDED.payout_subtotal_cents, public.purchase_financials.payout_subtotal_cents),
            payout_discount_cents = COALESCE(EXCLUDED.payout_discount_cents, public.purchase_financials.payout_discount_cents),
            payout_tax_cents = COALESCE(EXCLUDED.payout_tax_cents, public.purchase_financials.payout_tax_cents),
            payout_total_cents = COALESCE(EXCLUDED.payout_total_cents, public.purchase_financials.payout_total_cents),
            payout_fee_cents = COALESCE(EXCLUDED.payout_fee_cents, public.purchase_financials.payout_fee_cents),
            payout_earnings_cents = COALESCE(EXCLUDED.payout_earnings_cents, public.purchase_financials.payout_earnings_cents),
            payout_exchange_rate = COALESCE(EXCLUDED.payout_exchange_rate, public.purchase_financials.payout_exchange_rate),
            payout_fee_rate = COALESCE(EXCLUDED.payout_fee_rate, public.purchase_financials.payout_fee_rate);
    END IF;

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
    character varying, boolean, timestamp with time zone, character varying,
    integer, integer, integer, integer, integer,
    character varying, integer, integer, integer, integer, integer, integer,
    numeric, numeric
) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.apply_purchase_and_adjustment(
    character varying, character varying, uuid, character varying, character varying,
    integer, character varying, character varying, character varying, character varying,
    boolean, character varying, text, timestamp with time zone, timestamp with time zone,
    character varying, character varying, character varying, character varying, text,
    integer, character varying, jsonb, jsonb, timestamp with time zone, timestamp with time zone,
    character varying, boolean, timestamp with time zone, character varying,
    integer, integer, integer, integer, integer,
    character varying, integer, integer, integer, integer, integer, integer,
    numeric, numeric
) TO service_role;

-- ------------------------------------------------------------------------------
-- 5. Refresh PostgREST Schema & Privilege Cache
-- ------------------------------------------------------------------------------
NOTIFY pgrst, 'reload schema';

COMMIT;
