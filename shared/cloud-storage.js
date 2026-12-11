/**
 * Weber Workspace · 雙軌雲端儲存引擎 (shared/cloud-storage.js)
 *
 * Why:
 *  1. 統一「Google Drive (drive.file) + Oracle 私人代理 (/api/private/*)」雙軌抽象層，
 *     讓 WordChecking、MathChecking、LifeSchedule、EnglishReader、Vault 共用同一套邏輯，
 *     瀏覽器端完全不保存任何 Oracle API Key 或 Server URL。
 *  2. 雙軌自動療癒 (Auto-Heal)：雙軌同時啟用時，讀取端比對檔名時間戳取最新版本，
 *     並於背景靜默補寫回落後或缺少備份的軌道，避免裝置只看舊檔。
 *  3. Google Drive 防雷：401 自動強制換票重試一次、404 自動清除資料夾快取重建、
 *     JSON 損壞自動退回次新備份、Vault 檔案優先讀 Drive description 標頭並以 Range 回退解析 WBVLT1。
 */
(function (globalScope) {
  'use strict';

  var STORAGE_ENGINE_VERSION = 'v1.0.2 (2026-12-10)';
  var ROOT_FOLDER_NAME = 'WeberWorkspace';
  var DRIVE_FILES_API = 'https://www.googleapis.com/drive/v3/files';
  var DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
  var GDRIVE_RESUMABLE_THRESHOLD = 5 * 1024 * 1024;
  var VAULT_MAX_HEADER_BYTES = 16 * 1024;
  var MAX_BACKUP_FILES_TO_TRY = 10;

  var APP_CONFIG = Object.freeze({
    wordchecking: Object.freeze({ prefix: 'WC', folderName: 'WordChecking', scope: 'wordchecking', oracleRoute: 'wordchecking', label: 'WordChecking' }),
    mathchecking: Object.freeze({ prefix: 'MC', folderName: 'MathChecking', scope: 'mathchecking', oracleRoute: 'mathchecking', label: 'MathChecking' }),
    lifeschedule: Object.freeze({ prefix: 'BL', folderName: 'LifeSchedule', scope: 'lifeschedule', oracleRoute: 'lifeschedule', oracleFallbackRoute: 'liveschedule', label: 'LifeSchedule' }),
    englishreader: Object.freeze({ prefix: 'ER', folderName: 'EnglishReader', scope: 'englishreader', oracleRoute: 'englishreader', label: 'EnglishReader' }),
    vault: Object.freeze({ prefix: 'VLT', folderName: 'Vault', scope: 'vault', oracleRoute: 'vault', label: 'Vault' })
  });

  var tokenCache = {
    accessToken: '',
    expiresAt: 0,
    userKey: ''
  };
  var folderIdCache = Object.create(null);
  var authSubscribed = false;
  var lastAuthSignature = '';

  function getAuthApi() {
    return globalScope && globalScope.WeberAuth ? globalScope.WeberAuth : null;
  }

  function getAuthState() {
    var api = getAuthApi();
    if (!api || typeof api.getState !== 'function') return null;
    try {
      return api.getState();
    } catch (_) {
      return null;
    }
  }

  function computeAuthSignature(st) {
    if (!st || !st.authenticated || !st.user) return '';
    return [
      st.provider || '',
      st.user.id || '',
      st.user.account || '',
      Array.isArray(st.storages) ? st.storages.join(',') : ''
    ].join('|');
  }

  function clearMemoryCaches() {
    tokenCache.accessToken = '';
    tokenCache.expiresAt = 0;
    tokenCache.userKey = '';
    folderIdCache = Object.create(null);
  }

  function ensureAuthSubscription() {
    var api = getAuthApi();
    var currentSig = computeAuthSignature(getAuthState());
    if (currentSig !== lastAuthSignature) {
      clearMemoryCaches();
      lastAuthSignature = currentSig;
    }
    if (authSubscribed || !api || typeof api.onChange !== 'function') return;
    authSubscribed = true;
    api.onChange(function (nextState) {
      var nextSig = computeAuthSignature(nextState);
      if (!nextState || !nextState.authenticated || nextSig !== lastAuthSignature) {
        clearMemoryCaches();
        lastAuthSignature = nextSig;
      }
    });
  }

  function sanitizeAccount(raw) {
    var cleaned = String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    return cleaned ? cleaned.slice(0, 32) : '';
  }

  function getAccountName() {
    var st = getAuthState();
    if (!st || !st.authenticated || !st.user) return '';
    return sanitizeAccount(st.user.account || st.user.email || '');
  }

  function getUserCacheKey() {
    var st = getAuthState();
    if (!st || !st.authenticated || !st.user) return 'anon';
    return String(st.user.id || st.user.account || 'user');
  }

  function getActiveTracks(appId) {
    ensureAuthSubscription();
    var cfg = APP_CONFIG[appId];
    if (!cfg) return [];
    var st = getAuthState();
    if (!st || !st.authenticated) return [];
    var scopes = Array.isArray(st.scopes) ? st.scopes : [];
    if (scopes.indexOf(cfg.scope) === -1) return [];
    var storages = Array.isArray(st.storages) ? st.storages : [];
    var tracks = [];
    if (storages.indexOf('google_drive') !== -1 && st.provider === 'google') {
      tracks.push('google_drive');
    }
    if (storages.indexOf('oracle') !== -1) {
      tracks.push('oracle');
    }
    return tracks;
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatBackupTimestamp(date) {
    var d = date instanceof Date ? date : new Date();
    return (
      String(d.getFullYear()) +
      pad2(d.getMonth() + 1) +
      pad2(d.getDate()) +
      '-' +
      pad2(d.getHours()) +
      pad2(d.getMinutes()) +
      pad2(d.getSeconds())
    );
  }

  function buildBackupFileName(appId, account, opts) {
    var cfg = APP_CONFIG[appId];
    if (!cfg || cfg.prefix === 'VLT') {
      throw new Error('Unsupported JSON backup appId: ' + appId);
    }
    var safeAcc = sanitizeAccount(account || getAccountName()) || 'default';
    var stamp = (opts && typeof opts.timestamp === 'string' && /^\d{8}-\d{6}$/.test(opts.timestamp))
      ? opts.timestamp
      : formatBackupTimestamp(opts && opts.date);
    var useBrackets = Boolean(opts && opts.bracketAccount);
    return useBrackets
      ? (cfg.prefix + '-' + stamp + '-[' + safeAcc + '].json')
      : (cfg.prefix + '-' + stamp + '-' + safeAcc + '.json');
  }

  function extractBackupTimestampMs(fileName, fallbackIso) {
    if (typeof fileName === 'string') {
      var m = fileName.match(/^(?:BL|WC|MC|ER)-(\d{4})(\d{2})(\d{2})-?(\d{2})(\d{2})(\d{2})/i);
      if (m) {
        var dt = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
        if (!isNaN(dt.getTime())) return dt.getTime();
      }
    }
    if (fallbackIso) {
      var t = new Date(fallbackIso).getTime();
      if (!isNaN(t)) return t;
    }
    return 0;
  }

  function matchesBackupAccount(fileName, prefix, account) {
    if (typeof fileName !== 'string') return false;
    var lower = fileName.toLowerCase();
    var preLower = String(prefix || '').toLowerCase() + '-';
    if (lower.indexOf(preLower) !== 0 || lower.slice(-5) !== '.json') return false;
    if (!account) return true;
    var accLower = account.toLowerCase();
    return (
      lower.slice(-(accLower.length + 6)) === ('-' + accLower + '.json') ||
      lower.slice(-(accLower.length + 8)) === ('-[' + accLower + '].json')
    );
  }

  function parseWbvltHeaderFromBytes(input) {
    try {
      var arr = input instanceof Uint8Array
        ? input
        : (input instanceof ArrayBuffer ? new Uint8Array(input) : null);
      if (!arr || arr.byteLength < 12) return null;
      var magic = 'WBVLT1';
      for (var i = 0; i < magic.length; i++) {
        if (arr[i] !== magic.charCodeAt(i)) return null;
      }
      var view = new DataView(arr.buffer, arr.byteOffset, arr.byteLength);
      var headerLen = view.getUint32(6, false);
      if (headerLen < 2 || headerLen > VAULT_MAX_HEADER_BYTES || 10 + headerLen > arr.byteLength) {
        return null;
      }
      var jsonStr = new TextDecoder('utf-8', { fatal: true }).decode(arr.subarray(10, 10 + headerLen));
      var header = JSON.parse(jsonStr);
      if (!header || typeof header !== 'object' || header._format !== 'weber_vault_v1') {
        return null;
      }
      return header;
    } catch (_) {
      return null;
    }
  }

  async function toUint8Array(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (typeof Blob !== 'undefined' && data instanceof Blob) {
      return new Uint8Array(await data.arrayBuffer());
    }
    throw new Error('Unsupported binary payload');
  }

  function escapeDriveQuery(val) {
    return String(val || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  }

  async function getValidGoogleToken(forceRefresh) {
    ensureAuthSubscription();
    var userKey = getUserCacheKey();
    if (!forceRefresh && tokenCache.accessToken && tokenCache.userKey === userKey && Date.now() < tokenCache.expiresAt - 60000) {
      return { ok: true, accessToken: tokenCache.accessToken };
    }
    var api = getAuthApi();
    if (!api || typeof api.getGoogleAccessToken !== 'function') {
      return { ok: false, error: 'auth_unavailable' };
    }
    var res = await api.getGoogleAccessToken();
    if (!res || !res.ok || !res.accessToken) {
      clearMemoryCaches();
      return { ok: false, error: (res && res.error) || 'google_token_failed' };
    }
    tokenCache.accessToken = res.accessToken;
    tokenCache.expiresAt = Date.now() + (Number(res.expiresIn || 3600) * 1000);
    tokenCache.userKey = userKey;
    return { ok: true, accessToken: res.accessToken };
  }

  async function driveFetch(url, init, isRetry) {
    var tok = await getValidGoogleToken(Boolean(isRetry));
    if (!tok.ok) {
      var err = new Error(tok.error || 'google_auth_failed');
      err.code = tok.error || 'google_auth_failed';
      throw err;
    }
    var opts = Object.assign({}, init || {});
    var headers = new Headers(opts.headers || {});
    headers.set('Authorization', 'Bearer ' + tok.accessToken);
    opts.headers = headers;

    var res = await fetch(url, opts);
    if (res.status === 401 && !isRetry) {
      tokenCache.accessToken = '';
      tokenCache.expiresAt = 0;
      return driveFetch(url, init, true);
    }
    return res;
  }

  async function findOrCreateDriveFolder(folderName, parentId) {
    var cacheKey = getUserCacheKey() + '::' + (parentId || 'root') + '::' + folderName;
    if (folderIdCache[cacheKey]) return folderIdCache[cacheKey];

    var parentClause = parentId ? ("'" + escapeDriveQuery(parentId) + "' in parents") : "'root' in parents";
    var q = "mimeType='application/vnd.google-apps.folder' and trashed=false and name='" + escapeDriveQuery(folderName) + "' and " + parentClause;
    var listUrl = DRIVE_FILES_API + '?q=' + encodeURIComponent(q) + '&fields=' + encodeURIComponent('files(id,name,modifiedTime)') + '&pageSize=10';
    var listRes = await driveFetch(listUrl, { method: 'GET' });
    if (!listRes.ok) {
      var listErr = new Error('Drive folder query failed (' + listRes.status + ')');
      listErr.status = listRes.status;
      throw listErr;
    }
    var listJson = await listRes.json();
    if (listJson && Array.isArray(listJson.files) && listJson.files.length > 0 && listJson.files[0].id) {
      folderIdCache[cacheKey] = listJson.files[0].id;
      return listJson.files[0].id;
    }

    var meta = {
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder'
    };
    if (parentId) meta.parents = [parentId];
    var createRes = await driveFetch(DRIVE_FILES_API + '?fields=id,name', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(meta)
    });
    if (!createRes.ok) {
      var createErr = new Error('Drive folder create failed (' + createRes.status + ')');
      createErr.status = createRes.status;
      throw createErr;
    }
    var created = await createRes.json();
    folderIdCache[cacheKey] = created.id;
    return created.id;
  }

  async function ensureAppFolder(appId) {
    var cfg = APP_CONFIG[appId];
    if (!cfg) throw new Error('Unknown appId: ' + appId);
    var rootId = await findOrCreateDriveFolder(ROOT_FOLDER_NAME, null);
    return await findOrCreateDriveFolder(cfg.folderName, rootId);
  }

  function invalidateUserFolderCache() {
    var prefix = getUserCacheKey() + '::';
    Object.keys(folderIdCache).forEach(function (k) {
      if (k.indexOf(prefix) === 0) delete folderIdCache[k];
    });
  }

  async function withFolderRetry(appId, fn) {
    var folderId = await ensureAppFolder(appId);
    try {
      return await fn(folderId);
    } catch (err) {
      if (err && err.status === 404) {
        invalidateUserFolderCache();
        folderId = await ensureAppFolder(appId);
        return await fn(folderId);
      }
      throw err;
    }
  }

  function buildMultipartBody(metadata, contentBytes, contentType) {
    var boundary = 'weber_boundary_' + Math.random().toString(36).slice(2);
    var enc = new TextEncoder();
    var metaPart = enc.encode(
      '--' + boundary + '\r\n' +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(metadata) + '\r\n' +
      '--' + boundary + '\r\n' +
      'Content-Type: ' + contentType + '\r\n\r\n'
    );
    var endPart = enc.encode('\r\n--' + boundary + '--');
    var payload = contentBytes instanceof Uint8Array ? contentBytes : enc.encode(String(contentBytes));
    var out = new Uint8Array(metaPart.length + payload.length + endPart.length);
    out.set(metaPart, 0);
    out.set(payload, metaPart.length);
    out.set(endPart, metaPart.length + payload.length);
    return {
      contentType: 'multipart/related; boundary=' + boundary,
      body: out
    };
  }

  async function uploadToDriveResumable(metadata, bytes, mimeType) {
    var initUrl = DRIVE_UPLOAD_API + '?uploadType=resumable&fields=' + encodeURIComponent('id,name,size,modifiedTime,description');
    var startRes = await driveFetch(initUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(bytes.byteLength)
      },
      body: JSON.stringify(metadata)
    });
    if (!startRes.ok) {
      var err = new Error('Drive resumable init failed (' + startRes.status + ')');
      err.status = startRes.status;
      throw err;
    }
    var sessionUri = startRes.headers.get('Location');
    if (!sessionUri) {
      throw new Error('Drive resumable upload missing Location header');
    }
    var putRes = await driveFetch(sessionUri, {
      method: 'PUT',
      headers: {
        'Content-Type': mimeType,
        'Content-Length': String(bytes.byteLength)
      },
      body: bytes
    });
    if (!putRes.ok) {
      var putErr = new Error('Drive resumable chunk PUT failed (' + putRes.status + ')');
      putErr.status = putRes.status;
      throw putErr;
    }
    return await putRes.json();
  }

  var gdriveAdapter = {
    ensureFolder: ensureAppFolder,

    saveJson: async function (appId, fileName, data, opts) {
      var cfg = APP_CONFIG[appId];
      if (!cfg) throw new Error('Unknown appId: ' + appId);
      var jsonStr = JSON.stringify(data, null, 2);
      var encBytes = new TextEncoder().encode(jsonStr);
      var account = sanitizeAccount((opts && opts.account) || getAccountName());

      return await withFolderRetry(appId, async function (folderId) {
        var meta = {
          name: fileName,
          parents: [folderId],
          mimeType: 'application/json',
          appProperties: {
            app: appId,
            account: account
          }
        };
        var created;
        if (encBytes.byteLength > GDRIVE_RESUMABLE_THRESHOLD) {
          created = await uploadToDriveResumable(meta, encBytes, 'application/json');
        } else {
          var mp = buildMultipartBody(meta, encBytes, 'application/json; charset=UTF-8');
          var res = await driveFetch(DRIVE_UPLOAD_API + '?uploadType=multipart&fields=' + encodeURIComponent('id,name,size,modifiedTime'), {
            method: 'POST',
            headers: { 'Content-Type': mp.contentType },
            body: mp.body
          });
          if (!res.ok) {
            var e = new Error('Drive multipart upload failed (' + res.status + ')');
            e.status = res.status;
            throw e;
          }
          created = await res.json();
        }
        return {
          ok: true,
          track: 'google_drive',
          fileId: created.id,
          fileName: created.name || fileName,
          modifiedTime: created.modifiedTime || null,
          size: Number(created.size || encBytes.byteLength)
        };
      });
    },

    loadLatestJson: async function (appId, opts) {
      var cfg = APP_CONFIG[appId];
      if (!cfg) throw new Error('Unknown appId: ' + appId);
      var account = sanitizeAccount((opts && opts.account) || getAccountName());

      return await withFolderRetry(appId, async function (folderId) {
        var q = "'" + escapeDriveQuery(folderId) + "' in parents and trashed=false and mimeType!='application/vnd.google-apps.folder'";
        var listUrl = DRIVE_FILES_API + '?q=' + encodeURIComponent(q) + '&orderBy=' + encodeURIComponent('modifiedTime desc') + '&fields=' + encodeURIComponent('files(id,name,modifiedTime,size)') + '&pageSize=100';
        var listRes = await driveFetch(listUrl, { method: 'GET' });
        if (!listRes.ok) {
          var e = new Error('Drive list failed (' + listRes.status + ')');
          e.status = listRes.status;
          throw e;
        }
        var listJson = await listRes.json();
        var rawFiles = Array.isArray(listJson && listJson.files) ? listJson.files : [];
        var matching = rawFiles.filter(function (f) {
          return f && matchesBackupAccount(f.name, cfg.prefix, account);
        });
        matching.sort(function (a, b) {
          return String(b.name || '').localeCompare(String(a.name || ''));
        });

        if (matching.length === 0) {
          return { ok: false, track: 'google_drive', notFound: true, error: 'no_backup_found' };
        }

        var skippedCorrupt = [];
        var maxTry = Math.min(matching.length, MAX_BACKUP_FILES_TO_TRY);
        for (var i = 0; i < maxTry; i++) {
          var candidate = matching[i];
          var dlRes = await driveFetch(DRIVE_FILES_API + '/' + encodeURIComponent(candidate.id) + '?alt=media', { method: 'GET' });
          if (!dlRes.ok) {
            if (dlRes.status === 404) {
              var err404 = new Error('Drive file disappeared');
              err404.status = 404;
              throw err404;
            }
            skippedCorrupt.push(candidate.name);
            continue;
          }
          var text = await dlRes.text();
          try {
            var parsed = JSON.parse(text);
            return {
              ok: true,
              track: 'google_drive',
              fileId: candidate.id,
              fileName: candidate.name,
              modifiedTime: candidate.modifiedTime || null,
              data: parsed,
              skippedCorrupt: skippedCorrupt
            };
          } catch (_) {
            skippedCorrupt.push(candidate.name);
          }
        }
        return {
          ok: false,
          track: 'google_drive',
          error: 'all_backups_corrupt',
          skippedCorrupt: skippedCorrupt
        };
      });
    },

    vaultList: async function (opts) {
      var account = sanitizeAccount((opts && opts.account) || getAccountName());
      return await withFolderRetry('vault', async function (folderId) {
        var q = "'" + escapeDriveQuery(folderId) + "' in parents and trashed=false and mimeType!='application/vnd.google-apps.folder'";
        var listUrl = DRIVE_FILES_API + '?q=' + encodeURIComponent(q) + '&orderBy=' + encodeURIComponent('modifiedTime desc') + '&fields=' + encodeURIComponent('files(id,name,size,modifiedTime,description,appProperties)') + '&pageSize=100';
        var res = await driveFetch(listUrl, { method: 'GET' });
        if (!res.ok) {
          var e = new Error('Drive vault list failed (' + res.status + ')');
          e.status = res.status;
          throw e;
        }
        var data = await res.json();
        var rawFiles = Array.isArray(data && data.files) ? data.files : [];
        var items = [];
        for (var i = 0; i < rawFiles.length; i++) {
          var f = rawFiles[i];
          if (!f || !/\.vlt$/i.test(String(f.name || ''))) continue;
          var header = null;
          if (typeof f.description === 'string' && f.description.trim()) {
            try {
              var descParsed = JSON.parse(f.description);
              if (descParsed && descParsed._format === 'weber_vault_v1') {
                header = descParsed;
              }
            } catch (_) {}
          }
          if (!header) {
            try {
              var rangeRes = await driveFetch(DRIVE_FILES_API + '/' + encodeURIComponent(f.id) + '?alt=media', {
                method: 'GET',
                headers: { Range: 'bytes=0-16383' }
              });
              if (rangeRes.ok) {
                var buf = await rangeRes.arrayBuffer();
                header = parseWbvltHeaderFromBytes(new Uint8Array(buf));
              }
            } catch (_) {}
          }
          if (!header) continue;
          var fileAcc = sanitizeAccount(header.account).toLowerCase();
          if (account && fileAcc && fileAcc !== account.toLowerCase()) continue;
          items.push({
            fileName: f.name,
            driveFileId: f.id,
            size: Number(f.size || 0),
            mtimeMs: f.modifiedTime ? new Date(f.modifiedTime).getTime() : 0,
            header: header,
            track: 'google_drive'
          });
        }
        return { ok: true, track: 'google_drive', files: items };
      });
    },

    vaultUpload: async function (fileName, bytesOrBlob) {
      var bytes = await toUint8Array(bytesOrBlob);
      var header = parseWbvltHeaderFromBytes(bytes);
      if (!header) {
        throw new Error('Invalid WBVLT1 encrypted container');
      }
      var headerDesc = JSON.stringify(header);
      var account = sanitizeAccount(header.account || getAccountName());

      return await withFolderRetry('vault', async function (folderId) {
        var meta = {
          name: fileName,
          parents: [folderId],
          mimeType: 'application/octet-stream',
          description: headerDesc,
          appProperties: {
            app: 'vault',
            account: account,
            format: 'weber_vault_v1'
          }
        };
        var uploaded;
        if (bytes.byteLength > GDRIVE_RESUMABLE_THRESHOLD) {
          uploaded = await uploadToDriveResumable(meta, bytes, 'application/octet-stream');
        } else {
          var mp = buildMultipartBody(meta, bytes, 'application/octet-stream');
          var res = await driveFetch(DRIVE_UPLOAD_API + '?uploadType=multipart&fields=' + encodeURIComponent('id,name,size,modifiedTime,description'), {
            method: 'POST',
            headers: { 'Content-Type': mp.contentType },
            body: mp.body
          });
          if (!res.ok) {
            var e = new Error('Drive vault multipart upload failed (' + res.status + ')');
            e.status = res.status;
            throw e;
          }
          uploaded = await res.json();
        }
        return {
          ok: true,
          track: 'google_drive',
          fileId: uploaded.id,
          fileName: uploaded.name || fileName,
          size: Number(uploaded.size || bytes.byteLength)
        };
      });
    },

    vaultDownload: async function (fileIdOrName) {
      var fileId = fileIdOrName;
      if (fileIdOrName && fileIdOrName.indexOf('.') !== -1) {
        var listRes = await gdriveAdapter.vaultList();
        var match = (listRes.files || []).find(function (f) { return f.fileName === fileIdOrName; });
        if (!match) return { ok: false, track: 'google_drive', notFound: true, error: 'File not found' };
        fileId = match.driveFileId;
      }
      var res = await driveFetch(DRIVE_FILES_API + '/' + encodeURIComponent(fileId) + '?alt=media', { method: 'GET' });
      if (!res.ok) {
        return { ok: false, track: 'google_drive', notFound: res.status === 404, error: 'Drive download failed (' + res.status + ')' };
      }
      var buf = await res.arrayBuffer();
      return {
        ok: true,
        track: 'google_drive',
        fileId: fileId,
        arrayBuffer: buf,
        bytes: new Uint8Array(buf)
      };
    },

    vaultDelete: async function (fileIdOrName) {
      var fileId = fileIdOrName;
      if (fileIdOrName && fileIdOrName.indexOf('.') !== -1) {
        var listRes = await gdriveAdapter.vaultList();
        var match = (listRes.files || []).find(function (f) { return f.fileName === fileIdOrName; });
        if (!match) return { ok: true, track: 'google_drive', notFound: true };
        fileId = match.driveFileId;
      }
      var res = await driveFetch(DRIVE_FILES_API + '/' + encodeURIComponent(fileId), { method: 'DELETE' });
      if (res.status === 404) return { ok: true, track: 'google_drive', notFound: true };
      if (!res.ok) return { ok: false, track: 'google_drive', error: 'Drive delete failed (' + res.status + ')' };
      return { ok: true, track: 'google_drive', fileId: fileId };
    }
  };

  var oracleAdapter = {
    status: async function () {
      var res = await fetch('/api/private/status', { method: 'GET', credentials: 'same-origin' });
      var data = await res.json().catch(function () { return null; });
      if (!res.ok) return { ok: false, track: 'oracle', status: res.status, error: (data && data.error) || 'oracle_status_failed' };
      return Object.assign({ ok: true, track: 'oracle' }, data);
    },

    saveJson: async function (appId, fileName, data) {
      var cfg = APP_CONFIG[appId];
      if (!cfg || appId === 'vault') throw new Error('Unsupported Oracle backup appId: ' + appId);
      var route = cfg.oracleRoute || appId;
      var postBackup = function (r) {
        return fetch('/api/private/' + encodeURIComponent(r) + '/backup', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fileName: fileName, data: data })
        });
      };
      var res = await postBackup(route);
      var body = await res.json().catch(function () { return null; });
      if (
        res.status === 404 &&
        cfg.oracleFallbackRoute &&
        cfg.oracleFallbackRoute !== route &&
        (!body || String(body.error || '').trim() === 'Not Found')
      ) {
        res = await postBackup(cfg.oracleFallbackRoute);
        body = await res.json().catch(function () { return null; });
      }
      if (!res.ok) {
        throw new Error((body && body.error) || ('Oracle backup failed (' + res.status + ')'));
      }
      return {
        ok: true,
        track: 'oracle',
        fileName: (body && body.fileName) || fileName,
        message: body && body.message
      };
    },

    loadLatestJson: async function (appId) {
      var cfg = APP_CONFIG[appId];
      if (!cfg || appId === 'vault') throw new Error('Unsupported Oracle load appId: ' + appId);
      var route = cfg.oracleRoute || appId;
      var fetchLatest = function (r) {
        return fetch('/api/private/' + encodeURIComponent(r) + '/latest', {
          method: 'GET',
          credentials: 'same-origin'
        });
      };
      var res = await fetchLatest(route);
      var body = await res.json().catch(function () { return null; });
      if (
        res.status === 404 &&
        cfg.oracleFallbackRoute &&
        cfg.oracleFallbackRoute !== route &&
        (!body || String(body.error || '').trim() === 'Not Found')
      ) {
        res = await fetchLatest(cfg.oracleFallbackRoute);
        body = await res.json().catch(function () { return null; });
      }
      if (res.status === 404) {
        var errText = String((body && body.error) || '').trim();
        if (!body || errText === 'Not Found') {
          return { ok: false, track: 'oracle', notFound: false, error: errText || 'oracle_route_not_found' };
        }
        return { ok: false, track: 'oracle', notFound: true, error: errText || 'no_backup_found' };
      }
      if (!res.ok || !body || body.data === undefined) {
        return { ok: false, track: 'oracle', error: (body && body.error) || ('Oracle load failed (' + res.status + ')') };
      }
      return {
        ok: true,
        track: 'oracle',
        fileName: body.fileName,
        data: body.data,
        skippedCorrupt: body.skippedCorrupt || []
      };
    },

    vaultList: async function () {
      var res = await fetch('/api/private/vault/list', {
        method: 'GET',
        credentials: 'same-origin'
      });
      var body = await res.json().catch(function () { return null; });
      if (!res.ok || !body) {
        throw new Error((body && body.error) || ('Oracle vault list failed (' + res.status + ')'));
      }
      return {
        ok: true,
        track: 'oracle',
        files: Array.isArray(body.files) ? body.files : [],
        freeBytes: body.freeBytes,
        maxUploadMb: body.maxUploadMb
      };
    },

    vaultUpload: async function (fileName, bytesOrBlob) {
      var bytes = await toUint8Array(bytesOrBlob);
      var header = parseWbvltHeaderFromBytes(bytes);
      if (!header) {
        throw new Error('Invalid WBVLT1 encrypted container');
      }
      var form = new FormData();
      var blob = new Blob([bytes], { type: 'application/octet-stream' });
      form.append('photo', blob, fileName);

      var res = await fetch('/api/private/vault/upload', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'x-original-name': encodeURIComponent(fileName) },
        body: form
      });
      var body = await res.json().catch(function () { return null; });
      if (!res.ok) {
        throw new Error((body && body.error) || ('Oracle vault upload failed (' + res.status + ')'));
      }
      return {
        ok: true,
        track: 'oracle',
        fileName: (body && body.filename) || fileName,
        duplicate: Boolean(body && body.duplicate)
      };
    },

    vaultDownload: async function (fileName) {
      var res = await fetch('/api/private/vault/file/' + encodeURIComponent(fileName), {
        method: 'GET',
        credentials: 'same-origin'
      });
      if (!res.ok) {
        return {
          ok: false,
          track: 'oracle',
          notFound: res.status === 404,
          error: 'Oracle vault download failed (' + res.status + ')'
        };
      }
      var buf = await res.arrayBuffer();
      return {
        ok: true,
        track: 'oracle',
        fileName: fileName,
        arrayBuffer: buf,
        bytes: new Uint8Array(buf)
      };
    },

    vaultDelete: async function (fileName) {
      var res = await fetch('/api/private/vault/file/' + encodeURIComponent(fileName), {
        method: 'DELETE',
        credentials: 'same-origin'
      });
      var body = await res.json().catch(function () { return null; });
      if (res.status === 404) return { ok: true, track: 'oracle', notFound: true };
      if (!res.ok) {
        return { ok: false, track: 'oracle', error: (body && body.error) || ('Oracle vault delete failed (' + res.status + ')') };
      }
      return { ok: true, track: 'oracle', fileName: fileName };
    }
  };

  function resolveTracks(appId, opts) {
    var allowed = getActiveTracks(appId);
    if (!opts || !Array.isArray(opts.tracks)) return allowed;
    return allowed.filter(function (t) { return opts.tracks.indexOf(t) !== -1; });
  }

  async function syncSaveJson(appId, data, opts) {
    var tracks = resolveTracks(appId, opts);
    if (tracks.length === 0) {
      return { ok: false, error: 'no_active_tracks', tracks: {}, results: [] };
    }
    var account = sanitizeAccount((opts && opts.account) || getAccountName()) || 'default';
    var fileName = (opts && opts.fileName) || buildBackupFileName(appId, account, opts);

    var promises = tracks.map(function (track) {
      var op = track === 'google_drive'
        ? gdriveAdapter.saveJson(appId, fileName, data, opts)
        : oracleAdapter.saveJson(appId, fileName, data);
      return op.then(
        function (val) { return Object.assign({ ok: true, track: track }, val); },
        function (err) { return { ok: false, track: track, error: (err && err.message) || String(err) }; }
      );
    });

    var results = await Promise.all(promises);
    var trackMap = {};
    var anyOk = false;
    var anyFail = false;
    results.forEach(function (r) {
      trackMap[r.track] = r;
      if (r.ok) anyOk = true;
      else anyFail = true;
    });

    return {
      ok: anyOk,
      partial: anyOk && anyFail,
      fileName: fileName,
      tracks: trackMap,
      results: results
    };
  }

  async function syncLoadLatestJson(appId, opts) {
    var tracks = resolveTracks(appId, opts);
    if (tracks.length === 0) {
      return { ok: false, error: 'no_active_tracks', tracks: {} };
    }
    var promises = tracks.map(function (track) {
      var op = track === 'google_drive'
        ? gdriveAdapter.loadLatestJson(appId, opts)
        : oracleAdapter.loadLatestJson(appId);
      return op.then(
        function (val) { return Object.assign({ track: track }, val); },
        function (err) { return { ok: false, track: track, error: (err && err.message) || String(err) }; }
      );
    });

    var results = await Promise.all(promises);
    var trackMap = {};
    var okList = [];
    results.forEach(function (r) {
      trackMap[r.track] = r;
      if (r && r.ok) okList.push(r);
    });

    if (okList.length === 0) {
      var allNotFound = results.every(function (r) { return Boolean(r && r.notFound); });
      return {
        ok: false,
        notFound: allNotFound,
        error: allNotFound ? 'no_backup_found' : 'cloud_load_failed',
        tracks: trackMap
      };
    }

    okList.sort(function (a, b) {
      var ta = extractBackupTimestampMs(a.fileName, a.modifiedTime);
      var tb = extractBackupTimestampMs(b.fileName, b.modifiedTime);
      if (tb !== ta) return tb - ta;
      return String(b.fileName || '').localeCompare(String(a.fileName || ''));
    });

    var winner = okList[0];
    var winnerTs = extractBackupTimestampMs(winner.fileName, winner.modifiedTime);
    var autoHealEnabled = !(opts && opts.autoHeal === false);
    var healTargets = [];

    if (autoHealEnabled && tracks.length > 1) {
      results.forEach(function (r) {
        if (!r || r.track === winner.track) return;
        if (r.notFound) {
          healTargets.push(r.track);
          return;
        }
        if (r.ok) {
          var rTs = extractBackupTimestampMs(r.fileName, r.modifiedTime);
          if (winnerTs > rTs) {
            healTargets.push(r.track);
          }
        }
      });
    }

    var failedTracks = results.filter(function (r) {
      return r && !r.ok && !r.notFound;
    }).map(function (r) { return r.track; });

    var healingPromise = Promise.resolve([]);
    if (healTargets.length > 0) {
      healingPromise = Promise.all(healTargets.map(function (targetTrack) {
        var op = targetTrack === 'google_drive'
          ? gdriveAdapter.saveJson(appId, winner.fileName, winner.data, opts)
          : oracleAdapter.saveJson(appId, winner.fileName, winner.data);
        return op.then(
          function () { return { track: targetTrack, ok: true }; },
          function (err) { return { track: targetTrack, ok: false, error: (err && err.message) || String(err) }; }
        );
      }));
    }

    return {
      ok: true,
      track: winner.track,
      fileName: winner.fileName,
      modifiedTime: winner.modifiedTime || null,
      data: winner.data,
      tracks: trackMap,
      failedTracks: failedTracks,
      autoHealedTracks: healTargets,
      autoHealPendingTracks: healTargets,
      healingPromise: healingPromise
    };
  }

  async function vaultListMerged(opts) {
    var tracks = resolveTracks('vault', opts);
    if (tracks.length === 0) {
      return { ok: false, error: 'no_active_tracks', files: [], tracks: {} };
    }
    var promises = tracks.map(function (track) {
      var op = track === 'google_drive'
        ? gdriveAdapter.vaultList(opts)
        : oracleAdapter.vaultList();
      return op.then(
        function (val) { return Object.assign({ ok: true, track: track }, val); },
        function (err) { return { ok: false, track: track, files: [], error: (err && err.message) || String(err) }; }
      );
    });

    var results = await Promise.all(promises);
    var trackMap = {};
    var mergedMap = Object.create(null);
    var anyOk = false;
    var freeBytes = null;
    var maxUploadMb = null;

    results.forEach(function (r) {
      trackMap[r.track] = r;
      if (r.ok) anyOk = true;
      if (r.track === 'oracle' && r.ok) {
        if (typeof r.freeBytes === 'number') freeBytes = r.freeBytes;
        if (typeof r.maxUploadMb === 'number') maxUploadMb = r.maxUploadMb;
      }
      var list = Array.isArray(r.files) ? r.files : [];
      list.forEach(function (item) {
        if (!item || !item.fileName) return;
        var existing = mergedMap[item.fileName];
        if (!existing) {
          mergedMap[item.fileName] = {
            fileName: item.fileName,
            size: Number(item.size || 0),
            mtimeMs: Number(item.mtimeMs || 0),
            header: item.header || null,
            tracks: [r.track],
            driveFileId: item.driveFileId || null
          };
        } else {
          if (existing.tracks.indexOf(r.track) === -1) existing.tracks.push(r.track);
          if (!existing.driveFileId && item.driveFileId) existing.driveFileId = item.driveFileId;
          if (!existing.header && item.header) existing.header = item.header;
          existing.mtimeMs = Math.max(existing.mtimeMs, Number(item.mtimeMs || 0));
          if (!existing.size && item.size) existing.size = Number(item.size);
        }
      });
    });

    var merged = Object.keys(mergedMap).map(function (k) { return mergedMap[k]; });
    merged.sort(function (a, b) {
      if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
      return String(b.fileName).localeCompare(String(a.fileName));
    });

    return {
      ok: anyOk,
      files: merged,
      tracks: trackMap,
      freeBytes: freeBytes,
      maxUploadMb: maxUploadMb
    };
  }

  async function vaultUploadDual(fileName, bytesOrBlob, opts) {
    var tracks = resolveTracks('vault', opts);
    if (tracks.length === 0) {
      return { ok: false, error: 'no_active_tracks', tracks: {}, results: [] };
    }
    var promises = tracks.map(function (track) {
      var op = track === 'google_drive'
        ? gdriveAdapter.vaultUpload(fileName, bytesOrBlob)
        : oracleAdapter.vaultUpload(fileName, bytesOrBlob);
      return op.then(
        function (val) { return Object.assign({ ok: true, track: track }, val); },
        function (err) { return { ok: false, track: track, error: (err && err.message) || String(err) }; }
      );
    });

    var results = await Promise.all(promises);
    var trackMap = {};
    var anyOk = false;
    var anyFail = false;
    results.forEach(function (r) {
      trackMap[r.track] = r;
      if (r.ok) anyOk = true;
      else anyFail = true;
    });
    return {
      ok: anyOk,
      partial: anyOk && anyFail,
      fileName: fileName,
      tracks: trackMap,
      results: results
    };
  }

  async function vaultDownloadFallback(fileSpec, opts) {
    var tracks = resolveTracks('vault', opts);
    if (tracks.length === 0) {
      return { ok: false, error: 'no_active_tracks' };
    }
    var fileName = typeof fileSpec === 'string' ? fileSpec : (fileSpec && fileSpec.fileName) || '';
    var driveFileId = typeof fileSpec === 'object' && fileSpec ? fileSpec.driveFileId : '';
    var knownTracks = typeof fileSpec === 'object' && fileSpec && Array.isArray(fileSpec.tracks) ? fileSpec.tracks : null;

    var ordered = tracks.slice().sort(function (a, b) {
      if (a === 'oracle' && b !== 'oracle') return -1;
      if (b === 'oracle' && a !== 'oracle') return 1;
      return 0;
    });
    if (knownTracks && knownTracks.length > 0) {
      var presentFirst = ordered.filter(function (t) { return knownTracks.indexOf(t) !== -1; });
      var rest = ordered.filter(function (t) { return knownTracks.indexOf(t) === -1; });
      ordered = presentFirst.concat(rest);
    }

    var errors = [];
    for (var i = 0; i < ordered.length; i++) {
      var track = ordered[i];
      try {
        var r = track === 'google_drive'
          ? await gdriveAdapter.vaultDownload(driveFileId || fileName)
          : await oracleAdapter.vaultDownload(fileName);
        if (r && r.ok) {
          return Object.assign({ fileName: fileName }, r);
        }
        errors.push(track + ': ' + ((r && r.error) || 'failed'));
      } catch (err) {
        errors.push(track + ': ' + ((err && err.message) || String(err)));
      }
    }
    return { ok: false, fileName: fileName, error: errors.join('; ') || 'vault_download_failed' };
  }

  async function vaultDeleteDual(fileSpec, opts) {
    var tracks = resolveTracks('vault', opts);
    if (tracks.length === 0) {
      return { ok: false, error: 'no_active_tracks', tracks: {}, results: [] };
    }
    var fileName = typeof fileSpec === 'string' ? fileSpec : (fileSpec && fileSpec.fileName) || '';
    var driveFileId = typeof fileSpec === 'object' && fileSpec ? fileSpec.driveFileId : '';

    var promises = tracks.map(function (track) {
      var op = track === 'google_drive'
        ? gdriveAdapter.vaultDelete(driveFileId || fileName)
        : oracleAdapter.vaultDelete(fileName);
      return op.then(
        function (val) { return Object.assign({ track: track }, val); },
        function (err) { return { ok: false, track: track, error: (err && err.message) || String(err) }; }
      );
    });

    var results = await Promise.all(promises);
    var trackMap = {};
    var anyOk = false;
    results.forEach(function (r) {
      trackMap[r.track] = r;
      if (r && r.ok) anyOk = true;
    });
    return { ok: anyOk, fileName: fileName, tracks: trackMap, results: results };
  }

  var api = {
    VERSION: STORAGE_ENGINE_VERSION,
    ROOT_FOLDER_NAME: ROOT_FOLDER_NAME,
    APP_CONFIG: APP_CONFIG,
    GDRIVE_RESUMABLE_THRESHOLD: GDRIVE_RESUMABLE_THRESHOLD,
    getActiveTracks: getActiveTracks,
    getAccountName: getAccountName,
    buildBackupFileName: buildBackupFileName,
    parseWbvltHeaderFromBytes: parseWbvltHeaderFromBytes,
    clearCaches: clearMemoryCaches,
    gdrive: gdriveAdapter,
    oracle: oracleAdapter,
    syncSaveJson: syncSaveJson,
    syncLoadLatestJson: syncLoadLatestJson,
    vaultListMerged: vaultListMerged,
    vaultUploadDual: vaultUploadDual,
    vaultDownloadFallback: vaultDownloadFallback,
    vaultDeleteDual: vaultDeleteDual
  };

  if (globalScope) {
    globalScope.WeberCloudStorage = api;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof window !== 'undefined' ? window : this));
