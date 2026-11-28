-- ==============================================================================
-- ValVoice Phase 2: Checkout Concurrency, Sync Cooldown & Out-of-Order Guards
-- Target: Supabase PostgreSQL (Postgres 17+)
-- Scope (Strictly Additive on Top of Phase 1 `20261128174112_billing_integrity`):
--   1. `public.checkout_sessions` + atomic `claim_checkout_session` /
--      `complete_checkout_session` RPCs to eliminate duplicate-checkout and
--      concurrent checkout creation races across serverless instances.
--   2. `public.sync_rate_limits` + atomic `check_sync_cooldown` RPC to enforce
--      cross-instance sync cooldown and burst rate limiting.
--   3. Harden `public.apply_purchase_and_adjustment(...)` (same signature) to
--      respect pre-existing out-of-order adjustments when inserting a delayed
--      purchase and guard against status downgrades (`completed` -> `paid` /
--      `payment_failed`).
--   4. Harden `public.apply_subscription_state(...)` (same signature) so
--      reconciliation (`p_event_occurred_at IS NULL`) ignores stale Paddle
--      snapshots older than `last_paddle_updated_at`.
--
-- Security Invariants Preserved:
--   - All new tables enable RLS with zero browser (`anon`/`authenticated`) access.
--   - All new/updated functions pin `search_path = ''` and schema-qualify refs.
--   - EXECUTE is revoked from `PUBLIC`, `anon`, and `authenticated`; `service_role`
--     receives EXECUTE strictly on backend RPCs.
--   - Historical migrations `20261115000000`, `20261128071059`, `20261128174112`
--     and protected production rows remain untouched.
-- ==============================================================================

-- ------------------------------------------------------------------------------
-- 1. Concurrent Checkout Session Lock & Idempotency (`public.checkout_sessions`)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.checkout_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    tier VARCHAR(16) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'creating',
    paddle_customer_id VARCHAR(64),
    paddle_transaction_id VARCHAR(64),
    checkout_url TEXT,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    CONSTRAINT chk_checkout_sessions_tier CHECK (
        tier IN ('monthly', 'annual', 'lifetime')
    ),
    CONSTRAINT chk_checkout_sessions_status CHECK (
        status IN ('creating', 'ready', 'completed', 'canceled', 'failed', 'superseded')
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_checkout_sessions_one_creating_per_user
    ON public.checkout_sessions(user_id)
    WHERE status = 'creating';

CREATE INDEX IF NOT EXISTS idx_checkout_sessions_user_status
    ON public.checkout_sessions(user_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_checkout_sessions_txn_id
    ON public.checkout_sessions(paddle_transaction_id)
    WHERE paddle_transaction_id IS NOT NULL;

DROP TRIGGER IF EXISTS trg_checkout_sessions_updated_at ON public.checkout_sessions;
CREATE TRIGGER trg_checkout_sessions_updated_at
    BEFORE UPDATE ON public.checkout_sessions
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.checkout_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "No public access to checkout sessions" ON public.checkout_sessions;
CREATE POLICY "No public access to checkout sessions"
    ON public.checkout_sessions
    FOR ALL
    TO authenticated, anon
    USING (FALSE)
    WITH CHECK (FALSE);

REVOKE ALL ON TABLE public.checkout_sessions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.checkout_sessions TO service_role;

CREATE OR REPLACE FUNCTION public.claim_checkout_session(
    p_user_id UUID,
    p_tier VARCHAR(16),
    p_stale_after_seconds INTEGER DEFAULT 30,
    p_reuse_ttl_seconds INTEGER DEFAULT 900
)
RETURNS TABLE (
    claim_outcome VARCHAR(32),
    reason VARCHAR(64),
    session_id UUID,
    paddle_customer_id VARCHAR(64),
    paddle_transaction_id VARCHAR(64),
    checkout_url TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_tier VARCHAR(16) := LOWER(NULLIF(TRIM(p_tier), ''));
    v_stale_seconds INTEGER := GREATEST(COALESCE(p_stale_after_seconds, 30), 5);
    v_reuse_seconds INTEGER := GREATEST(COALESCE(p_reuse_ttl_seconds, 900), 30);
    v_now TIMESTAMPTZ := TIMEZONE('utc'::text, NOW());
    v_user_exists BOOLEAN := FALSE;
    v_has_lifetime BOOLEAN := FALSE;
    v_has_active_sub BOOLEAN := FALSE;
    v_existing_creating public.checkout_sessions%ROWTYPE;
    v_existing_ready public.checkout_sessions%ROWTYPE;
    v_mapped_customer_id VARCHAR(64) := NULL;
    v_new_session_id UUID;
BEGIN
    IF p_user_id IS NULL OR v_tier IS NULL OR v_tier NOT IN ('monthly', 'annual', 'lifetime') THEN
        RAISE EXCEPTION 'Valid p_user_id and p_tier (monthly, annual, lifetime) are required';
    END IF;

    -- Serialize concurrent checkout requests per user across serverless instances
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('valvoice_checkout:' || p_user_id::text));

    SELECT EXISTS(SELECT 1 FROM auth.users u WHERE u.id = p_user_id) INTO v_user_exists;
    IF NOT v_user_exists THEN
        RAISE EXCEPTION 'User % not found in auth.users', p_user_id;
    END IF;

    -- Prevent duplicate checkout if user already holds Lifetime license
    SELECT (
        EXISTS (
            SELECT 1 FROM public.entitlements e
            WHERE e.user_id = p_user_id
              AND e.status = 'active'
              AND e.is_lifetime = TRUE
        )
        OR EXISTS (
            SELECT 1 FROM public.purchases p
            WHERE p.user_id = p_user_id
              AND p.is_lifetime = TRUE
              AND p.status = 'completed'
        )
    ) INTO v_has_lifetime;

    IF v_has_lifetime THEN
        RETURN QUERY SELECT
            'blocked'::VARCHAR(32),
            'already_lifetime'::VARCHAR(64),
            NULL::UUID,
            NULL::VARCHAR(64),
            NULL::VARCHAR(64),
            NULL::TEXT;
        RETURN;
    END IF;

    -- Prevent duplicate subscription checkout or unpolicy'd dual billing when an active subscription exists
    SELECT (
        EXISTS (
            SELECT 1 FROM public.subscriptions s
            WHERE s.user_id = p_user_id
              AND s.status IN ('active', 'trialing', 'past_due')
        )
        OR EXISTS (
            SELECT 1 FROM public.entitlements e
            WHERE e.user_id = p_user_id
              AND e.status = 'active'
              AND e.source_type = 'subscription'
              AND e.valid_until IS NOT NULL
              AND e.valid_until > v_now
        )
    ) INTO v_has_active_sub;

    IF v_has_active_sub THEN
        RETURN QUERY SELECT
            'blocked'::VARCHAR(32),
            'active_subscription_exists'::VARCHAR(64),
            NULL::UUID,
            NULL::VARCHAR(64),
            NULL::VARCHAR(64),
            NULL::TEXT;
        RETURN;
    END IF;

    -- Expire stale in-flight creation locks (> 30s)
    UPDATE public.checkout_sessions cs
    SET status = 'failed'
    WHERE cs.user_id = p_user_id
      AND cs.status = 'creating'
      AND cs.updated_at < (v_now - pg_catalog.make_interval(secs => v_stale_seconds));

    SELECT cs.* INTO v_existing_creating
    FROM public.checkout_sessions cs
    WHERE cs.user_id = p_user_id
      AND cs.status = 'creating'
    FOR UPDATE
    LIMIT 1;

    IF FOUND THEN
        RETURN QUERY SELECT
            'in_progress'::VARCHAR(32),
            'checkout_in_progress'::VARCHAR(64),
            v_existing_creating.id,
            v_existing_creating.paddle_customer_id,
            NULL::VARCHAR(64),
            NULL::TEXT;
        RETURN;
    END IF;

    -- Look up stable Paddle customer mapping if already assigned
    SELECT bc.paddle_customer_id INTO v_mapped_customer_id
    FROM public.billing_customers bc
    WHERE bc.user_id = p_user_id
    LIMIT 1;

    -- Reuse an unexpired 'ready' checkout session for the same user + tier
    SELECT cs.* INTO v_existing_ready
    FROM public.checkout_sessions cs
    WHERE cs.user_id = p_user_id
      AND cs.tier = v_tier
      AND cs.status = 'ready'
      AND cs.paddle_transaction_id IS NOT NULL
      AND cs.checkout_url IS NOT NULL
      AND (cs.expires_at IS NULL OR cs.expires_at > v_now)
    ORDER BY cs.updated_at DESC
    LIMIT 1;

    IF FOUND THEN
        RETURN QUERY SELECT
            'reuse_ready'::VARCHAR(32),
            'existing_ready_checkout'::VARCHAR(64),
            v_existing_ready.id,
            COALESCE(v_existing_ready.paddle_customer_id, v_mapped_customer_id),
            v_existing_ready.paddle_transaction_id,
            v_existing_ready.checkout_url;
        RETURN;
    END IF;

    -- Supersede any older ready sessions (e.g. different tier or expired)
    UPDATE public.checkout_sessions cs
    SET status = 'superseded'
    WHERE cs.user_id = p_user_id
      AND cs.status = 'ready';

    INSERT INTO public.checkout_sessions (
        user_id,
        tier,
        status,
        paddle_customer_id,
        expires_at
    )
    VALUES (
        p_user_id,
        v_tier,
        'creating',
        v_mapped_customer_id,
        v_now + pg_catalog.make_interval(secs => v_reuse_seconds)
    )
    RETURNING id INTO v_new_session_id;

    RETURN QUERY SELECT
        'claimed'::VARCHAR(32),
        'claimed'::VARCHAR(64),
        v_new_session_id,
        v_mapped_customer_id,
        NULL::VARCHAR(64),
        NULL::TEXT;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_checkout_session(uuid, character varying, integer, integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_checkout_session(uuid, character varying, integer, integer)
    TO service_role;

CREATE OR REPLACE FUNCTION public.complete_checkout_session(
    p_session_id UUID,
    p_status VARCHAR(32),
    p_paddle_customer_id VARCHAR(64) DEFAULT NULL,
    p_paddle_transaction_id VARCHAR(64) DEFAULT NULL,
    p_checkout_url TEXT DEFAULT NULL,
    p_expires_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_status VARCHAR(32) := LOWER(NULLIF(TRIM(p_status), ''));
BEGIN
    IF p_session_id IS NULL OR v_status NOT IN ('ready', 'completed', 'canceled', 'failed', 'superseded') THEN
        RAISE EXCEPTION 'Invalid p_session_id or p_status (%)', v_status;
    END IF;

    UPDATE public.checkout_sessions cs
    SET status = v_status,
        paddle_customer_id = COALESCE(NULLIF(TRIM(p_paddle_customer_id), ''), cs.paddle_customer_id),
        paddle_transaction_id = COALESCE(NULLIF(TRIM(p_paddle_transaction_id), ''), cs.paddle_transaction_id),
        checkout_url = COALESCE(NULLIF(TRIM(p_checkout_url), ''), cs.checkout_url),
        expires_at = COALESCE(p_expires_at, cs.expires_at)
    WHERE cs.id = p_session_id;

    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.complete_checkout_session(uuid, character varying, character varying, character varying, text, timestamp with time zone)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.complete_checkout_session(uuid, character varying, character varying, character varying, text, timestamp with time zone)
    TO service_role;

-- ------------------------------------------------------------------------------
-- 2. Distributed Sync Cooldown & Rate Limiting (`public.sync_rate_limits`)
-- ------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.sync_rate_limits (
    user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    last_full_sync_at TIMESTAMPTZ,
    last_txn_sync_at TIMESTAMPTZ,
    window_started_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    window_request_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW()),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT TIMEZONE('utc'::text, NOW())
);

DROP TRIGGER IF EXISTS trg_sync_rate_limits_updated_at ON public.sync_rate_limits;
CREATE TRIGGER trg_sync_rate_limits_updated_at
    BEFORE UPDATE ON public.sync_rate_limits
    FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

ALTER TABLE public.sync_rate_limits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "No public access to sync rate limits" ON public.sync_rate_limits;
CREATE POLICY "No public access to sync rate limits"
    ON public.sync_rate_limits
    FOR ALL
    TO authenticated, anon
    USING (FALSE)
    WITH CHECK (FALSE);

REVOKE ALL ON TABLE public.sync_rate_limits FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.sync_rate_limits TO service_role;

CREATE OR REPLACE FUNCTION public.check_sync_cooldown(
    p_user_id UUID,
    p_has_txn_hint BOOLEAN DEFAULT FALSE,
    p_cooldown_seconds INTEGER DEFAULT 15,
    p_burst_window_seconds INTEGER DEFAULT 60,
    p_max_burst INTEGER DEFAULT 10
)
RETURNS TABLE (
    allowed BOOLEAN,
    run_full_paddle_sync BOOLEAN,
    retry_after_seconds INTEGER,
    reason VARCHAR(32)
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    v_now TIMESTAMPTZ := TIMEZONE('utc'::text, NOW());
    v_cooldown INTEGER := GREATEST(COALESCE(p_cooldown_seconds, 15), 1);
    v_window_secs INTEGER := GREATEST(COALESCE(p_burst_window_seconds, 60), 1);
    v_max_burst INTEGER := GREATEST(COALESCE(p_max_burst, 10), 1);
    v_row public.sync_rate_limits%ROWTYPE;
    v_next_count INTEGER;
    v_next_window_start TIMESTAMPTZ;
    v_full_due BOOLEAN;
    v_retry_secs INTEGER;
BEGIN
    IF p_user_id IS NULL THEN
        RAISE EXCEPTION 'p_user_id is required';
    END IF;

    INSERT INTO public.sync_rate_limits (
        user_id, window_started_at, window_request_count
    )
    VALUES (
        p_user_id, v_now, 0
    )
    ON CONFLICT (user_id) DO NOTHING;

    SELECT s.* INTO v_row
    FROM public.sync_rate_limits s
    WHERE s.user_id = p_user_id
    FOR UPDATE;

    IF v_row.window_started_at + pg_catalog.make_interval(secs => v_window_secs) <= v_now THEN
        v_next_window_start := v_now;
        v_next_count := 1;
    ELSE
        v_next_window_start := v_row.window_started_at;
        v_next_count := v_row.window_request_count + 1;
    END IF;

    IF v_next_count > v_max_burst THEN
        v_retry_secs := GREATEST(
            1,
            pg_catalog.ceil(
                EXTRACT(EPOCH FROM ((v_next_window_start + pg_catalog.make_interval(secs => v_window_secs)) - v_now))
            )::INTEGER
        );
        RETURN QUERY SELECT FALSE, FALSE, v_retry_secs, 'rate_limited'::VARCHAR(32);
        RETURN;
    END IF;

    v_full_due := (
        v_row.last_full_sync_at IS NULL
        OR v_row.last_full_sync_at + pg_catalog.make_interval(secs => v_cooldown) <= v_now
    );

    UPDATE public.sync_rate_limits s
    SET window_started_at = v_next_window_start,
        window_request_count = v_next_count,
        last_full_sync_at = CASE WHEN v_full_due THEN v_now ELSE s.last_full_sync_at END,
        last_txn_sync_at = CASE WHEN p_has_txn_hint THEN v_now ELSE s.last_txn_sync_at END
    WHERE s.user_id = p_user_id;

    RETURN QUERY SELECT
        TRUE,
        v_full_due,
        0,
        CASE WHEN v_full_due THEN 'ok' ELSE 'cooldown_db_only' END::VARCHAR(32);
END;
$$;

REVOKE ALL ON FUNCTION public.check_sync_cooldown(uuid, boolean, integer, integer, integer)
    FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_sync_cooldown(uuid, boolean, integer, integer, integer)
    TO service_role;

-- ------------------------------------------------------------------------------
-- 3. Harden `apply_subscription_state` Against Stale Sync Snapshots
-- ------------------------------------------------------------------------------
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

    IF p_user_id IS NOT NULL THEN
        SELECT EXISTS(SELECT 1 FROM auth.users u WHERE u.id = p_user_id) INTO v_user_exists;
        IF v_user_exists THEN
            v_candidate_user_id := p_user_id;
        ELSE
            v_deleted_candidate_id := p_user_id;
        END IF;
    END IF;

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

    -- Guard sync snapshots older than stored last_paddle_updated_at when p_event_occurred_at IS NULL
    IF v_sub_found AND p_event_occurred_at IS NULL AND p_paddle_updated_at IS NOT NULL
       AND v_sub.last_paddle_updated_at IS NOT NULL
       AND p_paddle_updated_at < v_sub.last_paddle_updated_at THEN
        RETURN QUERY SELECT
            FALSE, 'stale_paddle_updated_ignored'::VARCHAR(48), v_sub_id,
            v_effective_user_id, v_sub.status,
            CASE WHEN v_ent_found THEN v_ent.status ELSE NULL END,
            FALSE;
        RETURN;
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

    IF v_effective_user_id IS NOT NULL THEN
        IF v_status = 'active' AND p_grant_entitlement THEN
            IF v_next_period_end IS NOT NULL AND v_next_period_end > v_now THEN
                IF v_ent_found AND v_ent.status = 'revoked' THEN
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

-- ------------------------------------------------------------------------------
-- 4. Harden `apply_purchase_and_adjustment` for Out-of-Order Adjustments & Paid Status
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
    v_has_preexisting_chargeback BOOLEAN := FALSE;
    v_has_preexisting_refund BOOLEAN := FALSE;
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

        UPDATE public.adjustments a
        SET purchase_id = v_txn_id,
            user_id = COALESCE(a.user_id, v_effective_user_id)
        WHERE a.transaction_id = v_txn_id
          AND a.purchase_id IS NULL;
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
