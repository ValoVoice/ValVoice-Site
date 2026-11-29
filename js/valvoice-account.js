/**
 * ValVoice Frontend — Entitlement-Driven Account & Membership Module
 *
 * Fetches authoritative membership state exclusively from backend endpoints:
 *   - GET /api/account
 *   - POST /api/entitlements/sync
 *
 * Never trusts client-side price selections, localStorage flags, or
 * unverified Paddle events to unlock premium access.
 *
 * Exposes window.ValVoiceAccount
 */

'use strict';

(function () {
  let _account = null;
  let _loading = false;
  let _error = null;
  let _dropdownOpen = false;
  let _boundGlobalClose = false;
  const _listeners = new Set();

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatDate(isoStr) {
    if (!isoStr) return null;
    try {
      const d = new Date(isoStr);
      if (Number.isNaN(d.getTime())) return null;
      return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
    } catch {
      return null;
    }
  }

  function formatMoney(cents, currency) {
    if (typeof cents !== 'number' || Number.isNaN(cents)) return null;
    const cur = (currency || 'USD').toUpperCase();
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency: cur }).format(cents / 100);
    } catch {
      return `${(cents / 100).toFixed(2)} ${cur}`;
    }
  }

  function subscribe(fn) {
    if (typeof fn === 'function') _listeners.add(fn);
    return () => _listeners.delete(fn);
  }

  function _notify() {
    renderHeaderAccount();
    renderPricingBanner();
    for (const fn of _listeners) {
      try {
        fn(getState());
      } catch (e) {
        console.error('[ValVoiceAccount] Listener error:', e);
      }
    }
  }

  function getState() {
    return {
      account: _account,
      loading: _loading,
      error: _error,
    };
  }

  function clear() {
    _account = null;
    _loading = false;
    _error = null;
    _dropdownOpen = false;
    _notify();
  }

  async function refreshAccount(opts = {}) {
    const auth = window.ValVoiceAuth;
    if (!auth || !auth.isAuthenticated()) {
      clear();
      return null;
    }

    const token = auth.getAccessToken();
    if (!token) {
      clear();
      return null;
    }

    _loading = true;
    _error = null;
    _notify();

    try {
      const endpoint = opts.sync ? '/api/entitlements/sync' : '/api/account';
      const fetchOpts = {
        method: opts.sync ? 'POST' : 'GET',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json',
        },
      };
      if (opts.sync && opts.transactionId) {
        fetchOpts.headers['Content-Type'] = 'application/json';
        fetchOpts.body = JSON.stringify({ transaction_id: opts.transactionId });
      }

      const resp = await fetch(endpoint, fetchOpts);
      const data = await resp.json().catch(() => ({}));

      if (!resp.ok) {
        if (resp.status === 401) {
          _account = null;
          _error = 'Session expired. Please sign in again.';
        } else {
          _error = data.error || `Unable to load membership (${resp.status})`;
        }
        return null;
      }

      _account = opts.sync ? (data.account || null) : data;
      _error = null;
      return _account;
    } catch (err) {
      _error = err.message || 'Network error while checking membership.';
      return null;
    } finally {
      _loading = false;
      _notify();
    }
  }

  function setAccount(nextAccount) {
    if (nextAccount && nextAccount.entitlement) {
      _account = nextAccount;
      _error = null;
      _notify();
    }
    return _account;
  }

  async function openBillingPortal(opts = {}) {
    const auth = window.ValVoiceAuth;
    const token = auth?.getAccessToken?.();
    if (!auth?.isAuthenticated?.() || !token) {
      throw new Error('Please sign in to access your billing portal.');
    }

    const payload = {
      action: opts.action || 'overview',
    };
    if (opts.subscriptionId) {
      payload.subscription_id = opts.subscriptionId;
    }

    const resp = await fetch('/api/billing/portal-session', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || `Unable to create billing portal session (${resp.status}).`);
    }
    if (!data.redirect_url || typeof data.redirect_url !== 'string' || !data.redirect_url.startsWith('https://')) {
      throw new Error('Payment provider returned an invalid billing portal URL.');
    }

    let popupWindow = null;
    try {
      popupWindow = window.open(data.redirect_url, '_blank', 'noopener,noreferrer');
    } catch {
      popupWindow = null;
    }

    return {
      redirectUrl: data.redirect_url,
      popupOpened: Boolean(popupWindow),
      action: data.action || payload.action,
      subscriptionId: data.subscription_id || null,
    };
  }

  async function cancelSubscription(opts = {}) {
    const auth = window.ValVoiceAuth;
    const token = auth?.getAccessToken?.();
    if (!auth?.isAuthenticated?.() || !token) {
      throw new Error('Please sign in to manage your subscription.');
    }

    const effectiveFrom = opts.effectiveFrom === 'immediately' ? 'immediately' : 'next_billing_period';
    const payload = { effective_from: effectiveFrom };
    if (opts.subscriptionId) {
      payload.subscription_id = opts.subscriptionId;
    }

    const resp = await fetch('/api/subscriptions/cancel', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      if (resp.status === 502 && data?.code === 'DB_SYNC_FAILED_AFTER_PADDLE_CANCEL') {
        await refreshAccount({ sync: true }).catch(() => null);
      }
      throw new Error(data.error || `Unable to cancel subscription (${resp.status}).`);
    }

    if (data.account) {
      setAccount(data.account);
    }
    await refreshAccount({ sync: false }).catch(() => null);
    return data;
  }

  function _getBadgeMeta(account) {
    if (!account || !account.entitlement) {
      return { text: 'SYNC', cls: 'vv-badge-loading', planLabel: 'Checking plan...' };
    }
    const ent = account.entitlement;
    if (ent.plan === 'lifetime') {
      return { text: 'LIFETIME', cls: 'vv-badge-lifetime', planLabel: 'Lifetime Member' };
    }
    if (ent.tier === 'pro') {
      if (ent.status === 'past_due') {
        return { text: 'PRO · PAST DUE', cls: 'vv-badge-warn', planLabel: ent.plan_label };
      }
      if (ent.status === 'canceled_at_period_end') {
        return { text: 'PRO · ENDING', cls: 'vv-badge-warn', planLabel: ent.plan_label };
      }
      return { text: 'PRO', cls: 'vv-badge-pro', planLabel: ent.plan_label };
    }
    if (ent.status === 'sync_pending') {
      return { text: 'SYNCING', cls: 'vv-badge-warn', planLabel: 'Free Plan · Sync Pending' };
    }
    return { text: 'FREE', cls: 'vv-badge-free', planLabel: 'Free Plan' };
  }

  function _getStatusSummaryText(account) {
    if (!account || !account.entitlement) return 'Verifying membership status...';
    const ent = account.entitlement;
    if (ent.plan === 'lifetime') {
      if (ent.has_separately_active_subscription) {
        return 'Permanent Lifetime access · Separate subscription active';
      }
      return ent.is_manual_grant
        ? 'Permanent access · Complimentary grant'
        : 'Permanent access · No renewal date';
    }
    if (ent.tier === 'pro') {
      if (ent.is_manual_grant && !account.subscription) {
        return 'Active · Complimentary Pro access';
      }
      const renewal = formatDate(ent.renewal_date);
      const accessEnd = formatDate(ent.access_end_date);
      if (ent.status === 'past_due') {
        return 'Payment requires attention · Grace period active';
      }
      if (ent.status === 'canceled_at_period_end') {
        return accessEnd ? `Canceled · Access ends ${accessEnd}` : 'Canceled at period end';
      }
      return renewal ? `Active · Renews ${renewal}` : 'Active subscription';
    }
    if (ent.status === 'sync_pending') return 'Payment received · Syncing entitlement';
    if (ent.status === 'expired') {
      const ended = formatDate(ent.ended_at);
      return ended ? `Previous Pro plan expired ${ended}` : 'Previous Pro plan expired';
    }
    if (ent.status === 'canceled') return 'Subscription canceled · Free tier active';
    if (ent.status === 'paused') return 'Subscription paused · Free tier active';
    if (ent.status === 'refunded' || ent.status === 'disputed') return 'Purchase refunded · Free tier active';
    return account.quota?.tracked_on_server && account.quota?.remaining !== null
      ? `${account.quota.remaining} / ${account.quota.weekly_limit} weekly messages left`
      : 'Free tier · Limited weekly usage';
  }

  function _bindDropdownOutsideClose() {
    if (_boundGlobalClose) return;
    _boundGlobalClose = true;
    document.addEventListener('click', (e) => {
      const indicator = document.getElementById('vv-auth-indicator');
      if (_dropdownOpen && indicator && !indicator.contains(e.target)) {
        _dropdownOpen = false;
        _syncDropdownVisibility();
      }
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && _dropdownOpen) {
        _dropdownOpen = false;
        _syncDropdownVisibility();
      }
    });
  }

  function _syncDropdownVisibility() {
    const dropdown = document.getElementById('vv-account-dropdown');
    const trigger = document.getElementById('vv-account-menu-trigger');
    if (dropdown) dropdown.style.display = _dropdownOpen ? 'block' : 'none';
    if (trigger) trigger.setAttribute('aria-expanded', _dropdownOpen ? 'true' : 'false');
  }

  function renderHeaderAccount() {
    const indicator = document.getElementById('vv-auth-indicator');
    const signInBtn = document.getElementById('vv-auth-signin-btn');
    const auth = window.ValVoiceAuth;
    const session = auth?.getSession?.();

    if (!indicator) return;

    if (!session?.user?.email) {
      indicator.style.display = 'none';
      if (signInBtn) signInBtn.style.display = 'inline-flex';
      const emailEl = document.getElementById('vv-auth-user-email');
      if (emailEl) emailEl.textContent = '';
      return;
    }

    if (signInBtn) signInBtn.style.display = 'none';
    indicator.style.display = 'flex';
    _bindDropdownOutsideClose();

    const email = _account?.user?.email || session.user.email;
    const displayId = _account?.user?.display_id || '';
    const badge = _getBadgeMeta(_account);
    const statusText = _loading && !_account ? 'Syncing membership...' : _getStatusSummaryText(_account);
    const mgmt = _account?.management;
    const isFree = !_account?.entitlement || _account.entitlement.tier !== 'pro';

    // Upgrade #vv-auth-indicator cleanly while keeping #vv-auth-user-email and #vv-auth-logout-btn IDs intact
    indicator.innerHTML = `
      <div class="vv-account-menu-wrap">
        <button type="button" id="vv-account-menu-trigger" class="vv-account-trigger" aria-expanded="${_dropdownOpen ? 'true' : 'false'}" aria-haspopup="menu" aria-label="Account menu for ${escapeHtml(email)}" title="Signed in as ${escapeHtml(email)}">
          <span class="vv-account-avatar" aria-hidden="true">${escapeHtml(email.charAt(0).toUpperCase())}</span>
          <span id="vv-auth-user-email" class="vv-auth-user-email">Account</span>
          <span id="vv-nav-plan-badge" class="vv-plan-badge ${badge.cls}">${escapeHtml(badge.text)}</span>
          <i class="fas fa-chevron-down vv-account-chevron" aria-hidden="true"></i>
        </button>
        <div id="vv-account-dropdown" class="vv-account-dropdown" role="menu" style="display:${_dropdownOpen ? 'block' : 'none'};">
          <div class="vv-dropdown-header">
            <div class="vv-dropdown-email-row">
              <span class="vv-dropdown-email">${escapeHtml(email)}</span>
              <span class="vv-plan-badge ${badge.cls}">${escapeHtml(badge.text)}</span>
            </div>
            <div class="vv-dropdown-meta">
              <span>${escapeHtml(badge.planLabel)}</span>
              ${displayId ? `<span class="vv-dropdown-dot">&bull;</span><code>${escapeHtml(displayId)}</code>` : ''}
            </div>
            <div class="vv-dropdown-status">${escapeHtml(statusText)}</div>
          </div>
          <div class="vv-dropdown-actions">
            <a href="/account" class="vv-menu-item" role="menuitem">
              <i class="fas fa-id-card"></i>
              <span>Account &amp; Membership</span>
            </a>
            ${isFree ? `
              <a href="/pricing.html#pricing-plans" class="vv-menu-item vv-menu-upgrade" role="menuitem">
                <i class="fas fa-bolt"></i>
                <span>Upgrade to Pro</span>
              </a>
            ` : ''}
            ${mgmt?.available ? `
              <button type="button" id="vv-menu-manage-btn" class="vv-menu-item" role="menuitem">
                <i class="fas fa-sliders-h"></i>
                <span>Manage Subscription</span>
              </button>
            ` : ''}
            <button type="button" id="vv-menu-refresh-btn" class="vv-menu-item" role="menuitem" ${_loading ? 'disabled' : ''}>
              <i class="fas fa-sync-alt ${_loading ? 'fa-spin' : ''}"></i>
              <span>${_loading ? 'Refreshing...' : 'Refresh Membership'}</span>
            </button>
          </div>
          <div class="vv-dropdown-footer">
            <button type="button" id="vv-auth-logout-btn" class="vv-menu-item vv-menu-danger" role="menuitem" title="Sign Out">
              <i class="fas fa-sign-out-alt"></i>
              <span>Sign Out</span>
            </button>
          </div>
        </div>
      </div>
    `;

    const trigger = document.getElementById('vv-account-menu-trigger');
    if (trigger) {
      trigger.addEventListener('click', (e) => {
        e.stopPropagation();
        const mainNav = document.getElementById('main-nav');
        if (mainNav && mainNav.classList.contains('active')) {
          mainNav.classList.remove('active');
          const toggleIcon = document.querySelector('#mobile-menu-toggle i');
          if (toggleIcon) {
            toggleIcon.classList.remove('fa-times');
            toggleIcon.classList.add('fa-bars');
          }
        }
        _dropdownOpen = !_dropdownOpen;
        _syncDropdownVisibility();
      });
    }

    const manageBtn = document.getElementById('vv-menu-manage-btn');
    if (manageBtn) {
      manageBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        if (manageBtn.disabled) return;
        manageBtn.disabled = true;
        try {
          const result = await openBillingPortal({
            action: 'overview',
            subscriptionId: mgmt?.subscription_id || null,
          });
          _dropdownOpen = false;
          _syncDropdownVisibility();
          if (!result.popupOpened && result.redirectUrl) {
            window.location.assign(result.redirectUrl);
          }
        } catch {
          _dropdownOpen = false;
          _syncDropdownVisibility();
          window.location.assign('/account');
        } finally {
          manageBtn.disabled = false;
        }
      });
    }

    const refreshBtn = document.getElementById('vv-menu-refresh-btn');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await refreshAccount({ sync: true });
      });
    }

    const logoutBtn = document.getElementById('vv-auth-logout-btn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        _dropdownOpen = false;
        await window.ValVoiceAuth?.signOut?.();
      });
    }
  }

  function renderPricingBanner() {
    const pricingSection = document.getElementById('pricing-plans') || document.getElementById('pricing');
    if (!pricingSection) return;
    const container = pricingSection.querySelector('.container');
    if (!container) return;

    let banner = document.getElementById('vv-pricing-member-banner');
    const auth = window.ValVoiceAuth;
    if (!auth?.isAuthenticated() || !_account?.entitlement) {
      if (banner) banner.remove();
      return;
    }

    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'vv-pricing-member-banner';
      banner.className = 'vv-pricing-member-banner';
      const grid = container.querySelector('.pricing-grid');
      if (grid) {
        container.insertBefore(banner, grid);
      } else {
        container.prepend(banner);
      }
    }

    const badge = _getBadgeMeta(_account);
    const statusText = _getStatusSummaryText(_account);
    banner.innerHTML = `
      <div class="vv-pricing-banner-left">
        <span class="vv-plan-badge ${badge.cls}">${escapeHtml(badge.text)}</span>
        <div>
          <strong>Current Membership: ${escapeHtml(badge.planLabel)}</strong>
          <span>${escapeHtml(statusText)}</span>
        </div>
      </div>
      <a href="/account" class="vv-pricing-banner-link">View Account Details <i class="fas fa-arrow-right"></i></a>
    `;
  }

  window.ValVoiceAccount = {
    refreshAccount,
    setAccount,
    openBillingPortal,
    cancelSubscription,
    getState,
    clear,
    subscribe,
    renderHeaderAccount,
    renderPricingBanner,
    formatDate,
    formatMoney,
    escapeHtml,
  };
})();
