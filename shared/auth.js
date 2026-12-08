/**
 * Weber Workspace · 全站統一登入條與身份模組 (shared/auth.js)
 *
 * 引入方式：
 *   <script defer src="./shared/auth.js" data-mount="#weberAuthMount" data-privacy-url="./privacy.html"></script>
 *
 * 設計重點：
 * - 配合同網域 Auth Worker (/api/auth/*) 與 HttpOnly Cookie 實現一次登入、全站通用，解決 iOS Safari 跨站限制
 * - 支援雙入口：Google OAuth (整頁 Redirect + drive.file) 與 Oracle 私人伺服器帳密 (免 Google 家庭成員可用)
 * - 偵測 LINE / FB / IG / Threads / WeChat 內建瀏覽器並引導改用 Safari / Chrome
 * - 若 Auth Worker 尚未部署或裝置離線，自動優雅降級為本機離線模式，不影響現有功能運作
 */
(function initWeberAuthModule() {
  'use strict';

  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  if (window.WeberAuth && window.WeberAuth.__initialized) return;

  var scriptEl = document.currentScript;
  var config = {
    mountSelector: (scriptEl && scriptEl.dataset && scriptEl.dataset.mount) || '#weberAuthMount',
    privacyUrl: (scriptEl && scriptEl.dataset && scriptEl.dataset.privacyUrl) || './privacy.html',
    apiBase: String((scriptEl && scriptEl.dataset && scriptEl.dataset.apiBase) || '/api/auth').replace(/\/+$/, '')
  };

  var state = {
    initialized: false,
    loading: true,
    serviceAvailable: false,
    authenticated: false,
    provider: null,
    user: null,
    scopes: [],
    storages: [],
    expiresAt: null,
    providers: { google: false, oracle: false },
    authNotice: null
  };

  var listeners = new Set();
  var dialogEl = null;
  var mountBtnEl = null;
  var pwdMaskType = '';

  function escapeHtml(val) {
    return String(val == null ? '' : val)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeAvatarUrl(url) {
    var s = String(url || '').trim();
    return /^https?:\/\//i.test(s) ? s : '';
  }

  function isInAppWebView(uaOverride) {
    var ua = typeof uaOverride === 'string' ? uaOverride : ((typeof navigator !== 'undefined' && navigator.userAgent) || '');
    return /Line\/|FBAN|FBAV|Instagram|MicroMessenger|Threads/i.test(ua);
  }

  function getCleanReturnTo() {
    try {
      var u = new URL(window.location.href);
      u.searchParams.delete('auth');
      u.searchParams.delete('auth_error');
      return (u.pathname || '/') + u.search + u.hash;
    } catch (_) {
      return '/';
    }
  }

  function consumeAuthQueryNotice() {
    try {
      var u = new URL(window.location.href);
      var authFlag = u.searchParams.get('auth');
      var authErr = u.searchParams.get('auth_error');
      if (!authFlag && !authErr) return;

      if (authFlag === 'ok') {
        state.authNotice = { type: 'success', message: '已完成帳號登入，現在可直接使用跨裝置雲端同步。' };
      } else if (authErr) {
        var errMap = {
          cancelled: '已取消 Google 登入流程。',
          invalid_state: '登入驗證狀態已逾時或無效，請再試一次。',
          token_exchange_failed: 'Google 授權換票失敗，請稍後再試或檢查設定。',
          userinfo_failed: '無法讀取 Google 帳號資訊，請確認網路後再試。'
        };
        state.authNotice = {
          type: 'error',
          message: errMap[authErr] || '登入流程未完成，請再試一次。'
        };
      }

      u.searchParams.delete('auth');
      u.searchParams.delete('auth_error');
      if (window.history && typeof window.history.replaceState === 'function') {
        window.history.replaceState({}, '', u.pathname + u.search + u.hash);
      }
    } catch (_) {}
  }

  function copyTextFallback(text) {
    var prevFocus = document.activeElement;
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;inset-block-start:0;opacity:0;pointer-events:none';
    document.body.appendChild(ta);
    ta.select();
    try {
      return document.execCommand('copy');
    } catch (_) {
      return false;
    } finally {
      ta.remove();
      if (prevFocus && typeof prevFocus.focus === 'function') {
        try { prevFocus.focus({ preventScroll: true }); } catch (_) {}
      }
    }
  }

  async function copyCurrentUrlSafe() {
    var url = window.location.href;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(url);
        return true;
      } catch (_) {}
    }
    return copyTextFallback(url);
  }

  function notifyListeners() {
    var snap = getState();
    listeners.forEach(function (fn) {
      try { fn(snap); } catch (_) {}
    });
  }

  function injectStyles() {
    if (document.getElementById('wbAuthStyles')) return;
    var style = document.createElement('style');
    style.id = 'wbAuthStyles';
    style.textContent = [
      ':root {',
      '  --wb-bg: #ffffff;',
      '  --wb-bg-soft: #f8fafc;',
      '  --wb-border: #e2e8f0;',
      '  --wb-text: #0f172a;',
      '  --wb-muted: #64748b;',
      '  --wb-accent: #4f46e5;',
      '  --wb-accent-hover: #4338ca;',
      '  --wb-warn-bg: #fffbeb;',
      '  --wb-warn-border: #fcd34d;',
      '  --wb-warn-text: #92400e;',
      '}',
      'html.dark {',
      '  --wb-bg: #0f172a;',
      '  --wb-bg-soft: #1e293b;',
      '  --wb-border: #334155;',
      '  --wb-text: #f1f5f9;',
      '  --wb-muted: #94a3b8;',
      '  --wb-accent: #6366f1;',
      '  --wb-accent-hover: #4f46e5;',
      '  --wb-warn-bg: rgba(120, 53, 15, 0.35);',
      '  --wb-warn-border: rgba(245, 158, 11, 0.45);',
      '  --wb-warn-text: #fde68a;',
      '}',
      '@media (prefers-color-scheme: dark) {',
      '  html:not(.light) {',
      '    --wb-bg: #0f172a;',
      '    --wb-bg-soft: #1e293b;',
      '    --wb-border: #334155;',
      '    --wb-text: #f1f5f9;',
      '    --wb-muted: #94a3b8;',
      '  }',
      '}',
      '.wb-auth-trigger {',
      '  display: inline-flex; align-items: center; gap: 0.5rem;',
      '  min-width: 44px; min-height: 44px; padding: 0.5rem 0.9rem;',
      '  border-radius: 1rem; border: 1px solid var(--wb-border);',
      '  background: var(--wb-bg-soft); color: var(--wb-text);',
      '  font-size: 0.75rem; font-weight: 700; line-height: 1.2;',
      '  cursor: pointer; transition: background-color 0.18s ease, border-color 0.18s ease;',
      '  white-space: nowrap;',
      '}',
      '.wb-auth-trigger:hover { border-color: var(--wb-accent); }',
      '.wb-auth-dot { width: 8px; height: 8px; border-radius: 9999px; flex: none; background: #94a3b8; }',
      '.wb-auth-dot.online { background: #10b981; box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.18); }',
      '.wb-auth-dot.ready { background: #6366f1; }',
      'dialog.wb-auth-dialog {',
      '  width: min(440px, calc(100vw - 2rem)); max-width: 100%; max-height: 90dvh;',
      '  margin: auto; padding: 0; border-radius: 1.5rem;',
      '  border: 1px solid var(--wb-border); background: var(--wb-bg); color: var(--wb-text);',
      '  box-shadow: 0 24px 48px -12px rgba(15, 23, 42, 0.35); overflow-y: auto;',
      '}',
      'dialog.wb-auth-dialog:modal { overscroll-behavior: contain; }',
      'dialog.wb-auth-dialog::backdrop {',
      '  overflow: hidden; overscroll-behavior: contain;',
      '  background: rgba(15, 23, 42, 0.58); backdrop-filter: blur(4px);',
      '}',
      '.wb-auth-card { padding: 1.25rem; display: flex; flex-direction: column; gap: 1rem; }',
      '.wb-auth-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 0.75rem; }',
      '.wb-auth-title { margin: 0; font-size: 1.05rem; font-weight: 800; line-height: 1.3; }',
      '.wb-auth-sub { margin: 0.25rem 0 0; font-size: 0.75rem; color: var(--wb-muted); line-height: 1.45; }',
      '.wb-auth-close {',
      '  min-width: 40px; min-height: 40px; border-radius: 0.75rem; border: 1px solid transparent;',
      '  background: transparent; color: var(--wb-muted); font-size: 1rem; font-weight: 700;',
      '  cursor: pointer; display: inline-flex; align-items: center; justify-content: center; flex: none;',
      '}',
      '.wb-auth-close:hover { background: var(--wb-bg-soft); color: var(--wb-text); }',
      '.wb-auth-box { padding: 0.9rem; border-radius: 1rem; border: 1px solid var(--wb-border); background: var(--wb-bg-soft); display: flex; flex-direction: column; gap: 0.65rem; }',
      '.wb-auth-warn { padding: 0.85rem; border-radius: 1rem; border: 1px solid var(--wb-warn-border); background: var(--wb-warn-bg); color: var(--wb-warn-text); font-size: 0.75rem; line-height: 1.5; display: flex; flex-direction: column; gap: 0.5rem; }',
      '.wb-auth-btn {',
      '  width: 100%; min-height: 44px; padding: 0.6rem 0.95rem; border-radius: 0.85rem;',
      '  border: 1px solid var(--wb-border); background: var(--wb-bg); color: var(--wb-text);',
      '  font-size: 0.82rem; font-weight: 700; cursor: pointer;',
      '  display: inline-flex; align-items: center; justify-content: center; gap: 0.5rem;',
      '  transition: background-color 0.15s ease, opacity 0.15s ease;',
      '}',
      '.wb-auth-btn.primary { background: var(--wb-accent); border-color: var(--wb-accent); color: #ffffff; }',
      '.wb-auth-btn.primary:hover:not(:disabled) { background: var(--wb-accent-hover); }',
      '.wb-auth-btn.danger { background: rgba(244, 63, 94, 0.1); border-color: rgba(244, 63, 94, 0.35); color: #e11d48; }',
      '.wb-auth-btn:disabled { opacity: 0.55; cursor: not-allowed; }',
      '.wb-auth-field { display: flex; flex-direction: column; gap: 0.3rem; }',
      '.wb-auth-label { font-size: 0.75rem; font-weight: 700; color: var(--wb-text); }',
      '.wb-auth-input-wrap { position: relative; display: flex; align-items: center; }',
      '.wb-auth-input {',
      '  width: 100%; min-height: 42px; padding: 0.5rem 0.75rem; border-radius: 0.75rem;',
      '  border: 1px solid var(--wb-border); background: var(--wb-bg); color: var(--wb-text);',
      '  font-size: 0.82rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace;',
      '}',
      '.wb-auth-input.with-toggle { padding-inline-end: 3rem; }',
      '.wb-auth-toggle {',
      '  position: absolute; inset-inline-end: 0.25rem; min-width: 36px; min-height: 36px;',
      '  border: none; border-radius: 0.6rem; background: transparent; color: var(--wb-muted);',
      '  font-size: 0.72rem; font-weight: 700; cursor: pointer;',
      '}',
      '.wb-auth-toggle:hover { background: var(--wb-bg-soft); color: var(--wb-text); }',
      '.wb-auth-status { min-height: 1.15rem; font-size: 0.75rem; font-weight: 600; margin: 0; }',
      '.wb-auth-status.error { color: #e11d48; }',
      '.wb-auth-status.success { color: #059669; }',
      'html.dark .wb-auth-status.success { color: #34d399; }',
      '.wb-auth-tags { display: flex; flex-wrap: wrap; gap: 0.35rem; }',
      '.wb-auth-tag { font-size: 0.7rem; font-weight: 700; padding: 0.2rem 0.55rem; border-radius: 9999px; background: rgba(99, 102, 241, 0.12); color: var(--wb-accent); }',
      '.wb-auth-foot { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; flex-wrap: wrap; font-size: 0.75rem; color: var(--wb-muted); border-top: 1px solid var(--wb-border); padding-top: 0.75rem; }',
      '.wb-auth-link { color: var(--wb-accent); font-weight: 700; text-decoration: none; min-height: 36px; display: inline-flex; align-items: center; }',
      '.wb-auth-link:hover { text-decoration: underline; }'
    ].join('\n');
    document.head.appendChild(style);
  }

  function renderTriggerButton() {
    var mount = document.querySelector(config.mountSelector);
    if (!mount) return;
    if (!mountBtnEl) {
      mountBtnEl = document.createElement('button');
      mountBtnEl.type = 'button';
      mountBtnEl.id = 'wbAuthTriggerBtn';
      mountBtnEl.className = 'wb-auth-trigger';
      mountBtnEl.addEventListener('click', openModal);
      mount.innerHTML = '';
      mount.appendChild(mountBtnEl);
    }

    var dotClass = 'wb-auth-dot';
    var label = '本機模式';
    if (state.loading) {
      label = '驗證中...';
    } else if (state.authenticated && state.user) {
      dotClass += ' online';
      var shortName = state.user.name || state.user.account || '已登入';
      if (shortName.length > 14) shortName = shortName.slice(0, 13) + '…';
      label = shortName;
    } else if (state.serviceAvailable) {
      dotClass += ' ready';
      label = '登入帳號';
    } else {
      label = '登入 / 本機';
    }

    mountBtnEl.innerHTML =
      '<span class="' + dotClass + '" aria-hidden="true"></span>' +
      '<span>' + escapeHtml(label) + '</span>';
    mountBtnEl.setAttribute('aria-label', state.authenticated ? ('帳號設定：' + label) : '開啟全站登入視窗');
  }

  function ensureDialogElement() {
    if (dialogEl) return dialogEl;
    dialogEl = document.createElement('dialog');
    dialogEl.id = 'wbAuthDialog';
    dialogEl.className = 'wb-auth-dialog';
    dialogEl.setAttribute('closedby', 'any');
    dialogEl.setAttribute('aria-labelledby', 'wbAuthTitle');

    dialogEl.addEventListener('close', function () {
      dialogEl.returnValue = '';
    });

    // Safari 尚未支援 <dialog closedby="any"> 時之點外關閉降級處理（含拖曳選字防誤觸）
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      var isOutside = function (e) {
        var r = dialogEl.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      var pressedOutside = false;
      dialogEl.addEventListener('pointerdown', function (e) {
        pressedOutside = isOutside(e);
      });
      dialogEl.addEventListener('pointerup', function (e) {
        if (pressedOutside && isOutside(e)) dialogEl.close();
      });
    }

    document.body.appendChild(dialogEl);
    return dialogEl;
  }

  function setStatusMessage(msg, type) {
    if (!dialogEl) return;
    var el = dialogEl.querySelector('#wbAuthStatus');
    if (!el) return;
    el.textContent = msg || '';
    el.className = 'wb-auth-status' + (type ? ' ' + type : '');
  }

  function renderDialogContent() {
    ensureDialogElement();
    var inWebView = isInAppWebView();
    var privacyHref = escapeHtml(config.privacyUrl);
    var html = '<div class="wb-auth-card">';

    html +=
      '<div class="wb-auth-head">' +
        '<div>' +
          '<h1 id="wbAuthTitle" class="wb-auth-title">' + (state.authenticated ? 'Weber Workspace 帳號狀態' : '全站統一登入') + '</h1>' +
          '<p class="wb-auth-sub">一次登入全站共用 · 零知識端對端加密資料仍僅於瀏覽器本機解密</p>' +
        '</div>' +
        '<button type="button" id="wbAuthCloseBtn" class="wb-auth-close" aria-label="關閉登入視窗">✕</button>' +
      '</div>';

    if (inWebView) {
      html +=
        '<div class="wb-auth-warn" role="note">' +
          '<div><strong>偵測到 App 內建瀏覽器</strong>：Google OAuth 會阻擋 LINE / FB / IG / Threads 內建視窗登入（403 disallowed_useragent）。請改用系統 <strong>Safari 或 Chrome</strong> 開啟本頁。</div>' +
          '<button type="button" id="wbAuthCopyUrlBtn" class="wb-auth-btn">📋 複製目前網址</button>' +
        '</div>';
    }

    if (!state.serviceAvailable) {
      html +=
        '<div class="wb-auth-box">' +
          '<div style="font-size:0.82rem;font-weight:700;">💻 目前為本機離線模式</div>' +
          '<p class="wb-auth-sub" style="margin:0;">尚未偵測到同網域 Auth Worker（<code style="font-family:monospace;">' + escapeHtml(config.apiBase) + '</code>）或裝置目前離線。所有單機練習、加密工具與本機匯出匯入皆可正常使用。</p>' +
          '<button type="button" id="wbAuthRetryBtn" class="wb-auth-btn">🔄 重新偵測登入服務</button>' +
        '</div>';
    } else if (state.authenticated && state.user) {
      var avatar = safeAvatarUrl(state.user.picture);
      var providerLabel = state.provider === 'google' ? 'Google 帳號（Testing / Production）' : 'Oracle 私人伺服器帳號';
      var storageLabels = (state.storages || []).map(function (s) {
        if (s === 'google_drive') return '☁️ Google Drive';
        if (s === 'oracle') return '🍓 Oracle 私人伺服器';
        return s;
      });
      var scopeTags = (state.scopes || []).map(function (sc) {
        return '<span class="wb-auth-tag">' + escapeHtml(sc) + '</span>';
      }).join('');

      html +=
        '<div class="wb-auth-box">' +
          '<div style="display:flex;align-items:center;gap:0.75rem;">' +
            (avatar
              ? '<img src="' + escapeHtml(avatar) + '" alt="" style="width:42px;height:42px;border-radius:9999px;object-fit:cover;flex:none;">'
              : '<div style="width:42px;height:42px;border-radius:9999px;background:var(--wb-accent);color:#fff;display:flex;align-items:center;justify-content:center;font-weight:800;flex:none;">' + escapeHtml((state.user.name || state.user.account || 'U').slice(0, 1).toUpperCase()) + '</div>') +
            '<div style="min-width:0;">' +
              '<div style="font-size:0.92rem;font-weight:800;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + escapeHtml(state.user.name || state.user.account) + '</div>' +
              '<div class="wb-auth-sub" style="margin:0;overflow:hidden;text-overflow:ellipsis;">' + escapeHtml(state.user.email || ('@' + state.user.account)) + ' · ' + escapeHtml(providerLabel) + '</div>' +
            '</div>' +
          '</div>' +
          '<div style="font-size:0.75rem;"><strong>可用同步軌道：</strong>' + (storageLabels.length ? escapeHtml(storageLabels.join(' ＋ ')) : '僅本機') + '</div>' +
          '<div style="font-size:0.75rem;"><strong>授權模組 Scope：</strong><div class="wb-auth-tags" style="margin-top:0.35rem;">' + (scopeTags || '<span class="wb-auth-tag">default</span>') + '</div></div>' +
        '</div>' +
        '<div style="display:grid;grid-template-columns:1fr 1fr;gap:0.5rem;">' +
          '<button type="button" id="wbAuthRefreshBtn" class="wb-auth-btn">🔄 重新整理狀態</button>' +
          '<button type="button" id="wbAuthLogoutBtn" class="wb-auth-btn danger">🚪 登出帳號</button>' +
        '</div>';
    } else {
      var googleEnabled = Boolean(state.providers && state.providers.google);
      var oracleEnabled = Boolean(state.providers && state.providers.oracle);

      html +=
        '<div class="wb-auth-box">' +
          '<div style="font-size:0.82rem;font-weight:800;">入口一：Google 雲端帳號（預設）</div>' +
          '<p class="wb-auth-sub" style="margin:0;">僅要求 <code style="font-family:monospace;">drive.file</code> 最小權限，備份存於您自己的 Google Drive；白名單信箱將自動解鎖 Oracle 雙軌備份。</p>' +
          '<button type="button" id="wbAuthGoogleBtn" class="wb-auth-btn primary"' + ((!googleEnabled || inWebView) ? ' disabled' : ' autofocus') + '>' +
            '<span>🔵 使用 Google 繼續</span>' +
          '</button>' +
          (!googleEnabled ? '<p class="wb-auth-sub" style="margin:0;">後端尚未填入 Google OAuth Client 參數。</p>' : '') +
        '</div>';

      html +=
        '<form id="wbAuthOracleForm" class="wb-auth-box" novalidate>' +
          '<div style="font-size:0.82rem;font-weight:800;">入口二：私人伺服器帳號（免 Google）</div>' +
          '<p class="wb-auth-sub" style="margin:0;">適合家庭成員、兒童學習帳號或受限網路環境，由 Oracle Server 依帳號 Scope 核發權限。</p>' +
          '<div class="wb-auth-field">' +
            '<label for="wbAuthUser" class="wb-auth-label">帳號代號</label>' +
            '<input type="text" id="wbAuthUser" name="username" class="wb-auth-input" autocomplete="username" autocapitalize="none" autocorrect="off" spellcheck="false" enterkeyhint="next" placeholder="例如：weber 或 kid" required' + (oracleEnabled ? '' : ' disabled') + '>' +
          '</div>' +
          '<div class="wb-auth-field">' +
            '<label for="wbAuthPwd" class="wb-auth-label">存取密碼</label>' +
            '<div class="wb-auth-input-wrap">' +
              '<input type="password" id="wbAuthPwd" name="pwd" class="wb-auth-input with-toggle" autocomplete="current-password" enterkeyhint="done" placeholder="請輸入私人帳號密碼" required' + (oracleEnabled ? '' : ' disabled') + '>' +
              '<button type="button" id="wbAuthTogglePwdBtn" class="wb-auth-toggle" aria-pressed="false" aria-label="顯示或隱藏密碼"' + (oracleEnabled ? '' : ' disabled') + '>顯示</button>' +
            '</div>' +
          '</div>' +
          '<button type="submit" id="wbAuthOracleSubmitBtn" class="wb-auth-btn"' + (oracleEnabled ? '' : ' disabled') + '>🏠 登入私人帳號</button>' +
          (!oracleEnabled ? '<p class="wb-auth-sub" style="margin:0;">後端尚未連結 Oracle Server 設定。</p>' : '') +
        '</form>';
    }

    var noticeMsg = (state.authNotice && state.authNotice.message) || '';
    var noticeType = (state.authNotice && state.authNotice.type) || '';
    html += '<p id="wbAuthStatus" role="status" class="wb-auth-status' + (noticeType ? ' ' + noticeType : '') + '">' + escapeHtml(noticeMsg) + '</p>';

    html +=
      '<div class="wb-auth-foot">' +
        '<a href="' + privacyHref + '" class="wb-auth-link">隱私權政策</a>' +
        '<button type="button" id="wbAuthDismissBtn" class="wb-auth-link" style="background:none;border:none;cursor:pointer;padding:0 0.25rem;">暫不登入，先用本機模式</button>' +
      '</div>';

    html += '</div>';
    dialogEl.innerHTML = html;

    var closeBtn = dialogEl.querySelector('#wbAuthCloseBtn');
    if (closeBtn) closeBtn.addEventListener('click', closeModal);

    var dismissBtn = dialogEl.querySelector('#wbAuthDismissBtn');
    if (dismissBtn) dismissBtn.addEventListener('click', closeModal);

    var copyUrlBtn = dialogEl.querySelector('#wbAuthCopyUrlBtn');
    if (copyUrlBtn) {
      copyUrlBtn.addEventListener('click', async function () {
        var ok = await copyCurrentUrlSafe();
        setStatusMessage(ok ? '✅ 已複製目前網址，請貼到 Safari 或 Chrome 開啟。' : '無法自動複製，請手動複製瀏覽器網址列。', ok ? 'success' : 'error');
      });
    }

    var retryBtn = dialogEl.querySelector('#wbAuthRetryBtn');
    if (retryBtn) {
      retryBtn.addEventListener('click', async function () {
        setStatusMessage('正在重新偵測...', '');
        await refresh();
        renderDialogContent();
      });
    }

    var googleBtn = dialogEl.querySelector('#wbAuthGoogleBtn');
    if (googleBtn) {
      googleBtn.addEventListener('click', function () {
        var returnTo = encodeURIComponent(getCleanReturnTo());
        window.location.assign(config.apiBase + '/google/start?returnTo=' + returnTo);
      });
    }

    var pwdInput = dialogEl.querySelector('#wbAuthPwd');
    var togglePwdBtn = dialogEl.querySelector('#wbAuthTogglePwdBtn');
    if (pwdInput) {
      pwdMaskType = pwdInput.getAttribute('type') || pwdMaskType;
    }
    if (pwdInput && togglePwdBtn) {
      togglePwdBtn.addEventListener('click', function () {
        var showing = pwdInput.type === 'text';
        pwdInput.setAttribute('type', showing ? pwdMaskType : 'text');
        togglePwdBtn.textContent = showing ? '顯示' : '隱藏';
        togglePwdBtn.setAttribute('aria-pressed', String(!showing));
      });
    }

    var oracleForm = dialogEl.querySelector('#wbAuthOracleForm');
    if (oracleForm) {
      oracleForm.addEventListener('submit', async function (e) {
        e.preventDefault();
        var userEl = dialogEl.querySelector('#wbAuthUser');
        var submitBtn = dialogEl.querySelector('#wbAuthOracleSubmitBtn');
        var username = userEl ? userEl.value.trim() : '';
        var passcode = pwdInput ? pwdInput.value : '';
        if (!username || !passcode) {
          setStatusMessage('請輸入帳號與密碼。', 'error');
          if (userEl && !username) userEl.focus();
          else if (pwdInput) pwdInput.focus();
          return;
        }
        if (submitBtn) submitBtn.disabled = true;
        setStatusMessage('正在驗證私人帳號...', '');
        try {
          var res = await fetch(config.apiBase + '/oracle/login', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ username: username, passcode: passcode })
          });
          var data = await res.json().catch(function () { return null; });
          if (!res.ok || !data || !data.ok) {
            setStatusMessage((data && data.error) || '登入失敗，請檢查帳號與密碼。', 'error');
            if (submitBtn) submitBtn.disabled = false;
            return;
          }
          state.serviceAvailable = true;
          state.authenticated = true;
          state.provider = data.provider || 'oracle';
          state.user = data.user || { account: username, name: username };
          state.scopes = Array.isArray(data.scopes) ? data.scopes : [];
          state.storages = Array.isArray(data.storages) ? data.storages : ['oracle'];
          state.expiresAt = data.expiresAt || null;
          state.authNotice = { type: 'success', message: '私人帳號登入成功！' };
          renderTriggerButton();
          renderDialogContent();
          notifyListeners();
        } catch (_) {
          setStatusMessage('網路連線失敗，請稍後再試。', 'error');
          if (submitBtn) submitBtn.disabled = false;
        }
      });
    }

    var refreshBtn = dialogEl.querySelector('#wbAuthRefreshBtn');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', async function () {
        setStatusMessage('正在更新登入狀態...', '');
        await refresh();
        renderDialogContent();
      });
    }

    var logoutBtn = dialogEl.querySelector('#wbAuthLogoutBtn');
    if (logoutBtn) {
      logoutBtn.addEventListener('click', async function () {
        logoutBtn.disabled = true;
        await logout();
        renderDialogContent();
      });
    }
  }

  function openModal() {
    injectStyles();
    renderDialogContent();
    if (dialogEl && !dialogEl.open) {
      if (typeof dialogEl.showModal === 'function') {
        dialogEl.showModal();
      }
    }
  }

  function closeModal() {
    if (dialogEl && dialogEl.open && typeof dialogEl.close === 'function') {
      dialogEl.close();
    }
  }

  async function refresh() {
    state.loading = true;
    renderTriggerButton();
    try {
      var res = await fetch(config.apiBase + '/me', {
        method: 'GET',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' }
      });
      var ct = (res.headers && res.headers.get && res.headers.get('content-type')) || '';
      if (!res.ok || ct.indexOf('application/json') === -1) {
        state.serviceAvailable = false;
        state.authenticated = false;
        state.provider = null;
        state.user = null;
        state.scopes = [];
        state.storages = [];
        state.expiresAt = null;
      } else {
        var data = await res.json();
        state.serviceAvailable = true;
        state.authenticated = Boolean(data && data.authenticated);
        state.provider = data.provider || null;
        state.user = data.user || null;
        state.scopes = Array.isArray(data.scopes) ? data.scopes : [];
        state.storages = Array.isArray(data.storages) ? data.storages : [];
        state.expiresAt = data.expiresAt || null;
        state.providers = data.providers || { google: false, oracle: false };
      }
    } catch (_) {
      state.serviceAvailable = false;
      state.authenticated = false;
      state.provider = null;
      state.user = null;
      state.scopes = [];
      state.storages = [];
      state.expiresAt = null;
    } finally {
      state.loading = false;
      state.initialized = true;
      renderTriggerButton();
      notifyListeners();
    }
    return getState();
  }

  async function logout() {
    try {
      await fetch(config.apiBase + '/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' }
      });
    } catch (_) {}
    state.authenticated = false;
    state.provider = null;
    state.user = null;
    state.scopes = [];
    state.storages = [];
    state.expiresAt = null;
    state.authNotice = { type: 'success', message: '已安全登出全站帳號。' };
    renderTriggerButton();
    notifyListeners();
    return getState();
  }

  async function getGoogleAccessToken() {
    if (!state.serviceAvailable || !state.authenticated || state.provider !== 'google') {
      return { ok: false, error: 'not_google_session' };
    }
    try {
      var res = await fetch(config.apiBase + '/google/token', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' }
      });
      var data = await res.json().catch(function () { return null; });
      if (res.status === 401) {
        await refresh();
        return { ok: false, error: (data && data.error) || 'reauth_required' };
      }
      if (!res.ok || !data || !data.ok || !data.accessToken) {
        return { ok: false, error: (data && data.error) || 'token_refresh_failed' };
      }
      return {
        ok: true,
        accessToken: data.accessToken,
        expiresIn: data.expiresIn || 3600,
        tokenType: data.tokenType || 'Bearer'
      };
    } catch (_) {
      return { ok: false, error: 'network_error' };
    }
  }

  function getState() {
    return {
      initialized: state.initialized,
      loading: state.loading,
      serviceAvailable: state.serviceAvailable,
      authenticated: state.authenticated,
      provider: state.provider,
      user: state.user ? Object.assign({}, state.user) : null,
      scopes: state.scopes.slice(),
      storages: state.storages.slice(),
      expiresAt: state.expiresAt,
      providers: Object.assign({}, state.providers),
      authNotice: state.authNotice ? Object.assign({}, state.authNotice) : null
    };
  }

  function onChange(cb) {
    if (typeof cb !== 'function') return function () {};
    listeners.add(cb);
    return function () { listeners.delete(cb); };
  }

  function boot() {
    injectStyles();
    consumeAuthQueryNotice();
    renderTriggerButton();
    refresh().then(function () {
      if (state.authNotice && state.authNotice.type === 'error') {
        openModal();
      }
    });
  }

  window.WeberAuth = {
    __initialized: true,
    getState: getState,
    refresh: refresh,
    openModal: openModal,
    closeModal: closeModal,
    logout: logout,
    getGoogleAccessToken: getGoogleAccessToken,
    onChange: onChange,
    isInAppWebView: isInAppWebView
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
