/**
 * ValVoice Frontend — Supabase Email OTP Authentication Module
 *
 * Provides sign-in, OTP verification, session management, and logout.
 * Integrates with window.ValVoiceAccount for entitlement-driven header UI.
 *
 * Exposes window.ValVoiceAuth
 */

'use strict';

(function () {
  /** @type {import('@supabase/supabase-js').SupabaseClient | null} */
  let _client = null;
  let _config = null;
  let _session = null;
  let _pendingEmail = null;
  let _initPromise = null;
  let _onAuthSuccess = null;

  // ─── Initialisation ──────────────────────────────────────────────────

  function init() {
    if (_initPromise) return _initPromise;
    _initPromise = _doInit();
    return _initPromise;
  }

  async function _doInit() {
    try {
      _ensureModalMarkup();
      _bindModalEvents();

      const resp = await fetch('/api/config');
      if (!resp.ok) throw new Error('Failed to fetch configuration');
      _config = await resp.json();

      if (!window.supabase?.createClient) {
        throw new Error('Supabase JS SDK not loaded');
      }

      _client = window.supabase.createClient(_config.supabaseUrl, _config.supabaseAnonKey);

      const { data } = await _client.auth.getSession();
      _session = data?.session || null;

      _client.auth.onAuthStateChange((_event, session) => {
        const prevUid = _session?.user?.id || null;
        const nextUid = session?.user?.id || null;
        _session = session;
        _updateAuthUI();
        if (window.ValVoiceAccount) {
          if (nextUid && nextUid !== prevUid) {
            window.ValVoiceAccount.refreshAccount().catch(() => {});
          } else if (!nextUid) {
            window.ValVoiceAccount.clear();
          }
        }
      });

      _updateAuthUI();
      if (_session?.access_token && window.ValVoiceAccount) {
        window.ValVoiceAccount.refreshAccount().catch(() => {});
      }
      return _config;
    } catch (err) {
      console.error('[ValVoiceAuth] Init failed:', err.message);
      _initPromise = null;
      throw err;
    }
  }

  // ─── OTP Sign-In ─────────────────────────────────────────────────────

  async function signInWithOtp(email) {
    await init();
    email = email.trim().toLowerCase();
    if (!email || !email.includes('@')) {
      throw new Error('Please enter a valid email address');
    }

    const { error } = await _client.auth.signInWithOtp({
      email,
      options: { shouldCreateUser: true },
    });

    if (error) throw _friendlyError(error);
    _pendingEmail = email;
  }

  async function verifyOtp(token) {
    await init();
    if (!_pendingEmail) throw new Error('No pending OTP verification');

    token = token.trim();
    if (!/^\d{6}$/.test(token)) {
      throw new Error('Please enter a valid 6-digit code');
    }

    const { data, error } = await _client.auth.verifyOtp({
      email: _pendingEmail,
      token,
      type: 'email',
    });

    if (error) throw _friendlyError(error);
    _session = data?.session || null;
    _pendingEmail = null;
    _updateAuthUI();
    if (_session?.access_token && window.ValVoiceAccount) {
      window.ValVoiceAccount.refreshAccount().catch(() => {});
    }
    _hideModal();
    return _session;
  }

  async function resendOtp() {
    if (!_pendingEmail) throw new Error('No pending email to resend to');
    return signInWithOtp(_pendingEmail);
  }

  // ─── Session Helpers ─────────────────────────────────────────────────

  function getSession() { return _session; }

  function getAccessToken() { return _session?.access_token || null; }

  function getUser() { return _session?.user || null; }

  function isAuthenticated() { return !!_session?.access_token; }

  async function signOut() {
    if (_client) {
      await _client.auth.signOut({ scope: 'local' });
    }
    _session = null;
    if (window.ValVoiceAccount) {
      window.ValVoiceAccount.clear();
    }
    _updateAuthUI();
  }

  function getConfig() { return _config; }

  // ─── Error Mapping ───────────────────────────────────────────────────

  function _friendlyError(err) {
    const msg = err.message || '';
    if (msg.includes('rate') || msg.includes('429')) {
      return new Error('Too many requests. Please wait a moment and try again.');
    }
    if (msg.includes('expired') || msg.includes('invalid')) {
      return new Error('Invalid or expired code. Please check and try again.');
    }
    if (msg.includes('network') || msg.includes('fetch')) {
      return new Error('Network error. Please check your connection.');
    }
    return new Error(msg || 'Authentication error. Please try again.');
  }

  // ─── Auth Modal UI ──────────────────────────────────────────────────

  function _ensureModalMarkup() {
    if (document.getElementById('vv-auth-modal')) return;
    const wrapper = document.createElement('div');
    wrapper.innerHTML = `
      <div id="vv-auth-modal" class="vv-auth-modal" style="display:none;">
        <div class="vv-auth-backdrop"></div>
        <div class="vv-auth-dialog">
          <button class="vv-auth-close" aria-label="Close">&times;</button>
          <div class="vv-auth-logo">
            <img src="/logo.png" alt="ValVoice" height="36">
            <span>ValVoice</span>
          </div>
          <div id="vv-auth-step-email" class="vv-auth-step">
            <h3>Sign In to ValVoice</h3>
            <p>Enter your email to receive a verification code.</p>
            <div class="vv-auth-field">
              <input type="email" id="vv-auth-email" placeholder="you@example.com" autocomplete="email">
            </div>
            <button id="vv-auth-send-btn" class="btn-val-primary vv-auth-btn">Send Code</button>
          </div>
          <div id="vv-auth-step-otp" class="vv-auth-step" style="display:none;">
            <h3>Enter Verification Code</h3>
            <p>We sent a 6-digit code to <strong id="vv-auth-email-display"></strong></p>
            <div class="vv-auth-field">
              <input type="text" id="vv-auth-otp" placeholder="000000" maxlength="6" inputmode="numeric" autocomplete="one-time-code">
            </div>
            <button id="vv-auth-verify-btn" class="btn-val-primary vv-auth-btn">Verify</button>
            <div class="vv-auth-resend">
              <button id="vv-auth-resend-btn" class="vv-auth-link-btn">Resend Code</button>
              <span> &middot; </span>
              <button id="vv-auth-back-btn" class="vv-auth-link-btn">Use different email</button>
            </div>
          </div>
          <div id="vv-auth-error" class="vv-auth-error" style="display:none;"></div>
          <div id="vv-auth-loading" class="vv-auth-loading" style="display:none;">
            <div class="vv-auth-spinner"></div>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(wrapper.firstElementChild);
  }

  function showModal(callback) {
    _ensureModalMarkup();
    _bindModalEvents();
    _onAuthSuccess = callback || null;
    const modal = document.getElementById('vv-auth-modal');
    if (!modal) return;
    modal.style.display = 'flex';
    _showStep('email');
    _clearError();
    document.body.style.overflow = 'hidden';

    setTimeout(() => {
      const emailInput = document.getElementById('vv-auth-email');
      if (emailInput) emailInput.focus();
    }, 100);
  }

  function _hideModal() {
    const modal = document.getElementById('vv-auth-modal');
    if (modal) modal.style.display = 'none';
    document.body.style.overflow = '';
    _setLoading(false);

    if (_onAuthSuccess && _session) {
      const cb = _onAuthSuccess;
      _onAuthSuccess = null;
      cb(_session);
    }
  }

  function _showStep(step) {
    const emailStep = document.getElementById('vv-auth-step-email');
    const otpStep = document.getElementById('vv-auth-step-otp');
    if (emailStep) emailStep.style.display = step === 'email' ? 'block' : 'none';
    if (otpStep) otpStep.style.display = step === 'otp' ? 'block' : 'none';
  }

  function _showError(msg, isSuccess = false) {
    const el = document.getElementById('vv-auth-error');
    if (el) {
      el.textContent = msg;
      el.style.color = isSuccess ? '#10b981' : '#ff8c95';
      el.style.display = 'block';
    }
  }

  function _clearError() {
    const el = document.getElementById('vv-auth-error');
    if (el) {
      el.textContent = '';
      el.style.color = '#ff8c95';
      el.style.display = 'none';
    }
  }

  function _setLoading(on) {
    const el = document.getElementById('vv-auth-loading');
    if (el) el.style.display = on ? 'flex' : 'none';
    document.querySelectorAll('.vv-auth-btn').forEach(btn => { btn.disabled = on; });
  }

  function _updateAuthUI() {
    if (window.ValVoiceAccount?.renderHeaderAccount) {
      window.ValVoiceAccount.renderHeaderAccount();
      return;
    }

    const indicator = document.getElementById('vv-auth-indicator');
    const signInBtn = document.getElementById('vv-auth-signin-btn');
    const emailEl = document.getElementById('vv-auth-user-email');
    if (!indicator) return;

    if (_session?.user?.email) {
      indicator.style.display = 'flex';
      indicator.title = `Signed in as ${_session.user.email}`;
      if (signInBtn) signInBtn.style.display = 'none';
      if (emailEl) emailEl.textContent = 'Account';
    } else {
      indicator.style.display = 'none';
      indicator.removeAttribute('title');
      if (signInBtn) signInBtn.style.display = 'inline-flex';
      if (emailEl) emailEl.textContent = '';
    }
  }

  // ─── Bind Modal Events ──────────────────────────────────────────────

  let _eventsBound = false;
  function _bindModalEvents() {
    if (_eventsBound) return;
    const modal = document.getElementById('vv-auth-modal');
    if (!modal) return;
    _eventsBound = true;

    const closeBtn = modal.querySelector('.vv-auth-close');
    if (closeBtn) closeBtn.addEventListener('click', _hideModal);

    const backdrop = modal.querySelector('.vv-auth-backdrop');
    if (backdrop) backdrop.addEventListener('click', _hideModal);

    const sendBtn = document.getElementById('vv-auth-send-btn');
    if (sendBtn) {
      sendBtn.addEventListener('click', async () => {
        const email = document.getElementById('vv-auth-email')?.value;
        if (!email) return _showError('Please enter your email address');
        _clearError();
        _setLoading(true);
        try {
          await signInWithOtp(email);
          _setLoading(false);
          _showStep('otp');
          const display = document.getElementById('vv-auth-email-display');
          if (display) display.textContent = email;
          setTimeout(() => {
            const otpInput = document.getElementById('vv-auth-otp');
            if (otpInput) otpInput.focus();
          }, 100);
        } catch (err) {
          _setLoading(false);
          _showError(err.message);
        }
      });
    }

    const emailInput = document.getElementById('vv-auth-email');
    if (emailInput) {
      emailInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          sendBtn?.click();
        }
      });
    }

    const verifyBtn = document.getElementById('vv-auth-verify-btn');
    if (verifyBtn) {
      verifyBtn.addEventListener('click', async () => {
        const code = document.getElementById('vv-auth-otp')?.value;
        if (!code) return _showError('Please enter the 6-digit code');
        _clearError();
        _setLoading(true);
        try {
          await verifyOtp(code);
          _setLoading(false);
        } catch (err) {
          _setLoading(false);
          _showError(err.message);
        }
      });
    }

    const otpInput = document.getElementById('vv-auth-otp');
    if (otpInput) {
      otpInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          verifyBtn?.click();
        }
      });
    }

    const resendBtn = document.getElementById('vv-auth-resend-btn');
    if (resendBtn) {
      resendBtn.addEventListener('click', async () => {
        _clearError();
        _setLoading(true);
        try {
          await resendOtp();
          _setLoading(false);
          _showError('New code sent! Check your email.', true);
          setTimeout(() => { _clearError(); }, 4000);
        } catch (err) {
          _setLoading(false);
          _showError(err.message);
        }
      });
    }

    const backBtn = document.getElementById('vv-auth-back-btn');
    if (backBtn) {
      backBtn.addEventListener('click', () => {
        _pendingEmail = null;
        _clearError();
        _showStep('email');
        const otpField = document.getElementById('vv-auth-otp');
        if (otpField) otpField.value = '';
      });
    }

    const logoutBtn = document.getElementById('vv-auth-logout-btn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async () => {
        await signOut();
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        const m = document.getElementById('vv-auth-modal');
        if (m && m.style.display !== 'none') _hideModal();
      }
    });
  }

  // ─── Auto-Init on DOM Ready ─────────────────────────────────────────

  function _onReady() {
    _bindModalEvents();
    init().catch(() => {});
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', _onReady);
  } else {
    _onReady();
  }

  window.ValVoiceAuth = {
    init,
    signInWithOtp,
    verifyOtp,
    resendOtp,
    getSession,
    getAccessToken,
    getUser,
    isAuthenticated,
    signOut,
    showModal,
    getConfig,
  };
})();
