/**
 * Weber Workspace · 跨 App 共用命名空間本地儲存與裝置設定助手 (shared/scoped-storage.js)
 *
 * Why: 全站部署於同一個 Origin (app.weberbuy.workers.dev)，共享同一份 localStorage。
 *      透過強制前綴命名空間 (Scoped Prefix) + try/catch 防護 + 舊鍵無痛遷移，
 *      徹底避免不同 App 之間互相覆蓋設定、帳號或加密鎖清理誤傷其他 App；
 *      並提供「同裝置一鍵帶入伺服器網址」與「跨裝置設定碼匯出/匯入」UX 補償。
 */
(function (global) {
  'use strict';

  var CONFIG_CODE_PREFIX = 'WEBER_CFG_v1:';
  var KNOWN_SERVER_URL_SOURCES = [
    { prefix: 'ls_', label: 'LifeSchedule', key: 'ls_pi_server_url' },
    { prefix: 'vt_', label: 'Vault', key: 'vt_pi_server_url' },
    { prefix: 'wordchecking_', label: 'WordChecking', key: 'wordchecking_pi_server_url' },
    { prefix: '', label: '既有設定', key: 'pi_server_url' }
  ];

  function safeGet(key, fallback) {
    var defaultVal = fallback === undefined ? '' : fallback;
    try {
      var val = global.localStorage.getItem(key);
      return val === null ? defaultVal : val;
    } catch (e) {
      return defaultVal;
    }
  }

  function safeGetRaw(key) {
    try {
      return global.localStorage.getItem(key);
    } catch (e) {
      return null;
    }
  }

  function safeSet(key, value) {
    try {
      global.localStorage.setItem(key, String(value));
      return true;
    } catch (e) {
      return false;
    }
  }

  function safeRemove(key) {
    try {
      global.localStorage.removeItem(key);
      return true;
    } catch (e) {
      return false;
    }
  }

  function createScopedStorage(prefix) {
    var ns = String(prefix || '');
    return {
      prefix: ns,
      key: function (name) {
        return ns + name;
      },
      get: function (name, fallback) {
        return safeGet(ns + name, fallback);
      },
      set: function (name, value) {
        return safeSet(ns + name, value);
      },
      remove: function (name) {
        return safeRemove(ns + name);
      },
      /**
       * 優先讀取專屬前綴鍵；僅當專屬鍵從未建立 (=== null) 時，
       * 依序嘗試從 legacyKeys 向下相容遷移並寫入專屬鍵（不刪除舊鍵，避免影響其他尚未升級的 App）。
       */
      getWithLegacy: function (name, legacyKeys, fallback, opts) {
        var defaultVal = fallback === undefined ? '' : fallback;
        var shouldMigrate = !(opts && opts.migrate === false);
        var scopedKey = ns + name;
        var current = safeGetRaw(scopedKey);
        if (current !== null) {
          return current;
        }
        var list = Array.isArray(legacyKeys) ? legacyKeys : (legacyKeys ? [legacyKeys] : []);
        for (var i = 0; i < list.length; i++) {
          var legacyVal = safeGetRaw(list[i]);
          if (legacyVal !== null && legacyVal !== '') {
            if (shouldMigrate) {
              safeSet(scopedKey, legacyVal);
            }
            return legacyVal;
          }
        }
        return defaultVal;
      }
    };
  }

  /**
   * 方案 1：掃描同瀏覽器其他 App 已填寫的非機密伺服器網址（只讀不連動、絕不讀取 API Key）
   */
  function findKnownPiServerUrls(excludePrefix) {
    var seen = {};
    var results = [];
    for (var i = 0; i < KNOWN_SERVER_URL_SOURCES.length; i++) {
      var item = KNOWN_SERVER_URL_SOURCES[i];
      if (excludePrefix && item.prefix === excludePrefix) continue;
      var url = safeGet(item.key, '').trim().replace(/\/+$/, '');
      if (url && /^https?:\/\//i.test(url) && !seen[url]) {
        seen[url] = true;
        results.push({ source: item.label, url: url });
      }
    }
    return results;
  }

  function toBase64Url(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) {
      bin += String.fromCharCode(bytes[i]);
    }
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function fromBase64Url(b64url) {
    var b64 = String(b64url || '').replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) b64 += '=';
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(i);
    }
    return new TextDecoder().decode(bytes);
  }

  /**
   * 方案 2：將連線設定編碼為 WEBER_CFG_v1:... 設定碼
   */
  function encodeSyncConfig(cfg, includeSecrets) {
    var payload = { v: 1 };
    if (cfg.app) payload.app = String(cfg.app).trim();
    if (cfg.piUrl) payload.piUrl = String(cfg.piUrl).trim().replace(/\/+$/, '');
    if (cfg.account) payload.account = String(cfg.account).trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (cfg.gasUrl) payload.gasUrl = String(cfg.gasUrl).trim();
    if (includeSecrets) {
      if (cfg.piKey) payload.piKey = String(cfg.piKey).trim();
      if (cfg.gasKey) payload.gasKey = String(cfg.gasKey).trim();
    }
    return CONFIG_CODE_PREFIX + toBase64Url(JSON.stringify(payload));
  }

  /**
   * 方案 2：解析並驗證 WEBER_CFG_v1:... 設定碼
   */
  function decodeSyncConfig(rawText) {
    var text = String(rawText || '').trim();
    if (!text) return { ok: false, error: '未輸入設定碼' };
    var idx = text.indexOf(CONFIG_CODE_PREFIX);
    if (idx === -1) return { ok: false, error: '格式不符（需以 WEBER_CFG_v1: 開頭）' };
    var encoded = text.slice(idx + CONFIG_CODE_PREFIX.length).split(/\s+/)[0];
    try {
      var parsed = JSON.parse(fromBase64Url(encoded));
      if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) {
        return { ok: false, error: '不支援的設定碼版本' };
      }
      var out = {};
      if (typeof parsed.piUrl === 'string' && /^https?:\/\//i.test(parsed.piUrl.trim())) {
        out.piUrl = parsed.piUrl.trim().replace(/\/+$/, '');
      }
      if (typeof parsed.account === 'string' && parsed.account.trim()) {
        out.account = parsed.account.trim().replace(/[^a-zA-Z0-9_-]/g, '');
      }
      if (typeof parsed.piKey === 'string' && parsed.piKey.trim()) {
        out.piKey = parsed.piKey.trim();
      }
      if (typeof parsed.gasUrl === 'string' && /^https?:\/\//i.test(parsed.gasUrl.trim())) {
        out.gasUrl = parsed.gasUrl.trim();
      }
      if (typeof parsed.gasKey === 'string' && parsed.gasKey.trim()) {
        out.gasKey = parsed.gasKey.trim();
      }
      if (!out.piUrl && !out.account && !out.piKey && !out.gasUrl && !out.gasKey) {
        return { ok: false, error: '設定碼中無有效連線欄位' };
      }
      return { ok: true, data: out };
    } catch (e) {
      return { ok: false, error: '設定碼損壞或格式錯誤' };
    }
  }

  /**
   * 安全複製文字至剪貼簿（優先 Async Clipboard API，必要時降級並還原焦點）
   */
  function legacyCopy(text) {
    if (typeof document === 'undefined' || !document.body) return false;
    var previousFocus = document.activeElement;
    var field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0;pointer-events:none';
    document.body.appendChild(field);
    field.select();
    try {
      return document.execCommand('copy');
    } catch (e) {
      return false;
    } finally {
      field.remove();
      if (previousFocus && typeof previousFocus.focus === 'function') {
        try { previousFocus.focus({ preventScroll: true }); } catch (e) {}
      }
    }
  }

  async function copyTextSafe(text) {
    if (!text) return false;
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (e) {}
    }
    return legacyCopy(text);
  }

  /**
   * 讀取剪貼簿中的設定碼；若權限受拒或非設定碼格式則降級由 prompt 貼上
   */
  async function readConfigCodeFromClipboardOrPrompt() {
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
      try {
        var clip = (await navigator.clipboard.readText() || '').trim();
        if (clip.indexOf(CONFIG_CODE_PREFIX) !== -1) {
          return clip;
        }
      } catch (e) {}
    }
    if (typeof global.prompt === 'function') {
      return global.prompt('請貼上 WEBER_CFG_v1:... 設定碼：', '') || '';
    }
    return '';
  }

  var _statusTimers = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  var _lastStatusMsg = '';

  function showStatusFeedback(el, message, isError) {
    if (!el) return;
    if (_statusTimers) {
      var prev = _statusTimers.get(el);
      if (prev) clearTimeout(prev);
    }
    var msg = String(message || '');
    if (msg && msg === _lastStatusMsg) msg += '\u00A0';
    _lastStatusMsg = msg;
    el.textContent = '';
    el.className = 'text-[11px] font-medium transition-opacity duration-150 min-h-[1rem] ' +
      (isError ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-600 dark:text-emerald-400');
    el.style.opacity = '1';
    var apply = function () { el.textContent = msg; };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(apply);
    else apply();
    var t = setTimeout(function () {
      el.style.opacity = '0';
      setTimeout(function () { el.textContent = ''; }, 180);
    }, 4000);
    if (_statusTimers) _statusTimers.set(el, t);
  }

  /**
   * 跨 App 統一設定彈窗 UX 綁定工廠（方案 1 + 方案 2）
   * opts: { app, prefix, saveHint, fillBtnId, statusId, fields: { piUrl, account, piKey, gasUrl, gasKey } }
   */
  function createSyncConfigUIHelper(opts) {
    var cfg = opts || {};
    var fields = cfg.fields || {};
    var getEl = function (id) { return (id && typeof document !== 'undefined') ? document.getElementById(id) : null; };
    var getVal = function (id) { var el = getEl(id); return el ? String(el.value || '').trim() : ''; };
    var setVal = function (id, v) { var el = getEl(id); if (el) { el.value = v; return true; } return false; };

    function refreshKnownUrlHint() {
      var btn = getEl(cfg.fillBtnId);
      var urlInput = getEl(fields.piUrl);
      if (!btn || !urlInput) return;
      var cur = String(urlInput.value || '').trim();
      var known = findKnownPiServerUrls(cfg.prefix || '');
      if (!cur && known.length > 0) {
        btn.dataset.url = known[0].url;
        btn.dataset.source = known[0].source;
        btn.textContent = '📋 帶入 ' + known[0].source + ' 網址';
        btn.classList.remove('hidden');
      } else {
        btn.classList.add('hidden');
      }
    }

    function fillKnownUrl() {
      var btn = getEl(cfg.fillBtnId);
      var urlInput = getEl(fields.piUrl);
      var statusEl = getEl(cfg.statusId);
      if (!btn || !urlInput || !btn.dataset.url) return;
      urlInput.value = btn.dataset.url;
      btn.classList.add('hidden');
      showStatusFeedback(statusEl, '✅ 已帶入 ' + (btn.dataset.source || '既有') + ' 伺服器網址，請確認後點擊儲存！', false);
    }

    async function exportCode() {
      var statusEl = getEl(cfg.statusId);
      var piUrl = getVal(fields.piUrl);
      var account = getVal(fields.account);
      var piKey = getVal(fields.piKey);
      var gasUrl = getVal(fields.gasUrl);
      var gasKey = getVal(fields.gasKey);
      if (!piUrl && !account && !piKey && !gasUrl && !gasKey) {
        showStatusFeedback(statusEl, '請先填寫連線設定再匯出設定碼。', true);
        return;
      }
      var includeSecrets = false;
      if (piKey || gasKey) {
        includeSecrets = typeof global.confirm === 'function' && global.confirm(
          '是否將「API 金鑰」一併編入設定碼？\n\n• 確定：含金鑰完整匯出（適合自己換新裝置，請勿貼至公開群組）\n• 取消：僅匯出伺服器網址與帳號（安全分享）'
        );
      }
      var code = encodeSyncConfig({ app: cfg.app || '', piUrl: piUrl, account: account, piKey: piKey, gasUrl: gasUrl, gasKey: gasKey }, includeSecrets);
      var copied = await copyTextSafe(code);
      if (copied) {
        showStatusFeedback(statusEl, includeSecrets ? '✅ 已複製完整設定碼（含金鑰，請勿公開分享）' : '✅ 已複製設定碼（僅網址與帳號，不含金鑰）', false);
      } else if (typeof global.prompt === 'function') {
        global.prompt('自動複製失敗，請手動複製下方設定碼：', code);
      }
    }

    async function importCode() {
      var statusEl = getEl(cfg.statusId);
      var raw = await readConfigCodeFromClipboardOrPrompt();
      if (!raw || !raw.trim()) return;
      var res = decodeSyncConfig(raw);
      if (!res.ok) {
        showStatusFeedback(statusEl, '❌ ' + res.error, true);
        return;
      }
      var d = res.data;
      var filled = [];
      if (d.piUrl && setVal(fields.piUrl, d.piUrl)) filled.push('樹莓派網址');
      if (d.account && setVal(fields.account, d.account)) filled.push('帳號');
      if (d.piKey && setVal(fields.piKey, d.piKey)) filled.push('樹莓派金鑰');
      if (d.gasUrl && setVal(fields.gasUrl, d.gasUrl)) filled.push('GAS 網址');
      if (d.gasKey && setVal(fields.gasKey, d.gasKey)) filled.push('GAS 金鑰');
      refreshKnownUrlHint();
      if (filled.length > 0) {
        showStatusFeedback(statusEl, '✅ 已帶入：' + filled.join('、') + '，請確認後點擊「' + (cfg.saveHint || '儲存設定') + '」！', false);
      } else {
        showStatusFeedback(statusEl, '設定碼中未包含適用欄位。', true);
      }
    }

    return {
      refreshKnownUrlHint: refreshKnownUrlHint,
      fillKnownUrl: fillKnownUrl,
      exportCode: exportCode,
      importCode: importCode
    };
  }

  global.WeberStorage = {
    CONFIG_CODE_PREFIX: CONFIG_CODE_PREFIX,
    safeGet: safeGet,
    safeGetRaw: safeGetRaw,
    safeSet: safeSet,
    safeRemove: safeRemove,
    createScopedStorage: createScopedStorage,
    findKnownPiServerUrls: findKnownPiServerUrls,
    encodeSyncConfig: encodeSyncConfig,
    decodeSyncConfig: decodeSyncConfig,
    copyTextSafe: copyTextSafe,
    readConfigCodeFromClipboardOrPrompt: readConfigCodeFromClipboardOrPrompt,
    showStatusFeedback: showStatusFeedback,
    createSyncConfigUIHelper: createSyncConfigUIHelper
  };
})(typeof window !== 'undefined' ? window : globalThis);
