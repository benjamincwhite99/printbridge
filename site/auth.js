// FotosCraft Auth — wraps Supabase Auth; no-ops gracefully when DB not configured.

const auth = (() => {
  const client = window.db?._client || null;
  let _currentUser = null;
  let _changeListeners = [];
  let _pendingCallback = null;

  // ── State ─────────────────────────────────────────────────────────────────

  function getUser() { return _currentUser; }

  function onAuthChange(fn) { _changeListeners.push(fn); }

  function _emit(user) {
    _currentUser = user;
    _changeListeners.forEach((fn) => fn(user));
    _updateHeader(user);
  }

  // ── Core auth actions ─────────────────────────────────────────────────────

  async function signIn(email, password) {
    if (!client) return { error: { message: "Supabase not configured." } };
    const { data, error } = await client.auth.signInWithPassword({ email, password });
    if (!error) _emit(data.user);
    return { data, error };
  }

  async function signUp(email, password) {
    if (!client) return { error: { message: "Supabase not configured." } };
    const { data, error } = await client.auth.signUp({ email, password });
    if (!error && data.user) _emit(data.user);
    return { data, error };
  }

  async function signOut() {
    if (!client) return;
    await client.auth.signOut();
    _emit(null);
  }

  // Guard: run callback if signed in, else open auth modal and queue it
  function requireAuth(callback) {
    if (_currentUser) { callback(); return; }
    _pendingCallback = callback;
    openModal();
  }

  // ── Header update ─────────────────────────────────────────────────────────

  function _updateHeader(user) {
    const btn = document.getElementById("nav-auth-btn");
    const chip = document.getElementById("nav-user-chip");
    if (!btn) return;

    if (user) {
      btn.hidden = true;
      if (chip) {
        chip.hidden = false;
        const label = chip.querySelector(".nav-user-label");
        if (label) {
          label.textContent = user.email.split("@")[0];
          label.title = user.email;
        }
      }
    } else {
      btn.hidden = false;
      if (chip) chip.hidden = true;
    }
  }

  // ── Modal ─────────────────────────────────────────────────────────────────

  function _ensureModal() {
    if (document.getElementById("auth-modal")) return;

    const overlay = document.createElement("div");
    overlay.id = "auth-overlay";
    overlay.className = "auth-overlay";
    overlay.addEventListener("click", closeModal);

    const modal = document.createElement("div");
    modal.id = "auth-modal";
    modal.className = "auth-modal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    // Name the dialog with its own visible heading rather than a separate
    // aria-label, so what a screen reader announces is what is on screen.
    modal.setAttribute("aria-labelledby", "auth-modal-title");

    modal.innerHTML = `
      <button class="auth-close" id="auth-close" aria-label="Close">&#x2715;</button>
      <p class="signal-label" style="margin-bottom:0.5rem">Account</p>
      <h2 id="auth-modal-title" style="margin:0 0 1.5rem;">Sign in to FotosCraft</h2>

      <div class="auth-tabs" role="tablist">
        <button class="auth-tab is-active" data-tab="signin" role="tab" aria-selected="true">Sign in</button>
        <button class="auth-tab" data-tab="signup" role="tab" aria-selected="false">Create account</button>
      </div>

      <p class="auth-error" id="auth-error" hidden></p>
      <p class="auth-success" id="auth-success" hidden></p>

      <form class="auth-form" id="auth-form" novalidate>
        <div class="auth-field">
          <label for="auth-email">Email</label>
          <input type="email" id="auth-email" autocomplete="email" placeholder="you@example.com" required>
        </div>
        <div class="auth-field">
          <label for="auth-password">Password</label>
          <input type="password" id="auth-password" autocomplete="current-password" placeholder="8+ characters" required minlength="8">
        </div>
        <button type="submit" class="button button-primary auth-submit" id="auth-submit">Sign in</button>
      </form>

      <p class="auth-note" id="auth-note">
        New to FotosCraft? <button class="auth-link" data-tab="signup">Create an account</button>
      </p>
    `;

    document.body.appendChild(overlay);
    document.body.appendChild(modal);

    // Tab switching
    let activeTab = "signin";
    modal.querySelectorAll("[data-tab]").forEach((el) => {
      el.addEventListener("click", () => {
        const tab = el.dataset.tab;
        if (tab === activeTab) return;
        activeTab = tab;
        modal.querySelectorAll(".auth-tab").forEach((t) => {
          t.classList.toggle("is-active", t.dataset.tab === tab);
          t.setAttribute("aria-selected", t.dataset.tab === tab ? "true" : "false");
        });
        const submit = document.getElementById("auth-submit");
        const note = document.getElementById("auth-note");
        const pwInput = document.getElementById("auth-password");
        // The heading names the dialog for screen readers (aria-labelledby), so
        // leaving it on "Sign in" while the form says "Create account" misnames
        // the dialog as well as reading wrong.
        const title = document.getElementById("auth-modal-title");
        if (tab === "signin") {
          if (title) title.textContent = "Sign in to FotosCraft";
          submit.textContent = "Sign in";
          pwInput.autocomplete = "current-password";
          note.innerHTML = `New to FotosCraft? <button class="auth-link" data-tab="signup">Create an account</button>`;
        } else {
          if (title) title.textContent = "Create your FotosCraft account";
          submit.textContent = "Create account";
          pwInput.autocomplete = "new-password";
          note.innerHTML = `Already have an account? <button class="auth-link" data-tab="signin">Sign in</button>`;
        }
        // Re-wire inline tab links
        note.querySelectorAll("[data-tab]").forEach((l) => {
          l.addEventListener("click", () => l.closest("[data-tab]") || modal.querySelector(`[data-tab="${l.dataset.tab}"].auth-tab`)?.click());
        });
        _clearMessages();
      });
    });

    // Form submit
    document.getElementById("auth-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const email    = document.getElementById("auth-email").value.trim();
      const password = document.getElementById("auth-password").value;
      const btn      = document.getElementById("auth-submit");
      _clearMessages();

      // The form is `novalidate` so the errors render in #auth-error rather
      // than in browser bubbles — which also means the `required`, `type=email`
      // and `minlength="8"` attributes below never fire. They read like a
      // password policy and enforced nothing: a 6-character password was
      // accepted in production. Checked here instead, and only for signup —
      // sign-in must keep working for accounts created before this.
      //
      // This is UX, NOT the control. /auth/v1/signup is callable directly, so
      // the real minimum is the one in the Supabase dashboard
      // (Authentication → Policies). verify-security.sh #26 asserts that one.
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        _showError("Enter a valid email address.");
        return;
      }
      if (activeTab === "signup" && password.length < 8) {
        _showError("Password must be at least 8 characters.");
        return;
      }

      btn.disabled = true;
      btn.textContent = activeTab === "signin" ? "Signing in…" : "Creating account…";

      const result = activeTab === "signin"
        ? await signIn(email, password)
        : await signUp(email, password);

      btn.disabled = false;
      btn.textContent = activeTab === "signin" ? "Sign in" : "Create account";

      if (result.error) {
        _showError(result.error.message);
      } else if (activeTab === "signup" && !result.data?.session) {
        _showSuccess("Check your email for a confirmation link.");
      } else {
        closeModal();
        if (_pendingCallback) { const cb = _pendingCallback; _pendingCallback = null; cb(); }
      }
    });

    document.getElementById("auth-close").addEventListener("click", closeModal);

    // Escape closes; Tab cycles inside the dialog. Without the cycle, Tab walked
    // straight out of the modal into the page behind the scrim after three stops
    // and there was no way back except shift-tabbing the whole document.
    modal.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { closeModal(); return; }
      if (e.key !== "Tab") return;
      const stops = [...modal.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'
      )].filter((el) => el.offsetParent !== null);
      if (!stops.length) return;
      const first = stops[0];
      const last  = stops[stops.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    });
  }

  function _showError(msg) {
    const el = document.getElementById("auth-error");
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
  }

  function _showSuccess(msg) {
    const el = document.getElementById("auth-success");
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
  }

  function _clearMessages() {
    const err = document.getElementById("auth-error");
    const ok  = document.getElementById("auth-success");
    if (err) { err.hidden = true; err.textContent = ""; }
    if (ok)  { ok.hidden  = true; ok.textContent  = ""; }
  }

  let _opener = null;

  function openModal() {
    _ensureModal();
    _opener = document.activeElement;
    document.getElementById("auth-overlay").classList.add("is-open");
    document.getElementById("auth-modal").classList.add("is-open");
    document.body.style.overflow = "hidden";
    _setPageInert(true);
    document.getElementById("auth-email")?.focus();
  }

  function closeModal() {
    const overlay = document.getElementById("auth-overlay");
    const modal   = document.getElementById("auth-modal");
    if (overlay) overlay.classList.remove("is-open");
    if (modal)   modal.classList.remove("is-open");
    document.body.style.overflow = "";
    _setPageInert(false);
    // Return focus where it came from, so closing does not dump the caret at
    // the top of the document.
    if (_opener?.isConnected) _opener.focus();
    _opener = null;
  }

  // The overlay and modal are appended to <body>, so everything else that is a
  // direct child of <body> is "the page behind". inert takes it out of both the
  // tab order and the accessibility tree in one attribute.
  function _setPageInert(on) {
    for (const el of document.body.children) {
      if (el.id === "auth-overlay" || el.id === "auth-modal") continue;
      if (on) el.setAttribute("inert", "");
      else el.removeAttribute("inert");
    }
  }

  // ── Init ──────────────────────────────────────────────────────────────────

  function _injectHeaderElements() {
    // Sign-in button (always present in HTML via nav-auth-btn, but add user chip dynamically)
    const header = document.querySelector(".site-header");
    if (!header || document.getElementById("nav-user-chip")) return;

    const chip = document.createElement("div");
    chip.id = "nav-user-chip";
    chip.className = "nav-user-chip";
    chip.hidden = true;
    // The name IS the account link — a separate "My account" cell restated it
    // and cost 118px of the title block, which is what squeezed the name.
    chip.innerHTML = `<a href="dashboard.html" class="nav-account nav-user-label"></a><button class="nav-signout" id="nav-signout">Sign out</button>`;
    // Insert before .nav-cta
    const cta = header.querySelector(".nav-cta");
    header.insertBefore(chip, cta || null);

    document.getElementById("nav-signout").addEventListener("click", signOut);
  }

  document.addEventListener("DOMContentLoaded", async () => {
    _injectHeaderElements();

    // Wire sign-in button
    const btn = document.getElementById("nav-auth-btn");
    if (btn) btn.addEventListener("click", openModal);

    if (!client) return;

    // Restore session
    const { data } = await client.auth.getSession();
    if (data?.session?.user) _emit(data.session.user);

    // Listen for auth state changes
    client.auth.onAuthStateChange((_event, session) => {
      _emit(session?.user || null);
    });
  });

  return { getUser, onAuthChange, signIn, signUp, signOut, requireAuth, openModal, closeModal };
})();

window.auth = auth;
