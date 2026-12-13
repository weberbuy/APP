    // ============================================================
    // 👆 【v1.1.0】WebAuthn 指紋 / Face ID (PRF + Gate/IDB 降級) & 🛡️ 最高防護
    // ============================================================
    const VT_BIO_CRED_ID_KEY = 'vt_bio_cred_id';
    const VT_BIO_MODE_KEY = 'vt_bio_mode';
    const VT_APPLOCK_ENABLED_KEY = 'vt_applock_enabled';
    const VT_ENC_LOCAL_VAULT_KEY = 'vt_encrypted_local_vault';
    const VT_LAST_PASS_TS_KEY = 'vt_last_passphrase_ts';
    const VT_BIO_IDB_NAME = 'WeberVaultBioDB';
    const VT_BIO_IDB_STORE = 'bio_keys';
    const VT_AUTO_LOCK_IDLE_MS = 3 * 60 * 1000;
    const VT_PASS_REMIND_MS = 14 * 24 * 60 * 60 * 1000;
    let _vtHiddenAtTs = 0;

    function isVaultBioSupported() {
      return Boolean(window.PublicKeyCredential && navigator.credentials && window.crypto && window.crypto.subtle && window.indexedDB);
    }
    function isVaultBioBound() {
      return Boolean(safeLsGet(VT_BIO_CRED_ID_KEY, ''));
    }
    function isVaultAppLockEnabled() {
      return safeLsGet(VT_APPLOCK_ENABLED_KEY, '') === 'true';
    }
    function markVaultPassphraseVerified() {
      safeLsSet(VT_LAST_PASS_TS_KEY, String(Date.now()));
    }
    function shouldShowVaultPassphraseReminder() {
      const last = Number(safeLsGet(VT_LAST_PASS_TS_KEY, '0'));
      return last > 0 && (Date.now() - last) >= VT_PASS_REMIND_MS;
    }

    function openVaultBioIdb() {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open(VT_BIO_IDB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(VT_BIO_IDB_STORE)) {
            db.createObjectStore(VT_BIO_IDB_STORE);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error || new Error('IndexedDB 開啟失敗'));
      });
    }

    async function saveVaultBioRecordToIdb(rec) {
      const db = await openVaultBioIdb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(VT_BIO_IDB_STORE, 'readwrite');
        tx.objectStore(VT_BIO_IDB_STORE).put(rec, 'primary');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      });
    }

    async function loadVaultBioRecordFromIdb() {
      const db = await openVaultBioIdb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(VT_BIO_IDB_STORE, 'readonly');
        const req = tx.objectStore(VT_BIO_IDB_STORE).get('primary');
        req.onsuccess = () => { db.close(); resolve(req.result || null); };
        req.onerror = () => { db.close(); reject(req.error); };
      });
    }

    async function clearVaultBioIdb() {
      try {
        const db = await openVaultBioIdb();
        await new Promise((resolve) => {
          const tx = db.transaction(VT_BIO_IDB_STORE, 'readwrite');
          tx.objectStore(VT_BIO_IDB_STORE).delete('primary');
          tx.oncomplete = () => { db.close(); resolve(); };
          tx.onerror = () => { db.close(); resolve(); };
        });
      } catch (e) {}
    }

    async function derivePrfAesWrappingKey(prfOutputBytes, saltBytes) {
      const hkdfKey = await window.crypto.subtle.importKey('raw', prfOutputBytes, 'HKDF', false, ['deriveKey']);
      return window.crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: saltBytes, info: new TextEncoder().encode('WeberVault-WebAuthn-PRF-v1') },
        hkdfKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
      );
    }

    async function encryptAndSaveLocalSecrets(passphrase, secretsObj) {
      const salt = window.crypto.getRandomValues(new Uint8Array(16));
      const iv = window.crypto.getRandomValues(new Uint8Array(12));
      const aesKey = await deriveAesKey(passphrase, salt, PBKDF2_ITERATIONS);
      const raw = new TextEncoder().encode(JSON.stringify({
        piKey: String(secretsObj.piKey || ''),
        gasKey: String(secretsObj.gasKey || '')
      }));
      const ctBuf = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, raw);
      const envelope = {
        v: 1,
        iterations: PBKDF2_ITERATIONS,
        salt: bytesToB64(salt),
        iv: bytesToB64(iv),
        ct: bytesToB64(new Uint8Array(ctBuf))
      };
      safeLsSet(VT_ENC_LOCAL_VAULT_KEY, JSON.stringify(envelope));
      _decryptedLocalVaultSecrets = { piKey: String(secretsObj.piKey || ''), gasKey: String(secretsObj.gasKey || '') };
      vtPiStore.remove('pi_api_key');
      safeLsRemove('gas_vault_key');
      return envelope;
    }

    async function decryptLocalSecretsWithPassphrase(passphrase) {
      const rawEnv = safeLsGet(VT_ENC_LOCAL_VAULT_KEY, '');
      if (!rawEnv) return null;
      const env = JSON.parse(rawEnv);
      const salt = b64ToBytes(env.salt);
      const iv = b64ToBytes(env.iv);
      const ct = b64ToBytes(env.ct);
      const aesKey = await deriveAesKey(passphrase, salt, Number(env.iterations) || PBKDF2_ITERATIONS);
      const ptBuf = await window.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aesKey, ct);
      const parsed = JSON.parse(new TextDecoder().decode(ptBuf));
      _decryptedLocalVaultSecrets = { piKey: parsed.piKey || '', gasKey: parsed.gasKey || '' };
      return _decryptedLocalVaultSecrets;
    }

    async function registerVaultBiometricsFlow() {
      if (!isVaultBioSupported()) {
        showToast('❌ 當前瀏覽器或非 HTTPS 環境不支援 WebAuthn 指紋驗證', 'error');
        return;
      }
      let pass = _memoryPassphrase;
      if (!pass) {
        openPassphraseModal(() => registerVaultBiometricsFlow());
        showToast('💡 請先輸入並驗證保險箱主通行碼，再綁定指紋', 'info');
        return;
      }

      const btn = document.getElementById('vaultBindBioBtn');
      if (btn) { btn.disabled = true; btn.textContent = '⏳ 等待指紋 / Face ID 驗證...'; }
      try {
        const challenge = window.crypto.getRandomValues(new Uint8Array(32));
        const userId = window.crypto.getRandomValues(new Uint8Array(16));
        const prfSalt = window.crypto.getRandomValues(new Uint8Array(32));

        const cred = await navigator.credentials.create({
          publicKey: {
            challenge,
            rp: { name: 'Weber Vault' },
            user: { id: userId, name: 'weber-vault-owner', displayName: 'Weber Vault Owner' },
            pubKeyCredParams: [{ alg: -7, type: 'public-key' }, { alg: -257, type: 'public-key' }],
            authenticatorSelection: { authenticatorAttachment: 'platform', userVerification: 'required', residentKey: 'preferred' },
            timeout: 60000,
            extensions: { prf: { eval: { first: prfSalt } } }
          }
        });
        if (!cred) throw new Error('未建立生物辨識憑證');

        const credIdB64 = bytesToB64(new Uint8Array(cred.rawId));
        const extResults = typeof cred.getClientExtensionResults === 'function' ? cred.getClientExtensionResults() : {};
        const prfFirst = extResults?.prf?.results?.first;
        const passBytes = new TextEncoder().encode(pass);
        const iv = window.crypto.getRandomValues(new Uint8Array(12));

        if (prfFirst) {
          const hkdfSalt = window.crypto.getRandomValues(new Uint8Array(16));
          const wrapKey = await derivePrfAesWrappingKey(new Uint8Array(prfFirst), hkdfSalt);
          const ct = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, wrapKey, passBytes);
          await saveVaultBioRecordToIdb({
            mode: 'prf',
            prfSalt: bytesToB64(prfSalt),
            hkdfSalt: bytesToB64(hkdfSalt),
            iv: bytesToB64(iv),
            wrappedPass: bytesToB64(new Uint8Array(ct))
          });
          safeLsSet(VT_BIO_MODE_KEY, 'prf');
          showToast('✅ 已綁定指紋 (硬體 PRF 金鑰模式)！', 'success');
        } else {
          // 降級模式：產生本機不可匯出 AES-GCM 金鑰存入 IndexedDB，搭配 WebAuthn 驗證閘門保護主通行碼
          const deviceKey = await window.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
          const ct = await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, deviceKey, passBytes);
          await saveVaultBioRecordToIdb({
            mode: 'gate',
            deviceKey,
            iv: bytesToB64(iv),
            wrappedPass: bytesToB64(new Uint8Array(ct))
          });
          safeLsSet(VT_BIO_MODE_KEY, 'gate');
          showToast('✅ 已綁定指紋 (裝置安全匣降級模式)！', 'success');
        }

        safeLsSet(VT_BIO_CRED_ID_KEY, credIdB64);
        markVaultPassphraseVerified();
        updateVaultBioSettingsUI();
      } catch (err) {
        showToast(`❌ 指紋綁定失敗：${err.message || err}`, 'error');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '👆 綁定此裝置指紋 / Face ID'; }
      }
    }

    async function authenticateVaultWithBiometrics() {
      const credIdB64 = safeLsGet(VT_BIO_CRED_ID_KEY, '');
      if (!credIdB64) throw new Error('尚未綁定指紋憑證');
      const rec = await loadVaultBioRecordFromIdb();
      if (!rec) throw new Error('本機指紋金鑰紀錄遺失，請改用主通行碼並重新綁定');

      const challenge = window.crypto.getRandomValues(new Uint8Array(32));
      const publicKey = {
        challenge,
        allowCredentials: [{ id: b64ToBytes(credIdB64), type: 'public-key' }],
        userVerification: 'required',
        timeout: 60000
      };
      if (rec.mode === 'prf' && rec.prfSalt) {
        publicKey.extensions = { prf: { eval: { first: b64ToBytes(rec.prfSalt) } } };
      }

      const assertion = await navigator.credentials.get({ publicKey });
      if (!assertion) throw new Error('生物辨識驗證取消');

      let passPlainBuf;
      if (rec.mode === 'prf') {
        const ext = typeof assertion.getClientExtensionResults === 'function' ? assertion.getClientExtensionResults() : {};
        const prfOut = ext?.prf?.results?.first;
        if (!prfOut) throw new Error('裝置未回傳 PRF 金鑰結果');
        const wrapKey = await derivePrfAesWrappingKey(new Uint8Array(prfOut), b64ToBytes(rec.hkdfSalt));
        passPlainBuf = await window.crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: b64ToBytes(rec.iv) },
          wrapKey,
          b64ToBytes(rec.wrappedPass)
        );
      } else {
        if (!rec.deviceKey) throw new Error('本機裝置金鑰不存在');
        passPlainBuf = await window.crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: b64ToBytes(rec.iv) },
          rec.deviceKey,
          b64ToBytes(rec.wrappedPass)
        );
      }
      return new TextDecoder().decode(passPlainBuf);
    }

    async function removeVaultBiometrics() {
      if (!confirm('確定移除此裝置的指紋 / Face ID 快速解鎖設定？')) return;
      safeLsRemove(VT_BIO_CRED_ID_KEY);
      safeLsRemove(VT_BIO_MODE_KEY);
      await clearVaultBioIdb();
      updateVaultBioSettingsUI();
      showToast('🗑️ 已移除指紋解鎖綁定', 'info');
    }

    function updateVaultBioSettingsUI() {
      const badge = document.getElementById('vaultBioStatusBadge');
      const removeBtn = document.getElementById('vaultRemoveBioBtn');
      const cb = document.getElementById('cfgVaultAppLockCheckbox');
      const bound = isVaultBioBound();
      const mode = safeLsGet(VT_BIO_MODE_KEY, '');
      if (badge) {
        if (bound) {
          badge.textContent = mode === 'prf' ? '已綁定 (PRF)' : '已綁定 (裝置匣)';
          badge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800';
        } else {
          badge.textContent = '未綁定';
          badge.className = 'text-[10px] font-bold px-2 py-0.5 rounded-full bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300';
        }
      }
      if (removeBtn) {
        if (bound) removeBtn.classList.remove('hidden');
        else removeBtn.classList.add('hidden');
      }
      if (cb) cb.checked = isVaultAppLockEnabled();
    }

    async function toggleVaultAppLockSetting(enabled) {
      if (enabled) {
        if (!_memoryPassphrase) {
          const cb = document.getElementById('cfgVaultAppLockCheckbox');
          if (cb) cb.checked = false;
          openPassphraseModal(() => {
            const cb2 = document.getElementById('cfgVaultAppLockCheckbox');
            if (cb2) cb2.checked = true;
            toggleVaultAppLockSetting(true);
          });
          showToast('💡 請先輸入主通行碼以封存本機 API 金鑰', 'info');
          return;
        }
        const cfg = getConnConfig();
        safeLsSet(VT_APPLOCK_ENABLED_KEY, 'true');
        await encryptAndSaveLocalSecrets(_memoryPassphrase, { piKey: cfg.piKey, gasKey: cfg.gasKey });
        showToast('🛡️ 已啟用最高防護！本機 API 金鑰已加密封存', 'success');
      } else {
        const cfg = getConnConfig();
        safeLsRemove(VT_APPLOCK_ENABLED_KEY);
        safeLsRemove(VT_ENC_LOCAL_VAULT_KEY);
        if (cfg.piKey) vtPiStore.set('pi_api_key', cfg.piKey);
        if (cfg.gasKey) safeLsSet('gas_vault_key', cfg.gasKey);
        _decryptedLocalVaultSecrets = null;
        showToast('已關閉最高防護 App Lock', 'info');
      }
      updateLockBadgeUI();
    }

    function showVaultAppLockOverlay() {
      const overlay = document.getElementById('vaultAppLockOverlay');
      const bioBtn = document.getElementById('vaultAppLockBioBtn');
      const rem = document.getElementById('vaultAppLockPassphraseReminder');
      const err = document.getElementById('vaultAppLockErrorText');
      if (err) err.classList.add('hidden');
      if (bioBtn) {
        if (isVaultBioBound()) bioBtn.classList.remove('hidden');
        else bioBtn.classList.add('hidden');
      }
      if (rem) {
        if (shouldShowVaultPassphraseReminder()) rem.classList.remove('hidden');
        else rem.classList.add('hidden');
      }
      if (overlay) overlay.classList.remove('hidden');
    }

    function hideVaultAppLockOverlay() {
      const overlay = document.getElementById('vaultAppLockOverlay');
      const input = document.getElementById('vaultAppLockPassInput');
      if (input) input.value = '';
      if (overlay) overlay.classList.add('hidden');
    }

    async function unlockVaultWithBiometricsInAppLock() {
      const err = document.getElementById('vaultAppLockErrorText');
      if (err) err.classList.add('hidden');
      try {
        const pass = await authenticateVaultWithBiometrics();
        _memoryPassphrase = pass;
        _derivedKeyCache.clear();
        if (safeLsGet(VT_ENC_LOCAL_VAULT_KEY, '')) {
          await decryptLocalSecretsWithPassphrase(pass);
        }
        hideVaultAppLockOverlay();
        updateLockBadgeUI();
        await refreshVaultList();
        showToast('👆 指紋驗證成功，已解鎖 Weber Vault！', 'success');
      } catch (e) {
        if (err) {
          err.textContent = `❌ 指紋解鎖失敗：${e.message || e}`;
          err.classList.remove('hidden');
        }
      }
    }

    async function unlockVaultWithPassphraseInAppLock() {
      const input = document.getElementById('vaultAppLockPassInput');
      const err = document.getElementById('vaultAppLockErrorText');
      const btn = document.getElementById('vaultAppLockPassSubmitBtn');
      const pass = input ? input.value : '';
      if (err) err.classList.add('hidden');
      if (!pass || pass.length < 4) {
        if (err) { err.textContent = '❌ 請輸入正確的保險箱主通行碼'; err.classList.remove('hidden'); }
        return;
      }
      if (btn) { btn.disabled = true; btn.textContent = '⏳ 驗證中...'; }
      try {
        if (safeLsGet(VT_ENC_LOCAL_VAULT_KEY, '')) {
          await decryptLocalSecretsWithPassphrase(pass);
        }
        _memoryPassphrase = pass;
        _derivedKeyCache.clear();
        markVaultPassphraseVerified();
        hideVaultAppLockOverlay();
        updateLockBadgeUI();
        await refreshVaultList();
        showToast('🔓 主通行碼驗證成功，已解鎖 Weber Vault！', 'success');
      } catch (e) {
        if (err) {
          err.textContent = '❌ 主通行碼錯誤，無法解開本機加密保險庫';
          err.classList.remove('hidden');
        }
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '🔓 驗證通行碼並解鎖'; }
      }
    }

    async function unlockVaultModalWithBiometrics() {
      const errEl = document.getElementById('passModalError');
      if (errEl) errEl.classList.add('hidden');
      try {
        const pass = await authenticateVaultWithBiometrics();
        _memoryPassphrase = pass;
        _derivedKeyCache.clear();
        if (isVaultAppLockEnabled() && safeLsGet(VT_ENC_LOCAL_VAULT_KEY, '')) {
          try { await decryptLocalSecretsWithPassphrase(pass); } catch (e) {}
        }
        await loadEncryptedCustomFolders(pass);
        if (_vaultItems.length > 0) {
          await decryptAllLoadedHeaders(_memoryPassphrase);
        }
        updateFolderDatalistUI();
        updateLockBadgeUI();
        renderVaultList();
        closePassphraseModal();
        showToast('👆 指紋快速解鎖成功！', 'success');
        if (typeof _passModalCallback === 'function') {
          const cb = _passModalCallback;
          _passModalCallback = null;
          await cb();
        }
      } catch (e) {
        if (errEl) {
          errEl.textContent = `❌ 指紋解鎖失敗：${e.message || e}`;
          errEl.classList.remove('hidden');
        }
      }
    }

    function triggerVaultManualLock() {
      lockVaultSession();
    }

    function registerVaultPWA() {
      try {
        if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && window.location && /^https?:$/.test(window.location.protocol)) {
          navigator.serviceWorker.register('./sw.js').catch(() => {});
        }
      } catch (e) {}
    }

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        _vtHiddenAtTs = Date.now();
      } else if (document.visibilityState === 'visible') {
        if (isVaultAppLockEnabled() && _vtHiddenAtTs > 0 && (Date.now() - _vtHiddenAtTs) >= VT_AUTO_LOCK_IDLE_MS) {
          _vtHiddenAtTs = 0;
          lockVaultSession();
        }
      }
    });

    function isVaultAppLockOverlayVisible() {
      const ov = document.getElementById('vaultAppLockOverlay');
      return Boolean(ov && !ov.classList.contains('hidden'));
    }

    function handleVaultAuthStateChange(state) {
      const nextId = state && state.authenticated
        ? `${state.provider || ''}:${(state.user && (state.user.account || state.user.id)) || ''}`
        : 'anon';
      const switched = _lastVaultAuthIdentity !== null && _lastVaultAuthIdentity !== nextId;
      _lastVaultAuthIdentity = nextId;

      renderVtUnifiedAuthPanel();

      if (switched) {
        // 切換帳號或登出時立即清除記憶體金鑰與舊帳號清單，防止跨帳號資料外洩或誤加密
        _memoryPassphrase = '';
        _derivedKeyCache.clear();
        _decryptedTextCache.clear();
        _contentSearchActive = false;
        _contentSearchScannedCount = 0;
        _customFolders.clear();
        _currentFolderPath = '';
        _vaultItems = [];
        if (typeof closePreviewModal === 'function') closePreviewModal(true);
        if (typeof updateContentSearchStatusUI === 'function') updateContentSearchStatusUI();
        updateFolderDatalistUI();
        updateLockBadgeUI();
        renderVaultList();
      }

      if (!isVaultAppLockOverlayVisible()) {
        refreshVaultList();
      }
    }

    document.addEventListener('DOMContentLoaded', async () => {
      initTheme();
      registerVaultPWA();
      updateLockBadgeUI();

      if (isVaultAppLockEnabled()) {
        showVaultAppLockOverlay();
      }

      if (window.WeberAuth) {
        try {
          if (typeof window.WeberAuth.mount === 'function') {
            window.WeberAuth.mount('#weberAuthMount', { compact: true });
          }
          if (typeof window.WeberAuth.onChange === 'function') {
            window.WeberAuth.onChange(handleVaultAuthStateChange);
          }
          if (typeof window.WeberAuth.ready === 'function') {
            const initState = await window.WeberAuth.ready();
            const initId = initState && initState.authenticated
              ? `${initState.provider || ''}:${(initState.user && (initState.user.account || initState.user.id)) || ''}`
              : 'anon';
            _lastVaultAuthIdentity = initId;
            renderVtUnifiedAuthPanel();
          }
        } catch (e) {}
      }

      if (!isVaultAppLockOverlayVisible()) {
        refreshVaultList();
      }
    });