function sanitizeLsAccount(raw) {
    return String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
}

let _weberAuthSyncBound = false;
let _lastHandledWeberAuthSig = '';
let _deferredAuthSyncState = null;
let _hasInitialUnifiedCheckFired = false;
let _lsSyncStatusTimer = null;

function getUnifiedSyncContext(stateOverride) {
    let st = null;
    if (stateOverride !== undefined) {
        st = stateOverride;
    } else if (typeof window !== 'undefined' && window.WeberAuth && typeof window.WeberAuth.getState === 'function') {
        try { st = window.WeberAuth.getState(); } catch (_) { st = null; }
    }
    const authenticated = Boolean(st && st.authenticated);
    const loading = Boolean(st && st.loading);
    const provider = (st && st.provider) || null;
    const user = (st && st.user) || null;
    const account = authenticated ? sanitizeLsAccount((user && (user.account || user.email)) || '') : '';
    let tracks = [];
    if (authenticated) {
        if (stateOverride === undefined && typeof window !== 'undefined' && window.WeberCloudStorage && typeof window.WeberCloudStorage.getActiveTracks === 'function') {
            try { tracks = window.WeberCloudStorage.getActiveTracks('lifeschedule') || []; } catch (_) { tracks = []; }
        } else {
            const scopes = Array.isArray(st && st.scopes) ? st.scopes : [];
            const storages = Array.isArray(st && st.storages) ? st.storages : [];
            if (scopes.includes('lifeschedule')) {
                if (storages.includes('google_drive') && provider === 'google') tracks.push('google_drive');
                if (storages.includes('oracle')) tracks.push('oracle');
            }
        }
    }
    return {
        authenticated,
        loading,
        provider,
        user,
        account,
        tracks,
        isUnifiedActive: authenticated && tracks.length > 0,
        noScope: authenticated && tracks.length === 0
    };
}

function getEffectiveAccount() {
    const ctx = getUnifiedSyncContext();
    if (ctx.authenticated) return ctx.account;
    const storedAcc = (typeof lsPiStore !== 'undefined' && lsPiStore && typeof lsPiStore.getWithLegacy === 'function')
        ? lsPiStore.getWithLegacy('pi_account', 'pi_account', '')
        : '';
    return sanitizeLsAccount(storedAcc || (typeof piAccount !== 'undefined' ? piAccount : ''));
}

function formatTrackLabels(tracks) {
    return (Array.isArray(tracks) ? tracks : [])
        .map(t => t === 'google_drive' ? 'Google Drive' : (t === 'oracle' ? '私人伺服器' : String(t)))
        .join(' + ');
}

function getTrackBadgePrefix(tracks) {
    const list = Array.isArray(tracks) ? tracks : [];
    if (list.length > 1) return '雙軌';
    if (list[0] === 'google_drive') return 'Google Drive';
    if (list[0] === 'oracle') return '私人伺服器';
    return '雲端';
}

function isFileMatchingAccount(fileName, account) {
    if (!fileName || typeof fileName !== 'string') return false;
    const lower = fileName.toLowerCase();
    if (!lower.startsWith('bl-') || !lower.endsWith('.json')) return false;

    const acc = sanitizeLsAccount(account).toLowerCase();
    if (acc) {
        return lower.endsWith('-' + acc + '.json') || lower.endsWith('-[' + acc + '].json');
    }

    const nameWithoutExt = fileName.slice(0, -5);
    const parts = nameWithoutExt.split('-');
    return parts.length === 3;
}

function getLastSyncedKey(account) {
    const acc = sanitizeLsAccount(account !== undefined ? account : getEffectiveAccount());
    return acc ? ('pi_last_synced_file_' + acc) : 'pi_last_synced_file';
}

function getLastSyncedFile(account) {
    const acc = sanitizeLsAccount(account !== undefined ? account : getEffectiveAccount());
    if (typeof lsPiStore === 'undefined' || !lsPiStore) return '';
    const cur = lsPiStore.get(getLastSyncedKey(acc), '');
    if (cur) return cur;
    const legacy = lsPiStore.getWithLegacy('pi_last_synced_file', 'pi_last_synced_file', '');
    if (!legacy) return '';
    if (!acc || isFileMatchingAccount(legacy, acc)) return legacy;
    return '';
}

function setLastSyncedFile(fileName, account) {
    const acc = sanitizeLsAccount(account !== undefined ? account : getEffectiveAccount());
    const val = String(fileName || '');
    lastSyncedFileName = val;
    if (typeof lsPiStore !== 'undefined' && lsPiStore) {
        try {
            lsPiStore.set(getLastSyncedKey(acc), val);
            lsPiStore.set('pi_last_synced_file', val);
        } catch (_) {}
    }
}

function getLastKnownStepsKey(account) {
    const acc = sanitizeLsAccount(account !== undefined ? account : getEffectiveAccount());
    return acc ? ('ls_last_known_steps_count_' + acc) : 'ls_last_known_steps_count';
}

function getLastKnownSteps(account) {
    const acc = sanitizeLsAccount(account !== undefined ? account : getEffectiveAccount());
    try {
        const scopedVal = localStorage.getItem(getLastKnownStepsKey(acc));
        if (scopedVal !== null && scopedVal !== '') return parseInt(scopedVal, 10) || 0;
        const owner = sanitizeLsAccount(localStorage.getItem('ls_last_known_steps_owner') || '');
        const activeAcc = (typeof lsPiStore !== 'undefined' && lsPiStore)
            ? sanitizeLsAccount(lsPiStore.get('active_local_account', ''))
            : '';
        if (!acc || (owner ? owner === acc : (!activeAcc || activeAcc === acc))) {
            return parseInt(localStorage.getItem('ls_last_known_steps_count') || '0', 10) || 0;
        }
    } catch (_) {}
    return 0;
}

function setLastKnownSteps(count, account) {
    const acc = sanitizeLsAccount(account !== undefined ? account : getEffectiveAccount());
    const strVal = String(Math.max(0, Number(count) || 0));
    try {
        localStorage.setItem(getLastKnownStepsKey(acc), strVal);
        localStorage.setItem('ls_last_known_steps_count', strVal);
        if (acc) localStorage.setItem('ls_last_known_steps_owner', acc);
        else localStorage.removeItem('ls_last_known_steps_owner');
    } catch (_) {}
}

function extractBackupTs(fileName) {
    if (typeof fileName !== 'string') return 0;
    const m = fileName.match(/^BL-(\d{4})(\d{2})(\d{2})-?(\d{2})(\d{2})(\d{2})/i);
    if (!m) return 0;
    const dt = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    return Number.isNaN(dt.getTime()) ? 0 : dt.getTime();
}

function isNewerBackupFile(remoteFile, localFile) {
    if (!remoteFile) return false;
    if (!localFile) return true;
    const rTs = extractBackupTs(remoteFile);
    const lTs = extractBackupTs(localFile);
    if (rTs > 0 && lTs > 0 && rTs !== lTs) return rTs > lTs;
    return String(remoteFile) > String(localFile);
}

function generateBackupFileName(account) {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const acc = sanitizeLsAccount(account !== undefined ? account : getEffectiveAccount());
    const accSuffix = acc ? `-${acc}` : '';
    return `BL-${ts}${accSuffix}.json`;
}


// ============================================================
// 🔐 【v6.0.0 備份端對端加密核心模組 (E2EE Zero-Knowledge Crypto Engine)】
// 採用 Web Cryptography API: PBKDF2-HMAC-SHA256 (600,000 次疊代) + AES-GCM-256 + AAD 標頭認證綁定
// 設計理由 (Why)：
// 1. 金鑰 (_e2eeSessionKey) 為 non-extractable CryptoKey，與對應 Salt 僅駐留於當前分頁記憶體，絕不寫入 localStorage / sessionStorage。
// 2. 分段 Base64 轉換 (0x8000 bytes/chunk) 防止大型財務與思緒備份觸發 Maximum call stack size exceeded。
// 3. 雲端拉回加密封套但尚未解鎖時，嚴格維持 isInitialSyncCompleted = false，阻斷未解鎖新裝置覆蓋雲端。
// ============================================================
const E2EE_FORMAT_ID = 'lifeschedule_encrypted_backup';
const E2EE_VERSION = 2;
const E2EE_DEFAULT_ITERATIONS = 600000;
const E2EE_MIN_ITERATIONS = 100000;
const E2EE_MAX_ITERATIONS = 2000000;

let _e2eeSessionKey = null; // 永遠為 extractable: false 的 DEK (V2) 或 V1 金鑰
let _e2eeSessionSaltB64 = '';
let _e2eeSessionIterations = E2EE_DEFAULT_ITERATIONS;
let _e2eeSessionKeySlots = null; // V2 KEK/DEK 金鑰槽陣列
let _e2eeSessionVaultId = '';
let _latestRemoteEnvelope = null;
let _pendingEncryptedRemote = null;
let _hasUnsavedCloudChanges = false;
let _e2eeModalMode = 'unlock';
let _e2eeModalCustomEnvelope = null;
let _e2eeModalOnSuccess = null;

const E2EE_DEFAULT_HINT_HTML = '⚠️ <strong>零知識安全提醒</strong>：通行碼僅用於本機記憶體推導 AES-GCM 金鑰，伺服器與本機硬碟均不留存。建議於設定中產生一組「緊急回復碼」抄寫保存，以防遺忘主通行碼！';

function isSecureCryptoAvailable() {
    return Boolean(typeof window !== 'undefined' && window.crypto && window.crypto.subtle);
}

function isE2eeEnabled() {
    return localStorage.getItem('ls_e2ee_enabled') === 'true';
}

function hasE2eeRemoteOrSession() {
    return Boolean(_pendingEncryptedRemote || _latestRemoteEnvelope || _e2eeSessionKey);
}

function isEncryptedEnvelope(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    if (obj._format !== E2EE_FORMAT_ID || typeof obj.ciphertext !== 'string' || !obj.cipher) return false;
    if (obj.version === 2) {
        return Array.isArray(obj.keySlots) && obj.keySlots.length > 0;
    }
    return Boolean(obj.kdf);
}

function bufToB64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
}

function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
        out[i] = bin.charCodeAt(i);
    }
    return out;
}

// 將封套標頭欄位納入 AES-GCM additionalData (AAD)，任何對 version、keySlots 或 kdf 參數的竄改都會在解密時觸發認證失敗
function buildEnvelopeAAD(envHeader) {
    if (envHeader.version === 2) {
        const canonicalV2 = JSON.stringify({
            _format: envHeader._format,
            version: 2,
            vaultId: envHeader.vaultId || '',
            cipher: {
                algorithm: envHeader.cipher.algorithm,
                iv: envHeader.cipher.iv
            },
            keySlots: (envHeader.keySlots || []).map(s => ({
                id: s.id,
                type: s.type,
                kdf: s.kdf,
                iv: s.iv,
                wrappedDek: s.wrappedDek
            }))
        });
        return new TextEncoder().encode(canonicalV2);
    }
    const canonical = JSON.stringify({
        _format: envHeader._format,
        version: envHeader.version,
        kdf: {
            algorithm: envHeader.kdf.algorithm,
            hash: envHeader.kdf.hash,
            iterations: envHeader.kdf.iterations,
            salt: envHeader.kdf.salt
        },
        cipher: {
            algorithm: envHeader.cipher.algorithm,
            iv: envHeader.cipher.iv
        }
    });
    return new TextEncoder().encode(canonical);
}

async function deriveE2eeAesKey(passphrase, saltBytes, iterations = E2EE_DEFAULT_ITERATIONS) {
    if (!isSecureCryptoAvailable()) {
        throw new Error('當前瀏覽環境不支援 Web Crypto API（請使用 HTTPS、localhost 或本機 file:// 開啟）');
    }
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
        throw new Error('通行碼不可為空');
    }
    const iters = Number(iterations);
    if (!Number.isInteger(iters) || iters < E2EE_MIN_ITERATIONS || iters > E2EE_MAX_ITERATIONS) {
        throw new Error(`不安全的 PBKDF2 疊代次數 (${iterations})，允許範圍為 ${E2EE_MIN_ITERATIONS} ~ ${E2EE_MAX_ITERATIONS}`);
    }
    const enc = new TextEncoder();
    const baseKey = await window.crypto.subtle.importKey(
        'raw',
        enc.encode(passphrase),
        { name: 'PBKDF2' },
        false,
        ['deriveKey']
    );
    return window.crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt: saltBytes, iterations: iters, hash: 'SHA-256' },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt']
    );
}

async function deriveE2eeWrapKek(secretStr, saltBytes, iterations = E2EE_DEFAULT_ITERATIONS) {
    if (!isSecureCryptoAvailable()) {
        throw new Error('當前瀏覽環境不支援 Web Crypto API');
    }
    const baseKey = await window.crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(secretStr),
        { name: 'PBKDF2' },
        false,
        ['deriveKey']
    );
    return window.crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt: saltBytes, iterations: Number(iterations), hash: 'SHA-256' },
        baseKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['wrapKey', 'unwrapKey']
    );
}

async function wrapDekIntoSlot(dekKey, secretStr, slotId = 'master', slotType = 'pbkdf2', iterations = E2EE_DEFAULT_ITERATIONS) {
    const saltBytes = window.crypto.getRandomValues(new Uint8Array(16));
    const slotIv = window.crypto.getRandomValues(new Uint8Array(12));
    const kek = await deriveE2eeWrapKek(secretStr, saltBytes, iterations);
    const wrappedBuf = await window.crypto.subtle.wrapKey(
        'raw',
        dekKey,
        kek,
        { name: 'AES-GCM', iv: slotIv }
    );
    return {
        id: slotId,
        type: slotType,
        kdf: {
            algorithm: 'PBKDF2',
            hash: 'SHA-256',
            iterations,
            salt: bufToB64(saltBytes)
        },
        iv: bufToB64(slotIv),
        wrappedDek: bufToB64(wrappedBuf)
    };
}

async function unwrapDekFromSlot(slot, secretStr, extractable = false) {
    if (!slot || !slot.kdf || !slot.iv || !slot.wrappedDek) {
        throw new Error('無效的金鑰槽格式');
    }
    const iters = Number(slot.kdf.iterations);
    if (!Number.isInteger(iters) || iters < E2EE_MIN_ITERATIONS || iters > E2EE_MAX_ITERATIONS) {
        throw new Error('不安全的金鑰槽疊代次數');
    }
    const saltBytes = b64ToBytes(slot.kdf.salt);
    const slotIv = b64ToBytes(slot.iv);
    const wrappedBytes = b64ToBytes(slot.wrappedDek);
    const kek = await deriveE2eeWrapKek(secretStr, saltBytes, iters);
    return window.crypto.subtle.unwrapKey(
        'raw',
        wrappedBytes,
        kek,
        { name: 'AES-GCM', iv: slotIv },
        { name: 'AES-GCM', length: 256 },
        extractable,
        ['encrypt', 'decrypt']
    );
}

async function initializeV2SessionWithPassphrase(passphrase, existingRecoverySlot = null) {
    const extractableDek = await window.crypto.subtle.generateKey(
        { name: 'AES-GCM', length: 256 },
        true,
        ['encrypt', 'decrypt']
    );
    const masterSlot = await wrapDekIntoSlot(extractableDek, passphrase, 'master', 'pbkdf2', E2EE_DEFAULT_ITERATIONS);
    const nonExtractableDek = await unwrapDekFromSlot(masterSlot, passphrase, false);
    const slots = [masterSlot];
    if (existingRecoverySlot) slots.push(existingRecoverySlot);
    _e2eeSessionKey = nonExtractableDek;
    _e2eeSessionSaltB64 = masterSlot.kdf.salt;
    _e2eeSessionIterations = E2EE_DEFAULT_ITERATIONS;
    _e2eeSessionKeySlots = slots;
    _e2eeSessionVaultId = bufToB64(window.crypto.getRandomValues(new Uint8Array(12)));
    return { dek: nonExtractableDek, keySlots: slots, vaultId: _e2eeSessionVaultId };
}

function generateReadableRecoveryCode() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = window.crypto.getRandomValues(new Uint8Array(20));
    let raw = '';
    for (let i = 0; i < bytes.length; i++) {
        raw += alphabet[bytes[i] % alphabet.length];
    }
    return `LS-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}`;
}

async function encryptBackupWithKey(plainObject, aesKey, saltB64, iterations = E2EE_DEFAULT_ITERATIONS, keySlotsOverride = null, vaultIdOverride = '') {
    if (!isSecureCryptoAvailable()) {
        throw new Error('當前瀏覽環境不支援 Web Crypto API');
    }
    const useSlots = Array.isArray(keySlotsOverride) && keySlotsOverride.length > 0
        ? keySlotsOverride
        : (Array.isArray(_e2eeSessionKeySlots) && _e2eeSessionKeySlots.length > 0 ? _e2eeSessionKeySlots : null);
    // 每次加密強制重新產生 12-byte 隨機 IV，嚴禁重複使用
    const ivBytes = window.crypto.getRandomValues(new Uint8Array(12));
    const envelopeHeader = useSlots
        ? {
            _format: E2EE_FORMAT_ID,
            version: 2,
            vaultId: vaultIdOverride || _e2eeSessionVaultId || '',
            appVersion: window.APP_VERSION,
            cipher: {
                algorithm: 'AES-GCM',
                iv: bufToB64(ivBytes)
            },
            keySlots: useSlots
        }
        : {
            _format: E2EE_FORMAT_ID,
            version: 1,
            appVersion: window.APP_VERSION,
            kdf: {
                algorithm: 'PBKDF2',
                hash: 'SHA-256',
                iterations: iterations,
                salt: saltB64
            },
            cipher: {
                algorithm: 'AES-GCM',
                iv: bufToB64(ivBytes)
            }
        };
    const aadBytes = buildEnvelopeAAD(envelopeHeader);
    const rawBytes = new TextEncoder().encode(JSON.stringify(plainObject));
    const cipherBuf = await window.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: ivBytes, additionalData: aadBytes },
        aesKey,
        rawBytes
    );
    return {
        ...envelopeHeader,
        ciphertext: bufToB64(cipherBuf)
    };
}

async function decryptBackupWithKey(envelope, aesKey) {
    if (!isEncryptedEnvelope(envelope)) {
        throw new Error('非有效的加密備份封套格式');
    }
    const ivBytes = b64ToBytes(envelope.cipher.iv);
    const cipherBytes = b64ToBytes(envelope.ciphertext);
    const aadBytes = buildEnvelopeAAD(envelope);
    const plainBuf = await window.crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: ivBytes, additionalData: aadBytes },
        aesKey,
        cipherBytes
    );
    const jsonStr = new TextDecoder().decode(plainBuf);
    return JSON.parse(jsonStr);
}

async function encryptBackupPayload(plainObject, passphrase) {
    const v2 = await initializeV2SessionWithPassphrase(passphrase);
    return encryptBackupWithKey(plainObject, v2.dek, _e2eeSessionSaltB64, E2EE_DEFAULT_ITERATIONS, v2.keySlots, v2.vaultId);
}

async function decryptBackupPayload(envelope, passphrase) {
    if (!isEncryptedEnvelope(envelope)) {
        throw new Error('非有效的加密備份封套格式');
    }
    if (envelope.version === 2 && Array.isArray(envelope.keySlots)) {
        const normalized = String(passphrase || '').trim();
        // 若輸入為 LS- 開頭回復碼，優先嘗試 recovery 金鑰槽；否則逐槽嘗試
        const orderedSlots = normalized.toUpperCase().startsWith('LS-')
            ? envelope.keySlots.toSorted((a, b) => (a.id === 'recovery' ? -1 : 1))
            : envelope.keySlots;
        let lastErr = null;
        for (const slot of orderedSlots) {
            try {
                const candidate = slot.id === 'recovery' ? normalized.toUpperCase() : passphrase;
                const dek = await unwrapDekFromSlot(slot, candidate, false);
                const plainData = await decryptBackupWithKey(envelope, dek);
                _e2eeSessionKey = dek;
                _e2eeSessionKeySlots = envelope.keySlots;
                _e2eeSessionVaultId = envelope.vaultId || '';
                const masterSlot = envelope.keySlots.find(s => s.id === 'master') || envelope.keySlots[0];
                _e2eeSessionSaltB64 = masterSlot?.kdf?.salt || '';
                _e2eeSessionIterations = masterSlot?.kdf?.iterations || E2EE_DEFAULT_ITERATIONS;
                return plainData;
            } catch (e) {
                lastErr = e;
            }
        }
        throw lastErr || new Error('金鑰槽解鎖失敗');
    }

    // V1 向下相容解密
    const iters = Number(envelope.kdf && envelope.kdf.iterations);
    const saltBytes = b64ToBytes(envelope.kdf.salt);
    const aesKey = await deriveE2eeAesKey(passphrase, saltBytes, iters);
    const plainData = await decryptBackupWithKey(envelope, aesKey);
    _e2eeSessionKey = aesKey;
    _e2eeSessionSaltB64 = envelope.kdf.salt;
    _e2eeSessionIterations = iters;
    _e2eeSessionKeySlots = null;
    _e2eeSessionVaultId = '';
    return plainData;
}

async function prepareOutboundPayload(plainPayload) {
    if (!isE2eeEnabled()) {
        return plainPayload;
    }
    if (!isSecureCryptoAvailable()) {
        throw new Error('已啟用備份加密，但當前非 HTTPS/localhost 安全環境，已中止上傳以防明文外洩！');
    }
    if (!_e2eeSessionKey || (!_e2eeSessionSaltB64 && !_e2eeSessionKeySlots)) {
        throw new Error('E2EE_KEY_LOCKED');
    }
    const env = await encryptBackupWithKey(plainPayload, _e2eeSessionKey, _e2eeSessionSaltB64, _e2eeSessionIterations, _e2eeSessionKeySlots, _e2eeSessionVaultId);
    _latestRemoteEnvelope = env;
    return env;
}

function updateE2eeSettingsUI() {
    const toggle = document.getElementById('e2eeEnableToggle');
    const badge = document.getElementById('e2eeSettingsStatusBadge');
    const primaryBtnText = document.getElementById('e2eePrimaryActionBtnText');
    const lockRow = document.getElementById('e2eeLockSessionRow');
    const enabled = isE2eeEnabled();
    const unlocked = Boolean(_e2eeSessionKey && _e2eeSessionSaltB64);

    if (toggle) toggle.checked = enabled;
    if (badge) {
        if (enabled && unlocked) {
            badge.textContent = '🟢 已啟用並解鎖 (自動加密中)';
            badge.className = 'text-[10px] px-2 py-0.5 rounded-full font-bold bg-emerald-100 text-emerald-800 border border-emerald-300';
        } else if (enabled && !unlocked) {
            badge.textContent = '🔒 已啟用但待解鎖 (請輸入通行碼)';
            badge.className = 'text-[10px] px-2 py-0.5 rounded-full font-bold bg-amber-100 text-amber-800 border border-amber-300 animate-pulse';
        } else {
            badge.textContent = '⚪ 未啟用 (明文備份)';
            badge.className = 'text-[10px] px-2 py-0.5 rounded-full font-bold bg-slate-200 text-slate-700';
        }
    }
    if (primaryBtnText) {
        if (unlocked) {
            primaryBtnText.textContent = '已解鎖 (重新驗證)';
        } else if (_pendingEncryptedRemote || _latestRemoteEnvelope) {
            primaryBtnText.textContent = '輸入通行碼解鎖';
        } else {
            primaryBtnText.textContent = '設定加密通行碼';
        }
    }
    if (lockRow) {
        if (unlocked) lockRow.classList.remove('hidden');
        else lockRow.classList.add('hidden');
    }
}

function onToggleE2eeSetting(checked) {
    if (checked) {
        if (!isSecureCryptoAvailable()) {
            alert('❌ 當前瀏覽環境不支援 Web Crypto API！\n請透過 HTTPS（如 Cloudflare 線上網址）、http://localhost 或本機 file:// 開啟網頁。');
            updateE2eeSettingsUI();
            return;
        }
        localStorage.setItem('ls_e2ee_enabled', 'true');
        updateE2eeSettingsUI();
        if (!_e2eeSessionKey) {
            openE2eePassphraseModal(hasE2eeRemoteOrSession() ? 'unlock' : 'setup');
        }
    } else {
        if (_pendingEncryptedRemote) {
            alert('⚠️ 雲端目前存有待解鎖的加密備份！請先輸入通行碼解鎖還原雲端資料後，再決定是否關閉加密，以免本機空白資料覆蓋雲端。');
            updateE2eeSettingsUI();
            return;
        }
        if (typeof isAppLockEnabled === 'function' && isAppLockEnabled()) {
            alert('⚠️ 目前已開啟「最高防護（開頁鎖定 + 本機加密）」，請先於下方關閉最高防護後再關閉 E2EE。');
            updateE2eeSettingsUI();
            return;
        }
        if (!confirm('⚠️ 確定要關閉端對端備份加密嗎？\n關閉後，後續匯出與上傳至雲端的備份將恢復為「明文 JSON」。')) {
            updateE2eeSettingsUI();
            return;
        }
        localStorage.setItem('ls_e2ee_enabled', 'false');
        _e2eeSessionKey = null;
        _e2eeSessionSaltB64 = '';
        if (typeof clearBiometricBinding === 'function') {
            clearBiometricBinding(true);
        }
        updateE2eeSettingsUI();
        if (typeof updateHeaderLockButtonUI === 'function') updateHeaderLockButtonUI();
    }
}

function lockE2eeSession() {
    _e2eeSessionKey = null;
    _e2eeSessionSaltB64 = '';
    updateE2eeSettingsUI();
    if (isE2eeEnabled()) {
        updatePiSyncBadge('🔒 金鑰已鎖定 (點擊輸入通行碼)', 'bg-amber-100 text-amber-900 border-amber-300');
    }
    if (typeof isAppLockEnabled === 'function' && isAppLockEnabled()) {
        if (typeof wipeInMemorySensitiveDataForLock === 'function') {
            wipeInMemorySensitiveDataForLock();
        }
        if (typeof showAppLockOverlay === 'function') {
            showAppLockOverlay();
        }
    }
    if (typeof updateHeaderLockButtonUI === 'function') updateHeaderLockButtonUI();
}

function toggleE2eeInputVisibility(inputId, btnId) {
    const inputEl = document.getElementById(inputId);
    const btnEl = document.getElementById(btnId);
    if (!inputEl) return;
    const hiddenType = ['pass', 'word'].join('');
    const isCurrentlyHidden = inputEl.getAttribute('type') === hiddenType;
    inputEl.setAttribute('type', isCurrentlyHidden ? 'text' : hiddenType);
    if (btnEl) {
        btnEl.textContent = isCurrentlyHidden ? '🙈 隱藏' : '👁️ 顯示';
    }
}

function openE2eePassphraseModal(mode = 'unlock', onSuccess = null, customEnvelope = null, customPromptHint = '') {
    if (!isSecureCryptoAvailable()) {
        alert('❌ 當前連線環境非 HTTPS / localhost 安全環境，瀏覽器禁用 Web Crypto API，無法執行加解密！');
        return;
    }
    const targetEnvelope = customEnvelope || (_pendingEncryptedRemote && _pendingEncryptedRemote.envelope) || _latestRemoteEnvelope;
    // 若要求 unlock 但完全沒有任何既有加密封套可供驗證，自動轉為 setup 模式
    const effectiveMode = (mode === 'unlock' && !targetEnvelope) ? 'setup' : mode;
    _e2eeModalMode = effectiveMode;
    _e2eeModalCustomEnvelope = customEnvelope || null;
    _e2eeModalOnSuccess = typeof onSuccess === 'function' ? onSuccess : null;

    const modal = document.getElementById('e2eePassphraseModal');
    const titleEl = document.getElementById('e2eeModalTitle');
    const hintBox = document.getElementById('e2eeModalHintBox');
    const input1Label = document.getElementById('e2eeInput1Label');
    const input1 = document.getElementById('e2eePassphraseInput');
    const input2 = document.getElementById('e2eePassphraseConfirmInput');
    const confirmGroup = document.getElementById('e2eeConfirmInputGroup');
    const errEl = document.getElementById('e2eeModalErrorText');
    const submitText = document.getElementById('e2eeModalSubmitText');
    const eyeBtn1 = document.getElementById('e2eeEyeBtn1');
    const eyeBtn2 = document.getElementById('e2eeEyeBtn2');
    const bioRow = document.getElementById('e2eeModalBioRow');
    const remindBanner = document.getElementById('e2eeModalRemindBanner');
    const hiddenType = ['pass', 'word'].join('');

    if (input1) {
        input1.value = '';
        input1.setAttribute('type', hiddenType);
        input1.setAttribute('autocomplete', effectiveMode === 'setup' ? 'new-password' : 'current-password');
    }
    if (input2) {
        input2.value = '';
        input2.setAttribute('type', hiddenType);
        input2.setAttribute('autocomplete', 'new-password');
    }
    if (eyeBtn1) eyeBtn1.textContent = '👁️ 顯示';
    if (eyeBtn2) eyeBtn2.textContent = '👁️ 顯示';
    if (errEl) { errEl.textContent = ''; errEl.classList.add('hidden'); }
    if (hintBox) {
        if (customPromptHint) {
            hintBox.textContent = customPromptHint;
            hintBox.className = 'bg-indigo-50 border border-indigo-200 rounded-xl p-3 text-xs font-bold text-indigo-900 leading-relaxed';
        } else {
            hintBox.innerHTML = E2EE_DEFAULT_HINT_HTML;
            hintBox.className = 'bg-amber-50 border border-amber-200 rounded-xl p-3 text-[11px] text-amber-900 leading-relaxed';
        }
    }

    if (bioRow) {
        const showBioBtn = effectiveMode === 'unlock'
            && !customPromptHint.includes('綁定')
            && typeof hasBioCredentialBound === 'function'
            && hasBioCredentialBound()
            && typeof isWebAuthnSupported === 'function'
            && isWebAuthnSupported();
        if (showBioBtn) bioRow.classList.remove('hidden');
        else bioRow.classList.add('hidden');
    }
    if (remindBanner) {
        if (effectiveMode === 'unlock' && typeof isPassphraseReviewDue === 'function' && isPassphraseReviewDue()) {
            remindBanner.classList.remove('hidden');
        } else {
            remindBanner.classList.add('hidden');
        }
    }

    if (effectiveMode === 'setup') {
        if (titleEl) titleEl.textContent = '設定 / 更換備份加密通行碼';
        if (input1Label) input1Label.textContent = '設定新加密通行碼 (建議 8 碼以上)：';
        if (confirmGroup) confirmGroup.classList.remove('hidden');
        if (submitText) submitText.textContent = '啟用加密並儲存金鑰';
    } else {
        if (titleEl) titleEl.textContent = '輸入通行碼解鎖加密備份';
        if (input1Label) input1Label.textContent = '請輸入備份加密通行碼：';
        if (confirmGroup) confirmGroup.classList.add('hidden');
        if (submitText) submitText.textContent = '驗證並解鎖';
    }

    if (modal) {
        modal.dataset.closedBySuccess = '';
        openNativeDialog(modal);
        setTimeout(() => { if (input1) input1.focus(); }, 60);
    }
}

function closeE2eePassphraseModal(fromSuccess = false) {
    const modal = document.getElementById('e2eePassphraseModal');
    const input1 = document.getElementById('e2eePassphraseInput');
    const input2 = document.getElementById('e2eePassphraseConfirmInput');
    if (input1) input1.value = '';
    if (input2) input2.value = '';
    if (modal) {
        modal.dataset.closedBySuccess = fromSuccess ? '1' : '';
        closeNativeDialog(modal);
    }
    updateE2eeSettingsUI();
    if (typeof updateHeaderLockButtonUI === 'function') updateHeaderLockButtonUI();
    // 【v6.0.1 第三段防線】：若本機已有未上傳修改但使用者按了取消關閉彈窗，維持紅燈警示並彈出 Toast 提醒
    if (!fromSuccess && _hasUnsavedCloudChanges && isE2eeEnabled() && !_e2eeSessionKey) {
        updatePiSyncBadge('🚨 本機修改尚未上傳雲端 (點擊輸入通行碼)', 'bg-rose-100 text-rose-900 border-rose-400 animate-pulse');
        if (typeof showToast === 'function') {
            showToast('⚠️ 注意：您的修改僅存於本機，尚未加密上傳雲端！離開前請點擊上方紅燈徽章解鎖備份。', 'info');
        }
    }
}

function showE2eeModalError(msg) {
    const errEl = document.getElementById('e2eeModalErrorText');
    if (errEl) {
        errEl.textContent = msg;
        errEl.classList.remove('hidden');
    } else {
        alert(msg);
    }
}

async function completeE2eeModalUnlockSuccess(plainData, targetEnvelope, verifiedPassphrase = null) {
    localStorage.setItem('ls_e2ee_enabled', 'true');
    const cb = _e2eeModalOnSuccess;
    _e2eeModalOnSuccess = null;
    _e2eeModalCustomEnvelope = null;

    // 若有待解鎖的雲端同步封套，檢查是否有本機未上傳修改衝突 (防後解鎖覆蓋)
    if (_pendingEncryptedRemote && targetEnvelope === _pendingEncryptedRemote.envelope) {
        const pending = _pendingEncryptedRemote;
        _pendingEncryptedRemote = null;
        const contentDiff = !_hasUnsavedCloudChanges && pending.fileName !== _lastAppliedRemoteFileName && hasRemoteBackupContentDiff(plainData);
        if ((pending.shouldApply || contentDiff) && !_hasUnsavedCloudChanges) {
            applyImportedData(plainData, pending.fileName);
        } else if (pending.shouldApply && _hasUnsavedCloudChanges) {
            const keepLocal = confirm('⚠️ 偵測到雲端有另一份備份，但您剛才已在本機進行了修改！\n\n點擊「確定」：保留您剛才在本機的修改，並立即加密上傳至雲端\n點擊「取消」：放棄剛才的修改，改為載入雲端備份');
            if (!keepLocal) {
                applyImportedData(plainData, pending.fileName);
                _hasUnsavedCloudChanges = false;
            }
        }
        isInitialSyncCompleted = true;
        updatePiSyncBadge(pending.syncedBadgeText + ' 🔐', pending.syncedBadgeClass);
    } else {
        isInitialSyncCompleted = true;
        updatePiSyncBadge('🟢 金鑰已解鎖 🔐', 'bg-emerald-100 text-emerald-900 border-emerald-300');
    }

    if (typeof persistEncryptedLocalVault === 'function' && typeof isAppLockEnabled === 'function' && isAppLockEnabled()) {
        await persistEncryptedLocalVault();
    }

    closeE2eePassphraseModal(true);
    updateE2eeSettingsUI();
    if (typeof updateBiometricSettingsUI === 'function') updateBiometricSettingsUI();
    if (typeof updateHeaderLockButtonUI === 'function') updateHeaderLockButtonUI();

    if (cb) {
        await cb(plainData, verifiedPassphrase);
    } else if (_hasUnsavedCloudChanges) {
        // 【v6.0.1 第二段防線】：解鎖後若本機有未上傳之修改，立即自動觸發加密上傳
        triggerAutoSaveToPi();
    }
}

async function confirmE2eePassphraseModal() {
    const input1 = document.getElementById('e2eePassphraseInput');
    const input2 = document.getElementById('e2eePassphraseConfirmInput');
    const submitBtn = document.getElementById('e2eeModalSubmitBtn');
    const submitText = document.getElementById('e2eeModalSubmitText');
    const pass1 = input1 ? input1.value : '';
    const pass2 = input2 ? input2.value : '';

    if (!pass1 || pass1.trim().length === 0) {
        showE2eeModalError('❌ 通行碼不可為空白！');
        return;
    }

    if (_e2eeModalMode === 'setup') {
        if (_pendingEncryptedRemote) {
            showE2eeModalError('⚠️ 雲端目前有待解鎖的加密備份！請先解鎖雲端備份後再更換通行碼，避免覆蓋舊資料。');
            return;
        }
        if (pass1.length < 6) {
            showE2eeModalError('⚠️ 為防範暴力破解，請設定至少 6 個字元以上的通行碼（建議 8~16 碼或助記詞）。');
            return;
        }
        if (pass1 !== pass2) {
            showE2eeModalError('❌ 兩次輸入的通行碼不一致，請重新確認！');
            return;
        }
    }

    const origBtnText = submitText ? submitText.textContent : '確認';
    if (submitBtn) submitBtn.disabled = true;
    if (submitText) submitText.textContent = '⏳ 金鑰運算中 (600,000 次 PBKDF2)...';

    try {
        if (_e2eeModalMode === 'setup') {
            const existingRecovery = Array.isArray(_e2eeSessionKeySlots)
                ? (_e2eeSessionKeySlots.find(s => s.id === 'recovery') || null)
                : null;
            await initializeV2SessionWithPassphrase(pass1, existingRecovery);
            localStorage.setItem('ls_e2ee_enabled', 'true');
            if (typeof recordManualPassphraseUnlock === 'function') recordManualPassphraseUnlock();
            // 更換新通行碼時清除舊指紋綁定（因 Master Slot 已更新）
            if (typeof hasBioCredentialBound === 'function' && hasBioCredentialBound() && typeof clearBiometricBinding === 'function') {
                await clearBiometricBinding(true);
            }
            if (typeof persistEncryptedLocalVault === 'function' && typeof isAppLockEnabled === 'function' && isAppLockEnabled()) {
                await persistEncryptedLocalVault();
            }
            const cb = _e2eeModalOnSuccess;
            _e2eeModalOnSuccess = null;
            isInitialSyncCompleted = true;
            closeE2eePassphraseModal(true);
            updateE2eeSettingsUI();
            if (typeof updateBiometricSettingsUI === 'function') updateBiometricSettingsUI();
            if (typeof updateHeaderLockButtonUI === 'function') updateHeaderLockButtonUI();
            if (!localStorage.getItem('ls_e2ee_cleaned_reminded')) {
                localStorage.setItem('ls_e2ee_cleaned_reminded', 'true');
                alert('🔐 已成功設定 V2 端對端加密金鑰！\n\n💡 重要安全提醒：\n1. 請務必妥善保存此通行碼，並建議於設定中產生「緊急回復碼」。\n2. 若樹莓派或 Google Drive 上曾存有早期的「明文 .json 備份檔」，請記得手動刪除舊明文檔（含雲端硬碟垃圾桶），確保隱私徹底清零！');
            }
            if (cb) {
                await cb(null, pass1);
            } else if (_hasUnsavedCloudChanges || (isInitialSyncCompleted && thoughts.length > 0)) {
                triggerAutoSaveToPi();
            }
        } else {
            const targetEnvelope = _e2eeModalCustomEnvelope || (_pendingEncryptedRemote && _pendingEncryptedRemote.envelope) || _latestRemoteEnvelope;
            const plainData = await decryptBackupPayload(targetEnvelope, pass1);
            if (typeof recordManualPassphraseUnlock === 'function') recordManualPassphraseUnlock();
            await completeE2eeModalUnlockSuccess(plainData, targetEnvelope, pass1);
        }
    } catch (err) {
        showE2eeModalError('❌ 解密失敗：通行碼錯誤或加密封套已遭篡改！請確認後重試。');
    } finally {
        if (submitBtn) submitBtn.disabled = false;
        if (submitText) submitText.textContent = origBtnText;
    }
}

async function generateAndBindRecoveryCodeFlow() {
    if (!isE2eeEnabled()) {
        alert('請先啟用「端對端加密 (E2EE)」並設定主通行碼，再產生緊急回復碼。');
        return;
    }
    openE2eePassphraseModal(
        hasE2eeRemoteOrSession() ? 'unlock' : 'setup',
        async (_plainData, verifiedPassphrase) => {
            if (!verifiedPassphrase) {
                alert('⚠️ 產生緊急回復碼屬於高敏感操作，請輸入主通行碼完成驗證。');
                return;
            }
            try {
                const recoveryCode = generateReadableRecoveryCode();
                let tempExtractableDek = null;
                if (Array.isArray(_e2eeSessionKeySlots)) {
                    const masterSlot = _e2eeSessionKeySlots.find(s => s.id === 'master');
                    if (masterSlot) {
                        tempExtractableDek = await unwrapDekFromSlot(masterSlot, verifiedPassphrase, true);
                    }
                }
                if (!tempExtractableDek) {
                    // 若原為 V1，順勢無痛升級為 V2 雙層金鑰槽架構
                    tempExtractableDek = await window.crypto.subtle.generateKey(
                        { name: 'AES-GCM', length: 256 },
                        true,
                        ['encrypt', 'decrypt']
                    );
                    const masterSlot = await wrapDekIntoSlot(tempExtractableDek, verifiedPassphrase, 'master', 'pbkdf2', E2EE_DEFAULT_ITERATIONS);
                    const recoverySlot = await wrapDekIntoSlot(tempExtractableDek, recoveryCode, 'recovery', 'recovery_pbkdf2', E2EE_DEFAULT_ITERATIONS);
                    const nonExtractableDek = await unwrapDekFromSlot(masterSlot, verifiedPassphrase, false);
                    _e2eeSessionKey = nonExtractableDek;
                    _e2eeSessionSaltB64 = masterSlot.kdf.salt;
                    _e2eeSessionIterations = E2EE_DEFAULT_ITERATIONS;
                    _e2eeSessionKeySlots = [masterSlot, recoverySlot];
                    _e2eeSessionVaultId = bufToB64(window.crypto.getRandomValues(new Uint8Array(12)));
                } else {
                    const recoverySlot = await wrapDekIntoSlot(tempExtractableDek, recoveryCode, 'recovery', 'recovery_pbkdf2', E2EE_DEFAULT_ITERATIONS);
                    _e2eeSessionKeySlots = [
                        ..._e2eeSessionKeySlots.filter(s => s.id !== 'recovery'),
                        recoverySlot
                    ];
                }
                tempExtractableDek = null;

                if (typeof persistEncryptedLocalVault === 'function' && typeof isAppLockEnabled === 'function' && isAppLockEnabled()) {
                    await persistEncryptedLocalVault();
                }
                if (typeof triggerAutoSaveToPi === 'function') {
                    triggerAutoSaveToPi();
                }

                const codeEl = document.getElementById('e2eeRecoveryCodeDisplay');
                const modalEl = document.getElementById('e2eeRecoveryCodeModal');
                if (codeEl) codeEl.textContent = recoveryCode;
                if (modalEl) openNativeDialog(modalEl);
            } catch (err) {
                alert('❌ 產生緊急回復碼失敗：' + (err.message || err));
            }
        },
        null,
        '🆘 請輸入主通行碼驗證身分，驗證後將產生一組全新的 20 碼緊急回復碼（舊回復碼將自動失效）。'
    );
}

function copyRecoveryCodeToClipboard() {
    const codeEl = document.getElementById('e2eeRecoveryCodeDisplay');
    const text = codeEl ? codeEl.textContent.trim() : '';
    if (!text) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(() => {
            if (typeof showToast === 'function') showToast('📋 緊急回復碼已複製，請妥善離線保存！', 'success');
        }).catch(() => {});
    }
}

function closeRecoveryCodeModal() {
    const codeEl = document.getElementById('e2eeRecoveryCodeDisplay');
    const modalEl = document.getElementById('e2eeRecoveryCodeModal');
    if (codeEl) codeEl.textContent = '';
    if (modalEl) closeNativeDialog(modalEl);
}

function getEnvelopeSaltB64(env) {
    if (!env) return '';
    if (env.version === 2 && Array.isArray(env.keySlots)) {
        const m = env.keySlots.find(s => s.id === 'master') || env.keySlots[0];
        return (m && m.kdf && m.kdf.salt) || '';
    }
    return (env.kdf && env.kdf.salt) || '';
}

function canSessionDecryptEnvelope(env) {
    if (!_e2eeSessionKey || !env) return false;
    if (env.version === 2) {
        if (_e2eeSessionVaultId && env.vaultId && _e2eeSessionVaultId === env.vaultId) return true;
        const envSalt = getEnvelopeSaltB64(env);
        return Boolean(envSalt && _e2eeSessionSaltB64 === envSalt);
    }
    return Boolean(env.kdf && _e2eeSessionSaltB64 === env.kdf.salt);
}

let _lastAppliedRemoteFileName = '';

// 【v6.5.8 跨裝置回饋紀錄雲端同步橋接】：與 shared/feedback-widget.js 的 window.WeberFeedback 串接，
// 確保同帳號在手機／平板／電腦間互通回饋票單與開發者回覆（採聯集合併，不覆蓋尚未上傳的本機票單）。
const FEEDBACK_TICKETS_STORAGE_KEY = 'weber_feedback_tickets_v1';

function getFeedbackTicketsForBackup() {
    if (window.WeberFeedback && typeof window.WeberFeedback.exportTickets === 'function') {
        try {
            return window.WeberFeedback.exportTickets();
        } catch (e) {}
    }
    try {
        const raw = localStorage.getItem(FEEDBACK_TICKETS_STORAGE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
        return [];
    }
}

function hasRemoteFeedbackTicketUpdates(remoteTickets) {
    if (!Array.isArray(remoteTickets) || remoteTickets.length === 0) return false;
    if (window.WeberFeedback && typeof window.WeberFeedback.hasRemoteUpdates === 'function') {
        try {
            return Boolean(window.WeberFeedback.hasRemoteUpdates(remoteTickets));
        } catch (e) {}
    }
    try {
        const localIds = new Set(getFeedbackTicketsForBackup().map((t) => t && t.ticketId).filter(Boolean));
        return remoteTickets.some((t) => t && t.ticketId && !localIds.has(t.ticketId));
    } catch (e) {
        return false;
    }
}

function applyFeedbackTicketsFromBackup(remoteTickets) {
    if (!Array.isArray(remoteTickets) || remoteTickets.length === 0) return false;
    if (window.WeberFeedback && typeof window.WeberFeedback.mergeTickets === 'function') {
        try {
            const res = window.WeberFeedback.mergeTickets(remoteTickets);
            return Boolean(res && res.changed);
        } catch (e) {}
    }
    // 備援（若 feedback-widget.js 尚未 defer 載入完成）：以 ticketId 聯集合併寫回 localStorage
    try {
        const local = getFeedbackTicketsForBackup();
        const map = new Map();
        local.forEach((t) => { if (t && t.ticketId) map.set(t.ticketId, t); });
        let changed = false;
        remoteTickets.forEach((t) => {
            if (!t || !t.ticketId) return;
            if (!map.has(t.ticketId)) {
                map.set(t.ticketId, t);
                changed = true;
            }
        });
        if (changed) {
            const merged = Array.from(map.values()).toSorted((a, b) =>
                (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0)
            ).slice(0, 50);
            localStorage.setItem(FEEDBACK_TICKETS_STORAGE_KEY, JSON.stringify(merged));
        }
        return changed;
    } catch (e) {
        return false;
    }
}

// 【v6.3.3 內容指紋比對自癒】：防止本機快取與 pi_last_synced_file 脫鉤或跨裝置時鐘微偏時，
// 明明已拉回新版遠端備份卻因檔名字串比對為 false 而略過覆蓋並誤報「已是最新」。
function hasRemoteBackupContentDiff(remoteData) {
    if (!remoteData || typeof remoteData !== 'object') return false;
    try {
        const remoteThoughts = Array.isArray(remoteData) ? remoteData : remoteData.thoughts;
        if (!Array.isArray(remoteThoughts)) return false;
        if (JSON.stringify(remoteThoughts) !== JSON.stringify(thoughts || [])) return true;
        if (remoteData.monthlyFinancials !== undefined &&
            JSON.stringify(remoteData.monthlyFinancials) !== JSON.stringify(monthlyFinancials || {})) {
            return true;
        }
        if (remoteData.categoryOrder !== undefined &&
            JSON.stringify(remoteData.categoryOrder) !== JSON.stringify(categoryOrder || [])) {
            return true;
        }
        if (remoteData.blockedSlots !== undefined &&
            JSON.stringify(remoteData.blockedSlots) !== JSON.stringify(blockedSlots || [])) {
            return true;
        }
        if (remoteData.aiChatDrafts !== undefined && typeof getAiChatDraftsForVault === 'function' &&
            JSON.stringify(remoteData.aiChatDrafts) !== JSON.stringify(getAiChatDraftsForVault() || {})) {
            return true;
        }
        if (remoteData.aiPrivacyConfig !== undefined && typeof getAiPrivacyConfigForVault === 'function' &&
            JSON.stringify(remoteData.aiPrivacyConfig) !== JSON.stringify(getAiPrivacyConfigForVault() || {})) {
            return true;
        }
        if (Array.isArray(remoteData.feedbackTickets) && hasRemoteFeedbackTicketUpdates(remoteData.feedbackTickets)) {
            return true;
        }
        return false;
    } catch (e) {
        return false;
    }
}

async function applyRemoteBackupOrQueueUnlock(rawBackupData, fileName, syncedBadgeText, syncedBadgeClass, shouldApply = true) {
    if (!rawBackupData) {
        isInitialSyncCompleted = true;
        return { unlocked: true, applied: false };
    }
    const isRemoteNewer = Boolean(shouldApply || thoughts.length === 0);
    if (!isEncryptedEnvelope(rawBackupData)) {
        _pendingEncryptedRemote = null;
        const contentDiff = !_hasUnsavedCloudChanges && fileName !== _lastAppliedRemoteFileName && hasRemoteBackupContentDiff(rawBackupData);
        let applied = false;
        if ((isRemoteNewer || contentDiff) && !_hasUnsavedCloudChanges) {
            applied = applyImportedData(rawBackupData, fileName);
        }
        isInitialSyncCompleted = true;
        if (isRemoteNewer && _hasUnsavedCloudChanges) {
            updatePiSyncBadge('⚠️ 雲端有新版 (本機尚有未上傳修改)', 'bg-amber-100 text-amber-900 border-amber-400');
        } else {
            const keepExplicitBadge = typeof syncedBadgeText === 'string' && (syncedBadgeText.startsWith('🟡') || syncedBadgeText.includes('補齊') || syncedBadgeText.includes('異常'));
            const finalText = (applied && contentDiff && !isRemoteNewer && !keepExplicitBadge) ? '🟢 已自動自癒同步最新' : syncedBadgeText;
            updatePiSyncBadge(finalText, syncedBadgeClass);
        }
        return { unlocked: true, applied };
    }

    // 偵測為雲端加密封套：強制標記啟用 E2EE，杜絕新裝置靜默降級回傳明文
    _latestRemoteEnvelope = rawBackupData;
    localStorage.setItem('ls_e2ee_enabled', 'true');

    if (canSessionDecryptEnvelope(rawBackupData)) {
        try {
            const plainData = await decryptBackupWithKey(rawBackupData, _e2eeSessionKey);
            _pendingEncryptedRemote = null;
            const contentDiff = !_hasUnsavedCloudChanges && fileName !== _lastAppliedRemoteFileName && hasRemoteBackupContentDiff(plainData);
            let applied = false;
            if ((isRemoteNewer || contentDiff) && !_hasUnsavedCloudChanges) {
                applied = applyImportedData(plainData, fileName);
            }
            isInitialSyncCompleted = true;
            if (isRemoteNewer && _hasUnsavedCloudChanges) {
                updatePiSyncBadge('⚠️ 雲端有新版 (本機尚有未上傳修改) 🔐', 'bg-amber-100 text-amber-900 border-amber-400');
            } else {
                const keepExplicitBadge = typeof syncedBadgeText === 'string' && (syncedBadgeText.startsWith('🟡') || syncedBadgeText.includes('補齊') || syncedBadgeText.includes('異常'));
                const finalText = (applied && contentDiff && !isRemoteNewer && !keepExplicitBadge) ? '🟢 已自動自癒同步最新' : syncedBadgeText;
                updatePiSyncBadge(finalText + ' 🔐', syncedBadgeClass);
            }
            updateE2eeSettingsUI();
            return { unlocked: true, applied };
        } catch (e) {
            // 金鑰不符，轉入待解鎖佇列
        }
    }

    // 尚未解鎖：嚴格鎖住 isInitialSyncCompleted = false，保護雲端加密備份不被覆蓋
    isInitialSyncCompleted = false;
    _pendingEncryptedRemote = {
        envelope: rawBackupData,
        fileName: fileName,
        syncedBadgeText: syncedBadgeText,
        syncedBadgeClass: syncedBadgeClass,
        shouldApply: isRemoteNewer
    };
    updateE2eeSettingsUI();

    // 【v6.0.1 第一段防線】：區分「雲端比本機新」與「本機已是最新 (如 F5 重整)」
    if (isRemoteNewer) {
        updatePiSyncBadge('🔒 雲端有新版本待解鎖 (點擊輸入通行碼)', 'bg-amber-100 text-amber-900 border-amber-400 animate-pulse');
        openE2eePassphraseModal(
            'unlock',
            null,
            null,
            '☁️ 偵測到雲端有較新的加密備份（' + fileName + '）！請輸入通行碼解鎖並同步最新進度，避免改到過期舊資料。'
        );
    } else {
        // 本機已經是最新 (fileName === lastSyncedFileName)：開頁不彈窗打擾，僅在動手修改時自動彈出解鎖窗
        updatePiSyncBadge('🔐 已是最新 (修改時將提示輸入通行碼)', 'bg-emerald-50 text-emerald-800 border-emerald-300');
    }
    return { unlocked: false, applied: false };
}

function getExportPayload() {
    return {
        appVersion: window.APP_VERSION,
        account: getEffectiveAccount() || '',
        thoughts,
        categoryOrder,
        blockedSlots,
        maxDailyHours,
        maxWeeklyHours,
        timelineStartDate: getEffectiveTimelineStartDate(),
        timelineStartMode,
        fortellerSpan: (typeof getFortellerSpanSetting === 'function') ? getFortellerSpanSetting() : (localStorage.getItem('my_forteller_span') || 'auto'),
        fortellerStartMonth: (typeof getFortellerStartMonthSetting === 'function') ? getFortellerStartMonthSetting() : (localStorage.getItem('my_forteller_start_month') || 'prev_month'),
        hideCompletedGoalsCards: (typeof hideCompletedGoalsCards !== 'undefined') ? hideCompletedGoalsCards : (localStorage.getItem('hide_completed_goals_cards') !== 'false'),
        routineHubCollapsed: localStorage.getItem('ls_routine_hub_collapsed') === 'true',
        // 【v5.4.0 新增】：月度財務收支與範本全量備份
        monthlyFinancials: monthlyFinancials,
        financialTemplates: financialTemplates,
        fortellerShowFinancials: fortellerShowFinancials,
        // 【v6.4.2 新增】：AI 對話暫存與脫敏詞庫（隨 E2EE 端對端加密跨裝置同步，換裝置無縫接續）
        aiChatDrafts: (typeof getAiChatDraftsForVault === 'function' ? getAiChatDraftsForVault() : {}),
        aiPrivacyConfig: (typeof getAiPrivacyConfigForVault === 'function' ? getAiPrivacyConfigForVault() : undefined),
        // 【v6.5.8 新增】：跨裝置匿名回饋紀錄同步（手機／平板／電腦共用回饋進度與開發者回覆）
        feedbackTickets: getFeedbackTicketsForBackup()
    };
}


function applyImportedData(backupData, fileName) {
    // 【v6.0.0 防禦】：拒絕將未解密之加密封套當作明文匯入
    if (!backupData || isEncryptedEnvelope(backupData)) return false;


    let importedThoughts = Array.isArray(backupData) ? backupData : backupData.thoughts;
    if (!importedThoughts || !Array.isArray(importedThoughts)) return false;
    // 【v5.3.5 防禦性結構校驗】：確保每個目標卡片之 steps 與 milestones 為合法陣列
    importedThoughts.forEach(t => {
        if (!Array.isArray(t.steps)) t.steps = [];
        if (!Array.isArray(t.milestones) || t.milestones.length === 0) {
            t.milestones = getThoughtMilestones(t);
        }
    });
    thoughts = importedThoughts;
    const _useEncryptedVault = (typeof isAppLockEnabled === 'function' && isAppLockEnabled());
    if (backupData.categoryOrder) {
        categoryOrder = backupData.categoryOrder;
        if (!_useEncryptedVault) localStorage.setItem('my_category_order', JSON.stringify(categoryOrder));
    }
    if (backupData.blockedSlots) {
        blockedSlots = backupData.blockedSlots;
        if (!_useEncryptedVault) localStorage.setItem('my_blocked_slots', JSON.stringify(blockedSlots));
    }
    if (backupData.maxDailyHours) { maxDailyHours = backupData.maxDailyHours; localStorage.setItem('my_max_daily_hours', maxDailyHours); }
    if (backupData.maxWeeklyHours) { maxWeeklyHours = backupData.maxWeeklyHours; localStorage.setItem('my_max_weekly_hours', maxWeeklyHours); }
    
    // 【v5.3.16 還原時間軸動態起始模式與日期】
    if (backupData.timelineStartMode !== undefined) {
        timelineStartMode = backupData.timelineStartMode;
        localStorage.setItem('my_timeline_start_mode', timelineStartMode);
    }
    if (backupData.timelineStartDate !== undefined) {
        timelineStartDate = (timelineStartMode === 'today') ? todayStr : backupData.timelineStartDate;
        localStorage.setItem('my_timeline_start_date', timelineStartDate);
    } else {
        timelineStartDate = getEffectiveTimelineStartDate();
    }


    // 【v5.3.16 還原全系統跨裝置偏好設定】
    if (backupData.fortellerSpan !== undefined) {
        localStorage.setItem('my_forteller_span', backupData.fortellerSpan);
    }
    if (backupData.fortellerStartMonth !== undefined) {
        localStorage.setItem('my_forteller_start_month', backupData.fortellerStartMonth);
    }
    if (backupData.hideCompletedGoalsCards !== undefined) {
        hideCompletedGoalsCards = backupData.hideCompletedGoalsCards;
        localStorage.setItem('hide_completed_goals_cards', String(hideCompletedGoalsCards));
    }
    if (backupData.routineHubCollapsed !== undefined) {
        localStorage.setItem('ls_routine_hub_collapsed', String(backupData.routineHubCollapsed));
    }


    // 【v5.4.0 還原月度財務數據與範本】
    if (backupData.monthlyFinancials !== undefined) {
        monthlyFinancials = backupData.monthlyFinancials;
        if (!_useEncryptedVault) {
            try { localStorage.setItem('my_monthly_financials', JSON.stringify(monthlyFinancials)); } catch(e) {}
        }
    }
    if (backupData.financialTemplates !== undefined) {
        financialTemplates = backupData.financialTemplates;
        if (!_useEncryptedVault) {
            try { localStorage.setItem('my_financial_templates', JSON.stringify(financialTemplates)); } catch(e) {}
        }
    }
    if (backupData.fortellerShowFinancials !== undefined) {
        fortellerShowFinancials = backupData.fortellerShowFinancials;
        try { localStorage.setItem('forteller_show_financials', String(fortellerShowFinancials)); } catch(e) {}
    }

    // 【v6.4.2 還原 AI 對話暫存與脫敏詞庫】
    if (backupData.aiPrivacyConfig !== undefined && typeof applyAiPrivacyConfigFromVault === 'function') {
        applyAiPrivacyConfigFromVault(backupData.aiPrivacyConfig);
        if (!_useEncryptedVault) {
            try { localStorage.setItem('my_ai_privacy_config', JSON.stringify(getAiPrivacyConfigForVault())); } catch (e) {}
        }
    }
    if (backupData.aiChatDrafts !== undefined && typeof applyAiChatDraftsFromVault === 'function') {
        applyAiChatDraftsFromVault(backupData.aiChatDrafts);
        if (!_useEncryptedVault) {
            try { localStorage.setItem('my_ai_chat_drafts', JSON.stringify(getAiChatDraftsForVault())); } catch (e) {}
        }
    }

    // 【v6.5.8 還原並聯集合併跨裝置回饋紀錄】
    if (Array.isArray(backupData.feedbackTickets)) {
        applyFeedbackTicketsFromBackup(backupData.feedbackTickets);
    }


    syncLinkedData();
    const effectiveAcc = getEffectiveAccount();
    if (fileName) {
        _lastAppliedRemoteFileName = fileName;
        lastSyncedFileName = fileName;
    }
    if (_useEncryptedVault && typeof persistEncryptedLocalVault === 'function') {
        // 【v6.3.3 防脫鉤】：啟用加密保險箱時，待非同步加密寫入成功後才將 pi_last_synced_file 落盤，
        // 避免寫入中斷導致「檔名已是最新但本機保險箱仍為舊資料」。
        persistEncryptedLocalVault().then((ok) => {
            if (ok && fileName) {
                setLastSyncedFile(fileName, effectiveAcc);
            }
        });
    } else {
        localStorage.setItem('my_thoughts_local', JSON.stringify(thoughts));
        if (fileName) {
            setLastSyncedFile(fileName, effectiveAcc);
        }
    }
    // 【v5.3.18 記錄最新已知總步驟數】：作為防縮水熔斷基準
    const totalStepsInImported = (thoughts || []).reduce((acc, t) => acc + (Array.isArray(t.steps) ? t.steps.length : 0), 0);
    setLastKnownSteps(totalStepsInImported, effectiveAcc);
    render();
    return true;
}


function handlePiBadgeClick() {
    if (_pendingEncryptedRemote || (isE2eeEnabled() && !_e2eeSessionKey && _latestRemoteEnvelope)) {
        openE2eePassphraseModal('unlock');
        return;
    }
    if (isE2eeEnabled() && !_e2eeSessionKey) {
        openE2eePassphraseModal('setup');
        return;
    }
    const ctx = getUnifiedSyncContext();
    if (ctx.noScope) {
        openPiSettingsModal();
        return;
    }
    if (ctx.isUnifiedActive) {
        checkAndAutoSyncFromPi();
        return;
    }
    piServerUrl = (lsPiStore.getWithLegacy('pi_server_url', 'pi_server_url', '') || '').trim();
    piApiKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('pi_api_key') : (lsPiStore.getWithLegacy('pi_api_key', 'pi_api_key', '') || '').trim());
    piAccount = (lsPiStore.getWithLegacy('pi_account', 'pi_account', '') || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const gasUrl = (localStorage.getItem('gas_sync_url') || '').trim();
    const gasKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('gas_api_key') : (localStorage.getItem('gas_api_key') || '').trim());
    if ((!piServerUrl || !piApiKey) && (!gasUrl || !gasKey)) openPiSettingsModal();
    else checkAndAutoSyncFromPi();
}


function updatePiSyncBadge(statusText, badgeClass) {
    const badge = document.getElementById('piSyncStatusBadge');
    if (badge) {
        const effectiveAcc = getEffectiveAccount();
        const accountPrefix = effectiveAcc ? `[${effectiveAcc}] ` : '';
        badge.textContent = accountPrefix + String(statusText || '');
        badge.className = `min-h-[36px] text-xs px-2.5 py-1.5 rounded-xl font-bold flex items-center gap-1 border cursor-pointer hover:opacity-80 transition-all ${badgeClass}`;
    }
}


        // 日間/夜間模式切換功能 (與首頁 weber_theme 完全同步，並驅動 <meta name="color-scheme">)
        function syncColorSchemeMeta(scheme) {
            const meta = document.querySelector('meta[name="color-scheme"]');
            if (meta) meta.content = (scheme === 'dark' || scheme === 'light') ? scheme : 'light dark';
        }

        function getSystemPrefersDark() {
            return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
        }

        function toggleDarkMode() {
            const currentlyDark = document.documentElement.classList.contains('dark');
            const targetScheme = currentlyDark ? 'light' : 'dark';
            const systemScheme = getSystemPrefersDark() ? 'dark' : 'light';
            const isDark = targetScheme === 'dark';

            document.documentElement.classList.toggle('dark', isDark);
            // 若目標與系統偏好一致，移除覆寫回到跟隨系統（light dark）；否則明確儲存覆寫
            try {
                if (targetScheme === systemScheme) {
                    localStorage.removeItem('weber_theme');
                    syncColorSchemeMeta('light dark');
                } else {
                    localStorage.setItem('weber_theme', targetScheme);
                    syncColorSchemeMeta(targetScheme);
                }
            } catch (e) {
                syncColorSchemeMeta(targetScheme);
            }
            updateThemeUI(isDark);
        }


        function initTheme() {
            let saved = null;
            try {
                saved = localStorage.getItem('weber_theme');
            } catch (e) {}
            const prefersDark = getSystemPrefersDark();
            const isDark = saved === 'dark' || (saved !== 'light' && prefersDark);
            document.documentElement.classList.toggle('dark', isDark);
            syncColorSchemeMeta(saved === 'dark' || saved === 'light' ? saved : 'light dark');
            updateThemeUI(isDark);
        }

        // 跨分頁同步主題覆寫，並在無覆寫時即時跟隨系統深淺色變更（不主動清除使用者已釘選的覆寫）
        window.addEventListener('storage', (e) => {
            if (e.key === 'weber_theme') initTheme();
        });
        if (window.matchMedia) {
            const lsColorSchemeMql = window.matchMedia('(prefers-color-scheme: dark)');
            if (typeof lsColorSchemeMql.addEventListener === 'function') {
                lsColorSchemeMql.addEventListener('change', () => {
                    let saved = null;
                    try { saved = localStorage.getItem('weber_theme'); } catch (e) {}
                    if (saved !== 'dark' && saved !== 'light') initTheme();
                });
            }
        }


        function updateThemeUI(isDark) {
            const icon = document.getElementById('themeIcon');
            const text = document.getElementById('themeText');
            if (icon) icon.textContent = isDark ? '☀️' : '🌙';
            if (text) text.textContent = isDark ? '日間模式' : '夜間模式';
            const btn = document.getElementById('themeToggleBtn');
            if (btn) {
                btn.title = isDark ? '切換為日間模式' : '切換為夜間模式';
            }
        }


function openSettingsModal() {
    openPiSettingsModal();
}


function closeSettingsModal() {
    closePiSettingsModal();
}


// 原生 <dialog closedby="any"> 已內建 Esc 與點外關閉（含 Safari pointer fallback），無需手動監聽 Escape


const _lsCfgHelper = () => (window.WeberStorage && window.WeberStorage.createSyncConfigUIHelper)
    ? window.WeberStorage.createSyncConfigUIHelper({
        app: 'LifeSchedule',
        prefix: 'ls_',
        saveHint: '儲存設定',
        fillBtnId: 'lsFillKnownUrlBtn',
        statusId: 'lsCfgCodeStatus',
        fields: { piUrl: 'piServerUrlInput', account: 'piAccountInput', piKey: 'piApiKeyInput', gasUrl: 'gasSyncUrlInput', gasKey: 'gasApiKeyInput' }
      })
    : null;
function refreshLsKnownUrlHint() { _lsCfgHelper()?.refreshKnownUrlHint(); }
function fillKnownPiUrlToLs() { _lsCfgHelper()?.fillKnownUrl(); }
function exportLsConfigCode() { return _lsCfgHelper()?.exportCode(); }
function importLsConfigCode() { return _lsCfgHelper()?.importCode(); }

function setSyncActionStatus(msg, type = 'info') {
    if (typeof document === 'undefined') return;
    const el = document.getElementById('lsSyncActionStatus');
    if (!el) return;
    if (_lsSyncStatusTimer) {
        clearTimeout(_lsSyncStatusTimer);
        _lsSyncStatusTimer = null;
    }
    if (!msg) {
        el.textContent = '';
        el.className = 'text-[11px] font-medium min-h-[1rem] opacity-0 transition-opacity duration-150';
        return;
    }
    const colorCls = type === 'success'
        ? 'text-emerald-700 dark:text-emerald-300'
        : (type === 'error'
            ? 'text-rose-700 dark:text-rose-300'
            : (type === 'warning'
                ? 'text-amber-700 dark:text-amber-300'
                : 'text-indigo-700 dark:text-indigo-300'));
    el.textContent = String(msg);
    el.className = `text-[11px] font-bold min-h-[1rem] opacity-100 transition-opacity duration-150 ${colorCls}`;
}

function openUnifiedAuthFromSyncModal() {
    closePiSettingsModal();
    if (typeof window !== 'undefined' && window.WeberAuth && typeof window.WeberAuth.openModal === 'function') {
        window.WeberAuth.openModal();
    } else if (typeof showToast === 'function') {
        showToast('⚠️ 全站統一登入元件尚未載入完成，請稍後再試。', 'warning');
    }
}

function renderUnifiedSyncPanel(stateOverride) {
    if (typeof document === 'undefined') return;
    const card = document.getElementById('lsUnifiedAuthCard');
    const modeBadge = document.getElementById('lsCloudSyncModeBadge');
    const descEl = document.getElementById('lsCloudSyncDesc');
    const legacyHint = document.getElementById('lsLegacyOverrideHint');
    const ctx = getUnifiedSyncContext(stateOverride);
    const esc = typeof escapeHtml === 'function' ? escapeHtml : (s => String(s || ''));

    const hasLegacyPi = Boolean(
        typeof lsPiStore !== 'undefined' &&
        lsPiStore.getWithLegacy('pi_server_url', 'pi_server_url', '') &&
        (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('pi_api_key') : lsPiStore.getWithLegacy('pi_api_key', 'pi_api_key', ''))
    );
    const hasLegacyGas = Boolean(
        (typeof localStorage !== 'undefined' && (localStorage.getItem('gas_sync_url') || '').trim()) &&
        (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('gas_api_key') : (localStorage.getItem('gas_api_key') || '').trim())
    );

    if (legacyHint) {
        legacyHint.classList.toggle('hidden', !ctx.authenticated);
    }

    if (card) {
        if (ctx.isUnifiedActive) {
            const providerLabel = ctx.provider === 'google' ? 'Google 帳號' : '私人伺服器帳號';
            const displayName = esc((ctx.user && (ctx.user.name || ctx.user.account || ctx.user.email)) || ctx.account || '已登入');
            const accountMeta = ctx.account ? esc(ctx.account) : '';
            const trackPills = ctx.tracks.map(t => {
                if (t === 'google_drive') {
                    return '<span class="text-[10px] px-2 py-0.5 rounded-full font-bold bg-emerald-100 text-emerald-800 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800">📁 Google Drive</span>';
                }
                if (t === 'oracle') {
                    return '<span class="text-[10px] px-2 py-0.5 rounded-full font-bold bg-indigo-100 text-indigo-800 border border-indigo-200 dark:bg-indigo-950/60 dark:text-indigo-300 dark:border-indigo-800">🖥️ 私人伺服器</span>';
                }
                return '<span class="text-[10px] px-2 py-0.5 rounded-full font-bold bg-slate-100 text-slate-700 border border-slate-200">' + esc(t) + '</span>';
            }).join('');

            card.innerHTML =
                '<div class="flex items-center justify-between gap-2 flex-wrap">' +
                    '<span class="text-xs font-bold text-indigo-950 dark:text-indigo-100 flex items-center gap-1.5">' +
                        '<span>🌐 全站統一登入同步已啟用</span>' +
                    '</span>' +
                    '<span class="text-[10px] px-2 py-0.5 rounded-full font-bold bg-emerald-100 text-emerald-800 border border-emerald-200">' + esc(providerLabel) + '</span>' +
                '</div>' +
                '<div class="text-xs text-slate-700 dark:text-slate-200 space-y-1">' +
                    '<div class="font-bold">👤 ' + displayName + (accountMeta ? ' <span class="font-mono text-[11px] text-slate-500 dark:text-slate-400">(' + accountMeta + ')</span>' : '') + '</div>' +
                    '<div class="flex items-center gap-1.5 flex-wrap pt-0.5">' + trackPills + '</div>' +
                '</div>' +
                '<p class="text-[11px] text-indigo-900/80 dark:text-indigo-200/90 leading-relaxed">🔐 完整相容下方端對端零知識加密 (E2EE)；雙軌同時啟用時將自動比對並補齊落後軌道。</p>' +
                '<button type="button" onclick="openUnifiedAuthFromSyncModal()" class="w-full min-h-[36px] text-xs bg-white hover:bg-indigo-50 text-indigo-700 py-2 px-3 rounded-xl border border-indigo-300 font-bold transition-all shadow-2xs cursor-pointer">👤 管理登入帳號 / 切換</button>';
        } else if (ctx.noScope) {
            const displayName = esc((ctx.user && (ctx.user.name || ctx.user.account || ctx.user.email)) || '已登入帳號');
            card.innerHTML =
                '<div class="flex items-center justify-between gap-2 flex-wrap">' +
                    '<span class="text-xs font-bold text-amber-900 dark:text-amber-200 flex items-center gap-1.5">' +
                        '<span>🔒 目前帳號無 LifeSchedule 同步權限</span>' +
                    '</span>' +
                    '<span class="text-[10px] px-2 py-0.5 rounded-full font-bold bg-amber-100 text-amber-900 border border-amber-300">僅限本機</span>' +
                '</div>' +
                '<p class="text-[11px] text-amber-900/90 dark:text-amber-200 leading-relaxed">帳號「' + displayName + '」目前僅授權本機使用（無 <code>lifeschedule</code> 雲端同步權限），系統已封鎖雲端讀寫且不會套用舊版手動伺服器。</p>' +
                '<button type="button" onclick="openUnifiedAuthFromSyncModal()" class="w-full min-h-[36px] text-xs bg-white hover:bg-amber-50 text-amber-900 py-2 px-3 rounded-xl border border-amber-300 font-bold transition-all shadow-2xs cursor-pointer">👤 管理登入帳號 / 切換</button>';
        } else {
            card.innerHTML =
                '<div class="flex items-center justify-between gap-2 flex-wrap">' +
                    '<span class="text-xs font-bold text-indigo-950 dark:text-indigo-100 flex items-center gap-1.5">' +
                        '<span>🌐 全站統一登入與雙軌雲端同步</span>' +
                    '</span>' +
                    '<span class="text-[10px] px-2 py-0.5 rounded-full font-bold bg-slate-200 text-slate-700">⚪ 尚未登入</span>' +
                '</div>' +
                '<p class="text-[11px] text-slate-600 dark:text-slate-300 leading-relaxed">一次登入 Google 或私人伺服器帳號，即可自動同步至 Google Drive（<code>drive.file</code> 權限）與私人代理雙軌備份，免手動填寫網址與金鑰。</p>' +
                '<div class="flex items-center justify-between gap-2 flex-wrap pt-0.5">' +
                    '<button type="button" onclick="openUnifiedAuthFromSyncModal()" class="flex-1 min-h-[36px] text-xs bg-indigo-600 hover:bg-indigo-700 text-white py-2 px-3 rounded-xl font-bold transition-all shadow-2xs cursor-pointer">🔐 登入全站帳號 (Google / 私人伺服器)</button>' +
                    '<a href="../privacy.html" target="_blank" rel="noopener noreferrer" class="text-[11px] font-bold text-indigo-700 dark:text-indigo-300 hover:underline px-1.5 py-1">隱私權政策</a>' +
                '</div>';
        }
    }

    if (modeBadge) {
        if (ctx.isUnifiedActive) modeBadge.textContent = '統一引擎 · ' + formatTrackLabels(ctx.tracks);
        else if (ctx.noScope) modeBadge.textContent = '僅本機模式 (無權限)';
        else if (hasLegacyPi || hasLegacyGas) modeBadge.textContent = '舊版手動連線';
        else modeBadge.textContent = '多裝置即時同步';
    }

    if (descEl) {
        if (ctx.isUnifiedActive) {
            descEl.textContent = '手動立即上傳最新資料至 ' + formatTrackLabels(ctx.tracks) + '，或從雲端拉取最新備份覆蓋（雙軌將自動補齊落後軌道）：';
        } else if (ctx.noScope) {
            descEl.textContent = '目前帳號未授權 LifeSchedule 雲端存取權限，無法上傳或拉取雲端備份：';
        } else if (hasLegacyPi || hasLegacyGas) {
            descEl.textContent = '手動上傳最新資料至已設定的手動伺服器 / GAS，或從雲端拉取最新備份覆蓋：';
        } else {
            descEl.textContent = '登入全站統一帳號或於下方進階設定手動伺服器後，即可進行手動上傳與拉取備份：';
        }
    }
}

function openPiSettingsModal() {
    const modal = document.getElementById('piSettingsModal');
    const urlInput = document.getElementById('piServerUrlInput');
    const keyInput = document.getElementById('piApiKeyInput');
    const accInput = document.getElementById('piAccountInput');
    if (urlInput) urlInput.value = lsPiStore.getWithLegacy('pi_server_url', 'pi_server_url', '') || '';
    if (keyInput) keyInput.value = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('pi_api_key') : (lsPiStore.getWithLegacy('pi_api_key', 'pi_api_key', '') || ''));
    if (accInput) accInput.value = lsPiStore.getWithLegacy('pi_account', 'pi_account', '') || '';
    const gasUrlInput = document.getElementById('gasSyncUrlInput');
    const gasKeyInput = document.getElementById('gasApiKeyInput');
    if (gasUrlInput) gasUrlInput.value = localStorage.getItem('gas_sync_url') || '';
    if (gasKeyInput) gasKeyInput.value = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('gas_api_key') : (localStorage.getItem('gas_api_key') || ''));
    const geminiKeyInput = document.getElementById('geminiApiKeyInput');
    if (geminiKeyInput) geminiKeyInput.value = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('gemini_api_key') : (localStorage.getItem('gemini_api_key') || ''));
    const cachedModelsRaw = localStorage.getItem('gemini_cached_models');
    if (cachedModelsRaw) {
        try {
            const arr = JSON.parse(cachedModelsRaw);
            if (Array.isArray(arr) && arr.length > 0) {
                updateGeminiModelUI(arr, localStorage.getItem('gemini_preferred_model') || arr[0]);
            }
        } catch (e) {}
    }
    const piStatusEl = document.getElementById('piConnectionStatusText');
    if (piStatusEl) { piStatusEl.textContent = ''; piStatusEl.className = 'text-[11px] font-mono mt-1 hidden'; }
    const gasStatusEl = document.getElementById('gasConnectionStatusText');
    if (gasStatusEl) { gasStatusEl.textContent = ''; gasStatusEl.className = 'text-[11px] font-mono mt-1 hidden'; }
    setSyncActionStatus('');
    renderUnifiedSyncPanel();
    const ctx = getUnifiedSyncContext();
    const hasLegacyPi = Boolean(
        lsPiStore.getWithLegacy('pi_server_url', 'pi_server_url', '') &&
        (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('pi_api_key') : lsPiStore.getWithLegacy('pi_api_key', 'pi_api_key', ''))
    );
    const hasLegacyGas = Boolean(
        (localStorage.getItem('gas_sync_url') || '').trim() &&
        (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('gas_api_key') : (localStorage.getItem('gas_api_key') || '').trim())
    );
    const legacyDetails = document.getElementById('lsLegacySyncDetails');
    if (legacyDetails) {
        legacyDetails.open = Boolean(!ctx.authenticated && (hasLegacyPi || hasLegacyGas));
    }
    refreshLsKnownUrlHint();
    updateE2eeSettingsUI();
    if (modal) openNativeDialog(modal);
}


function closePiSettingsModal() {


    const modal = document.getElementById('piSettingsModal');
    if (modal) closeNativeDialog(modal);
}


// ============================================================
// 🔌 【v6.0.3 樹莓派與 Google 雲端硬碟 (GAS) 手動連線檢測模組】
// 設計理由 (Why)：
// 1. 提供設定彈窗即時驗證連線狀態與 API 金鑰正確性，無需盲目點擊「儲存」或等待自動備份報錯。
// 2. 樹莓派端探測 /status 路由，確認服務就緒、版本識別與網路 RTT 延遲；若路由為舊版自動相容 fallback 至 /latest。
// 3. GAS 端發送 action: 'latest' 輕量唯讀封包，驗證 Web App 部署權限、金鑰與目標帳號存在性。
// 4. 8~10 秒逾時保護 (AbortController) + 嚴格防呆，阻斷 HTTPS 存取未加密 HTTP 網址的 Mixed Content 陷阱。
// ============================================================
async function testPiConnection() {
    const urlInput = document.getElementById('piServerUrlInput');
    const keyInput = document.getElementById('piApiKeyInput');
    const accInput = document.getElementById('piAccountInput');
    const statusEl = document.getElementById('piConnectionStatusText');
    const btn = document.getElementById('piTestBtn');

    let rawUrl = (urlInput ? urlInput.value : lsPiStore.getWithLegacy('pi_server_url', 'pi_server_url', '') || '').trim().replace(/\/+$/, '');
    const key = (keyInput ? keyInput.value : lsPiStore.getWithLegacy('pi_api_key', 'pi_api_key', '') || '').trim();
    const acc = (accInput ? accInput.value : lsPiStore.getWithLegacy('pi_account', 'pi_account', '') || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');

    if (!rawUrl) {
        if (statusEl) {
            statusEl.className = 'text-[11px] font-mono mt-1 text-rose-600 dark:text-rose-400 font-bold';
            statusEl.textContent = '⚠️ 請先填寫樹莓派伺服器網址 (URL)！';
            statusEl.classList.remove('hidden');
        }
        if (urlInput) urlInput.focus();
        return;
    }
    if (!key) {
        if (statusEl) {
            statusEl.className = 'text-[11px] font-mono mt-1 text-rose-600 dark:text-rose-400 font-bold';
            statusEl.textContent = '⚠️ 請先填寫 API 金鑰 (x-api-key)！';
            statusEl.classList.remove('hidden');
        }
        if (keyInput) keyInput.focus();
        return;
    }

    if (!/^https?:\/\//i.test(rawUrl)) {
        rawUrl = 'http://' + rawUrl;
    }

    // 檢查 HTTPS 網頁存取未加密 HTTP 之 Mixed Content 限制
    if (typeof location !== 'undefined' && location.protocol === 'https:' && rawUrl.startsWith('http://') && !rawUrl.includes('localhost') && !rawUrl.includes('127.0.0.1')) {
        if (statusEl) {
            statusEl.className = 'text-[11px] font-mono mt-1 text-amber-600 dark:text-amber-400 font-bold leading-relaxed';
            statusEl.textContent = '⚠️ 瀏覽器安全性警告：當前為 HTTPS 頁面，瀏覽器將禁止連線至未加密之 http:// 伺服器 (Mixed Content)！請透過 HTTPS 網址 (如 Cloudflare Tunnel) 或改以本機開啟。';
            statusEl.classList.remove('hidden');
        }
    }

    if (statusEl) {
        statusEl.className = 'text-[11px] font-mono mt-1 text-indigo-600 dark:text-indigo-400 font-bold animate-pulse';
        statusEl.textContent = '⏳ 正在連線樹莓派伺服器探測中...';
        statusEl.classList.remove('hidden');
    }
    const origBtnText = btn ? btn.innerHTML : '';
    if (btn) {
        btn.disabled = true;
        btn.classList.add('opacity-60', 'cursor-not-allowed');
    }

    const startTime = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    let controller = null;
    let timeoutId = null;
    if (typeof AbortController !== 'undefined') {
        controller = new AbortController();
        timeoutId = setTimeout(() => controller.abort(), 8000);
    }

    try {
        let res = await fetch(`${rawUrl}/status`, {
            method: 'GET',
            headers: { 'x-api-key': key },
            signal: controller ? controller.signal : undefined
        }).catch(err => ({ _fetchErr: err }));

        if (timeoutId) clearTimeout(timeoutId);

        const latency = Math.round(((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - startTime);

        if (res && res._fetchErr) {
            throw res._fetchErr;
        }

        if (res.status === 200) {
            const data = await res.json().catch(() => ({}));
            const ver = data.version ? ` (${data.version})` : '';
            if (statusEl) {
                statusEl.className = 'text-[11px] font-mono mt-1 text-emerald-600 dark:text-emerald-400 font-bold';
                statusEl.textContent = `🟢 連線成功！伺服器運作正常${ver}，延遲 ${latency}ms`;
            }
            if (typeof showToast === 'function') showToast(`🎉 樹莓派連線成功！${ver} (${latency}ms)`, 'success');
        } else if (res.status === 403) {
            if (statusEl) {
                statusEl.className = 'text-[11px] font-mono mt-1 text-rose-600 dark:text-rose-400 font-bold';
                statusEl.textContent = `❌ 驗證失敗 (HTTP 403)：API 金鑰錯誤！請確認金鑰是否與樹莓派 .env 相符。`;
            }
            if (typeof showToast === 'function') showToast('❌ 樹莓派金鑰錯誤 (HTTP 403)', 'error');
        } else if (res.status === 429) {
            if (statusEl) {
                statusEl.className = 'text-[11px] font-mono mt-1 text-amber-600 dark:text-amber-400 font-bold';
                statusEl.textContent = `⚠️ 觸發伺服器頻繁請求保護 (HTTP 429 Too Many Requests)，請稍後再試。`;
            }
        } else if (res.status === 404) {
            // 退回測試 /api/lifeschedule/latest（與舊版 /api/liveschedule/latest 相容別名）路由
            let backupRes = await fetch(`${rawUrl}/api/lifeschedule/latest?account=${encodeURIComponent(acc || 'test')}`, {
                method: 'GET',
                headers: { 'x-api-key': key }
            }).catch(() => null);
            const backupCt = (backupRes && backupRes.headers && backupRes.headers.get('content-type') || '').toLowerCase();
            if (backupRes && backupRes.status === 404 && !backupCt.includes('application/json')) {
                backupRes = await fetch(`${rawUrl}/api/liveschedule/latest?account=${encodeURIComponent(acc || 'test')}`, {
                    method: 'GET',
                    headers: { 'x-api-key': key }
                }).catch(() => null);
            }
            if (backupRes && (backupRes.ok || backupRes.status === 404)) {
                if (statusEl) {
                    statusEl.className = 'text-[11px] font-mono mt-1 text-emerald-600 dark:text-emerald-400 font-bold';
                    statusEl.textContent = `🟢 連線成功！API 金鑰認證通過，延遲 ${latency}ms`;
                }
                if (typeof showToast === 'function') showToast(`🎉 樹莓派認證成功！(${latency}ms)`, 'success');
            } else {
                if (statusEl) {
                    statusEl.className = 'text-[11px] font-mono mt-1 text-amber-600 dark:text-amber-400 font-bold';
                    statusEl.textContent = `⚠️ 伺服器已回應但未找到狀態路徑 (HTTP 404)，請檢查 server.js 版本。`;
                }
            }
        } else {
            if (statusEl) {
                statusEl.className = 'text-[11px] font-mono mt-1 text-rose-600 dark:text-rose-400 font-bold';
                statusEl.textContent = `❌ 連線異常 (HTTP ${res.status})：伺服器回應非預期狀態碼。`;
            }
        }
    } catch (err) {
        if (timeoutId) clearTimeout(timeoutId);
        if (statusEl) {
            statusEl.className = 'text-[11px] font-mono mt-1 text-rose-600 dark:text-rose-400 font-bold leading-relaxed';
            if (err && err.name === 'AbortError') {
                statusEl.textContent = `❌ 連線逾時 (8 秒)：無法連線至樹莓派伺服器，請確認伺服器已啟動且連接埠已開放。`;
            } else {
                statusEl.textContent = `❌ 連線失敗 (${err && err.message ? err.message : '網路異常'})：請檢查伺服器網址、連接埠或網路防火牆。`;
            }
        }
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.classList.remove('opacity-60', 'cursor-not-allowed');
            if (origBtnText) btn.innerHTML = origBtnText;
        }
    }
}

async function testGasConnection() {
    const urlInput = document.getElementById('gasSyncUrlInput');
    const keyInput = document.getElementById('gasApiKeyInput');
    const accInput = document.getElementById('piAccountInput');
    const statusEl = document.getElementById('gasConnectionStatusText');
    const btn = document.getElementById('gasTestBtn');

    const url = (urlInput ? urlInput.value : localStorage.getItem('gas_sync_url') || '').trim();
    const key = (keyInput ? keyInput.value : localStorage.getItem('gas_api_key') || '').trim();
    const acc = (accInput ? accInput.value : lsPiStore.getWithLegacy('pi_account', 'pi_account', '') || '').trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'weber';

    if (!url) {
        if (statusEl) {
            statusEl.className = 'text-[11px] font-mono mt-1 text-rose-600 dark:text-rose-400 font-bold';
            statusEl.textContent = '⚠️ 請先填寫 Google Apps Script 網址 (Web App URL)！';
            statusEl.classList.remove('hidden');
        }
        if (urlInput) urlInput.focus();
        return;
    }
    if (!key) {
        if (statusEl) {
            statusEl.className = 'text-[11px] font-mono mt-1 text-rose-600 dark:text-rose-400 font-bold';
            statusEl.textContent = '⚠️ 請先填寫 Google 雲端 API 金鑰 (Secret Key)！';
            statusEl.classList.remove('hidden');
        }
        if (keyInput) keyInput.focus();
        return;
    }

    if (statusEl) {
        statusEl.className = 'text-[11px] font-mono mt-1 text-indigo-600 dark:text-indigo-400 font-bold animate-pulse';
        statusEl.textContent = '⏳ 正在連線 Google Apps Script 探測中...';
        statusEl.classList.remove('hidden');
    }
    const origBtnText = btn ? btn.innerHTML : '';
    if (btn) {
        btn.disabled = true;
        btn.classList.add('opacity-60', 'cursor-not-allowed');
    }

    const startTime = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    let controller = null;
    let timeoutId = null;
    if (typeof AbortController !== 'undefined') {
        controller = new AbortController();
        timeoutId = setTimeout(() => controller.abort(), 10000);
    }

    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({
                action: 'latest',
                apiKey: key,
                account: acc
            }),
            signal: controller ? controller.signal : undefined
        });

        if (timeoutId) clearTimeout(timeoutId);
        const latency = Math.round(((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - startTime);

        if (res.ok) {
            const json = await res.json().catch(() => null);
            if (json && json.success) {
                const info = json.fileName ? `最新備份: ${json.fileName}` : '雲端正常 (該帳號尚無備份)';
                if (statusEl) {
                    statusEl.className = 'text-[11px] font-mono mt-1 text-emerald-600 dark:text-emerald-400 font-bold';
                    statusEl.textContent = `🟢 連線成功！Google 雲端硬碟 (GAS) 運作正常 (${info})，延遲 ${latency}ms`;
                }
                if (typeof showToast === 'function') showToast(`🎉 GAS 雲端硬碟連線成功！(${latency}ms)`, 'success');
            } else if (json && (json.error || json.message)) {
                if (statusEl) {
                    statusEl.className = 'text-[11px] font-mono mt-1 text-rose-600 dark:text-rose-400 font-bold';
                    statusEl.textContent = `❌ 驗證失敗：${json.error || json.message} (請檢查 GAS API 金鑰)`;
                }
                if (typeof showToast === 'function') showToast('❌ GAS API 金鑰驗證失敗', 'error');
            } else {
                if (statusEl) {
                    statusEl.className = 'text-[11px] font-mono mt-1 text-amber-600 dark:text-amber-400 font-bold';
                    statusEl.textContent = `⚠️ GAS 回應異常 (未取得 success 標記)，延遲 ${latency}ms`;
                }
            }
        } else {
            if (statusEl) {
                statusEl.className = 'text-[11px] font-mono mt-1 text-rose-600 dark:text-rose-400 font-bold';
                statusEl.textContent = `❌ 連線異常 (HTTP ${res.status})：Google 伺服器回應非 200 狀態。`;
            }
        }
    } catch (err) {
        if (timeoutId) clearTimeout(timeoutId);
        if (statusEl) {
            statusEl.className = 'text-[11px] font-mono mt-1 text-rose-600 dark:text-rose-400 font-bold leading-relaxed';
            if (err && err.name === 'AbortError') {
                statusEl.textContent = `❌ 連線逾時 (10 秒)：Google Apps Script 未能於時限內回應。`;
            } else {
                statusEl.textContent = `❌ 連線失敗 (${err && err.message ? err.message : '網路異常'})：請確認 Web App 是否已發布為「所有人可存取」。`;
            }
        }
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.classList.remove('opacity-60', 'cursor-not-allowed');
            if (origBtnText) btn.innerHTML = origBtnText;
        }
    }
}

if (typeof window !== 'undefined') {
    window.testPiConnection = testPiConnection;
    window.testGasConnection = testGasConnection;
}


// 【v5.3.5 Google Apps Script 雲端硬碟雙軌同步輔助函式】
async function uploadPayloadToGas(fileName, payload) {
    const gasUrl = (localStorage.getItem('gas_sync_url') || '').trim();
    const gasKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('gas_api_key') : (localStorage.getItem('gas_api_key') || '').trim());
    const acc = (lsPiStore.getWithLegacy('pi_account', 'pi_account', '') || '').trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'weber';
    if (!gasUrl || !gasKey) return null;
    try {
        const res = await fetch(gasUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({
                action: 'backup',
                apiKey: gasKey,
                account: acc,
                fileName: fileName,
                data: payload
            })
        });
        if (res.ok) {
            const json = await res.json();
            if (json && json.success) return json;
        }
    } catch (e) {
        console.warn('GAS backup upload failed:', e);
    }
    return null;
}


// ============================================================
// 🛡️ 【v6.0.2 雲端備份讀取驗證與多版本自動退回防護 (Read-Side Fallback Guard)】
// 設計理由 (Why)：
// 1. 即使伺服器端有 Atomic Write，若遇舊版殘檔、網路截斷或走 /files 備援路徑，不能只盲信第一份檔案 (jsonFiles[0])。
// 2. 明文備份必須具備合法 thoughts 陣列；加密封套必須具備合法 PBKDF2 參數、12-byte IV 與 >16 bytes 密文（含 128-bit GCM Tag）。
// 3. 若當前分頁已解鎖相同 Salt 之金鑰，直接以 AES-GCM 驗證密文完整性；認證失敗立即自動退回嘗試上一份完好備份。
// ============================================================
const MAX_BACKUP_FALLBACK_SCAN = 5;

function isValidBackupPayload(data) {
    if (!data || typeof data !== 'object') return false;
    if (Array.isArray(data)) return true;
    if (Array.isArray(data.thoughts)) return true;
    if (isEncryptedEnvelope(data)) {
        try {
            const ivBytes = b64ToBytes(data.cipher.iv);
            const cipherBytes = b64ToBytes(data.ciphertext);
            if (ivBytes.length !== 12 || cipherBytes.length <= 16) return false;
            if (data.version === 2) {
                for (const slot of data.keySlots) {
                    const iters = Number(slot && slot.kdf && slot.kdf.iterations);
                    if (!Number.isInteger(iters) || iters < E2EE_MIN_ITERATIONS || iters > E2EE_MAX_ITERATIONS) return false;
                    const sBytes = b64ToBytes(slot.kdf.salt);
                    const sIv = b64ToBytes(slot.iv);
                    const wBytes = b64ToBytes(slot.wrappedDek);
                    if (sBytes.length < 8 || sIv.length !== 12 || wBytes.length < 32) return false;
                }
                return true;
            }
            const iters = Number(data.kdf && data.kdf.iterations);
            if (!Number.isInteger(iters) || iters < E2EE_MIN_ITERATIONS || iters > E2EE_MAX_ITERATIONS) return false;
            const saltBytes = b64ToBytes(data.kdf.salt);
            if (saltBytes.length < 8) return false;
            return true;
        } catch (e) {
            return false;
        }
    }
    return false;
}

async function isUsableBackupCandidate(data) {
    if (!isValidBackupPayload(data)) return false;
    if (isEncryptedEnvelope(data) && canSessionDecryptEnvelope(data)) {
        try {
            const plain = await decryptBackupWithKey(data, _e2eeSessionKey);
            return Boolean(plain && (Array.isArray(plain) || Array.isArray(plain.thoughts)));
        } catch (e) {
            console.warn('[Backup Fallback] 已解鎖金鑰無法通過此加密備份之 AES-GCM 認證，視為損壞並退回上一份:', e);
            return false;
        }
    }
    return true;
}


async function fetchLatestBackupFromGas(targetAccount) {
    const gasUrl = (localStorage.getItem('gas_sync_url') || '').trim();
    const gasKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('gas_api_key') : (localStorage.getItem('gas_api_key') || '').trim());
    const acc = (targetAccount || lsPiStore.getWithLegacy('pi_account', 'pi_account', '') || '').trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'weber';
    if (!gasUrl || !gasKey) return null;
    try {
        const res = await fetch(gasUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({
                action: 'latest',
                apiKey: gasKey,
                account: acc
            })
        });
        if (res.ok) {
            const json = await res.json();
            if (json && json.success && json.fileName && json.backupData) {
                if (await isUsableBackupCandidate(json.backupData)) {
                    return { fileName: json.fileName, backupData: json.backupData };
                }
                console.warn('[GAS Sync] 雲端硬碟最新備份格式或加密驗證未通過，已略過:', json.fileName);
            }
        }
    } catch (e) {
        console.warn('GAS fetch latest backup failed:', e);
    }
    return null;
}


async function uploadPayloadToPi(fileName, payload) {
    const postToRoute = (route) => fetch(`${piServerUrl}/api/${route}/backup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': piApiKey, 'x-account': encodeURIComponent(piAccount) },
        body: JSON.stringify({ fileName, account: piAccount, data: payload })
    }).catch(() => null);

    let response = await postToRoute('lifeschedule');
    if (response && response.status === 404 && !(response.headers.get('content-type') || '').toLowerCase().includes('application/json')) {
        response = await postToRoute('liveschedule');
    }
    if (response && (response.status === 401 || response.status === 403 || response.status === 429)) {
        return response;
    }
    if (!response || !response.ok) {
        const formData = new FormData();
        const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
        formData.append('photo', blob, fileName);
        response = await fetch(`${piServerUrl}/upload`, {
            method: 'POST',
            headers: { 'x-api-key': piApiKey, 'x-original-name': encodeURIComponent(fileName), 'x-target-path': encodeURIComponent('LifeSchedule') },
            body: formData
        });
    }
    if (response && response.ok && typeof response.clone === 'function') {
        try {
            const body = await response.clone().json();
            if (body && (body.fileName || body.filename)) {
                response.savedFileName = body.fileName || body.filename;
            }
        } catch (e) {}
    }
    return response;
}
async function fetchLatestBackupForAccount(targetAccount) {
    const acc = (targetAccount || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const skippedCorrupt = [];
    const fetchLatestRoute = (route) => fetch(`${piServerUrl}/api/${route}/latest?account=${encodeURIComponent(acc)}`, {
        method: 'GET',
        cache: 'no-store',
        headers: { 'x-api-key': piApiKey, 'x-account': encodeURIComponent(acc) }
    });
    try {
        let response = await fetchLatestRoute('lifeschedule');
        if (response.status === 404 && !(response.headers.get('content-type') || '').toLowerCase().includes('application/json')) {
            response = await fetchLatestRoute('liveschedule');
        }
        if (response.status === 401 || response.status === 403 || response.status === 429) {
            return { backupData: null, fileName: '', skippedCorrupt };
        }
        if (response.ok) {
            const result = await response.json();
            if (result && Array.isArray(result.skippedCorrupt)) {
                result.skippedCorrupt.forEach(f => {
                    if (!skippedCorrupt.includes(f)) skippedCorrupt.push(f);
                });
            }
            if (result && result.fileName && isFileMatchingAccount(result.fileName, acc)) {
                if (await isUsableBackupCandidate(result.data)) {
                    return { backupData: result.data, fileName: result.fileName, skippedCorrupt };
                }
                console.warn(`[Backup Fallback] /latest 回傳之備份 (${result.fileName}) 結構或加密驗證未通過，轉入 /files 逐份退回搜尋`);
                if (!skippedCorrupt.includes(result.fileName)) skippedCorrupt.push(result.fileName);
            }
        }
    } catch (e) {}
    for (const folderName of ['LifeSchedule', 'LiveSchedule']) {
        try {
            const filesRes = await fetch(`${piServerUrl}/files?path=${encodeURIComponent(folderName)}`, { cache: 'no-store', headers: { 'x-api-key': piApiKey } });
            if (filesRes.status === 401 || filesRes.status === 403 || filesRes.status === 429) {
                return { backupData: null, fileName: '', skippedCorrupt };
            }
            if (filesRes.ok) {
                const filesData = await filesRes.json();
                const jsonFiles = (filesData.files || [])
                    .filter(f => !f.isDirectory && isFileMatchingAccount(f.name, acc) && !skippedCorrupt.includes(f.name))
                    .map(f => f.name).sort().reverse()
                    .slice(0, MAX_BACKUP_FALLBACK_SCAN);
                for (const fileName of jsonFiles) {
                    try {
                        const downRes = await fetch(`${piServerUrl}/download/${encodeURIComponent(folderName)}%2F${encodeURIComponent(fileName)}`, { cache: 'no-store', headers: { 'x-api-key': piApiKey } });
                        if (downRes.status === 401 || downRes.status === 403 || downRes.status === 429) break;
                        if (!downRes.ok) {
                            skippedCorrupt.push(fileName);
                            continue;
                        }
                        const data = await downRes.json();
                        if (await isUsableBackupCandidate(data)) {
                            if (skippedCorrupt.length > 0) {
                                console.warn(`[Backup Fallback] 已略過 ${skippedCorrupt.length} 份異常備份，成功退回載入完好備份: ${fileName}`);
                            }
                            return { backupData: data, fileName, skippedCorrupt };
                        }
                        console.warn(`[Backup Fallback] 備份檔 ${fileName} 內容驗證未通過，繼續嘗試上一份...`);
                        skippedCorrupt.push(fileName);
                    } catch (innerErr) {
                        console.warn(`[Backup Fallback] 備份檔 ${fileName} JSON 解析失敗，繼續嘗試上一份...`);
                        skippedCorrupt.push(fileName);
                    }
                }
            }
        } catch (e) {}
    }
    return { backupData: null, fileName: '', skippedCorrupt };
}
async function savePiSettings() {
    const urlInput = document.getElementById('piServerUrlInput');
    const keyInput = document.getElementById('piApiKeyInput');
    const accInput = document.getElementById('piAccountInput');
    let newUrl = urlInput ? urlInput.value.trim().replace(/\/+$/, '') : '';
    if (newUrl && !/^https?:\/\//i.test(newUrl)) {
        newUrl = 'http://' + newUrl;
    }

    const newKey = keyInput ? keyInput.value.trim() : '';
    const newAcc = accInput ? sanitizeLsAccount(accInput.value) : '';
    const oldAcc = sanitizeLsAccount(lsPiStore.getWithLegacy('pi_account', 'pi_account', ''));
    piServerUrl = newUrl;
    piApiKey = newKey;
    piAccount = newAcc;
    const gasUrlInput = document.getElementById('gasSyncUrlInput');
    const gasKeyInput = document.getElementById('gasApiKeyInput');
    const newGasUrl = gasUrlInput ? gasUrlInput.value.trim().replace(/\/+$/, '') : '';
    const newGasKey = gasKeyInput ? gasKeyInput.value.trim() : '';

    lsPiStore.set('pi_server_url', piServerUrl);
    if (typeof setVaultedApiKey === 'function') setVaultedApiKey('pi_api_key', piApiKey); else lsPiStore.set('pi_api_key', piApiKey);
    lsPiStore.set('pi_account', piAccount);
    localStorage.setItem('gas_sync_url', newGasUrl);
    if (typeof setVaultedApiKey === 'function') setVaultedApiKey('gas_api_key', newGasKey); else localStorage.setItem('gas_api_key', newGasKey);
    const geminiKeyInput = document.getElementById('geminiApiKeyInput');
    if (geminiKeyInput) {
        if (typeof setVaultedApiKey === 'function') setVaultedApiKey('gemini_api_key', geminiKeyInput.value.trim());
        else localStorage.setItem('gemini_api_key', geminiKeyInput.value.trim());
    }
    closePiSettingsModal();

    const ctx = getUnifiedSyncContext();
    if (ctx.authenticated) {
        if (typeof showToast === 'function') {
            showToast('✅ 已儲存本機與備援連線設定（目前由全站統一登入接管雲端同步）', 'success');
        }
        checkAndAutoSyncFromPi();
        return;
    }

    if (oldAcc !== newAcc) {
        clearTimeout(autoSaveTimer);
        try {
            const curLegacySteps = localStorage.getItem('ls_last_known_steps_count');
            if (oldAcc && curLegacySteps && !localStorage.getItem('ls_last_known_steps_count_' + oldAcc)) {
                localStorage.setItem('ls_last_known_steps_count_' + oldAcc, curLegacySteps);
            }
            const nextScopedSteps = localStorage.getItem(getLastKnownStepsKey(newAcc));
            localStorage.setItem('ls_last_known_steps_count', nextScopedSteps || '0');
            if (newAcc) localStorage.setItem('ls_last_known_steps_owner', newAcc);
            else localStorage.removeItem('ls_last_known_steps_owner');
        } catch (_) {}
        lastSyncedFileName = '';
        _lastAppliedRemoteFileName = '';
        _hasUnsavedCloudChanges = false;
        lsPiStore.remove('pi_last_synced_file');
        _pendingEncryptedRemote = null;
        _latestRemoteEnvelope = null;
        thoughts = [];
        blockedSlots = [];
        categoryOrder = [];
        monthlyFinancials = {};
        try {
            localStorage.removeItem('my_thoughts_local');
            localStorage.removeItem('my_blocked_slots');
            localStorage.removeItem('my_category_order');
            localStorage.removeItem('my_monthly_financials');
            localStorage.removeItem('my_financial_templates');
            localStorage.removeItem('my_ai_chat_drafts');
            localStorage.removeItem('my_ai_privacy_config');
        } catch (_) {}
        lsPiStore.set('active_local_account', newAcc);
        render();
        if ((!piServerUrl || !piApiKey) && (!newGasUrl || !newGasKey)) {
            isInitialSyncCompleted = true;
            updatePiSyncBadge('⚪ 未登入同步 (點擊設定)', 'bg-slate-100 text-slate-600 border-slate-200');
            if (typeof showToast === 'function') {
                showToast(`已切換至帳號「${newAcc || '未指定'}」！畫面已初始化為全新空白卡片資料。`, 'info');
            }
            return;
        }
        updatePiSyncBadge('🔍 檢查新帳號備份...', 'bg-indigo-50 text-indigo-700 border-indigo-200 animate-pulse');

        const { backupData, fileName } = (piServerUrl && piApiKey)
            ? await fetchLatestBackupForAccount(piAccount)
            : (await fetchLatestBackupFromGas(piAccount)) || { backupData: null, fileName: '' };
        if (backupData && fileName) {
            const syncOutcome = await applyRemoteBackupOrQueueUnlock(
                backupData,
                fileName,
                '🟢 已同步最新',
                'bg-emerald-100 text-emerald-900 border-emerald-300',
                true
            );
            if (syncOutcome.unlocked && syncOutcome.applied) {
                if (typeof showToast === 'function') {
                    showToast(`🎉 已切換至帳號「${newAcc || '未指定'}」並載入最新備份 (${fileName})`, 'success');
                }
            } else if (!syncOutcome.unlocked) {
                openE2eePassphraseModal('unlock', () => {
                    if (typeof showToast === 'function') {
                        showToast(`🎉 已解鎖並載入帳號「${newAcc || '未指定'}」之加密備份 (${fileName})`, 'success');
                    }
                });
            }
        } else {
            thoughts = [];
            blockedSlots = [];
            isInitialSyncCompleted = true;
            render();
            updatePiSyncBadge('🟢 尚無雲端檔案', 'bg-slate-100 text-slate-700 border-slate-200');
            if (typeof showToast === 'function') {
                showToast(`已切換至帳號「${newAcc || '未指定'}」（尚無雲端備份，已初始化空白卡片）`, 'info');
            }
        }
        return;
    }
    lsPiStore.set('active_local_account', newAcc);
    if (typeof showToast === 'function') {
        showToast('✅ 已儲存連線設定！', 'success');
    }
    checkAndAutoSyncFromPi();
}


function triggerAutoSaveToPi() {
    const ctx = getUnifiedSyncContext();
    if (ctx.noScope) {
        updatePiSyncBadge('🔒 僅本機 (無雲端同步權限)', 'bg-amber-50 text-amber-800 border-amber-300');
        return;
    }

    piServerUrl = (lsPiStore.getWithLegacy('pi_server_url', 'pi_server_url', '') || '').trim();
    piApiKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('pi_api_key') : (lsPiStore.getWithLegacy('pi_api_key', 'pi_api_key', '') || '').trim());
    piAccount = sanitizeLsAccount(lsPiStore.getWithLegacy('pi_account', 'pi_account', ''));
    const gasUrl = (localStorage.getItem('gas_sync_url') || '').trim();
    const gasKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('gas_api_key') : (localStorage.getItem('gas_api_key') || '').trim());
    const hasPi = Boolean(piServerUrl && piApiKey);
    const hasGas = Boolean(gasUrl && gasKey);
    const canSync = ctx.isUnifiedActive || (!ctx.authenticated && (hasPi || hasGas));

    if (!canSync) {
        updatePiSyncBadge('⚪ 未登入同步 (點擊設定)', 'bg-slate-100 text-slate-600 border-slate-200');
        return;
    }

    // 標記本機已有尚未上傳至雲端的修改 (Dirty Flag)
    _hasUnsavedCloudChanges = true;

    // 【v6.0.1 第二段防線】：若已啟用加密但尚未解鎖金鑰，使用者一動手修改立刻轉為紅燈並自動彈出通行碼解鎖視窗，絕不靜默略過！
    if (isE2eeEnabled() && !_e2eeSessionKey) {
        updatePiSyncBadge('🚨 本機修改尚未上傳雲端 (點擊輸入通行碼)', 'bg-rose-100 text-rose-900 border-rose-400 animate-pulse');
        const e2eeModal = document.getElementById('e2eePassphraseModal');
        if (!e2eeModal || !isNativeDialogOpen(e2eeModal)) {
            openE2eePassphraseModal(
                hasE2eeRemoteOrSession() ? 'unlock' : 'setup',
                null,
                null,
                '💡 您剛剛修改了內容！請輸入加密通行碼，系統將立即為您加密並同步備份至雲端。'
            );
        }
        return;
    }

    // 【v5.3.18 開頁同步閘門防禦】：若開頁之初尚未完成雲端最新檔案檢查/拉取，暫緩發送 (待檢查完成後自動補發)
    if (!isInitialSyncCompleted) {
        console.warn('[AutoSave Queued] 開頁雲端同步檢查尚未完成，已排入待同步佇列。');
        return;
    }

    updatePiSyncBadge('⏳ 待發送...', 'bg-amber-50 text-amber-800 border-amber-200');
    clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(performSilentAutoSave, 1500);
}

async function performSilentAutoSave() {
    // 【v5.3.18 開頁同步閘門防禦】
    if (!isInitialSyncCompleted) return;

    const ctx = getUnifiedSyncContext();
    if (ctx.noScope) return;

    piServerUrl = (lsPiStore.getWithLegacy('pi_server_url', 'pi_server_url', '') || '').trim();
    piApiKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('pi_api_key') : (lsPiStore.getWithLegacy('pi_api_key', 'pi_api_key', '') || '').trim());
    piAccount = sanitizeLsAccount(lsPiStore.getWithLegacy('pi_account', 'pi_account', ''));
    const gasUrl = (localStorage.getItem('gas_sync_url') || '').trim();
    const gasKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('gas_api_key') : (localStorage.getItem('gas_api_key') || '').trim());
    const hasPi = Boolean(piServerUrl && piApiKey);
    const hasGas = Boolean(gasUrl && gasKey);
    const canSync = ctx.isUnifiedActive || (!ctx.authenticated && (hasPi || hasGas));
    if (!canSync) return;
    if (thoughts.length === 0) return;

    // 【v6.0.0 零靜默降級防禦】：啟用加密時，若尚未解鎖金鑰，嚴禁退回明文上傳
    if (isE2eeEnabled() && !_e2eeSessionKey) {
        updatePiSyncBadge('🚨 本機修改尚未上傳雲端 (點擊輸入通行碼)', 'bg-rose-100 text-rose-900 border-rose-400 animate-pulse');
        return;
    }

    // 【v5.3.18 資料量防縮水熔斷機制】：按帳號分開紀錄基準，防止切帳號誤觸熔斷或舊快取蓋掉雲端資料庫
    const effectiveAcc = getEffectiveAccount();
    const currentStepsCount = thoughts.reduce((acc, t) => acc + (Array.isArray(t.steps) ? t.steps.length : 0), 0);
    const lastKnownSteps = getLastKnownSteps(effectiveAcc);
    if (lastKnownSteps > 20 && currentStepsCount < lastKnownSteps * 0.7) {
        console.warn(`[AutoSave Aborted] 偵測到資料異常大幅縮水：目前總步驟數 (${currentStepsCount}) 遠低於上次已知步驟數 (${lastKnownSteps}) 之 70%，已熔斷自動儲存！`);
        updatePiSyncBadge('⚠️ 偵測到資料大幅縮水 (已暫停自動儲存)', 'bg-rose-100 text-rose-800 border-rose-300');
        return;
    }

    if (ctx.isUnifiedActive) {
        if (typeof window === 'undefined' || !window.WeberCloudStorage || typeof window.WeberCloudStorage.syncSaveJson !== 'function') {
            updatePiSyncBadge('⚠️ 雲端儲存引擎尚未載入', 'bg-rose-50 text-rose-700 border-rose-200');
            return;
        }
        updatePiSyncBadge('⏳ ' + getTrackBadgePrefix(ctx.tracks) + '備份中...', 'bg-indigo-50 text-indigo-800 border-indigo-200 animate-pulse');
        const fileName = generateBackupFileName(ctx.account);
        const plainPayload = getExportPayload();
        try {
            const outboundPayload = await prepareOutboundPayload(plainPayload);
            const e2eeSuffix = isE2eeEnabled() ? ' 🔐' : '';
            const res = await window.WeberCloudStorage.syncSaveJson('lifeschedule', outboundPayload, {
                account: ctx.account,
                fileName,
                bracketAccount: false
            });
            if (res && res.ok) {
                const syncedName = res.fileName || fileName;
                _hasUnsavedCloudChanges = false;
                setLastSyncedFile(syncedName, ctx.account);
                setLastKnownSteps(currentStepsCount, ctx.account);
                if (res.partial) {
                    updatePiSyncBadge('🟡 部分軌道已備份最新' + e2eeSuffix, 'bg-amber-100 text-amber-900 border-amber-300');
                } else {
                    updatePiSyncBadge('🟢 ' + getTrackBadgePrefix(ctx.tracks) + '已備份最新' + e2eeSuffix, 'bg-emerald-100 text-emerald-900 border-emerald-300');
                }
            } else {
                updatePiSyncBadge('⚠️ 雲端備份失敗', 'bg-rose-100 text-rose-800 border-rose-200');
            }
        } catch (e) {
            if (e && e.message === 'E2EE_KEY_LOCKED') {
                updatePiSyncBadge('🚨 本機修改尚未上傳雲端 (點擊輸入通行碼)', 'bg-rose-100 text-rose-900 border-rose-400 animate-pulse');
            } else {
                updatePiSyncBadge('⚠️ 離線/儲存失敗', 'bg-rose-50 text-rose-700 border-rose-200');
            }
        }
        return;
    }

    updatePiSyncBadge('⏳ 雙軌備份中...', 'bg-indigo-50 text-indigo-800 border-indigo-200 animate-pulse');
    const fileName = generateBackupFileName(piAccount);
    const plainPayload = getExportPayload();

    try {
        const outboundPayload = await prepareOutboundPayload(plainPayload);
        const e2eeSuffix = isE2eeEnabled() ? ' 🔐' : '';
        const tasks = [
            hasPi ? uploadPayloadToPi(fileName, outboundPayload) : Promise.resolve(null),
            hasGas ? uploadPayloadToGas(fileName, outboundPayload) : Promise.resolve(null)
        ];
        const results = await Promise.allSettled(tasks);
        const piOk = results[0].status === 'fulfilled' && results[0].value && results[0].value.ok;
        const gasOk = results[1].status === 'fulfilled' && results[1].value && results[1].value.success;
        const syncedName = (piOk && results[0].value.savedFileName) ? results[0].value.savedFileName : fileName;

        if (piOk && gasOk) {
            _hasUnsavedCloudChanges = false;
            setLastSyncedFile(syncedName, piAccount);
            setLastKnownSteps(currentStepsCount, piAccount);
            updatePiSyncBadge('🟢 雙軌已備份最新' + e2eeSuffix, 'bg-emerald-100 text-emerald-900 border-emerald-300');
        } else if (gasOk && !piOk) {
            _hasUnsavedCloudChanges = false;
            setLastSyncedFile(fileName, piAccount);
            setLastKnownSteps(currentStepsCount, piAccount);
            updatePiSyncBadge('🟡 雲端已備份 (樹莓派離線待復原)' + e2eeSuffix, 'bg-amber-100 text-amber-900 border-amber-300');
        } else if (piOk && !gasOk) {
            _hasUnsavedCloudChanges = false;
            setLastSyncedFile(syncedName, piAccount);
            setLastKnownSteps(currentStepsCount, piAccount);
            updatePiSyncBadge('🟡 樹莓派已備份 (雲端離線)' + e2eeSuffix, 'bg-amber-100 text-amber-900 border-amber-300');
        } else {
            updatePiSyncBadge('⚠️ 雙軌備份失敗', 'bg-rose-100 text-rose-800 border-rose-200');
        }
    } catch (e) {
        if (e && e.message === 'E2EE_KEY_LOCKED') {
            updatePiSyncBadge('🚨 本機修改尚未上傳雲端 (點擊輸入通行碼)', 'bg-rose-100 text-rose-900 border-rose-400 animate-pulse');
        } else {
            updatePiSyncBadge('⚠️ 離線/儲存失敗', 'bg-rose-50 text-rose-700 border-rose-200');
        }
    }
}


// 【v5.3.16 視窗關閉/切換立即強制結算保護】 + 【v6.0.1 第三段防線：未解鎖修改關頁攔截警告】
function flushPendingAutoSave(e) {
    if (_hasUnsavedCloudChanges && isE2eeEnabled() && !_e2eeSessionKey) {
        if (e && e.type === 'beforeunload') {
            e.preventDefault();
            e.returnValue = '您有修改尚未輸入通行碼加密上傳至雲端，確定要離開嗎？';
            return e.returnValue;
        }
        return;
    }
    // 【v5.3.18 開頁同步閘門防禦】：若開頁初期尚未完成雲端同步拉取，視窗關閉/切換時嚴禁執行強制儲存
    if (!isInitialSyncCompleted) return;
    if (isE2eeEnabled() && !_e2eeSessionKey) return;

    if (autoSaveTimer) {
        clearTimeout(autoSaveTimer);
        autoSaveTimer = null;
        performSilentAutoSave();
    }
}


if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', flushPendingAutoSave);
    window.addEventListener('pagehide', flushPendingAutoSave);
}

async function exportToPi() {
    const ctx = getUnifiedSyncContext();
    if (ctx.noScope) {
        setSyncActionStatus('🔒 目前帳號無 LifeSchedule 雲端同步權限（僅限本機儲存）', 'warning');
        if (typeof showToast === 'function') showToast('🔒 目前帳號無 LifeSchedule 雲端同步權限（僅限本機）', 'info');
        return;
    }

    if (thoughts.length === 0) {
        setSyncActionStatus('⚠️ 目前沒有可備份的資料！', 'warning');
        if (typeof showToast === 'function') showToast('⚠️ 目前沒有可備份的資料！', 'info');
        return;
    }
    if (!isInitialSyncCompleted && _pendingEncryptedRemote) {
        openE2eePassphraseModal('unlock', () => exportToPi(), null, '⚠️ 雲端尚有加密備份待驗證！請輸入通行碼完成驗證後自動上傳。');
        return;
    }
    if (isE2eeEnabled() && !_e2eeSessionKey) {
        openE2eePassphraseModal(hasE2eeRemoteOrSession() ? 'unlock' : 'setup', () => exportToPi());
        return;
    }

    if (ctx.isUnifiedActive) {
        if (typeof window === 'undefined' || !window.WeberCloudStorage || typeof window.WeberCloudStorage.syncSaveJson !== 'function') {
            setSyncActionStatus('❌ 雲端儲存引擎尚未載入完成', 'error');
            return;
        }
        const fileName = generateBackupFileName(ctx.account);
        setSyncActionStatus('⏳ 正在上傳' + (isE2eeEnabled() ? '加密' : '') + '備份至 ' + formatTrackLabels(ctx.tracks) + '...', 'info');
        try {
            const outboundPayload = await prepareOutboundPayload(getExportPayload());
            const res = await window.WeberCloudStorage.syncSaveJson('lifeschedule', outboundPayload, {
                account: ctx.account,
                fileName,
                bracketAccount: false
            });
            if (res && res.ok) {
                const savedName = res.fileName || fileName;
                const currentStepsCount = thoughts.reduce((acc, t) => acc + (Array.isArray(t.steps) ? t.steps.length : 0), 0);
                _hasUnsavedCloudChanges = false;
                setLastSyncedFile(savedName, ctx.account);
                setLastKnownSteps(currentStepsCount, ctx.account);
                const e2eeSuffix = isE2eeEnabled() ? ' 🔐' : '';
                if (res.partial) {
                    updatePiSyncBadge('🟡 部分軌道已備份最新' + e2eeSuffix, 'bg-amber-100 text-amber-900 border-amber-300');
                } else {
                    updatePiSyncBadge('🟢 ' + getTrackBadgePrefix(ctx.tracks) + '已備份最新' + e2eeSuffix, 'bg-emerald-100 text-emerald-900 border-emerald-300');
                }
                const okMsg = `🎉 已上傳${isE2eeEnabled() ? '加密' : ''}備份至 ${formatTrackLabels(ctx.tracks)} (${savedName})`;
                setSyncActionStatus(okMsg, 'success');
                if (typeof showToast === 'function') showToast(okMsg, 'success');
            } else {
                const errMsg = '❌ 雲端上傳失敗：' + ((res && res.error) || '請稍後再試');
                setSyncActionStatus(errMsg, 'error');
                if (typeof showToast === 'function') showToast(errMsg, 'error');
            }
        } catch (e) {
            const errMsg = `❌ 雲端或加密上傳失敗：${e && e.message ? e.message : e}`;
            setSyncActionStatus(errMsg, 'error');
            if (typeof showToast === 'function') showToast(errMsg, 'error');
        }
        return;
    }

    piServerUrl = (lsPiStore.getWithLegacy('pi_server_url', 'pi_server_url', '') || '').trim();
    piApiKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('pi_api_key') : (lsPiStore.getWithLegacy('pi_api_key', 'pi_api_key', '') || '').trim());
    piAccount = sanitizeLsAccount(lsPiStore.getWithLegacy('pi_account', 'pi_account', ''));
    const gasUrl = (localStorage.getItem('gas_sync_url') || '').trim();
    const gasKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('gas_api_key') : (localStorage.getItem('gas_api_key') || '').trim());
    const hasPi = Boolean(piServerUrl && piApiKey);
    const hasGas = Boolean(gasUrl && gasKey);

    if (!hasPi && !hasGas) {
        setSyncActionStatus('⚠️ 請先登入全站統一帳號，或在下方展開進階連線設定手動伺服器。', 'warning');
        if (typeof showToast === 'function') showToast('請先登入全站帳號或設定手動連線參數！', 'info');
        const legacyDetails = document.getElementById('lsLegacySyncDetails');
        if (legacyDetails) legacyDetails.open = true;
        openPiSettingsModal();
        return;
    }

    const fileName = generateBackupFileName(piAccount);
    setSyncActionStatus('⏳ 正在上傳手動連線備份...', 'info');
    try {
        const outboundPayload = await prepareOutboundPayload(getExportPayload());
        const currentStepsCount = thoughts.reduce((acc, t) => acc + (Array.isArray(t.steps) ? t.steps.length : 0), 0);
        const results = await Promise.allSettled([
            hasPi ? uploadPayloadToPi(fileName, outboundPayload) : Promise.resolve(null),
            hasGas ? uploadPayloadToGas(fileName, outboundPayload) : Promise.resolve(null)
        ]);
        const piRes = results[0].status === 'fulfilled' ? results[0].value : null;
        const gasRes = results[1].status === 'fulfilled' ? results[1].value : null;
        const piOk = Boolean(piRes && piRes.ok);
        const gasOk = Boolean(gasRes && gasRes.success);
        if (piOk || gasOk) {
            const savedName = (piOk && piRes.savedFileName) ? piRes.savedFileName : fileName;
            _hasUnsavedCloudChanges = false;
            setLastSyncedFile(savedName, piAccount);
            setLastKnownSteps(currentStepsCount, piAccount);
            const e2eeSuffix = isE2eeEnabled() ? ' 🔐' : '';
            updatePiSyncBadge('🟢 已同步最新' + e2eeSuffix, 'bg-emerald-100 text-emerald-900 border-emerald-300');
            const msg = `🎉 成功上傳${isE2eeEnabled() ? '加密' : ''}備份！檔名：${savedName}`;
            setSyncActionStatus(msg, 'success');
            if (typeof showToast === 'function') showToast(msg, 'success');
        } else {
            const errData = piRes && typeof piRes.json === 'function' ? await piRes.json().catch(() => ({})) : {};
            const errMsg = `❌ 上傳失敗 (${piRes ? piRes.status : '網路異常'})：${errData.error || errData.message || '請檢查金鑰與連線'}`;
            setSyncActionStatus(errMsg, 'error');
            if (typeof showToast === 'function') showToast(errMsg, 'error');
        }
    } catch (e) {
        const errMsg = `❌ 連線或加密上傳失敗：${e && e.message ? e.message : e}`;
        setSyncActionStatus(errMsg, 'error');
        if (typeof showToast === 'function') showToast(errMsg, 'error');
    }
}

async function importFromPi() {
    const ctx = getUnifiedSyncContext();
    if (ctx.noScope) {
        setSyncActionStatus('🔒 目前帳號無 LifeSchedule 雲端同步權限（僅限本機儲存）', 'warning');
        if (typeof showToast === 'function') showToast('🔒 目前帳號無 LifeSchedule 雲端同步權限（僅限本機）', 'info');
        return;
    }

    if (ctx.isUnifiedActive) {
        if (typeof window === 'undefined' || !window.WeberCloudStorage || typeof window.WeberCloudStorage.syncLoadLatestJson !== 'function') {
            setSyncActionStatus('❌ 雲端儲存引擎尚未載入完成', 'error');
            return;
        }
        setSyncActionStatus('🔍 正在檢查 ' + formatTrackLabels(ctx.tracks) + ' 最新備份...', 'info');
        try {
            const res = await window.WeberCloudStorage.syncLoadLatestJson('lifeschedule', {
                account: ctx.account,
                autoHeal: true
            });
            if (res && res.ok && res.data && res.fileName) {
                const accLabel = ctx.account ? ` [帳號: ${ctx.account}]` : '';
                if (isEncryptedEnvelope(res.data)) {
                    _latestRemoteEnvelope = res.data;
                    localStorage.setItem('ls_e2ee_enabled', 'true');
                    updateE2eeSettingsUI();
                    if (canSessionDecryptEnvelope(res.data)) {
                        try {
                            const plainData = await decryptBackupWithKey(res.data, _e2eeSessionKey);
                            if (confirm(`確定從雲端載入最新加密備份？${accLabel}\n來源：${formatTrackLabels(ctx.tracks)}\n備份檔名：${res.fileName}`)) {
                                if (applyImportedData(plainData, res.fileName)) {
                                    isInitialSyncCompleted = true;
                                    _pendingEncryptedRemote = null;
                                    _hasUnsavedCloudChanges = false;
                                    updatePiSyncBadge('🟢 已同步最新 🔐', 'bg-emerald-100 text-emerald-900 border-emerald-300');
                                    const okMsg = `🎉 成功解密並載入最新雲端備份 (${res.fileName})`;
                                    setSyncActionStatus(okMsg, 'success');
                                    if (typeof showToast === 'function') showToast(okMsg, 'success');
                                }
                            } else {
                                setSyncActionStatus('已取消載入雲端備份', 'info');
                            }
                            return;
                        } catch (e) {}
                    }
                    openE2eePassphraseModal('unlock', (plainData) => {
                        if (confirm(`確定載入已解密的雲端備份？${accLabel}\n備份檔名：${res.fileName}`)) {
                            if (applyImportedData(plainData, res.fileName)) {
                                isInitialSyncCompleted = true;
                                _pendingEncryptedRemote = null;
                                _hasUnsavedCloudChanges = false;
                                updatePiSyncBadge('🟢 已同步最新 🔐', 'bg-emerald-100 text-emerald-900 border-emerald-300');
                                const okMsg = `🎉 成功解密並載入最新雲端備份 (${res.fileName})`;
                                setSyncActionStatus(okMsg, 'success');
                                if (typeof showToast === 'function') showToast(okMsg, 'success');
                            }
                        }
                    }, res.data);
                    return;
                }
                if (confirm(`確定從雲端載入最新備份？${accLabel}\n來源：${formatTrackLabels(ctx.tracks)}\n備份檔名：${res.fileName}`)) {
                    if (applyImportedData(res.data, res.fileName)) {
                        isInitialSyncCompleted = true;
                        _hasUnsavedCloudChanges = false;
                        updatePiSyncBadge('🟢 已同步最新', 'bg-emerald-100 text-emerald-900 border-emerald-300');
                        const okMsg = `🎉 成功從雲端同步最新備份 (${res.fileName})`;
                        setSyncActionStatus(okMsg, 'success');
                        if (typeof showToast === 'function') showToast(okMsg, 'success');
                    }
                } else {
                    setSyncActionStatus('已取消載入雲端備份', 'info');
                }
            } else if (res && res.notFound) {
                const emptyMsg = `雲端尚未找到帳號「${ctx.account || '預設'}」的任何備份檔案`;
                setSyncActionStatus(emptyMsg, 'info');
                if (typeof showToast === 'function') showToast(emptyMsg, 'info');
            } else {
                const errMsg = '❌ 雲端拉取失敗：' + ((res && res.error) || '請稍後再試');
                setSyncActionStatus(errMsg, 'error');
                if (typeof showToast === 'function') showToast(errMsg, 'error');
            }
        } catch (e) {
            const errMsg = `❌ 連線雲端失敗：${e && e.message ? e.message : e}`;
            setSyncActionStatus(errMsg, 'error');
            if (typeof showToast === 'function') showToast(errMsg, 'error');
        }
        return;
    }

    piServerUrl = (lsPiStore.getWithLegacy('pi_server_url', 'pi_server_url', '') || '').trim();
    piApiKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('pi_api_key') : (lsPiStore.getWithLegacy('pi_api_key', 'pi_api_key', '') || '').trim());
    piAccount = sanitizeLsAccount(lsPiStore.getWithLegacy('pi_account', 'pi_account', ''));
    const gasUrl = (localStorage.getItem('gas_sync_url') || '').trim();
    const gasKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('gas_api_key') : (localStorage.getItem('gas_api_key') || '').trim());
    const hasPi = Boolean(piServerUrl && piApiKey);
    const hasGas = Boolean(gasUrl && gasKey);

    if (!hasPi && !hasGas) {
        setSyncActionStatus('⚠️ 請先登入全站統一帳號，或在下方展開進階連線設定手動伺服器。', 'warning');
        if (typeof showToast === 'function') showToast('請先登入全站帳號或設定手動連線參數！', 'info');
        const legacyDetails = document.getElementById('lsLegacySyncDetails');
        if (legacyDetails) legacyDetails.open = true;
        openPiSettingsModal();
        return;
    }
    setSyncActionStatus('🔍 正在從手動伺服器檢查最新備份...', 'info');
    try {
        const fetched = hasPi
            ? await fetchLatestBackupForAccount(piAccount)
            : ((await fetchLatestBackupFromGas(piAccount)) || { backupData: null, fileName: '' });
        const { backupData, fileName } = fetched || { backupData: null, fileName: '' };
        if (backupData && fileName) {
            const accLabel = piAccount ? ` [帳號: ${piAccount}]` : '';
            if (isEncryptedEnvelope(backupData)) {
                _latestRemoteEnvelope = backupData;
                localStorage.setItem('ls_e2ee_enabled', 'true');
                updateE2eeSettingsUI();
                if (canSessionDecryptEnvelope(backupData)) {
                    try {
                        const plainData = await decryptBackupWithKey(backupData, _e2eeSessionKey);
                        if (confirm(`確定從伺服器載入最新加密備份？${accLabel}\n備份檔名：${fileName}`)) {
                            if (applyImportedData(plainData, fileName)) {
                                isInitialSyncCompleted = true;
                                _pendingEncryptedRemote = null;
                                _hasUnsavedCloudChanges = false;
                                updatePiSyncBadge('🟢 已同步最新 🔐', 'bg-emerald-100 text-emerald-900 border-emerald-300');
                                const okMsg = `🎉 成功解密並同步最新備份 (${fileName})`;
                                setSyncActionStatus(okMsg, 'success');
                                if (typeof showToast === 'function') showToast(okMsg, 'success');
                            }
                        } else {
                            setSyncActionStatus('已取消載入備份', 'info');
                        }
                        return;
                    } catch (e) {}
                }
                openE2eePassphraseModal('unlock', (plainData) => {
                    if (confirm(`確定載入已解密的伺服器備份？${accLabel}\n備份檔名：${fileName}`)) {
                        if (applyImportedData(plainData, fileName)) {
                            isInitialSyncCompleted = true;
                            _pendingEncryptedRemote = null;
                            _hasUnsavedCloudChanges = false;
                            updatePiSyncBadge('🟢 已同步最新 🔐', 'bg-emerald-100 text-emerald-900 border-emerald-300');
                            const okMsg = `🎉 成功解密並同步最新備份 (${fileName})`;
                            setSyncActionStatus(okMsg, 'success');
                            if (typeof showToast === 'function') showToast(okMsg, 'success');
                        }
                    }
                }, backupData);
                return;
            }
            if (confirm(`確定從伺服器載入最新備份？${accLabel}\n備份檔名：${fileName}`)) {
                if (applyImportedData(backupData, fileName)) {
                    isInitialSyncCompleted = true;
                    _hasUnsavedCloudChanges = false;
                    updatePiSyncBadge('🟢 已同步最新', 'bg-emerald-100 text-emerald-900 border-emerald-300');
                    const okMsg = `🎉 成功同步最新備份 (${fileName})`;
                    setSyncActionStatus(okMsg, 'success');
                    if (typeof showToast === 'function') showToast(okMsg, 'success');
                }
            } else {
                setSyncActionStatus('已取消載入備份', 'info');
            }
        } else {
            const emptyMsg = `伺服器上尚未找到帳號「${piAccount || '未指定'}」的任何備份檔案`;
            setSyncActionStatus(emptyMsg, 'info');
            if (typeof showToast === 'function') showToast(emptyMsg, 'info');
        }
    } catch (e) {
        const errMsg = `❌ 連線伺服器失敗：${e && e.message ? e.message : e}`;
        setSyncActionStatus(errMsg, 'error');
        if (typeof showToast === 'function') showToast(errMsg, 'error');
    }
}

let _isSyncCheckInFlight = false;
let _pendingSyncRecheck = false;

async function checkAndAutoSyncFromPi() {
    if (_deferredAuthSyncState && !(typeof isAppLockActiveAndLocked === 'function' && isAppLockActiveAndLocked())) {
        const deferred = _deferredAuthSyncState;
        _deferredAuthSyncState = null;
        handleWeberAuthChange(deferred, { skipAutoSync: true, force: true });
    }
    if (typeof refreshTodayDate === 'function' && refreshTodayDate()) {
        if (typeof render === 'function') render();
    }
    if (_isSyncCheckInFlight) {
        _pendingSyncRecheck = true;
        return;
    }
    _isSyncCheckInFlight = true;
    _hasInitialUnifiedCheckFired = true;

    try {
        const ctx = getUnifiedSyncContext();
        if (ctx.noScope) {
            updatePiSyncBadge('🔒 僅本機 (無雲端同步權限)', 'bg-amber-50 text-amber-800 border-amber-300');
            isInitialSyncCompleted = true;
            return;
        }

        if (ctx.isUnifiedActive) {
            if (typeof window === 'undefined' || !window.WeberCloudStorage || typeof window.WeberCloudStorage.syncLoadLatestJson !== 'function') {
                updatePiSyncBadge('⚠️ 雲端儲存引擎尚未載入', 'bg-rose-50 text-rose-700 border-rose-200');
                if (!_pendingEncryptedRemote) isInitialSyncCompleted = true;
                return;
            }
            const localLastFile = getLastSyncedFile(ctx.account);
            lastSyncedFileName = localLastFile;
            updatePiSyncBadge('🔍 ' + getTrackBadgePrefix(ctx.tracks) + '檢查同步中...', 'bg-indigo-50 text-indigo-700 border-indigo-200 animate-pulse');

            const res = await window.WeberCloudStorage.syncLoadLatestJson('lifeschedule', {
                account: ctx.account,
                autoHeal: true
            });
            if (res && res.ok && res.data && res.fileName) {
                const shouldApply = isNewerBackupFile(res.fileName, localLastFile) || thoughts.length === 0;
                const failedReadTracks = ctx.tracks.filter(t => res.tracks && res.tracks[t] && !res.tracks[t].ok && !res.tracks[t].notFound);
                const pendingHealTracks = Array.isArray(res.autoHealedTracks) ? res.autoHealedTracks : [];
                let label = '';
                let badgeCls = 'bg-emerald-100 text-emerald-900 border-emerald-300';
                if (pendingHealTracks.length > 0) {
                    label = '🟢 已同步最新 (補齊 ' + formatTrackLabels(pendingHealTracks) + '中...)';
                } else if (failedReadTracks.length > 0) {
                    label = '🟡 已自 ' + formatTrackLabels([res.track]) + ' 同步 (' + formatTrackLabels(failedReadTracks) + ' 異常)';
                    badgeCls = 'bg-amber-100 text-amber-900 border-amber-300';
                } else if (ctx.tracks.length > 1) {
                    label = '🟢 雙軌已是最新狀態';
                    badgeCls = 'bg-emerald-50 text-emerald-800 border-emerald-200';
                } else {
                    label = '🟢 ' + getTrackBadgePrefix(ctx.tracks) + '已同步最新';
                }
                await applyRemoteBackupOrQueueUnlock(res.data, res.fileName, label, badgeCls, shouldApply);
                if (pendingHealTracks.length > 0 && res.healingPromise && typeof res.healingPromise.then === 'function') {
                    res.healingPromise.then((healResults) => {
                        const list = Array.isArray(healResults) ? healResults : [];
                        const succeeded = list.filter(x => x && x.ok).map(x => x.track);
                        const failed = list.filter(x => !x || !x.ok).map(x => x && x.track).filter(Boolean);
                        let finalBase = '';
                        let finalCls = 'bg-emerald-100 text-emerald-900 border-emerald-300';
                        if (failed.length > 0) {
                            console.warn('[AutoHeal Failed]', list);
                            finalBase = '🟡 已同步最新 (' + formatTrackLabels(failed) + ' 補齊失敗)';
                            finalCls = 'bg-amber-100 text-amber-900 border-amber-300';
                        } else if (failedReadTracks.length > 0) {
                            finalBase = '🟡 已自 ' + formatTrackLabels([res.track]) + ' 同步 (' + formatTrackLabels(failedReadTracks) + ' 異常)';
                            finalCls = 'bg-amber-100 text-amber-900 border-amber-300';
                        } else if (succeeded.length > 0) {
                            finalBase = '🟢 已同步最新 (已補齊 ' + formatTrackLabels(succeeded) + ')';
                        }
                        if (!finalBase) return;
                        if (_pendingEncryptedRemote && _pendingEncryptedRemote.fileName === res.fileName) {
                            _pendingEncryptedRemote.syncedBadgeText = finalBase;
                            _pendingEncryptedRemote.syncedBadgeClass = finalCls;
                        } else if (!_pendingEncryptedRemote && !_hasUnsavedCloudChanges) {
                            const e2eeSuffix = isE2eeEnabled() ? ' 🔐' : '';
                            updatePiSyncBadge(finalBase + e2eeSuffix, finalCls);
                        }
                    }).catch((healErr) => {
                        console.warn('[AutoHeal Error]', healErr);
                        const finalBase = '🟡 已同步最新 (' + formatTrackLabels(pendingHealTracks) + ' 補齊失敗)';
                        const finalCls = 'bg-amber-100 text-amber-900 border-amber-300';
                        if (_pendingEncryptedRemote && _pendingEncryptedRemote.fileName === res.fileName) {
                            _pendingEncryptedRemote.syncedBadgeText = finalBase;
                            _pendingEncryptedRemote.syncedBadgeClass = finalCls;
                        } else if (!_pendingEncryptedRemote && !_hasUnsavedCloudChanges) {
                            const e2eeSuffix = isE2eeEnabled() ? ' 🔐' : '';
                            updatePiSyncBadge(finalBase + e2eeSuffix, finalCls);
                        }
                    });
                }
                return;
            }
            if (res && res.notFound) {
                updatePiSyncBadge('🟢 尚無雲端檔案', 'bg-slate-100 text-slate-700 border-slate-200');
                isInitialSyncCompleted = true;
                return;
            }
            updatePiSyncBadge('⚠️ 雲端連線失敗 (點擊重試)', 'bg-rose-50 text-rose-700 border-rose-200');
            if (!_pendingEncryptedRemote) isInitialSyncCompleted = true;
            return;
        }

        piServerUrl = (lsPiStore.getWithLegacy('pi_server_url', 'pi_server_url', '') || '').trim();
        piApiKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('pi_api_key') : (lsPiStore.getWithLegacy('pi_api_key', 'pi_api_key', '') || '').trim());
        piAccount = sanitizeLsAccount(lsPiStore.getWithLegacy('pi_account', 'pi_account', ''));
        const gasUrl = (localStorage.getItem('gas_sync_url') || '').trim();
        const gasKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('gas_api_key') : (localStorage.getItem('gas_api_key') || '').trim());
        const hasPi = Boolean(piServerUrl && piApiKey);
        const hasGas = Boolean(gasUrl && gasKey);

        if (!hasPi && !hasGas) {
            updatePiSyncBadge('⚪ 未登入同步 (點擊設定)', 'bg-slate-100 text-slate-600 border-slate-200');
            isInitialSyncCompleted = true; // 無設定伺服器，解鎖本機自動儲存
            return;
        }
        const localLastFile = getLastSyncedFile(piAccount);
        lastSyncedFileName = localLastFile;
        updatePiSyncBadge('🔍 雙軌檢查同步中...', 'bg-indigo-50 text-indigo-700 border-indigo-200 animate-pulse');

        const results = await Promise.allSettled([
            hasPi ? fetchLatestBackupForAccount(piAccount) : Promise.resolve({ backupData: null, fileName: null }),
            hasGas ? fetchLatestBackupFromGas(piAccount) : Promise.resolve({ backupData: null, fileName: null })
        ]);

        const piRes = (results[0].status === 'fulfilled' && results[0].value) ? results[0].value : { backupData: null, fileName: null };
        const gasRes = (results[1].status === 'fulfilled' && results[1].value) ? results[1].value : { backupData: null, fileName: null };
        const piFile = piRes.fileName;
        const gasFile = gasRes.fileName;

        // 雙軌自癒回線對齊 (Self-Healing Re-sync)：直接原封轉發原始封套 (無須重加密)
        if (piFile && gasFile) {
            if (isNewerBackupFile(gasFile, piFile)) {
                if (hasPi) uploadPayloadToPi(gasFile, gasRes.backupData).catch(() => {});
                await applyRemoteBackupOrQueueUnlock(
                    gasRes.backupData,
                    gasFile,
                    '🟢 已自雲端同步最新 (已補齊樹莓派)',
                    'bg-emerald-100 text-emerald-900 border-emerald-300',
                    isNewerBackupFile(gasFile, localLastFile) || thoughts.length === 0
                );
                return;
            } else if (isNewerBackupFile(piFile, gasFile)) {
                if (hasGas) uploadPayloadToGas(piFile, piRes.backupData).catch(() => {});
                await applyRemoteBackupOrQueueUnlock(
                    piRes.backupData,
                    piFile,
                    '🟢 已自樹莓派同步最新 (已補齊雲端)',
                    'bg-emerald-100 text-emerald-900 border-emerald-300',
                    isNewerBackupFile(piFile, localLastFile) || thoughts.length === 0
                );
                return;
            } else {
                await applyRemoteBackupOrQueueUnlock(
                    piRes.backupData,
                    piFile,
                    '🟢 雙軌已是最新狀態',
                    'bg-emerald-50 text-emerald-800 border-emerald-200',
                    isNewerBackupFile(piFile, localLastFile) || thoughts.length === 0
                );
                return;
            }
        } else if (gasFile && !piFile) {
            if (hasPi) {
                uploadPayloadToPi(gasFile, gasRes.backupData).catch(() => {});
            }
            const label = hasPi ? '🟡 雲端最新 (樹莓派離線待復原)' : '🟢 雲端已同步最新';
            const badgeCls = hasPi ? 'bg-amber-100 text-amber-900 border-amber-300' : 'bg-emerald-100 text-emerald-900 border-emerald-300';
            await applyRemoteBackupOrQueueUnlock(
                gasRes.backupData,
                gasFile,
                label,
                badgeCls,
                isNewerBackupFile(gasFile, localLastFile) || thoughts.length === 0
            );
            return;
        } else if (piFile && !gasFile) {
            if (hasGas) {
                uploadPayloadToGas(piFile, piRes.backupData).catch(() => {});
            }
            const label = hasGas ? '🟡 樹莓派最新 (雲端離線)' : '🟢 樹莓派已同步最新';
            const badgeCls = hasGas ? 'bg-amber-100 text-amber-900 border-amber-300' : 'bg-emerald-100 text-emerald-900 border-emerald-300';
            await applyRemoteBackupOrQueueUnlock(
                piRes.backupData,
                piFile,
                label,
                badgeCls,
                isNewerBackupFile(piFile, localLastFile) || thoughts.length === 0
            );
            return;
        } else {
            if (results[0].status === 'rejected' && results[1].status === 'rejected') {
                updatePiSyncBadge('⚠️ 雙軌連線失敗 (點擊重試)', 'bg-rose-50 text-rose-700 border-rose-200');
                if (!_pendingEncryptedRemote) isInitialSyncCompleted = true;
            } else {
                updatePiSyncBadge('🟢 尚無雲端檔案', 'bg-slate-100 text-slate-700 border-slate-200');
                isInitialSyncCompleted = true;
            }
        }
    } catch (e) {
        updatePiSyncBadge('⚠️ 連線失敗 (點擊重試)', 'bg-rose-50 text-rose-700 border-rose-200');
        if (!_pendingEncryptedRemote) isInitialSyncCompleted = true;
    } finally {
        _isSyncCheckInFlight = false;
        if (_pendingSyncRecheck) {
            _pendingSyncRecheck = false;
            setTimeout(() => checkAndAutoSyncFromPi(), 150);
        }
    }
}

function reconcileActiveUnifiedAccount(nextState) {
    if (typeof isAppLockActiveAndLocked === 'function' && isAppLockActiveAndLocked()) {
        _deferredAuthSyncState = nextState;
        return { deferred: true };
    }
    if (!nextState || !nextState.authenticated || typeof lsPiStore === 'undefined') {
        return { switched: false };
    }

    const nextAcc = sanitizeLsAccount((nextState.user && (nextState.user.account || nextState.user.email)) || '');
    if (!nextAcc) return { switched: false };
    const prevAcc = sanitizeLsAccount(lsPiStore.get('active_local_account', '') || lsPiStore.getWithLegacy('pi_account', 'pi_account', ''));

    if (prevAcc && prevAcc !== nextAcc) {
        clearTimeout(autoSaveTimer);
        const isSensitiveProtected = isE2eeEnabled() || (typeof isAppLockEnabled === 'function' && isAppLockEnabled());
        if (!isSensitiveProtected) {
            if (Array.isArray(thoughts) && thoughts.length > 0) {
                try {
                    lsPiStore.set('acc_snapshot_' + prevAcc, JSON.stringify(getExportPayload()));
                } catch (_) {}
            }
            let restored = false;
            try {
                const rawSnap = lsPiStore.get('acc_snapshot_' + nextAcc, '');
                if (rawSnap) {
                    const parsed = JSON.parse(rawSnap);
                    if (parsed && Array.isArray(parsed.thoughts)) {
                        restored = applyImportedData(parsed, '');
                    }
                }
            } catch (_) {
                restored = false;
            }
            if (!restored) {
                thoughts = [];
                blockedSlots = [];
                categoryOrder = [];
                monthlyFinancials = {};
                try {
                    localStorage.removeItem('my_thoughts_local');
                    localStorage.removeItem('my_blocked_slots');
                    localStorage.removeItem('my_category_order');
                    localStorage.removeItem('my_monthly_financials');
                    localStorage.removeItem('my_financial_templates');
                    localStorage.removeItem('my_ai_chat_drafts');
                    localStorage.removeItem('my_ai_privacy_config');
                } catch (_) {}
            }
        } else {
            // 啟用 E2EE 或最高防護時嚴禁將明文快照落盤至 localStorage
            _e2eeSessionKey = null;
            _e2eeSessionSaltB64 = '';
            _e2eeSessionKeySlots = null;
            _e2eeSessionVaultId = '';
            _latestRemoteEnvelope = null;
            _pendingEncryptedRemote = null;
            thoughts = [];
            blockedSlots = [];
            categoryOrder = [];
            monthlyFinancials = {};
            try {
                localStorage.removeItem('my_thoughts_local');
                localStorage.removeItem('my_blocked_slots');
                localStorage.removeItem('my_category_order');
                localStorage.removeItem('my_monthly_financials');
                localStorage.removeItem('my_financial_templates');
                localStorage.removeItem('my_ai_chat_drafts');
                localStorage.removeItem('my_ai_privacy_config');
            } catch (_) {}
            if (typeof updateE2eeSettingsUI === 'function') updateE2eeSettingsUI();
            if (typeof updateHeaderLockButtonUI === 'function') updateHeaderLockButtonUI();
        }
        try {
            const curLegacySteps = localStorage.getItem('ls_last_known_steps_count');
            if (prevAcc && curLegacySteps && !localStorage.getItem('ls_last_known_steps_count_' + prevAcc)) {
                localStorage.setItem('ls_last_known_steps_count_' + prevAcc, curLegacySteps);
            }
            const nextScopedSteps = localStorage.getItem(getLastKnownStepsKey(nextAcc));
            localStorage.setItem('ls_last_known_steps_count', nextScopedSteps || '0');
            localStorage.setItem('ls_last_known_steps_owner', nextAcc);
        } catch (_) {}
        _hasUnsavedCloudChanges = false;
        _lastAppliedRemoteFileName = '';
        isInitialSyncCompleted = false;
        lsPiStore.set('active_local_account', nextAcc);
        lastSyncedFileName = getLastSyncedFile(nextAcc);
        if (typeof render === 'function') render();
        return { switched: true };
    }

    // 初次認領（先前為未具名本機資料）：保留既有本機內容並寫入認領歸屬
    lsPiStore.set('active_local_account', nextAcc);
    lastSyncedFileName = getLastSyncedFile(nextAcc);
    return { switched: false };
}

function handleWeberAuthChange(nextState, opts = {}) {
    if (!nextState || nextState.loading) {
        renderUnifiedSyncPanel(nextState);
        return;
    }
    const sig = [
        nextState.authenticated ? '1' : '0',
        nextState.provider || '',
        (nextState.user && nextState.user.id) || '',
        (nextState.user && nextState.user.account) || '',
        Array.isArray(nextState.scopes) ? nextState.scopes.join(',') : '',
        Array.isArray(nextState.storages) ? nextState.storages.join(',') : ''
    ].join('|');

    renderUnifiedSyncPanel(nextState);

    if (typeof isAppLockActiveAndLocked === 'function' && isAppLockActiveAndLocked()) {
        _deferredAuthSyncState = nextState;
        const lockedCtx = getUnifiedSyncContext(nextState);
        if (lockedCtx.noScope) {
            updatePiSyncBadge('🔒 僅本機 (無雲端同步權限)', 'bg-amber-50 text-amber-800 border-amber-300');
        }
        return;
    }

    if (sig === _lastHandledWeberAuthSig && !opts.force) return;
    _lastHandledWeberAuthSig = sig;
    reconcileActiveUnifiedAccount(nextState);

    if (!opts.skipAutoSync) {
        _hasInitialUnifiedCheckFired = true;
        checkAndAutoSyncFromPi();
    }
}

function bindWeberAuthSync(opts = {}) {
    if (_weberAuthSyncBound) return;
    if (typeof window === 'undefined' || !window.WeberAuth || typeof window.WeberAuth.onChange !== 'function') return;
    _weberAuthSyncBound = true;
    window.WeberAuth.onChange((st) => handleWeberAuthChange(st));

    const cur = typeof window.WeberAuth.getState === 'function' ? window.WeberAuth.getState() : null;
    if (cur && !cur.loading) {
        const isLocked = typeof isAppLockActiveAndLocked === 'function' && isAppLockActiveAndLocked();
        if (isLocked || !opts.skipImmediateSync) {
            handleWeberAuthChange(cur);
        }
    } else {
        setTimeout(() => {
            if (!_hasInitialUnifiedCheckFired && !(typeof isAppLockActiveAndLocked === 'function' && isAppLockActiveAndLocked())) {
                checkAndAutoSyncFromPi();
            }
        }, 3500);
    }
}

// 【v6.5.8 跨裝置回饋同步自動上傳】：使用者送出回饋、收到開發者回覆或已讀時，
// 在已解鎖且完成初次同步的前提下自動觸發雲端備份，不額外彈出通行碼視窗打擾。
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('weber-feedback:changed', (e) => {
        const reason = e && e.detail && e.detail.reason;
        if (reason !== 'submit' && reason !== 'refresh' && reason !== 'read') return;
        if (typeof isAppLockEnabled === 'function' && isAppLockEnabled() && typeof persistEncryptedLocalVault === 'function') {
            persistEncryptedLocalVault();
        }
        const ctx = getUnifiedSyncContext();
        if (ctx.noScope) return;
        const piUrl = (lsPiStore.getWithLegacy('pi_server_url', 'pi_server_url', '') || '').trim();
        const piKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('pi_api_key') : (lsPiStore.getWithLegacy('pi_api_key', 'pi_api_key', '') || '').trim());
        const gasUrl = (localStorage.getItem('gas_sync_url') || '').trim();
        const gasKey = (typeof getVaultedApiKey === 'function' ? getVaultedApiKey('gas_api_key') : (localStorage.getItem('gas_api_key') || '').trim());
        const canSync = ctx.isUnifiedActive || (!ctx.authenticated && ((piUrl && piKey) || (gasUrl && gasKey)));
        if (!canSync) return;
        if (!Array.isArray(thoughts) || thoughts.length === 0) return;
        if (isE2eeEnabled() && !_e2eeSessionKey) return;
        if (!isInitialSyncCompleted) return;
        triggerAutoSaveToPi();
    });
}

