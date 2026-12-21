    // ============================================================
    // 🔐 Weber Vault 前端核心邏輯 (WBVLT1 與雙軌同步引擎)
    // ============================================================
    window.APP_VERSION = 'v1.5.0 (2026-12-20)';
    const VAULT_MAGIC_STR = 'WBVLT1';
    const VAULT_FORMAT_ID = 'weber_vault_v1';
    const VAULT_VERSION = 1;
    const PBKDF2_ITERATIONS = 600000;
    const GAS_MAX_SAFE_BYTES = 25 * 1024 * 1024; // GAS Web App 單次請求建議上限 25MB
    const VT_ENC_FOLDERS_KEY = 'vt_encrypted_folders_v1';

    const CATEGORY_META = {
      id_doc:   { label: '🪪 證件', cls: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800' },
      finance:  { label: '🏦 財務', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800' },
      contract: { label: '📑 合約', cls: 'bg-purple-50 text-purple-700 border-purple-200 dark:bg-purple-950/60 dark:text-purple-300 dark:border-purple-800' },
      key:      { label: '🔑 金鑰', cls: 'bg-amber-50 text-amber-800 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800' },
      photo:    { label: '🖼️ 照片', cls: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800' },
      general:  { label: '📦 一般', cls: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700' }
    };

    // ⚠️ 零知識安全設計：主通行碼與衍生 CryptoKey 僅駐留於當前分頁記憶體，絕不寫入 localStorage / sessionStorage
    let _memoryPassphrase = '';
    const _derivedKeyCache = new Map(); // key: `${saltB64}:${iterations}` -> CryptoKey (non-extractable)
    const _decryptedTextCache = new Map(); // 僅駐留於當前分頁記憶體：fileName -> { text, size, sha256 }
    let _contentSearchScannedCount = 0;
    let _contentSearchActive = false;
    let _selectedFiles = []; // items: { file: File, relFolder: string }
    let _vaultItems = []; // merged items: { fileName, size, createdAt, header, onPi, onGas, decryptedMeta, decryptFailed }
    let _currentFolderPath = ''; // '' 代表根目錄，子目錄如 '2026報稅' 或 '2026報稅/收據'
    let _isFlatViewMode = false; // false: 資料夾階層瀏覽, true: 展開全部檔案平鋪檢視
    let _customFolders = new Set(); // 使用者建立之空資料夾或自訂資料夾路徑（以主通行碼加密存於本機）
    let _passModalCallback = null;
    let _activePreviewUrl = null;
    let _dupModalResolver = null;
    let _renameFolderTargetPath = '';
    let _isRenamingVaultFolder = false;

    let _decryptedLocalVaultSecrets = null;
    function safeLsGet(k, fallback = '') {
      try { const v = localStorage.getItem(k); return v === null ? fallback : v; } catch (e) { return fallback; }
    }
    function safeLsSet(k, v) {
      try { localStorage.setItem(k, String(v)); } catch (e) {}
    }
    function safeLsRemove(k) {
      try { localStorage.removeItem(k); } catch (e) {}
    }

    // 正規化虛擬資料夾路徑（去除首尾斜線、連續斜線與非法字元，防止路徑混淆）
    function normalizeVaultFolderPath(rawPath) {
      return String(rawPath || '')
        .replace(/\\/g, '/')
        .split('/')
        .map(seg => seg.trim().replace(/^\.+|\.+$/g, ''))
        .filter(Boolean)
        .join('/');
    }

    function joinVaultFolderPath(basePath, subPath) {
      const a = normalizeVaultFolderPath(basePath);
      const b = normalizeVaultFolderPath(subPath);
      if (!a) return b;
      if (!b) return a;
      return `${a}/${b}`;
    }

    function replaceVaultFolderPrefix(folderPath, oldPrefix, newPrefix) {
      const norm = normalizeVaultFolderPath(folderPath);
      const oldP = normalizeVaultFolderPath(oldPrefix);
      const newP = normalizeVaultFolderPath(newPrefix);
      if (!oldP || !norm) return norm;
      if (norm === oldP) return newP;
      if (norm.startsWith(`${oldP}/`)) return `${newP}${norm.slice(oldP.length)}`;
      return norm;
    }

    // 加密儲存與讀取自訂虛擬資料夾清單（即使查看 localStorage 也無法得知資料夾名稱）
    async function saveEncryptedCustomFolders(passphrase) {
      if (!passphrase) return;
      try {
        const salt = window.crypto.getRandomValues(new Uint8Array(16));
        const iv = window.crypto.getRandomValues(new Uint8Array(12));
        const aesKey = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS);
        const raw = new TextEncoder().encode(JSON.stringify(Array.from(_customFolders)));
        const ctBuf = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, raw);
        safeLsSet(VT_ENC_FOLDERS_KEY, JSON.stringify({
          v: 1,
          iterations: PBKDF2_ITERATIONS,
          salt: bytesToB64(salt),
          iv: bytesToB64(iv),
          ct: bytesToB64(new Uint8Array(ctBuf))
        }));
      } catch (e) {}
    }

    async function loadEncryptedCustomFolders(passphrase) {
      if (!passphrase) return;
      const rawEnv = safeLsGet(VT_ENC_FOLDERS_KEY, '');
      if (!rawEnv) return;
      try {
        const env = JSON.parse(rawEnv);
        const salt = b64ToBytes(env.salt);
        const iv = b64ToBytes(env.iv);
        const ct = b64ToBytes(env.ct);
        const aesKey = await deriveAesKey(passphrase, salt, Number(env.iterations) || PBKDF2_ITERATIONS);
        const ptBuf = await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ct);
        const arr = JSON.parse(new TextDecoder().decode(ptBuf));
        if (Array.isArray(arr)) {
          for (const p of arr) {
            const norm = normalizeVaultFolderPath(p);
            if (norm) _customFolders.add(norm);
          }
        }
      } catch (e) {}
    }

    // 彙整目前已存在的所有資料夾路徑（含檔案內含路徑與自訂空資料夾）
    function getAllKnownVaultFolders() {
      const set = new Set();
      for (const f of _customFolders) {
        const norm = normalizeVaultFolderPath(f);
        if (!norm) continue;
        const parts = norm.split('/');
        for (let i = 1; i <= parts.length; i++) {
          set.add(parts.slice(0, i).join('/'));
        }
      }
      for (const it of _vaultItems) {
        const fp = normalizeVaultFolderPath(it.decryptedMeta && it.decryptedMeta.folderPath);
        if (!fp) continue;
        const parts = fp.split('/');
        for (let i = 1; i <= parts.length; i++) {
          set.add(parts.slice(0, i).join('/'));
        }
      }
      return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-TW'));
    }

    function updateFolderDatalistUI() {
      const dl = document.getElementById('vaultFolderDatalist');
      if (!dl) return;
      const folders = getAllKnownVaultFolders();
      dl.innerHTML = folders.map(f => `<option value="${escapeHtml(f)}"></option>`).join('');
    }

    function syncUploadFolderHint() {
      renderSelectedFiles();
    }

    function navigateToVaultFolder(folderPath) {
      _currentFolderPath = normalizeVaultFolderPath(folderPath);
      const uploadInput = document.getElementById('uploadFolderPath');
      if (uploadInput) {
        uploadInput.value = _currentFolderPath;
      }
      renderSelectedFiles();
      renderVaultList();
    }

    function toggleVaultFlatViewMode() {
      _isFlatViewMode = !_isFlatViewMode;
      const icon = document.getElementById('vaultViewModeIcon');
      const text = document.getElementById('vaultViewModeText');
      if (icon && text) {
        if (_isFlatViewMode) {
          icon.className = 'fa-solid fa-list-ul text-indigo-500';
          text.textContent = '平鋪展開全部';
        } else {
          icon.className = 'fa-solid fa-folder-tree text-indigo-500';
          text.textContent = '資料夾階層';
        }
      }
      renderVaultList();
    }

    async function createNewVaultFolderPrompt() {
      if (!_memoryPassphrase) {
        openPassphraseModal(() => createNewVaultFolderPrompt());
        showToast('💡 請先解鎖主通行碼以建立加密資料夾', 'info');
        return;
      }
      const prefixHint = _currentFolderPath ? `（將於「${_currentFolderPath}/」底下建立，或可輸入多層如 收據/醫療）` : '（可輸入單層如「2026報稅」或多層如「2026報稅/收據」）';
      const raw = prompt(`📁 請輸入新加密資料夾名稱 ${prefixHint}：`);
      if (raw === null) return;
      const sub = normalizeVaultFolderPath(raw);
      if (!sub) {
        showToast('資料夾名稱不可為空', 'error');
        return;
      }
      const fullPath = joinVaultFolderPath(_currentFolderPath, sub);
      _customFolders.add(fullPath);
      await saveEncryptedCustomFolders(_memoryPassphrase);
      updateFolderDatalistUI();
      navigateToVaultFolder(fullPath);
      showToast(`📁 已建立並切換至加密資料夾：${fullPath}`, 'success');
    }

    async function deleteEmptyCustomFolder(folderPath, e) {
      if (e) e.stopPropagation();
      const target = normalizeVaultFolderPath(folderPath);
      if (!target) return;
      for (const p of Array.from(_customFolders)) {
        if (p === target || p.startsWith(`${target}/`)) {
          _customFolders.delete(p);
        }
      }
      if (_memoryPassphrase) {
        await saveEncryptedCustomFolders(_memoryPassphrase);
      }
      updateFolderDatalistUI();
      renderVaultList();
      showToast(`🗑️ 已移除空資料夾「${target}」`, 'info');
    }

    // 【v1.2.3 跨 App 獨立儲存鍵】：使用 vt_ 前綴隔離（初次開啟自動向下相容遷移舊 pi_* 鍵，不刪除舊鍵）
    const vtPiStore = (typeof window !== 'undefined' && window.WeberStorage && window.WeberStorage.createScopedStorage)
      ? window.WeberStorage.createScopedStorage('vt_')
      : {
          get: (n, fb = '') => safeLsGet('vt_' + n, fb),
          set: (n, v) => safeLsSet('vt_' + n, v),
          remove: (n) => safeLsRemove('vt_' + n),
          getWithLegacy: (n, legacy, fb = '') => {
            try {
              const cur = localStorage.getItem('vt_' + n);
              if (cur !== null) return cur;
              const list = Array.isArray(legacy) ? legacy : (legacy ? [legacy] : []);
              for (const k of list) {
                const lv = localStorage.getItem(k);
                if (lv !== null && lv !== '') {
                  safeLsSet('vt_' + n, lv);
                  return lv;
                }
              }
            } catch (e) {}
            return fb;
          }
        };

    // 讀取連線設定（Vault 獨立儲存於 vt_pi_server_url / vt_pi_api_key / vt_pi_account；啟用最高防護時優先讀記憶體解密保險庫）
    function getConnConfig() {
      let defaultPiUrl = vtPiStore.getWithLegacy('pi_server_url', 'pi_server_url', '').trim().replace(/\/+$/, '');
      const loc = (typeof window !== 'undefined' && window.location) ? window.location : {};
      const proto = String(loc.protocol || '');
      if (!defaultPiUrl && proto.startsWith('http') && (loc.pathname === '/vault' || String(loc.port || '') === '3000')) {
        defaultPiUrl = loc.origin || '';
      }
      const appLockOn = (typeof isVaultAppLockEnabled === 'function' && isVaultAppLockEnabled());
      const piKey = (_decryptedLocalVaultSecrets?.piKey ?? (appLockOn ? '' : vtPiStore.getWithLegacy('pi_api_key', 'pi_api_key', ''))).trim();
      const account = (vtPiStore.getWithLegacy('pi_account', 'pi_account', 'weber') || 'weber').trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'weber';
      const gasUrl = (safeLsGet('gas_vault_url', '') || safeLsGet('gas_sync_url', '')).trim();
      const gasKey = (_decryptedLocalVaultSecrets?.gasKey ?? (safeLsGet('gas_vault_key', '') || safeLsGet('gas_api_key', ''))).trim();
      return {
        piUrl: defaultPiUrl,
        piKey,
        account,
        gasUrl,
        gasKey,
        hasPi: Boolean(defaultPiUrl && piKey),
        hasGas: Boolean(gasUrl && gasKey)
      };
    }

    let _lastVaultAuthIdentity = null;

    function getUnifiedVaultState() {
      const authApi = (typeof window !== 'undefined' && window.WeberAuth) ? window.WeberAuth : null;
      const storageApi = (typeof window !== 'undefined' && window.WeberCloudStorage) ? window.WeberCloudStorage : null;
      const authState = (authApi && typeof authApi.getState === 'function') ? authApi.getState() : null;
      const authenticated = Boolean(authState && authState.authenticated);
      if (!authenticated) {
        return { unified: false, authenticated: false, tracks: [], hasOracle: false, hasDrive: false, noVaultScope: false, account: '', authState };
      }
      const tracks = (storageApi && typeof storageApi.getActiveTracks === 'function')
        ? storageApi.getActiveTracks('vault')
        : [];
      const hasOracle = tracks.includes('oracle');
      const hasDrive = tracks.includes('google_drive');
      const rawAcc = (storageApi && typeof storageApi.getAccountName === 'function')
        ? storageApi.getAccountName()
        : ((authState.user && (authState.user.account || authState.user.id)) || '');
      const account = String(rawAcc || '').trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'weber';
      return {
        unified: true,
        authenticated: true,
        tracks,
        hasOracle,
        hasDrive,
        noVaultScope: tracks.length === 0,
        account,
        authState
      };
    }

    function getEffectiveVaultTrackFlags() {
      const u = getUnifiedVaultState();
      if (u.unified) {
        return {
          unified: true,
          hasPi: u.hasOracle,
          hasGas: u.hasDrive,
          tracks: u.tracks,
          noVaultScope: u.noVaultScope,
          account: u.account,
          authState: u.authState
        };
      }
      const legacy = getConnConfig();
      return {
        unified: false,
        hasPi: legacy.hasPi,
        hasGas: legacy.hasGas,
        tracks: [],
        noVaultScope: false,
        account: legacy.account,
        authState: u.authState
      };
    }

    function renderVtUnifiedAuthPanel() {
      const badge = document.getElementById('vtUnifiedAuthBadge');
      const desc = document.getElementById('vtUnifiedAuthDesc');
      const btn = document.getElementById('vtUnifiedAuthActionBtn');
      const legacyDetails = document.getElementById('vtLegacySyncDetails');
      const u = getUnifiedVaultState();

      if (legacyDetails) {
        legacyDetails.open = !u.unified;
      }
      if (!badge || !desc) return;

      if (!u.unified) {
        badge.textContent = '未登入';
        badge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300';
        desc.textContent = '登入全站帳號後即可免輸入任何 API 金鑰，自動啟用 Google Drive（支援 >5MB 續傳上傳）與授權私人伺服器雙軌備份；未登入時可改用下方傳統手動設定。';
        if (btn) btn.textContent = '🔐 立即登入全站帳號';
        return;
      }

      const providerLabel = u.authState && u.authState.provider === 'google' ? 'Google OAuth' : 'Oracle 私人帳號';
      if (u.noVaultScope) {
        badge.textContent = '⛔ 無 Vault 權限';
        badge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800';
        desc.textContent = `目前以 ${providerLabel}（帳號：${u.account}）登入，但此帳號未被授予 Vault 儲存權限；系統已隔離本機舊金鑰，僅支援「僅加密存本機」與離線解密。`;
      } else {
        const trackLabels = [];
        if (u.hasOracle) trackLabels.push('🍓 私人伺服器 (Oracle 代理)');
        if (u.hasDrive) trackLabels.push('☁️ Google Drive (drive.file)');
        badge.textContent = `已登入 · ${providerLabel}`;
        badge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800';
        desc.textContent = `目前帳號：${u.account} ｜ 啟用軌道：${trackLabels.join(' ＋ ')}（全自動免金鑰模式，WBVLT1 仍於瀏覽器端完成零知識加密）。`;
      }
      if (btn) btn.textContent = '👤 管理 / 切換登入帳號';
    }

    async function deleteItemFromClouds(item) {
      const flags = getEffectiveVaultTrackFlags();
      if (flags.unified && window.WeberCloudStorage && typeof window.WeberCloudStorage.vaultDeleteDual === 'function') {
        if (flags.noVaultScope) throw new Error('目前帳號無 Vault 雲端權限');
        return await window.WeberCloudStorage.vaultDeleteDual({
          fileName: item.fileName,
          driveFileId: item.driveFileId
        });
      }
      await Promise.allSettled([
        item.onPi ? deleteWbvltFromPi(item.fileName) : Promise.resolve(),
        item.onGas ? deleteWbvltFromGas(item.fileName) : Promise.resolve()
      ]);
      return { ok: true };
    }

    // ============================================================
    // 🧮 編碼與 Web Crypto API 加解密核心 (與 decrypt-cli.js 100% 相容)
    // ============================================================
    function bytesToB64(bytes) {
      const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      let bin = '';
      for (let i = 0; i < u8.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
      }
      return btoa(bin);
    }

    function b64ToBytes(b64) {
      const bin = atob(b64);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      return u8;
    }

    function bufToHex(buf) {
      return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    }

    function formatBytes(bytes) {
      const n = Number(bytes) || 0;
      if (n < 1024) return `${n} B`;
      if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
      return `${(n / (1024 * 1024)).toFixed(2)} MB`;
    }

    function buildMetaAAD(header) {
      return new TextEncoder().encode(JSON.stringify({
        _format: header._format,
        version: header.version,
        purpose: 'meta',
        vaultId: header.vaultId,
        account: header.account,
        createdAt: header.createdAt,
        kdf: {
          algorithm: header.kdf.algorithm,
          hash: header.kdf.hash,
          iterations: header.kdf.iterations,
          salt: header.kdf.salt
        },
        iv: header.metaCipher.iv
      }));
    }

    function buildBodyAAD(header) {
      return new TextEncoder().encode(JSON.stringify({
        _format: header._format,
        version: header.version,
        purpose: 'body',
        vaultId: header.vaultId,
        account: header.account,
        createdAt: header.createdAt,
        kdf: {
          algorithm: header.kdf.algorithm,
          hash: header.kdf.hash,
          iterations: header.kdf.iterations,
          salt: header.kdf.salt
        },
        metaCiphertext: header.metaCipher.ciphertext,
        iv: header.bodyCipher.iv
      }));
    }

    async function deriveAesKey(passphrase, saltBytes, iterations = PBKDF2_ITERATIONS) {
      if (!window.crypto || !window.crypto.subtle) {
        throw new Error('當前環境不支援 Web Crypto API，請使用 HTTPS 或 localhost 開啟');
      }
      const saltB64 = bytesToB64(saltBytes);
      const cacheKey = `${passphrase.length}:${saltB64}:${iterations}`;
      if (_derivedKeyCache.has(cacheKey) && passphrase === _memoryPassphrase) {
        return _derivedKeyCache.get(cacheKey);
      }
      const baseKey = await window.crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(passphrase),
        'PBKDF2',
        false,
        ['deriveKey']
      );
      const aesKey = await window.crypto.subtle.deriveKey(
        {
          name: 'PBKDF2',
          salt: saltBytes,
          iterations: Number(iterations),
          hash: 'SHA-256'
        },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
      if (passphrase === _memoryPassphrase) {
        _derivedKeyCache.set(cacheKey, aesKey);
      }
      return aesKey;
    }

    async function computeFilePlainBytesAndSha256(file) {
      const plainBuf = await file.arrayBuffer();
      const plainBytes = new Uint8Array(plainBuf);
      const hashBuf = await window.crypto.subtle.digest('SHA-256', plainBytes);
      const sha256Hex = bufToHex(hashBuf);
      return { plainBytes, sha256Hex };
    }

    async function encryptFileToWbvlt(file, passphrase, { account, category, note, folderPath, precomputedPlainBytes, precomputedSha256 }) {
      let plainBytes = precomputedPlainBytes;
      let sha256Hex = precomputedSha256;
      if (!plainBytes || !sha256Hex) {
        const res = await computeFilePlainBytesAndSha256(file);
        plainBytes = res.plainBytes;
        sha256Hex = res.sha256Hex;
      }

      const now = Date.now();
      const d = new Date(now);
      const pad2 = n => String(n).padStart(2, '0');
      const ts = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
      const randBytes = window.crypto.getRandomValues(new Uint8Array(4));
      const randHex = bufToHex(randBytes);
      const cleanAcc = (account || 'weber').replace(/[^a-zA-Z0-9_-]/g, '') || 'weber';
      const vaultId = `VLT-${ts}-${cleanAcc}-${randHex}.vlt`;

      const saltBytes = window.crypto.getRandomValues(new Uint8Array(16));
      const metaIvBytes = window.crypto.getRandomValues(new Uint8Array(12));
      const bodyIvBytes = window.crypto.getRandomValues(new Uint8Array(12));
      const aesKey = await deriveAesKey(passphrase, saltBytes, PBKDF2_ITERATIONS);

      const normFolder = normalizeVaultFolderPath(folderPath);
      const fileLastModified = Number(file.lastModified) || now;

      const metadata = {
        originalName: file.name,
        folderPath: normFolder,
        mimeType: file.type || 'application/octet-stream',
        originalSize: plainBytes.byteLength,
        sha256: sha256Hex,
        category: category || 'general',
        note: note || '',
        fileLastModified,
        createdAt: now
      };

      const header = {
        _format: VAULT_FORMAT_ID,
        version: VAULT_VERSION,
        vaultId,
        account: cleanAcc,
        createdAt: now,
        cipherSize: plainBytes.byteLength + 16,
        kdf: {
          algorithm: 'PBKDF2',
          hash: 'SHA-256',
          iterations: PBKDF2_ITERATIONS,
          salt: bytesToB64(saltBytes)
        },
        metaCipher: {
          algorithm: 'AES-GCM',
          iv: bytesToB64(metaIvBytes),
          ciphertext: ''
        },
        bodyCipher: {
          algorithm: 'AES-GCM',
          iv: bytesToB64(bodyIvBytes)
        }
      };

      const metaPlainBytes = new TextEncoder().encode(JSON.stringify(metadata));
      const metaCipherBuf = await window.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: metaIvBytes, additionalData: buildMetaAAD(header), tagLength: 128 },
        aesKey,
        metaPlainBytes
      );
      header.metaCipher.ciphertext = bytesToB64(new Uint8Array(metaCipherBuf));

      const bodyCipherBuf = await window.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: bodyIvBytes, additionalData: buildBodyAAD(header), tagLength: 128 },
        aesKey,
        plainBytes
      );

      const headerBytes = new TextEncoder().encode(JSON.stringify(header));
      const bodyCipherBytes = new Uint8Array(bodyCipherBuf);
      const totalLen = 6 + 4 + headerBytes.byteLength + bodyCipherBytes.byteLength;
      const container = new Uint8Array(totalLen);

      for (let i = 0; i < 6; i++) container[i] = VAULT_MAGIC_STR.charCodeAt(i);
      const dv = new DataView(container.buffer);
      dv.setUint32(6, headerBytes.byteLength, false); // Big-Endian
      container.set(headerBytes, 10);
      container.set(bodyCipherBytes, 10 + headerBytes.byteLength);

      return { containerBytes: container, header, metadata, vaultId };
    }

    async function decryptHeaderMetadata(header, passphrase) {
      if (!header || header._format !== VAULT_FORMAT_ID) throw new Error('不支援的標頭格式');
      const saltBytes = b64ToBytes(header.kdf.salt);
      const metaIvBytes = b64ToBytes(header.metaCipher.iv);
      const metaCipherBytes = b64ToBytes(header.metaCipher.ciphertext);
      const aesKey = await deriveAesKey(passphrase, saltBytes, header.kdf.iterations);

      const plainBuf = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: metaIvBytes, additionalData: buildMetaAAD(header), tagLength: 128 },
        aesKey,
        metaCipherBytes
      );
      return JSON.parse(new TextDecoder().decode(plainBuf));
    }

    function parseWbvltContainer(u8) {
      const bytes = u8 instanceof Uint8Array ? u8 : new Uint8Array(u8);
      if (bytes.byteLength < 12) throw new Error('檔案過小，非合法的 WBVLT1 加密容器');
      const magic = String.fromCharCode(...bytes.subarray(0, 6));
      if (magic !== VAULT_MAGIC_STR) throw new Error('檔案標頭識別碼錯誤 (非 WBVLT1 格式)');
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      const headerLen = dv.getUint32(6, false);
      if (headerLen < 2 || 10 + headerLen > bytes.byteLength) throw new Error('加密標頭長度損壞');
      const headerJson = new TextDecoder().decode(bytes.subarray(10, 10 + headerLen));
      const header = JSON.parse(headerJson);
      const bodyCipherBytes = bytes.subarray(10 + headerLen);
      return { header, bodyCipherBytes };
    }

    async function decryptFullWbvltContainer(containerBytes, passphrase) {
      const { header, bodyCipherBytes } = parseWbvltContainer(containerBytes);
      const metadata = await decryptHeaderMetadata(header, passphrase);
      const saltBytes = b64ToBytes(header.kdf.salt);
      const bodyIvBytes = b64ToBytes(header.bodyCipher.iv);
      const aesKey = await deriveAesKey(passphrase, saltBytes, header.kdf.iterations);

      const plainBuf = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: bodyIvBytes, additionalData: buildBodyAAD(header), tagLength: 128 },
        aesKey,
        bodyCipherBytes
      );
      const plainBytes = new Uint8Array(plainBuf);

      if (metadata.sha256) {
        const digest = await window.crypto.subtle.digest('SHA-256', plainBytes);
        if (bufToHex(digest) !== metadata.sha256) {
          throw new Error('解密後 SHA-256 完整性校驗不一致！檔案可能損壞');
        }
      }
      return { header, metadata, plainBytes };
    }

    // ============================================================
    // 🍓 軌道一：樹莓派 API Server 通訊函式
    // ============================================================
    async function uploadWbvltToPi(fileName, containerBytes) {
      const { piUrl, piKey, hasPi } = getConnConfig();
      if (!hasPi) throw new Error('未設定樹莓派伺服器');
      const fd = new FormData();
      const blob = new Blob([containerBytes], { type: 'application/octet-stream' });
      fd.append('photo', blob, fileName);

      const res = await fetch(`${piUrl}/upload`, {
        method: 'POST',
        headers: {
          'x-api-key': piKey,
          'x-target-path': encodeURIComponent('Vault'),
          'x-original-name': encodeURIComponent(fileName)
        },
        body: fd
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
      return json;
    }

    async function fetchVaultListFromPi() {
      const { piUrl, piKey, account, hasPi } = getConnConfig();
      if (!hasPi) return { ok: false, files: [] };
      const res = await fetch(`${piUrl}/api/vault/list?account=${encodeURIComponent(account)}`, {
        headers: { 'x-api-key': piKey }
      });
      if (!res.ok) throw new Error(`Pi HTTP ${res.status}`);
      const json = await res.json();
      if (json.freeBytes !== undefined && json.freeBytes !== null) {
        const el = document.getElementById('piSpaceBadge');
        if (el) el.textContent = `🍓 剩餘 ${formatBytes(json.freeBytes)} · 單檔 ${json.maxUploadMb || 50}MB`;
      }
      return { ok: true, files: json.files || [] };
    }

    async function downloadWbvltFromPi(fileName) {
      const { piUrl, piKey, hasPi } = getConnConfig();
      if (!hasPi) throw new Error('未設定樹莓派');
      const encoded = encodeURIComponent(`Vault/${fileName}`);
      const res = await fetch(`${piUrl}/download/${encoded}`, {
        headers: { 'x-api-key': piKey }
      });
      if (!res.ok) throw new Error(`樹莓派下載失敗 (HTTP ${res.status})`);
      return new Uint8Array(await res.arrayBuffer());
    }

    async function deleteWbvltFromPi(fileName) {
      const { piUrl, piKey, hasPi } = getConnConfig();
      if (!hasPi) return false;
      const res = await fetch(`${piUrl}/delete-file`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': piKey },
        body: JSON.stringify({ path: `Vault/${fileName}` })
      });
      return res.ok;
    }

    // ============================================================
    // ☁️ 軌道二：Google 雲端硬碟 (GAS Web App) 通訊函式
    // ============================================================
    async function uploadWbvltToGas(fileName, containerBytes, header) {
      const { gasUrl, gasKey, account, hasGas } = getConnConfig();
      if (!hasGas) throw new Error('未設定 Google Drive (GAS)');
      if (containerBytes.byteLength > GAS_MAX_SAFE_BYTES) {
        throw new Error(`超過 GAS 單次 25MB 限制 (${formatBytes(containerBytes.byteLength)})`);
      }
      const res = await fetch(gasUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action: 'vault_upload',
          apiKey: gasKey,
          account,
          fileName,
          header,
          base64: bytesToB64(containerBytes)
        })
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || `GAS HTTP ${res.status}`);
      return json;
    }

    async function fetchVaultListFromGas() {
      const { gasUrl, gasKey, account, hasGas } = getConnConfig();
      if (!hasGas) return { ok: false, files: [] };
      const res = await fetch(gasUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action: 'vault_list',
          apiKey: gasKey,
          account
        })
      });
      const json = await res.json();
      if (!res.ok || !json.success) throw new Error(json.error || `GAS HTTP ${res.status}`);
      return { ok: true, files: json.files || [] };
    }

    async function downloadWbvltFromGas(fileName) {
      const { gasUrl, gasKey, hasGas } = getConnConfig();
      if (!hasGas) throw new Error('未設定 Google Drive (GAS)');
      const res = await fetch(gasUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action: 'vault_download',
          apiKey: gasKey,
          fileName
        })
      });
      const json = await res.json();
      if (!res.ok || !json.success || !json.base64) {
        throw new Error(json.error || 'Google Drive 下載失敗');
      }
      return b64ToBytes(json.base64);
    }

    async function deleteWbvltFromGas(fileName) {
      const { gasUrl, gasKey, hasGas } = getConnConfig();
      if (!hasGas) return false;
      const res = await fetch(gasUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({
          action: 'vault_delete',
          apiKey: gasKey,
          fileName
        })
      });
      const json = await res.json().catch(() => ({}));
      return Boolean(res.ok && json.success);
    }

    // ============================================================
    // 🔄 雙軌清單整合、標頭解密與自癒補同步 (Split-Brain Self-Healing)
    // ============================================================
    async function refreshVaultList() {
      const flags = getEffectiveVaultTrackFlags();
      const { unified, hasPi, hasGas, noVaultScope, account } = flags;
      const spin = document.getElementById('refreshSpinIcon');
      if (spin) spin.classList.add('fa-spin');

      try {
        const badge = document.getElementById('dualTrackBadge');
        const spaceEl = document.getElementById('piSpaceBadge');

        if (unified) {
          if (noVaultScope) {
            if (badge) {
              badge.innerHTML = `<span class="text-rose-600 dark:text-rose-400">⛔ 無 Vault 權限</span>`;
            }
            if (spaceEl) spaceEl.textContent = '僅限本機離線加解密';
            _vaultItems = [];
            updateFolderDatalistUI();
            updateSelfHealBanner(false, false);
            renderVaultList();
            return;
          }

          const mergedRes = await window.WeberCloudStorage.vaultListMerged({ account });
          const oracleRes = mergedRes && mergedRes.tracks ? mergedRes.tracks.oracle : null;
          const driveRes = mergedRes && mergedRes.tracks ? mergedRes.tracks.google_drive : null;
          const piOk = Boolean(hasPi && oracleRes && oracleRes.ok);
          const gasOk = Boolean(hasGas && driveRes && driveRes.ok);
          const piCount = piOk && Array.isArray(oracleRes.files) ? oracleRes.files.length : 0;
          const gasCount = gasOk && Array.isArray(driveRes.files) ? driveRes.files.length : 0;

          if (spaceEl) {
            if (mergedRes.freeBytes !== undefined && mergedRes.freeBytes !== null) {
              spaceEl.textContent = `🍓 剩餘 ${formatBytes(mergedRes.freeBytes)} · 單檔 ${mergedRes.maxUploadMb || 50}MB`;
            } else if (hasGas && !hasPi) {
              spaceEl.textContent = '☁️ Google Drive 直連 (大檔續傳)';
            } else {
              spaceEl.textContent = '上限 50MB/檔';
            }
          }

          if (badge) {
            const piStatus = !hasPi ? '🍓 未啟用' : (piOk ? `🍓 🟢 (${piCount})` : '🍓 🔴 離線');
            const gasStatus = !hasGas ? '☁️ 未啟用' : (gasOk ? `☁️ 🟢 (${gasCount})` : '☁️ 🔴 離線');
            badge.innerHTML = `<span>${piStatus}</span><span class="text-slate-300 dark:text-slate-600">|</span><span>${gasStatus}</span>`;
          }

          const rawList = Array.isArray(mergedRes && mergedRes.files) ? mergedRes.files : [];
          _vaultItems = rawList.map(f => ({
            fileName: f.fileName,
            size: f.size,
            createdAt: (f.header && f.header.createdAt) || f.mtimeMs || Date.now(),
            header: f.header,
            onPi: Array.isArray(f.tracks) && f.tracks.includes('oracle'),
            onGas: Array.isArray(f.tracks) && f.tracks.includes('google_drive'),
            driveFileId: f.driveFileId || null,
            tracks: Array.isArray(f.tracks) ? f.tracks.slice() : [],
            decryptedMeta: null,
            decryptFailed: false
          })).sort((a, b) => b.createdAt - a.createdAt);

          if (_memoryPassphrase) {
            await loadEncryptedCustomFolders(_memoryPassphrase);
            await decryptAllLoadedHeaders(_memoryPassphrase);
          }
          updateFolderDatalistUI();
          updateSelfHealBanner(piOk, gasOk);
          renderVaultList();
          return;
        }

        const [piSettled, gasSettled] = await Promise.allSettled([
          hasPi ? fetchVaultListFromPi() : Promise.resolve({ ok: false, files: [] }),
          hasGas ? fetchVaultListFromGas() : Promise.resolve({ ok: false, files: [] })
        ]);

        const piOk = piSettled.status === 'fulfilled' && piSettled.value.ok;
        const gasOk = gasSettled.status === 'fulfilled' && gasSettled.value.ok;
        const piFiles = piOk ? piSettled.value.files : [];
        const gasFiles = gasOk ? gasSettled.value.files : [];

        // 更新頂部雙軌連線狀態徽章
        if (badge) {
          const piStatus = !hasPi ? '🍓 未設' : (piOk ? `🍓 🟢 (${piFiles.length})` : '🍓 🔴 離線');
          const gasStatus = !hasGas ? '☁️ 未設' : (gasOk ? `☁️ 🟢 (${gasFiles.length})` : '☁️ 🔴 離線');
          badge.innerHTML = `<span>${piStatus}</span><span class="text-slate-300 dark:text-slate-600">|</span><span>${gasStatus}</span>`;
        }

        const map = new Map();
        for (const f of piFiles) {
          map.set(f.fileName, {
            fileName: f.fileName,
            size: f.size,
            createdAt: (f.header && f.header.createdAt) || f.mtimeMs || Date.now(),
            header: f.header,
            onPi: true,
            onGas: false,
            driveFileId: null,
            tracks: ['oracle'],
            decryptedMeta: null,
            decryptFailed: false
          });
        }
        for (const f of gasFiles) {
          if (map.has(f.fileName)) {
            const existing = map.get(f.fileName);
            existing.onGas = true;
            if (!existing.tracks.includes('google_drive')) existing.tracks.push('google_drive');
          } else {
            map.set(f.fileName, {
              fileName: f.fileName,
              size: f.size,
              createdAt: (f.header && f.header.createdAt) || f.mtimeMs || Date.now(),
              header: f.header,
              onPi: false,
              onGas: true,
              driveFileId: null,
              tracks: ['google_drive'],
              decryptedMeta: null,
              decryptFailed: false
            });
          }
        }

        _vaultItems = Array.from(map.values()).sort((a, b) => b.createdAt - a.createdAt);

        if (_memoryPassphrase) {
          await loadEncryptedCustomFolders(_memoryPassphrase);
          await decryptAllLoadedHeaders(_memoryPassphrase);
        }
        updateFolderDatalistUI();
        updateSelfHealBanner(piOk, gasOk);
        renderVaultList();
      } finally {
        if (spin) spin.classList.remove('fa-spin');
      }
    }

    async function decryptAllLoadedHeaders(passphrase) {
      let successAny = false;
      for (const item of _vaultItems) {
        if (!item.header) continue;
        try {
          item.decryptedMeta = await decryptHeaderMetadata(item.header, passphrase);
          item.decryptFailed = false;
          successAny = true;
        } catch (_) {
          item.decryptedMeta = null;
          item.decryptFailed = true;
        }
      }
      return successAny;
    }

    function updateSelfHealBanner(piOk, gasOk) {
      const { hasPi, hasGas } = getEffectiveVaultTrackFlags();
      const banner = document.getElementById('selfHealBanner');
      const textEl = document.getElementById('selfHealBannerText');
      if (!banner) return;
      if (!(hasPi && hasGas && piOk && gasOk)) {
        banner.classList.add('hidden');
        return;
      }
      const missingCount = _vaultItems.filter(it => !it.onPi || !it.onGas).length;
      if (missingCount > 0) {
        if (textEl) {
          textEl.textContent = `偵測到 ${missingCount} 個加密檔案僅存在於單邊（🍓 私人伺服器 或 ☁️ Google Drive），可一鍵原封轉傳密文補齊雙軌！`;
        }
        banner.classList.remove('hidden');
      } else {
        banner.classList.add('hidden');
      }
    }

    // 單檔雙軌補同步（不需解密，直接搬移 .vlt 密文並由接收端校驗 WBVLT1 Header）
    async function syncSingleTrack(fileName) {
      const item = _vaultItems.find(x => x.fileName === fileName);
      if (!item) return;
      const flags = getEffectiveVaultTrackFlags();
      try {
        if (item.onPi && !item.onGas) {
          showToast(`⏳ 正在從 🍓 私人伺服器提取密文並補傳至 ☁️ Google Drive...`, 'info');
          if (flags.unified && window.WeberCloudStorage) {
            const dl = await window.WeberCloudStorage.oracle.vaultDownload(fileName);
            if (!dl || !dl.ok || !dl.bytes) throw new Error((dl && dl.error) || '私人伺服器讀取失敗');
            const up = await window.WeberCloudStorage.gdrive.vaultUpload(fileName, dl.bytes);
            item.driveFileId = (up && up.fileId) || item.driveFileId;
          } else {
            const bytes = await downloadWbvltFromPi(fileName);
            await uploadWbvltToGas(fileName, bytes, item.header);
          }
          item.onGas = true;
          if (!Array.isArray(item.tracks)) item.tracks = [];
          if (!item.tracks.includes('google_drive')) item.tracks.push('google_drive');
          showToast(`✅ 已成功將 ${fileName} 補齊至 ☁️ Google Drive！`, 'success');
        } else if (item.onGas && !item.onPi) {
          showToast(`⏳ 正在從 ☁️ Google Drive 提取密文並補傳至 🍓 私人伺服器...`, 'info');
          if (flags.unified && window.WeberCloudStorage) {
            const dl = await window.WeberCloudStorage.gdrive.vaultDownload(item.driveFileId || fileName);
            if (!dl || !dl.ok || !dl.bytes) throw new Error((dl && dl.error) || 'Google Drive 讀取失敗');
            await window.WeberCloudStorage.oracle.vaultUpload(fileName, dl.bytes);
          } else {
            const bytes = await downloadWbvltFromGas(fileName);
            await uploadWbvltToPi(fileName, bytes);
          }
          item.onPi = true;
          if (!Array.isArray(item.tracks)) item.tracks = [];
          if (!item.tracks.includes('oracle')) item.tracks.push('oracle');
          showToast(`✅ 已成功將 ${fileName} 補齊至 🍓 私人伺服器！`, 'success');
        }
        renderVaultList();
        updateSelfHealBanner(true, true);
      } catch (e) {
        showToast(`❌ 補同步失敗：${e.message}`, 'error');
      }
    }

    async function syncAllMissingTracks() {
      const missing = _vaultItems.filter(it => !it.onPi || !it.onGas);
      if (!missing.length) return;
      const btn = document.getElementById('selfHealAllBtn');
      if (btn) { btn.disabled = true; btn.textContent = '⏳ 雙軌補齊中...'; }
      try {
        for (const it of missing) {
          await syncSingleTrack(it.fileName);
        }
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '🔄 一鍵雙軌自癒補齊'; }
      }
    }

    // ============================================================
    // 📤 選檔、資料夾拖曳解析、重複檔案比對與雙軌上傳流程
    // ============================================================
    function handleDragOver(e) {
      e.preventDefault();
      document.getElementById('dropZone').classList.add('drop-active');
    }
    function handleDragLeave(e) {
      e.preventDefault();
      document.getElementById('dropZone').classList.remove('drop-active');
    }

    async function readDroppedEntriesRecursive(entry, parentPath = '') {
      if (!entry) return [];
      if (entry.isFile) {
        return new Promise((resolve) => {
          entry.file(
            f => resolve([{ file: f, relFolder: normalizeVaultFolderPath(parentPath) }]),
            () => resolve([])
          );
        });
      }
      if (entry.isDirectory) {
        const dirReader = entry.createReader();
        const entries = [];
        const readBatch = () => new Promise((resolve) => {
          dirReader.readEntries(batch => {
            if (!batch || batch.length === 0) resolve();
            else {
              entries.push(...batch);
              readBatch().then(resolve);
            }
          }, () => resolve());
        });
        await readBatch();
        const nextParent = joinVaultFolderPath(parentPath, entry.name);
        const results = [];
        for (const child of entries) {
          const sub = await readDroppedEntriesRecursive(child, nextParent);
          results.push(...sub);
        }
        return results;
      }
      return [];
    }

    async function handleDrop(e) {
      e.preventDefault();
      document.getElementById('dropZone').classList.remove('drop-active');
      if (!e.dataTransfer) return;

      // 優先檢查是否拖曳包含資料夾 (webkitGetAsEntry)
      if (e.dataTransfer.items && e.dataTransfer.items.length > 0) {
        const entries = [];
        for (let i = 0; i < e.dataTransfer.items.length; i++) {
          const item = e.dataTransfer.items[i];
          if (item && typeof item.webkitGetAsEntry === 'function') {
            const entry = item.webkitGetAsEntry();
            if (entry) entries.push(entry);
          }
        }
        if (entries.some(en => en.isDirectory)) {
          const collected = [];
          for (const en of entries) {
            const items = await readDroppedEntriesRecursive(en, '');
            collected.push(...items);
          }
          if (collected.length > 0) {
            addSelectedFiles(collected);
            return;
          }
        }
      }

      if (e.dataTransfer.files) {
        addSelectedFiles(Array.from(e.dataTransfer.files));
      }
    }

    function handleFileSelect(e) {
      if (e.target && e.target.files) {
        addSelectedFiles(Array.from(e.target.files));
        e.target.value = '';
      }
    }

    function handleFolderSelect(e) {
      if (e.target && e.target.files) {
        const rawFiles = Array.from(e.target.files);
        const wrapped = rawFiles.map(f => {
          const rel = String(f.webkitRelativePath || '');
          const parts = rel.split('/').filter(Boolean);
          const relFolder = parts.length > 1 ? normalizeVaultFolderPath(parts.slice(0, -1).join('/')) : '';
          return { file: f, relFolder };
        });
        addSelectedFiles(wrapped);
        e.target.value = '';
      }
    }

    function resolveTargetFolderForSelectedEntry(entry) {
      const baseInput = document.getElementById('uploadFolderPath');
      const baseFolder = normalizeVaultFolderPath(baseInput ? baseInput.value : _currentFolderPath);
      return joinVaultFolderPath(baseFolder, entry.relFolder || '');
    }

    function addSelectedFiles(filesOrEntries) {
      let skippedInQueue = 0;
      for (const raw of filesOrEntries) {
        const file = raw && raw.file instanceof File ? raw.file : raw;
        if (!file || !file.name) continue;
        // 略過系統隱藏垃圾檔
        if (file.name === '.DS_Store' || file.name === 'Thumbs.db') continue;
        const relFolder = raw && typeof raw.relFolder === 'string' ? normalizeVaultFolderPath(raw.relFolder) : '';

        // 檢查佇列內是否已有同路徑+同檔名檔案
        const existingIdx = _selectedFiles.findIndex(
          x => x.file.name === file.name && x.relFolder === relFolder
        );
        if (existingIdx !== -1) {
          // 若同一批佇列重複選入同名檔，直接以較新或剛選入的替換，避免佇列內重複
          _selectedFiles[existingIdx] = { file, relFolder };
          skippedInQueue++;
        } else {
          _selectedFiles.push({ file, relFolder });
        }
      }
      if (skippedInQueue > 0) {
        showToast(`ℹ️ 已自動合併佇列內 ${skippedInQueue} 個重複選取的同名檔案`, 'info');
      }
      renderSelectedFiles();
    }

    function removeSelectedFile(idx) {
      _selectedFiles.splice(idx, 1);
      renderSelectedFiles();
    }

    function renderSelectedFiles() {
      const box = document.getElementById('selectedFilesBox');
      if (!box) return;
      if (_selectedFiles.length === 0) {
        box.classList.add('hidden');
        box.innerHTML = '';
        return;
      }
      box.classList.remove('hidden');
      box.innerHTML = _selectedFiles.map((entry, idx) => {
        const f = entry.file;
        const targetFolder = resolveTargetFolderForSelectedEntry(entry);
        const folderBadge = targetFolder
          ? `<span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-100/80 dark:bg-amber-950 text-amber-800 dark:text-amber-300 shrink-0">📁 ${escapeHtml(targetFolder)}</span>`
          : '';
        return `
          <div class="flex items-center justify-between px-3 py-2 rounded-xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200/70 dark:border-slate-700 text-xs">
            <div class="flex items-center gap-2 min-w-0">
              <i class="fa-solid fa-file text-indigo-500 shrink-0"></i>
              ${folderBadge}
              <span class="font-semibold truncate">${escapeHtml(f.name)}</span>
              <span class="text-[11px] font-mono text-slate-400 shrink-0">(${formatBytes(f.size)})</span>
            </div>
            <button onclick="removeSelectedFile(${idx})" class="text-slate-400 hover:text-rose-500 ml-2">
              <i class="fa-solid fa-trash-can"></i>
            </button>
          </div>
        `;
      }).join('');
    }

    // 彈出重複檔案新舊比對確認視窗
    function promptDuplicateConflictModal({ existingItem, incomingFile, incomingSha256, targetFolder, hasMultipleInQueue }) {
      return new Promise((resolve) => {
        _dupModalResolver = resolve;
        const modal = document.getElementById('duplicateConflictModal');
        const badge = document.getElementById('dupComparisonVerdictBadge');
        const subtext = document.getElementById('dupConflictSubtext');
        const applyWrap = document.getElementById('dupApplyAllWrap');
        const applyCb = document.getElementById('dupApplyToAllCheckbox');

        if (applyCb) applyCb.checked = false;
        if (applyWrap) {
          if (hasMultipleInQueue) applyWrap.classList.remove('hidden');
          else applyWrap.classList.add('hidden');
        }

        const exMeta = existingItem.decryptedMeta || {};
        const exTimeMs = Number(exMeta.fileLastModified || exMeta.createdAt || existingItem.createdAt || 0);
        const inTimeMs = Number(incomingFile.lastModified || Date.now());
        const exSize = Number(exMeta.originalSize ?? existingItem.size ?? 0);
        const inSize = Number(incomingFile.size || 0);
        const exHash = String(exMeta.sha256 || '');
        const isSameContent = Boolean(exHash && incomingSha256 && exHash === incomingSha256);

        const folderDisplay = targetFolder ? `📁 ${targetFolder}/` : '🏠 根目錄/';
        document.getElementById('dupExistingName').textContent = `${folderDisplay}${exMeta.originalName || incomingFile.name}`;
        document.getElementById('dupIncomingName').textContent = `${folderDisplay}${incomingFile.name}`;

        const fmtTime = ms => ms ? new Date(ms).toLocaleString('zh-TW', { hour12: false }) : '未知時間';
        document.getElementById('dupExistingTime').textContent = `🕒 修改/建立：${fmtTime(exTimeMs)}`;
        document.getElementById('dupIncomingTime').textContent = `🕒 本機修改：${fmtTime(inTimeMs)}`;
        document.getElementById('dupExistingSize').textContent = `📦 大小：${formatBytes(exSize)}`;
        document.getElementById('dupIncomingSize').textContent = `📦 大小：${formatBytes(inSize)}`;
        document.getElementById('dupExistingHash').textContent = `🛡️ SHA256：${exHash ? exHash.slice(0, 12) + '...' : '未知'}`;
        document.getElementById('dupIncomingHash').textContent = `🛡️ SHA256：${incomingSha256 ? incomingSha256.slice(0, 12) + '...' : '未知'}`;

        const exTag = document.getElementById('dupExistingTag');
        const inTag = document.getElementById('dupIncomingTag');

        // 允許 1 秒內誤差視為同時間
        const diffMs = inTimeMs - exTimeMs;
        if (isSameContent) {
          badge.textContent = '🟢 SHA-256 內容 100% 相同';
          badge.className = 'text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-950/80 dark:text-emerald-300';
          subtext.textContent = `「${incomingFile.name}」已經存在於「${targetFolder || '根目錄'}」，且經 SHA-256 比對內容與雲端舊檔完全相同！建議可略過不重複上傳，或選擇覆蓋更新時間戳記。`;
          exTag.textContent = '內容相同';
          inTag.textContent = '內容相同';
        } else if (diffMs > 1000) {
          badge.textContent = '🆕 本次上傳檔案較新';
          badge.className = 'text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-indigo-100 text-indigo-800 dark:bg-indigo-950/80 dark:text-indigo-300';
          subtext.textContent = `雲端「${targetFolder || '根目錄'}」已有同名檔案「${incomingFile.name}」，但您本次上傳的本機檔案修改時間較新，請問是否要覆蓋舊檔？`;
          exTag.textContent = '較舊版本';
          inTag.textContent = '🔥 較新版本';
        } else if (diffMs < -1000) {
          badge.textContent = '⚠️ 雲端現有檔案較新';
          badge.className = 'text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-800 dark:bg-rose-950/80 dark:text-rose-300';
          subtext.textContent = `注意！雲端「${targetFolder || '根目錄'}」上的同名檔案「${incomingFile.name}」比您準備上傳的本機檔案還要新，請確認是否仍要覆蓋？`;
          exTag.textContent = '🔥 較新版本';
          inTag.textContent = '較舊版本';
        } else {
          badge.textContent = '🔄 同時間不同內容';
          badge.className = 'text-[11px] font-bold px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-950/80 dark:text-amber-300';
          subtext.textContent = `雲端「${targetFolder || '根目錄'}」已有同名檔案「${incomingFile.name}」（時間相近但 SHA-256 內容不同），請問是否覆蓋？`;
          exTag.textContent = '現有版本';
          inTag.textContent = '準備上傳';
        }

        modal.classList.remove('hidden');
      });
    }

    function resolveDuplicateModalChoice(action) {
      const modal = document.getElementById('duplicateConflictModal');
      const applyCb = document.getElementById('dupApplyToAllCheckbox');
      const applyAll = Boolean(applyCb && applyCb.checked);
      if (modal) modal.classList.add('hidden');
      if (typeof _dupModalResolver === 'function') {
        const fn = _dupModalResolver;
        _dupModalResolver = null;
        fn({ action, applyAll });
      }
    }

    async function startEncryptAndUpload(localOnly = false) {
      if (_selectedFiles.length === 0) {
        showToast('請先選擇要加密備份的檔案！', 'error');
        return;
      }
      if (!_memoryPassphrase) {
        openPassphraseModal(() => startEncryptAndUpload(localOnly));
        return;
      }

      const flags = getEffectiveVaultTrackFlags();
      const { unified, account, hasPi, hasGas, noVaultScope } = flags;
      if (!localOnly && unified && noVaultScope) {
        showToast('⛔ 目前登入帳號沒有 Vault 雲端儲存權限，請改點「僅加密存本機」或切換帳號', 'error');
        return;
      }
      if (!localOnly && !hasPi && !hasGas) {
        showToast('請先登入全站帳號，或設定 🍓 私人伺服器 / ☁️ Google Drive 連線資訊，或改點「僅加密存本機」', 'error');
        openSettingsModal();
        return;
      }

      // 確保目前已載入之雲端清單都已解密標頭，才能精準比對同資料夾同名檔案
      if (!localOnly && _vaultItems.some(it => !it.decryptedMeta && !it.decryptFailed)) {
        await decryptAllLoadedHeaders(_memoryPassphrase);
      }

      const category = document.getElementById('uploadCategory').value;
      const note = document.getElementById('uploadNote').value.trim();
      const baseFolderInput = document.getElementById('uploadFolderPath');
      const baseFolder = normalizeVaultFolderPath(baseFolderInput ? baseFolderInput.value : _currentFolderPath);

      const progBox = document.getElementById('uploadProgressList');
      progBox.classList.remove('hidden');
      progBox.innerHTML = '';

      const btn = document.getElementById('encryptUploadBtn');
      if (btn) btn.disabled = true;

      let batchDuplicatePolicy = null; // 'overwrite' | 'skip' | 'keep_both'

      try {
        const queue = [..._selectedFiles];
        _selectedFiles = [];
        renderSelectedFiles();
        document.getElementById('uploadNote').value = '';

        for (let idx = 0; idx < queue.length; idx++) {
          const entry = queue[idx];
          const file = entry.file;
          const targetFolder = joinVaultFolderPath(baseFolder, entry.relFolder || '');

          const row = document.createElement('div');
          row.className = 'p-3 rounded-xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 space-y-1';
          const displayPathName = targetFolder ? `${targetFolder}/${file.name}` : file.name;
          row.innerHTML = `
            <div class="flex items-center justify-between font-bold">
              <span class="truncate max-w-[220px]">🔐 ${escapeHtml(displayPathName)}</span>
              <span class="text-[11px] font-mono text-indigo-600 dark:text-indigo-400" data-role="step">計算雜湊與檢查重複...</span>
            </div>
            <div class="text-[11px] text-slate-500 font-mono" data-role="detail">正在計算 SHA-256...</div>
          `;
          progBox.prepend(row);
          const stepEl = row.querySelector('[data-role="step"]');
          const detailEl = row.querySelector('[data-role="detail"]');

          try {
            const { plainBytes, sha256Hex } = await computeFilePlainBytesAndSha256(file);

            // 比對雲端同一加密虛擬資料夾底下是否已有同名檔案
            let duplicates = [];
            if (!localOnly) {
              duplicates = _vaultItems.filter(it => {
                if (!it.decryptedMeta) return false;
                const itFolder = normalizeVaultFolderPath(it.decryptedMeta.folderPath);
                return itFolder === targetFolder && it.decryptedMeta.originalName === file.name;
              });
            }

            let chosenAction = 'keep_both';
            if (duplicates.length > 0) {
              // 以最新的一筆既有檔案作為比對基準
              const newestExisting = duplicates[0];
              if (batchDuplicatePolicy) {
                chosenAction = batchDuplicatePolicy;
              } else {
                stepEl.textContent = '⏸️ 等待確認是否覆蓋同名檔案...';
                const decision = await promptDuplicateConflictModal({
                  existingItem: newestExisting,
                  incomingFile: file,
                  incomingSha256: sha256Hex,
                  targetFolder,
                  hasMultipleInQueue: (queue.length - idx) > 1
                });
                chosenAction = decision.action;
                if (decision.applyAll) {
                  batchDuplicatePolicy = decision.action;
                }
              }

              if (chosenAction === 'skip') {
                stepEl.textContent = '⏭️ 已略過 (保留雲端原檔)';
                stepEl.className = 'text-[11px] font-mono text-slate-500 font-bold';
                detailEl.textContent = `未重複上傳 ${displayPathName}`;
                continue;
              }
            }

            stepEl.textContent = 'PBKDF2 + AES-GCM 加密中...';
            detailEl.textContent = '正在封裝 WBVLT1 零知識容器...';

            const { containerBytes, header, vaultId } = await encryptFileToWbvlt(file, _memoryPassphrase, {
              account,
              category,
              note,
              folderPath: targetFolder,
              precomputedPlainBytes: plainBytes,
              precomputedSha256: sha256Hex
            });

            if (targetFolder) {
              _customFolders.add(targetFolder);
            }

            if (localOnly) {
              triggerBrowserDownload(containerBytes, vaultId, 'application/octet-stream');
              stepEl.textContent = '✅ 已加密下載至本機';
              stepEl.className = 'text-[11px] font-mono text-emerald-600 font-bold';
              detailEl.textContent = `容器代號: ${vaultId} (${formatBytes(containerBytes.byteLength)})`;
              continue;
            }

            stepEl.textContent = '🚀 雙軌平行上傳中...';
            let piOk = false;
            let gasOk = false;
            let piMsg = '🍓 略過';
            let gasMsg = '☁️ 略過';

            if (unified && window.WeberCloudStorage && typeof window.WeberCloudStorage.vaultUploadDual === 'function') {
              const upRes = await window.WeberCloudStorage.vaultUploadDual(vaultId, containerBytes);
              const oTrack = upRes && upRes.tracks ? upRes.tracks.oracle : null;
              const gTrack = upRes && upRes.tracks ? upRes.tracks.google_drive : null;
              piOk = Boolean(hasPi && oTrack && oTrack.ok);
              gasOk = Boolean(hasGas && gTrack && gTrack.ok);
              piMsg = !hasPi ? '🍓 略過' : (piOk ? '🍓 私人伺服器: ✅ 成功' : `🍓 私人伺服器: ❌ ${(oTrack && oTrack.error) || '失敗'}`);
              gasMsg = !hasGas ? '☁️ 略過' : (gasOk ? '☁️ GDrive: ✅ 成功' : `☁️ GDrive: ❌ ${(gTrack && gTrack.error) || '失敗'}`);
            } else {
              const [piRes, gasRes] = await Promise.allSettled([
                hasPi ? uploadWbvltToPi(vaultId, containerBytes) : Promise.reject(new Error('未啟用')),
                hasGas ? uploadWbvltToGas(vaultId, containerBytes, header) : Promise.reject(new Error('未啟用'))
              ]);
              piOk = piRes.status === 'fulfilled';
              gasOk = gasRes.status === 'fulfilled';
              piMsg = !hasPi ? '🍓 略過' : (piOk ? '🍓 私人伺服器: ✅ 成功' : `🍓 私人伺服器: ❌ ${piRes.reason.message}`);
              gasMsg = !hasGas ? '☁️ 略過' : (gasOk ? '☁️ GDrive: ✅ 成功' : `☁️ GDrive: ❌ ${gasRes.reason.message}`);
            }

            const allEnabledOk = (!hasPi || piOk) && (!hasGas || gasOk);
            if (piOk || gasOk) {
              // Copy-on-Write 安全覆蓋：確認新加密容器已成功上傳後，才移除舊的同名重複檔案
              if (duplicates.length > 0 && chosenAction === 'overwrite') {
                stepEl.textContent = '🧹 正在清理被覆蓋的舊版加密檔...';
                for (const oldItem of duplicates) {
                  await deleteItemFromClouds(oldItem).catch(() => {});
                }
                stepEl.textContent = allEnabledOk ? '🟢 安全覆蓋並完成備份' : '🟡 安全覆蓋完成 (單軌成功)';
              } else {
                stepEl.textContent = allEnabledOk ? '🟢 備份完成' : '🟡 單軌備份成功 (可稍後補同步)';
              }
              stepEl.className = `text-[11px] font-mono font-bold ${allEnabledOk ? 'text-emerald-600' : 'text-amber-600'}`;
              detailEl.textContent = `${piMsg} ｜ ${gasMsg}`;
            } else {
              stepEl.textContent = '❌ 雙軌皆上傳失敗 (舊檔完好保留)';
              stepEl.className = 'text-[11px] font-mono font-bold text-rose-600';
              detailEl.textContent = `${piMsg} ｜ ${gasMsg}`;
            }
          } catch (err) {
            stepEl.textContent = '❌ 加密或上傳異常';
            stepEl.className = 'text-[11px] font-mono font-bold text-rose-600';
            detailEl.textContent = err.message;
          }
        }

        if (_memoryPassphrase) {
          await saveEncryptedCustomFolders(_memoryPassphrase);
        }
        if (!localOnly) await refreshVaultList();
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    // ============================================================
    // 📥 從雲端解密下載、安全預覽、移動資料夾與刪除
    // ============================================================
    async function fetchContainerBytesSmart(item) {
      const flags = getEffectiveVaultTrackFlags();
      if (flags.unified && window.WeberCloudStorage && typeof window.WeberCloudStorage.vaultDownloadFallback === 'function') {
        if (flags.noVaultScope) throw new Error('目前帳號無 Vault 雲端權限');
        const res = await window.WeberCloudStorage.vaultDownloadFallback({
          fileName: item.fileName,
          driveFileId: item.driveFileId,
          tracks: item.tracks
        });
        if (res && res.ok && res.bytes) return res.bytes;
        throw new Error((res && res.error) || '雲端下載失敗');
      }
      if (item.onPi) {
        try {
          return await downloadWbvltFromPi(item.fileName);
        } catch (e) {
          if (item.onGas) {
            showToast('🍓 私人伺服器無法連線，已自動切換從 ☁️ Google Drive 讀取密文！', 'info');
            return await downloadWbvltFromGas(item.fileName);
          }
          throw e;
        }
      }
      if (item.onGas) {
        return await downloadWbvltFromGas(item.fileName);
      }
      throw new Error('找不到可用的儲存來源');
    }

    // 共用 WBVLT1 Header Metadata 重封裝並更新雙軌雲端（保留原始內容明文並以新 IV/AAD 重新加密封裝）
    async function rewrapVaultItemFolder(item, targetFolder) {
      const fileName = item.fileName;
      const flags = getEffectiveVaultTrackFlags();
      const { unified, hasPi, hasGas } = flags;

      const oldContainer = await fetchContainerBytesSmart(item);
      const { header, bodyCipherBytes } = parseWbvltContainer(oldContainer);
      const metadata = await decryptHeaderMetadata(header, _memoryPassphrase);
      metadata.folderPath = targetFolder;

      const saltBytes = b64ToBytes(header.kdf.salt);
      const newMetaIv = window.crypto.getRandomValues(new Uint8Array(12));
      const aesKey = await deriveAesKey(_memoryPassphrase, saltBytes, header.kdf.iterations);

      const updatedHeader = JSON.parse(JSON.stringify(header));
      updatedHeader.metaCipher.iv = bytesToB64(newMetaIv);
      const metaPlainBytes = new TextEncoder().encode(JSON.stringify(metadata));
      const metaCipherBuf = await window.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: newMetaIv, additionalData: buildMetaAAD(updatedHeader), tagLength: 128 },
        aesKey,
        metaPlainBytes
      );
      updatedHeader.metaCipher.ciphertext = bytesToB64(new Uint8Array(metaCipherBuf));

      // 因為 Body AAD 綁定了 metaCiphertext，需以同一把金鑰重新封裝 Body Ciphertext
      const plainBuf = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: b64ToBytes(header.bodyCipher.iv), additionalData: buildBodyAAD(header), tagLength: 128 },
        aesKey,
        bodyCipherBytes
      );
      const newBodyIv = window.crypto.getRandomValues(new Uint8Array(12));
      updatedHeader.bodyCipher.iv = bytesToB64(newBodyIv);
      const newBodyCipherBuf = await window.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: newBodyIv, additionalData: buildBodyAAD(updatedHeader), tagLength: 128 },
        aesKey,
        new Uint8Array(plainBuf)
      );

      const headerBytes = new TextEncoder().encode(JSON.stringify(updatedHeader));
      const newBodyBytes = new Uint8Array(newBodyCipherBuf);
      const newContainer = new Uint8Array(10 + headerBytes.byteLength + newBodyBytes.byteLength);
      for (let i = 0; i < 6; i++) newContainer[i] = VAULT_MAGIC_STR.charCodeAt(i);
      new DataView(newContainer.buffer).setUint32(6, headerBytes.byteLength, false);
      newContainer.set(headerBytes, 10);
      newContainer.set(newBodyBytes, 10 + headerBytes.byteLength);

      // 先刪除舊容器再寫入同名容器（或雙軌更新）
      if (unified && window.WeberCloudStorage) {
        if (hasPi && item.onPi) {
          await window.WeberCloudStorage.oracle.vaultDelete(fileName);
          await window.WeberCloudStorage.oracle.vaultUpload(fileName, newContainer);
        }
        if (hasGas && item.onGas) {
          await window.WeberCloudStorage.gdrive.vaultDelete(item.driveFileId || fileName);
          await window.WeberCloudStorage.gdrive.vaultUpload(fileName, newContainer);
        }
      } else {
        if (hasPi && item.onPi) {
          await deleteWbvltFromPi(fileName);
          await uploadWbvltToPi(fileName, newContainer);
        }
        if (hasGas && item.onGas) {
          await deleteWbvltFromGas(fileName);
          await uploadWbvltToGas(fileName, newContainer, updatedHeader);
        }
      }
      if (item.decryptedMeta) {
        item.decryptedMeta.folderPath = targetFolder;
      }
    }

    // 修改已上傳檔案的加密虛擬資料夾（僅重新封裝 WBVLT1 Header Metadata，保留原本 Body 密文，並採 Copy-on-Write 替換）
    async function moveVaultItemFolderPrompt(fileName) {
      const item = _vaultItems.find(x => x.fileName === fileName);
      if (!item) return;
      if (!_memoryPassphrase) {
        openPassphraseModal(() => moveVaultItemFolderPrompt(fileName));
        return;
      }
      const currentFolder = normalizeVaultFolderPath(item.decryptedMeta && item.decryptedMeta.folderPath);
      const rawNew = prompt(
        `📁 移動「${item.decryptedMeta ? item.decryptedMeta.originalName : fileName}」至加密資料夾：\n（留空代表移回「根目錄」，或輸入如 2026報稅/收據）`,
        currentFolder
      );
      if (rawNew === null) return;
      const targetFolder = normalizeVaultFolderPath(rawNew);
      if (targetFolder === currentFolder) return;

      try {
        showToast(`⏳ 正在更新加密標頭並移動至「${targetFolder || '根目錄'}」...`, 'info');
        await rewrapVaultItemFolder(item, targetFolder);
        if (targetFolder) {
          _customFolders.add(targetFolder);
          await saveEncryptedCustomFolders(_memoryPassphrase);
        }
        showToast(`✅ 已移動至「${targetFolder || '根目錄'}」`, 'success');
        await refreshVaultList();
      } catch (e) {
        showToast(`❌ 移動資料夾失敗：${e.message}`, 'error');
      }
    }

    function openRenameFolderModal(folderPath, e) {
      if (e) e.stopPropagation();
      if (!_memoryPassphrase) {
        openPassphraseModal(() => openRenameFolderModal(folderPath));
        showToast('💡 請先解鎖主通行碼以修改加密資料夾名稱', 'info');
        return;
      }
      const target = normalizeVaultFolderPath(folderPath);
      if (!target) return;
      _renameFolderTargetPath = target;

      const parts = target.split('/');
      const oldLeaf = parts[parts.length - 1];
      const parentPath = parts.slice(0, -1).join('/');

      const dialog = document.getElementById('renameFolderModal');
      const curPathEl = document.getElementById('renameFolderCurrentPath');
      const parentHintEl = document.getElementById('renameFolderParentHint');
      const inputEl = document.getElementById('renameFolderInput');
      const errEl = document.getElementById('renameFolderError');
      const progBox = document.getElementById('renameFolderProgressBox');
      const submitBtn = document.getElementById('renameFolderSubmitBtn');
      const cancelBtn = document.getElementById('renameFolderCancelBtn');
      if (!dialog || !inputEl) return;

      if (curPathEl) curPathEl.textContent = `📁 ${target}`;
      if (parentHintEl) parentHintEl.textContent = parentPath ? `上層路徑：${parentPath}/` : '上層路徑：根目錄 (/)';
      inputEl.value = oldLeaf;
      inputEl.disabled = false;
      if (submitBtn) submitBtn.disabled = false;
      if (cancelBtn) cancelBtn.disabled = false;
      if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
      if (progBox) progBox.classList.add('hidden');

      updateRenameFolderPreview();

      if (typeof dialog.showModal === 'function') {
        if (!dialog.open) dialog.showModal();
      } else {
        dialog.setAttribute('open', 'open');
      }
      setTimeout(() => {
        inputEl.focus();
        inputEl.select();
      }, 20);
    }

    function closeRenameFolderModal() {
      if (_isRenamingVaultFolder) return;
      const dialog = document.getElementById('renameFolderModal');
      if (!dialog) return;
      if (typeof dialog.close === 'function') {
        if (dialog.open) dialog.close();
      } else {
        dialog.removeAttribute('open');
      }
    }

    function updateRenameFolderPreview() {
      const target = _renameFolderTargetPath;
      if (!target) return;
      const inputEl = document.getElementById('renameFolderInput');
      const impactEl = document.getElementById('renameFolderImpactBox');
      const errEl = document.getElementById('renameFolderError');
      if (!inputEl || !impactEl) return;

      const raw = (inputEl.value || '').trim();
      const parts = target.split('/');
      const parentPath = parts.slice(0, -1).join('/');

      const affectedCount = _vaultItems.filter(it => {
        if (!it.decryptedMeta) return false;
        const fp = normalizeVaultFolderPath(it.decryptedMeta.folderPath);
        return fp === target || fp.startsWith(`${target}/`);
      }).length;
      const undecryptedCount = _vaultItems.filter(it => !it.decryptedMeta).length;

      let validationMsg = '';
      let mergeWarning = '';
      if (raw.includes('/') || raw.includes('\\')) {
        validationMsg = '資料夾名稱不可包含斜線「/」或「\\」';
      } else if (raw) {
        const cleanLeaf = normalizeVaultFolderPath(raw);
        if (cleanLeaf && !cleanLeaf.includes('/')) {
          const newFullPath = joinVaultFolderPath(parentPath, cleanLeaf);
          if (newFullPath !== target && getAllKnownVaultFolders().includes(newFullPath)) {
            mergeWarning = `⚠️ 目標資料夾「${newFullPath}」已存在，送出後將合併其中檔案與子資料夾。`;
          }
        }
      }

      if (errEl) {
        if (validationMsg) {
          errEl.textContent = validationMsg;
          errEl.classList.remove('hidden');
        } else {
          errEl.textContent = '';
          errEl.classList.add('hidden');
        }
      }

      const lines = [];
      if (affectedCount === 0) {
        lines.push('此為空資料夾（或目前無已解密檔案），僅會更新加密資料夾清單。');
      } else {
        lines.push(`將自動重新封裝 <strong>${affectedCount}</strong> 個加密檔案（含子資料夾）的加密標頭，並同步更新雲端副本。`);
      }
      if (undecryptedCount > 0) {
        lines.push(`<span class="text-amber-700 dark:text-amber-300">ℹ️ 另有 ${undecryptedCount} 個檔案尚未解密，本次不會更動。</span>`);
      }
      if (mergeWarning) {
        lines.push(`<span class="text-amber-800 dark:text-amber-200 font-bold">${escapeHtml(mergeWarning)}</span>`);
      }
      impactEl.innerHTML = lines.join('<br>');
    }

    async function submitRenameFolderModal(e) {
      if (e && typeof e.preventDefault === 'function') e.preventDefault();
      if (_isRenamingVaultFolder) return;
      const oldFullPath = normalizeVaultFolderPath(_renameFolderTargetPath);
      if (!oldFullPath || !_memoryPassphrase) return;

      const inputEl = document.getElementById('renameFolderInput');
      const errEl = document.getElementById('renameFolderError');
      const progBox = document.getElementById('renameFolderProgressBox');
      const progText = document.getElementById('renameFolderProgressText');
      const submitBtn = document.getElementById('renameFolderSubmitBtn');
      const cancelBtn = document.getElementById('renameFolderCancelBtn');
      if (!inputEl) return;

      const raw = (inputEl.value || '').trim();
      const showErr = (msg) => {
        if (errEl) { errEl.textContent = msg; errEl.classList.remove('hidden'); }
      };
      if (!raw) { showErr('請輸入新的資料夾名稱'); return; }
      if (raw.includes('/') || raw.includes('\\')) { showErr('資料夾名稱不可包含斜線「/」或「\\」'); return; }
      const cleanLeaf = normalizeVaultFolderPath(raw);
      if (!cleanLeaf || cleanLeaf.includes('/')) { showErr('請輸入有效的資料夾名稱'); return; }

      const parts = oldFullPath.split('/');
      const parentPath = parts.slice(0, -1).join('/');
      const newFullPath = joinVaultFolderPath(parentPath, cleanLeaf);
      if (newFullPath === oldFullPath) {
        closeRenameFolderModal();
        return;
      }

      if (getAllKnownVaultFolders().includes(newFullPath)) {
        const ok = window.confirm(`資料夾「${newFullPath}」已存在，確定要將「${oldFullPath}」內的檔案與子資料夾合併過去嗎？`);
        if (!ok) return;
      }

      const affected = _vaultItems.filter(it => {
        if (!it.decryptedMeta) return false;
        const fp = normalizeVaultFolderPath(it.decryptedMeta.folderPath);
        return fp === oldFullPath || fp.startsWith(`${oldFullPath}/`);
      });

      _isRenamingVaultFolder = true;
      inputEl.disabled = true;
      if (submitBtn) submitBtn.disabled = true;
      if (cancelBtn) cancelBtn.disabled = true;
      if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
      if (progBox && affected.length > 0) progBox.classList.remove('hidden');

      let successCount = 0;
      const failList = [];
      for (let i = 0; i < affected.length; i++) {
        const item = affected[i];
        const origName = (item.decryptedMeta && item.decryptedMeta.originalName) || item.fileName;
        if (progText) progText.textContent = `⏳ 正在重新封裝加密標頭 (${i + 1}/${affected.length})：${origName}`;
        const nextItemFolder = replaceVaultFolderPrefix(item.decryptedMeta.folderPath, oldFullPath, newFullPath);
        try {
          await rewrapVaultItemFolder(item, nextItemFolder);
          successCount++;
        } catch (err) {
          failList.push(`${origName}: ${err.message || err}`);
        }
      }

      // 更新本機加密自訂資料夾清單（含子資料夾前綴）
      const nextCustom = new Set();
      for (const f of _customFolders) {
        const norm = normalizeVaultFolderPath(f);
        if (!norm) continue;
        nextCustom.add(replaceVaultFolderPrefix(norm, oldFullPath, newFullPath));
      }
      nextCustom.add(newFullPath);
      _customFolders = nextCustom;
      await saveEncryptedCustomFolders(_memoryPassphrase);

      if (_currentFolderPath === oldFullPath || _currentFolderPath.startsWith(`${oldFullPath}/`)) {
        _currentFolderPath = replaceVaultFolderPrefix(_currentFolderPath, oldFullPath, newFullPath);
      }
      const uploadInput = document.getElementById('uploadFolderPath');
      if (uploadInput) {
        const upNorm = normalizeVaultFolderPath(uploadInput.value);
        if (upNorm === oldFullPath || upNorm.startsWith(`${oldFullPath}/`)) {
          uploadInput.value = replaceVaultFolderPrefix(upNorm, oldFullPath, newFullPath);
        }
      }
      updateFolderDatalistUI();

      _isRenamingVaultFolder = false;
      inputEl.disabled = false;
      if (submitBtn) submitBtn.disabled = false;
      if (cancelBtn) cancelBtn.disabled = false;
      if (progBox) progBox.classList.add('hidden');
      closeRenameFolderModal();

      if (affected.length > 0) {
        await refreshVaultList();
      } else {
        renderVaultList();
      }

      if (failList.length > 0) {
        showToast(`⚠️ 資料夾已更名為「${newFullPath}」，但有 ${failList.length} 個檔案更新失敗（成功 ${successCount} 個）`, 'error');
      } else if (affected.length > 0) {
        showToast(`✅ 已將資料夾更名為「${newFullPath}」並更新 ${successCount} 個加密檔案`, 'success');
      } else {
        showToast(`✅ 已將空資料夾更名為「${newFullPath}」`, 'success');
      }
    }

    // 綁定 renameFolderModal 點擊背景關閉與 IME 安全 Enter 防護
    (function initRenameFolderDialog() {
      const attach = () => {
        const dialog = document.getElementById('renameFolderModal');
        const inputEl = document.getElementById('renameFolderInput');
        const formEl = document.getElementById('renameFolderForm');
        if (!dialog || dialog.dataset.vtBound === '1') return;
        dialog.dataset.vtBound = '1';
        dialog.addEventListener('click', (ev) => {
          if (ev.target === dialog && !_isRenamingVaultFolder) {
            closeRenameFolderModal();
          }
        });
        dialog.addEventListener('cancel', (ev) => {
          if (_isRenamingVaultFolder) ev.preventDefault();
        });
        if (inputEl && formEl) {
          inputEl.addEventListener('keydown', (ev) => {
            if (ev.key === 'Enter') {
              ev.preventDefault();
              if (ev.isComposing || ev.keyCode === 229) return;
              if (typeof formEl.requestSubmit === 'function') formEl.requestSubmit();
              else submitRenameFolderModal(ev);
            }
          });
        }
      };
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', attach);
      } else {
        attach();
      }
    })();

    async function decryptAndDownloadItem(fileName, previewMode = false, options = {}) {
      const item = _vaultItems.find(x => x.fileName === fileName);
      if (!item) return;
      if (!_memoryPassphrase) {
        openPassphraseModal(() => decryptAndDownloadItem(fileName, previewMode, options));
        return;
      }

      try {
        showToast(`⏳ 正在下載並驗證解密 ${item.decryptedMeta ? item.decryptedMeta.originalName : fileName}...`, 'info');
        const containerBytes = await fetchContainerBytesSmart(item);
        const { metadata, plainBytes } = await decryptFullWbvltContainer(containerBytes, _memoryPassphrase);

        if (typeof cacheDecryptedTextIfEligible === 'function') {
          cacheDecryptedTextIfEligible(item.fileName, metadata, plainBytes);
        }

        if (previewMode) {
          openPreviewModal(metadata, plainBytes, {
            item,
            editMode: Boolean(options && options.editMode),
            initialQuery: (options && options.initialQuery) || ''
          });
        } else {
          triggerBrowserDownload(plainBytes, metadata.originalName, metadata.mimeType);
          showToast(`🎉 解密並驗證 SHA-256 成功：${metadata.originalName}`, 'success');
        }
      } catch (e) {
        showToast(`❌ 解密失敗：${e.message}`, 'error');
      }
    }

    async function downloadRawVltItem(fileName) {
      const item = _vaultItems.find(x => x.fileName === fileName);
      if (!item) return;
      try {
        const containerBytes = await fetchContainerBytesSmart(item);
        triggerBrowserDownload(containerBytes, item.fileName, 'application/octet-stream');
        showToast(`📦 已下載加密容器 ${item.fileName}`, 'success');
      } catch (e) {
        showToast(`❌ 下載失敗：${e.message}`, 'error');
      }
    }

    async function deleteVaultItem(fileName) {
      const item = _vaultItems.find(x => x.fileName === fileName);
      if (!item) return;
      const displayName = item.decryptedMeta ? `${item.decryptedMeta.originalName} (${fileName})` : fileName;
      if (!confirm(`⚠️ 確定要從雲端永久刪除「${displayName}」嗎？\n（將同時從已連線的 🍓 私人伺服器與 ☁️ Google Drive 移除）`)) {
        return;
      }
      try {
        await deleteItemFromClouds(item);
        _decryptedTextCache.delete(fileName);
        showToast(`🗑️ 已刪除 ${displayName}`, 'success');
        await refreshVaultList();
      } catch (e) {
        showToast(`❌ 刪除失敗：${e.message}`, 'error');
      }
    }

    // 離線本機 .vlt 檔案直接解密
    async function handleLocalVltDecrypt(e) {
      const files = e.target && e.target.files ? Array.from(e.target.files) : [];
      e.target.value = '';
      if (!files.length) return;

      let pass = _memoryPassphrase;
      if (!pass) {
        pass = prompt('請輸入此 .vlt 檔案的加密主通行碼：') || '';
        if (!pass) return;
      }

      for (const f of files) {
        try {
          const buf = new Uint8Array(await f.arrayBuffer());
          const { metadata, plainBytes } = await decryptFullWbvltContainer(buf, pass);
          triggerBrowserDownload(plainBytes, metadata.originalName, metadata.mimeType);
          showToast(`✅ 離線解密成功：${metadata.originalName} (SHA-256 驗證通過)`, 'success');
        } catch (err) {
          showToast(`❌ 解密失敗 (${f.name})：通行碼錯誤或檔案損壞`, 'error');
        }
      }
    }

    // ============================================================
    // 🖥️ 畫面渲染與加密虛擬資料夾導覽
    // ============================================================
    function renderVaultBreadcrumbs() {
      const bc = document.getElementById('vaultBreadcrumbContainer');
      if (!bc) return;
      const parts = _currentFolderPath ? _currentFolderPath.split('/') : [];
      let html = `
        <button type="button" onclick="navigateToVaultFolder('')" class="px-2 py-1 rounded-lg hover:bg-slate-200/70 dark:hover:bg-slate-700 transition-all flex items-center gap-1 ${parts.length === 0 && !_isFlatViewMode ? 'text-indigo-600 dark:text-indigo-400 font-extrabold bg-indigo-50/80 dark:bg-indigo-950/60' : 'text-slate-600 dark:text-slate-300'}">
          <i class="fa-solid fa-house-lock"></i>
          <span>根目錄</span>
        </button>
      `;
      let accum = '';
      for (let i = 0; i < parts.length; i++) {
        accum = accum ? `${accum}/${parts[i]}` : parts[i];
        const isLast = i === parts.length - 1;
        html += `
          <span class="text-slate-300 dark:text-slate-600">/</span>
          <button type="button" onclick="navigateToVaultFolder('${escapeJs(accum)}')" class="px-2 py-1 rounded-lg hover:bg-slate-200/70 dark:hover:bg-slate-700 transition-all truncate max-w-[140px] ${isLast && !_isFlatViewMode ? 'text-indigo-600 dark:text-indigo-400 font-extrabold bg-indigo-50/80 dark:bg-indigo-950/60' : 'text-slate-600 dark:text-slate-300'}">
            📁 ${escapeHtml(parts[i])}
          </button>
        `;
      }
      if (_isFlatViewMode) {
        html += `<span class="ml-1 text-[11px] font-mono px-2 py-0.5 rounded-md bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300">🔍 平鋪檢視全部檔案</span>`;
      }
      bc.innerHTML = html;
      const renameCurBtn = document.getElementById('renameCurrentFolderBtn');
      if (renameCurBtn) {
        const showRename = Boolean(_currentFolderPath && _memoryPassphrase && !_isFlatViewMode);
        renameCurBtn.classList.toggle('hidden', !showRename);
      }
    }

    function renderVaultList() {
      const container = document.getElementById('vaultListContainer');
      const countBadge = document.getElementById('vaultCountBadge');
      const q = (document.getElementById('vaultSearchInput').value || '').trim().toLowerCase();
      const catFilter = document.getElementById('vaultCategoryFilter').value;

      renderVaultBreadcrumbs();

      const isSearchingOrFiltering = Boolean(q || catFilter !== 'all' || _isFlatViewMode || !_memoryPassphrase);

      // 收集當前資料夾底下的直接子資料夾（僅於已解鎖且非搜尋/平鋪模式時顯示資料夾卡片）
      const childFolderStats = new Map(); // childFullPath -> { name, fullPath, fileCount }
      if (!isSearchingOrFiltering) {
        const prefix = _currentFolderPath ? `${_currentFolderPath}/` : '';
        const allFolders = getAllKnownVaultFolders();
        for (const fp of allFolders) {
          if (!fp.startsWith(prefix) || fp === _currentFolderPath) continue;
          const rest = fp.slice(prefix.length);
          const firstSeg = rest.split('/')[0];
          if (!firstSeg) continue;
          const childFullPath = prefix + firstSeg;
          if (!childFolderStats.has(childFullPath)) {
            childFolderStats.set(childFullPath, { name: firstSeg, fullPath: childFullPath, fileCount: 0 });
          }
        }
        for (const it of _vaultItems) {
          if (!it.decryptedMeta) continue;
          const itemFp = normalizeVaultFolderPath(it.decryptedMeta.folderPath);
          if (!itemFp.startsWith(prefix) || itemFp === _currentFolderPath) continue;
          const rest = itemFp.slice(prefix.length);
          const firstSeg = rest.split('/')[0];
          const childFullPath = prefix + firstSeg;
          if (childFolderStats.has(childFullPath)) {
            childFolderStats.get(childFullPath).fileCount++;
          }
        }
      }

      const filtered = _vaultItems.filter(it => {
        const meta = it.decryptedMeta;
        if (catFilter !== 'all') {
          if (!meta || meta.category !== catFilter) return false;
        }
        if (q) {
          const hay = [
            it.fileName,
            meta ? meta.originalName : '',
            meta ? meta.folderPath : '',
            meta ? meta.note : '',
            meta ? meta.category : ''
          ].join(' ').toLowerCase();
          const metaMatched = hay.includes(q);
          const cachedTxt = _decryptedTextCache.get(it.fileName);
          const contentMatched = Boolean(cachedTxt && cachedTxt.text && cachedTxt.text.toLowerCase().includes(q));
          if (!metaMatched && !contentMatched) return false;
        } else if (!isSearchingOrFiltering && meta) {
          const itemFp = normalizeVaultFolderPath(meta.folderPath);
          if (itemFp !== _currentFolderPath) return false;
        }
        return true;
      });

      if (countBadge) countBadge.textContent = String(_vaultItems.length);

      const childFolders = Array.from(childFolderStats.values()).sort((a, b) => a.name.localeCompare(b.name, 'zh-TW'));

      const { hasPi, hasGas, noVaultScope } = getEffectiveVaultTrackFlags();

      if (childFolders.length === 0 && filtered.length === 0) {
        container.innerHTML = `
          <div class="h-72 flex flex-col items-center justify-center text-center text-slate-400 dark:text-slate-500 p-6">
            <i class="fa-solid ${noVaultScope ? 'fa-shield-halved text-rose-400' : 'fa-folder-open text-slate-300 dark:text-slate-700'} text-3xl mb-3"></i>
            <p class="text-sm font-bold text-slate-600 dark:text-slate-400">${noVaultScope ? '目前登入帳號無 Vault 雲端權限' : (_currentFolderPath ? `加密資料夾「${escapeHtml(_currentFolderPath)}」目前為空` : '目前尚無符合條件的加密檔案')}</p>
            <p class="text-xs mt-1">${noVaultScope ? '可切換具備 Vault 權限的帳號，或使用左側「僅加密存本機」與「離線救援解密」功能' : '從左側選取檔案或整個資料夾，即可直接加密上傳至此目錄'}</p>
          </div>
        `;
        return;
      }

      const folderCardsHtml = childFolders.map(fd => `
        <div onclick="navigateToVaultFolder('${escapeJs(fd.fullPath)}')" class="p-3.5 rounded-2xl bg-amber-50/50 dark:bg-amber-950/20 border border-amber-200/80 dark:border-amber-800/60 hover:border-amber-400 dark:hover:border-amber-600 cursor-pointer transition-all flex items-center justify-between gap-2">
          <div class="flex items-center gap-3 min-w-0">
            <div class="w-10 h-10 rounded-xl bg-amber-100 dark:bg-amber-900/60 text-amber-600 dark:text-amber-400 flex items-center justify-center shrink-0">
              <i class="fa-solid fa-folder text-lg"></i>
            </div>
            <div class="min-w-0">
              <div class="text-sm font-extrabold text-slate-900 dark:text-white truncate">${escapeHtml(fd.name)}</div>
              <div class="text-[11px] font-mono text-slate-500 dark:text-slate-400">加密子資料夾 · 包含 ${fd.fileCount} 個加密檔案</div>
            </div>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" onclick="openRenameFolderModal('${escapeJs(fd.fullPath)}', event)" class="min-h-[32px] min-w-[32px] px-2 py-1 rounded-lg text-xs text-indigo-600 dark:text-indigo-300 hover:bg-indigo-100/80 dark:hover:bg-indigo-950/60 transition-all inline-flex items-center justify-center" title="重新命名此加密資料夾" aria-label="重新命名資料夾 ${escapeHtml(fd.name)}">
              <i class="fa-solid fa-pen"></i>
            </button>
            ${fd.fileCount === 0 ? `
              <button type="button" onclick="deleteEmptyCustomFolder('${escapeJs(fd.fullPath)}', event)" class="min-h-[32px] min-w-[32px] px-2 py-1 rounded-lg text-xs text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50 transition-all inline-flex items-center justify-center" title="移除此空資料夾" aria-label="移除空資料夾 ${escapeHtml(fd.name)}">
                <i class="fa-solid fa-trash-can"></i>
              </button>
            ` : ''}
            <span class="px-2.5 py-1 rounded-xl text-xs font-bold bg-white/80 dark:bg-slate-800 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800">
              進入 <i class="fa-solid fa-chevron-right ml-0.5 text-[10px]"></i>
            </span>
          </div>
        </div>
      `).join('');

      const fileCardsHtml = filtered.map(it => {
        const meta = it.decryptedMeta;
        const catInfo = CATEGORY_META[(meta && meta.category) || 'general'] || CATEGORY_META.general;
        const displayTimeMs = (meta && meta.fileLastModified) || it.createdAt;
        const dateStr = new Date(displayTimeMs).toLocaleString('zh-TW', { hour12: false });
        const isText = meta && (typeof isVaultTextFile === 'function' ? isVaultTextFile(meta) : /^(text\/|application\/json)/i.test(meta.mimeType || ''));
        const canPreview = meta && (/^(image\/|application\/pdf)/i.test(meta.mimeType || '') || isText);
        const needsSyncToGas = hasGas && it.onPi && !it.onGas;
        const needsSyncToPi = hasPi && it.onGas && !it.onPi;
        const itemFolder = normalizeVaultFolderPath(meta && meta.folderPath);
        const cachedTxt = q ? _decryptedTextCache.get(it.fileName) : null;
        const contentSnippet = (q && cachedTxt && typeof extractTextSearchSnippet === 'function')
          ? extractTextSearchSnippet(cachedTxt.text, q)
          : null;

        return `
          <div class="p-4 rounded-2xl bg-slate-50/80 dark:bg-slate-800/50 border border-slate-200/80 dark:border-slate-700/80 hover:border-indigo-300 dark:hover:border-indigo-700 transition-all">
            <div class="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2 mb-1">
                  ${meta
                    ? `<span class="text-[11px] px-2 py-0.5 rounded-lg border font-bold ${catInfo.cls}">${catInfo.label}</span>
                       ${itemFolder ? `<button type="button" onclick="navigateToVaultFolder('${escapeJs(itemFolder)}')" class="text-[11px] font-mono px-2 py-0.5 rounded-lg bg-amber-50 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800 font-bold hover:underline" title="切換至此加密資料夾">📁 ${escapeHtml(itemFolder)}</button>` : ''}
                       <span class="text-sm font-extrabold text-slate-900 dark:text-white truncate">${escapeHtml(meta.originalName)}</span>`
                    : `<span class="text-[11px] px-2 py-0.5 rounded-lg bg-amber-100 dark:bg-amber-950/70 text-amber-800 dark:text-amber-300 font-bold">
                         ${it.decryptFailed ? '❌ 通行碼不符' : '🔒 檔名與資料夾已加密隱藏'}
                       </span>
                       <span class="text-xs font-mono font-bold text-slate-600 dark:text-slate-300 truncate">${escapeHtml(it.fileName)}</span>`
                  }
                </div>

                ${meta && meta.note ? `<p class="text-xs text-slate-600 dark:text-slate-300 mb-1.5">📝 ${escapeHtml(meta.note)}</p>` : ''}

                ${contentSnippet ? `
                  <button type="button" onclick="openVaultTextItemWithSearch('${escapeJs(it.fileName)}', false)" class="mt-1 mb-1.5 w-full text-left px-2.5 py-1.5 rounded-xl bg-amber-50/80 dark:bg-amber-950/40 border border-amber-200/80 dark:border-amber-800/60 hover:border-amber-400 transition-all text-[11px] text-slate-700 dark:text-slate-200 font-mono">
                    <span class="font-bold text-amber-800 dark:text-amber-300">📄 內文命中 ${contentSnippet.count} 處：</span>
                    <span>${escapeHtml(contentSnippet.before)}<mark class="vault-search-mark rounded px-0.5">${escapeHtml(contentSnippet.match)}</mark>${escapeHtml(contentSnippet.after)}</span>
                  </button>
                ` : ''}

                <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-400 dark:text-slate-500 font-mono">
                  <span>📦 ${formatBytes(meta ? meta.originalSize : it.size)}</span>
                  <span title="檔案最後修改時間">🕒 ${dateStr}</span>
                  <span class="truncate max-w-[190px]" title="${escapeHtml(it.fileName)}">🆔 ${escapeHtml(it.fileName)}</span>
                  ${meta && meta.sha256 ? `<span title="SHA-256: ${escapeHtml(meta.sha256)}">🛡️ SHA256:${escapeHtml(meta.sha256.slice(0, 8))}</span>` : ''}
                </div>
              </div>

              <!-- 雙軌狀態燈號與操作按鈕 -->
              <div class="flex flex-wrap items-center gap-1.5 shrink-0">
                <span class="px-2 py-1 rounded-lg text-[11px] font-bold border ${it.onPi ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800' : 'bg-slate-100 text-slate-400 border-slate-200 dark:bg-slate-800 dark:border-slate-700'}" title="${it.onPi ? '樹莓派已存有此檔案' : '樹莓派尚未同步此檔案'}">
                  🍓 ${it.onPi ? '✓' : '—'}
                </span>
                <span class="px-2 py-1 rounded-lg text-[11px] font-bold border ${it.onGas ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800' : 'bg-slate-100 text-slate-400 border-slate-200 dark:bg-slate-800 dark:border-slate-700'}" title="${it.onGas ? 'Google Drive 已存有此檔案' : 'Google Drive 尚未同步此檔案'}">
                  ☁️ ${it.onGas ? '✓' : '—'}
                </span>

                ${(needsSyncToGas || needsSyncToPi) ? `
                  <button onclick="syncSingleTrack('${escapeJs(it.fileName)}')" class="px-2.5 py-1.5 rounded-xl text-[11px] font-bold bg-amber-100 hover:bg-amber-200 text-amber-900 dark:bg-amber-950 dark:text-amber-300 transition-all" title="將密文原封補傳至另一軌">
                    🔄 補傳${needsSyncToGas ? '☁️' : '🍓'}
                  </button>
                ` : ''}

                ${meta ? `
                  <button onclick="moveVaultItemFolderPrompt('${escapeJs(it.fileName)}')" class="px-2.5 py-1.5 rounded-xl text-xs font-bold bg-amber-50 dark:bg-amber-950/60 hover:bg-amber-100 text-amber-700 dark:text-amber-300 border border-amber-200/70 dark:border-amber-800 transition-all" title="移動至其他加密資料夾">
                    <i class="fa-solid fa-folder-tree"></i>
                  </button>
                ` : ''}

                ${canPreview ? `
                  <button onclick="openVaultTextItemWithSearch('${escapeJs(it.fileName)}', false)" class="px-2.5 py-1.5 rounded-xl text-xs font-bold bg-slate-200/70 dark:bg-slate-700 hover:bg-slate-300 text-slate-700 dark:text-slate-200 transition-all" title="記憶體內解密預覽">
                    <i class="fa-solid fa-eye"></i>
                  </button>
                ` : ''}

                ${isText ? `
                  <button onclick="openVaultTextItemWithSearch('${escapeJs(it.fileName)}', true)" class="px-2.5 py-1.5 rounded-xl text-xs font-bold bg-emerald-50 dark:bg-emerald-950/60 hover:bg-emerald-100 text-emerald-700 dark:text-emerald-300 border border-emerald-200/70 dark:border-emerald-800 transition-all" title="解密並線上編輯純文字內容">
                    <i class="fa-solid fa-pen-to-square"></i>
                  </button>
                ` : ''}

                <button onclick="decryptAndDownloadItem('${escapeJs(it.fileName)}', false)" class="px-3 py-1.5 rounded-xl text-xs font-bold bg-indigo-600 hover:bg-indigo-700 text-white shadow-xs transition-all flex items-center gap-1">
                  <i class="fa-solid fa-unlock"></i>
                  <span>解密下載</span>
                </button>

                <button onclick="downloadRawVltItem('${escapeJs(it.fileName)}')" class="px-2.5 py-1.5 rounded-xl text-xs font-semibold bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 text-slate-600 dark:text-slate-300 transition-all" title="下載原始 .vlt 加密容器檔">
                  <i class="fa-solid fa-file-shield"></i>
                </button>

                <button onclick="deleteVaultItem('${escapeJs(it.fileName)}')" class="px-2.5 py-1.5 rounded-xl text-xs text-slate-400 hover:text-rose-600 hover:bg-rose-50 dark:hover:bg-rose-950/50 transition-all" title="從雙軌雲端刪除">
                  <i class="fa-solid fa-trash-can"></i>
                </button>
              </div>
            </div>
          </div>
        `;
      }).join('');

      container.innerHTML = folderCardsHtml + fileCardsHtml;
    }

    // ============================================================
    // 🔑 通行碼解鎖 / 上鎖與設定 Modal 控制
    // ============================================================
    function updateLockBadgeUI() {
      const btn = document.getElementById('vaultLockBtn');
      const icon = document.getElementById('vaultLockIcon');
      const text = document.getElementById('vaultLockText');
      const quickLockBtn = document.getElementById('headerVaultQuickLockBtn');
      if (quickLockBtn) {
        if (_memoryPassphrase || isVaultAppLockEnabled()) quickLockBtn.classList.remove('hidden');
        else quickLockBtn.classList.add('hidden');
      }
      if (!btn || !icon || !text) return;

      if (_memoryPassphrase) {
        icon.className = 'fa-solid fa-lock-open';
        text.textContent = '金鑰已解鎖 (僅存記憶體 · 點擊管理/上鎖)';
        btn.className = 'px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 border transition-all bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800 hover:opacity-90';
      } else {
        icon.className = 'fa-solid fa-lock';
        text.textContent = '尚未解鎖通行碼 (點擊輸入)';
        btn.className = 'px-3.5 py-2 rounded-xl text-xs font-bold flex items-center gap-1.5 border transition-all bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800 hover:opacity-90';
      }
    }

    function handleVaultLockBtnClick() {
      openPassphraseModal();
    }

    function openPassphraseModal(onUnlockedCallback = null) {
      _passModalCallback = onUnlockedCallback;
      const modal = document.getElementById('passphraseModal');
      const input = document.getElementById('masterPassInput');
      const errEl = document.getElementById('passModalError');
      const lockNowBtn = document.getElementById('lockNowBtnInModal');
      const bioBtn = document.getElementById('passModalBioBtn');
      if (errEl) errEl.classList.add('hidden');
      if (lockNowBtn) {
        if (_memoryPassphrase) lockNowBtn.classList.remove('hidden');
        else lockNowBtn.classList.add('hidden');
      }
      if (bioBtn) {
        if (isVaultBioBound()) bioBtn.classList.remove('hidden');
        else bioBtn.classList.add('hidden');
      }
      if (input) input.value = _memoryPassphrase || '';
      modal.classList.remove('hidden');
      setTimeout(() => { if (input) input.focus(); }, 50);
    }

    function closePassphraseModal() {
      document.getElementById('passphraseModal').classList.add('hidden');
      document.getElementById('masterPassInput').value = '';
    }

    async function submitPassphraseModal(e) {
      e.preventDefault();
      const input = document.getElementById('masterPassInput');
      const errEl = document.getElementById('passModalError');
      const btn = document.getElementById('passModalSubmitBtn');
      const pass = input ? input.value : '';
      if (!pass || pass.length < 4) {
        errEl.textContent = '❌ 請輸入至少 4 個字元以上的加密通行碼';
        errEl.classList.remove('hidden');
        return;
      }

      btn.disabled = true;
      btn.textContent = '⏳ PBKDF2 金鑰推導中...';
      try {
        _memoryPassphrase = pass;
        _derivedKeyCache.clear();
        markVaultPassphraseVerified();
        if (isVaultAppLockEnabled() && safeLsGet('vt_encrypted_local_vault', '')) {
          try { await decryptLocalSecretsWithPassphrase(pass); } catch (err) {}
        }
        await loadEncryptedCustomFolders(pass);
        if (_vaultItems.length > 0) {
          await decryptAllLoadedHeaders(_memoryPassphrase);
        }
        updateFolderDatalistUI();
        updateLockBadgeUI();
        renderVaultList();
        closePassphraseModal();
        showToast('🔓 通行碼已載入記憶體並完成目錄與資料夾解密！', 'success');
        if (typeof _passModalCallback === 'function') {
          const cb = _passModalCallback;
          _passModalCallback = null;
          await cb();
        }
      } finally {
        btn.disabled = false;
        btn.textContent = '解鎖並解密目錄';
      }
    }

    function lockVaultSession() {
      _memoryPassphrase = '';
      _derivedKeyCache.clear();
      _decryptedTextCache.clear();
      _contentSearchActive = false;
      _contentSearchScannedCount = 0;
      _customFolders.clear();
      _currentFolderPath = '';
      if (isVaultAppLockEnabled()) {
        _decryptedLocalVaultSecrets = null;
      }
      for (const it of _vaultItems) {
        it.decryptedMeta = null;
        it.decryptFailed = false;
      }
      if (typeof closePreviewModal === 'function') closePreviewModal(true);
      if (typeof updateContentSearchStatusUI === 'function') updateContentSearchStatusUI();
      updateFolderDatalistUI();
      updateLockBadgeUI();
      renderVaultList();
      closePassphraseModal();
      if (isVaultAppLockEnabled()) {
        showVaultAppLockOverlay();
      }
      showToast('🔒 已清除記憶體金鑰並鎖定所有真實檔名與資料夾', 'info');
    }

    const _vtCfgHelper = () => (window.WeberStorage && window.WeberStorage.createSyncConfigUIHelper)
      ? window.WeberStorage.createSyncConfigUIHelper({
          app: 'Vault',
          prefix: 'vt_',
          saveHint: '儲存設定並同步',
          fillBtnId: 'vtFillKnownUrlBtn',
          statusId: 'vtCfgCodeStatus',
          fields: { piUrl: 'cfgPiUrl', account: 'cfgAccount', piKey: 'cfgPiKey', gasUrl: 'cfgGasUrl', gasKey: 'cfgGasKey' }
        })
      : null;
    function refreshVtKnownUrlHint() { _vtCfgHelper()?.refreshKnownUrlHint(); }
    function fillKnownPiUrlToVt() { _vtCfgHelper()?.fillKnownUrl(); }
    function exportVtConfigCode() { return _vtCfgHelper()?.exportCode(); }
    function importVtConfigCode() { return _vtCfgHelper()?.importCode(); }

    // 雙軌設定 Modal
    function openSettingsModal() {
      const cfg = getConnConfig();
      document.getElementById('cfgAccount').value = cfg.account;
      document.getElementById('cfgPiUrl').value = cfg.piUrl;
      document.getElementById('cfgPiKey').value = cfg.piKey;
      document.getElementById('cfgGasUrl').value = cfg.gasUrl;
      document.getElementById('cfgGasKey').value = cfg.gasKey;
      document.getElementById('piTestStatus').textContent = '';
      document.getElementById('gasTestStatus').textContent = '';
      refreshVtKnownUrlHint();
      updateVaultBioSettingsUI();
      renderVtUnifiedAuthPanel();
      document.getElementById('settingsModal').classList.remove('hidden');
    }

    function closeSettingsModal() {
      document.getElementById('settingsModal').classList.add('hidden');
    }

    async function saveSettingsModal() {
      const acc = document.getElementById('cfgAccount').value.trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'weber';
      const piUrl = document.getElementById('cfgPiUrl').value.trim().replace(/\/+$/, '');
      const piKey = document.getElementById('cfgPiKey').value.trim();
      const gasUrl = document.getElementById('cfgGasUrl').value.trim();
      const gasKey = document.getElementById('cfgGasKey').value.trim();

      vtPiStore.set('pi_account', acc);
      vtPiStore.set('pi_server_url', piUrl);
      safeLsSet('gas_vault_url', gasUrl);

      if (isVaultAppLockEnabled() && _memoryPassphrase) {
        await encryptAndSaveLocalSecrets(_memoryPassphrase, { piKey, gasKey });
      } else {
        vtPiStore.set('pi_api_key', piKey);
        safeLsSet('gas_vault_key', gasKey);
      }

      closeSettingsModal();
      showToast('✅ 雙軌雲端設定已儲存！', 'success');
      refreshVaultList();
    }

    async function testPiServer() {
      const url = document.getElementById('cfgPiUrl').value.trim().replace(/\/+$/, '');
      const key = document.getElementById('cfgPiKey').value.trim();
      const el = document.getElementById('piTestStatus');
      if (!url || !key) {
        el.textContent = '❌ 請先填寫網址與 API_KEY';
        el.className = 'text-[11px] font-mono text-rose-600';
        return;
      }
      el.textContent = '⏳ 測試連線中...';
      el.className = 'text-[11px] font-mono text-indigo-600';
      try {
        const t0 = Date.now();
        const res = await fetch(`${url}/status`, { headers: { 'x-api-key': key } });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
        const freeInfo = json.freeBytes ? `，可用空間 ${formatBytes(json.freeBytes)}` : '';
        el.textContent = `🟢 連線成功！版本 ${json.version}${freeInfo} (${Date.now() - t0}ms)`;
        el.className = 'text-[11px] font-mono text-emerald-600 font-bold';
      } catch (e) {
        el.textContent = `❌ 連線失敗：${e.message}`;
        el.className = 'text-[11px] font-mono text-rose-600 font-bold';
      }
    }

    async function testGasServer() {
      const url = document.getElementById('cfgGasUrl').value.trim();
      const key = document.getElementById('cfgGasKey').value.trim();
      const acc = document.getElementById('cfgAccount').value.trim() || 'weber';
      const el = document.getElementById('gasTestStatus');
      if (!url || !key) {
        el.textContent = '❌ 請先填寫 GAS Web App URL 與金鑰';
        el.className = 'text-[11px] font-mono text-rose-600';
        return;
      }
      el.textContent = '⏳ 測試 Google Drive (GAS) 連線中...';
      el.className = 'text-[11px] font-mono text-indigo-600';
      try {
        const t0 = Date.now();
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify({ action: 'status', apiKey: key, account: acc })
        });
        const json = await res.json();
        if (!res.ok || !json.success) throw new Error(json.error || `HTTP ${res.status}`);
        el.textContent = `🟢 連線成功！${json.fileName || 'Google Drive 就緒'} (${Date.now() - t0}ms)`;
        el.className = 'text-[11px] font-mono text-emerald-600 font-bold';
      } catch (e) {
        el.textContent = `❌ 連線失敗：${e.message}`;
        el.className = 'text-[11px] font-mono text-rose-600 font-bold';
      }
    }

    // 預覽與文字編輯控制已模組化至 js/vault-text-tools.js

    function openHelpModal() {
      document.getElementById('helpModal').classList.remove('hidden');
    }
    function closeHelpModal() {
      document.getElementById('helpModal').classList.add('hidden');
    }

    // 通用工具
    function triggerBrowserDownload(bytes, fileName, mimeType) {
      const blob = new Blob([bytes], { type: mimeType || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName || 'download.bin';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
    }

    function showToast(msg, type = 'info') {
      const box = document.getElementById('toastContainer');
      if (!box) return;
      const el = document.createElement('div');
      const colors = {
        success: 'bg-emerald-600 text-white',
        error: 'bg-rose-600 text-white',
        info: 'bg-slate-800 text-white dark:bg-slate-700'
      };
      el.className = `px-4 py-2.5 rounded-2xl shadow-lg text-xs font-bold transition-all ${colors[type] || colors.info}`;
      el.textContent = msg;
      box.appendChild(el);
      setTimeout(() => { el.remove(); }, 4200);
    }

    function escapeHtml(s) {
      return String(s || '').replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
      }[c]));
    }
    function escapeJs(s) {
      return String(s || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    }

    // 深色模式 (與首頁及 LifeSchedule 共用 weber_theme)
    function toggleDarkMode() {
      const isDark = document.documentElement.classList.toggle('dark');
      safeLsSet('weber_theme', isDark ? 'dark' : 'light');
      updateThemeIcon(isDark);
    }

    function initTheme() {
      const saved = safeLsGet('weber_theme', '');
      const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
      const isDark = saved === 'dark' || (!saved && prefersDark);
      document.documentElement.classList.toggle('dark', isDark);
      updateThemeIcon(isDark);
    }

    function updateThemeIcon(isDark) {
      const icon = document.getElementById('themeIcon');
      if (icon) icon.className = isDark ? 'fa-solid fa-sun text-amber-400 text-xs' : 'fa-solid fa-moon text-xs';
    }
