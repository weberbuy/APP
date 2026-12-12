// =========================================================================
// ☁️ EnglishReader 全站統一登入與雙軌雲端同步模組 (v1.4.0)
// 僅同步文章清單、生字本與閱讀偏好；AI API 金鑰嚴格保留於本機 er_ai_config_v1
// =========================================================================
var _erSyncTimer = null;
var _erSyncInFlight = false;
var _erApplyingRemote = false;
var _erLastAuthIdentity = null;
var _erLastSyncSummary = '';

function getErUnifiedAuthState() {
  var authApi = (typeof window !== 'undefined' && window.WeberAuth) ? window.WeberAuth : null;
  var storageApi = (typeof window !== 'undefined' && window.WeberCloudStorage) ? window.WeberCloudStorage : null;
  var authState = (authApi && typeof authApi.getState === 'function') ? authApi.getState() : null;
  var authenticated = Boolean(authState && authState.authenticated);
  if (!authenticated) {
    return {
      authenticated: false,
      tracks: [],
      noScope: false,
      account: '',
      ownerKey: 'anon',
      provider: null,
      authState: authState
    };
  }
  var tracks = (storageApi && typeof storageApi.getActiveTracks === 'function')
    ? storageApi.getActiveTracks('englishreader')
    : [];
  var rawAcc = (storageApi && typeof storageApi.getAccountName === 'function')
    ? storageApi.getAccountName()
    : ((authState.user && (authState.user.account || authState.user.id)) || '');
  var account = String(rawAcc || '').trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'default';
  return {
    authenticated: true,
    tracks: tracks,
    noScope: tracks.length === 0,
    account: account,
    ownerKey: String(authState.provider || 'auth') + ':' + account,
    provider: authState.provider || null,
    authState: authState
  };
}

function formatErTrackNames(tracks) {
  return (tracks || []).map(function (t) {
    return t === 'google_drive' ? '☁️ Google Drive' : (t === 'oracle' ? '🍓 私人伺服器' : t);
  }).join(' ＋ ');
}

function updateErCloudSyncUI(shortLabel, detailText, tone) {
  var btn = document.getElementById('erCloudSyncBtn');
  var iconEl = document.getElementById('erCloudSyncIcon');
  var textEl = document.getElementById('erCloudSyncText');
  var toneIcon = tone === 'ok' ? '🟢' : (tone === 'warn' ? '🟡' : (tone === 'error' ? '🔴' : (tone === 'busy' ? '⏳' : '☁️')));
  if (iconEl) iconEl.textContent = toneIcon;
  if (textEl) textEl.textContent = shortLabel || '雲端同步';
  if (btn) {
    btn.title = detailText || shortLabel || '點擊管理或執行雲端同步';
    btn.setAttribute('data-tone', tone || 'idle');
  }
  if (detailText) _erLastSyncSummary = detailText;
  renderErCloudPanel();
}

function renderErCloudPanel() {
  var badge = document.getElementById('erCloudStatusBadge');
  var desc = document.getElementById('erCloudStatusDesc');
  var syncBtn = document.getElementById('erManualSyncBtn');
  var authBtn = document.getElementById('erManageAuthBtn');
  var u = getErUnifiedAuthState();
  if (!badge || !desc) return;

  if (!u.authenticated) {
    badge.textContent = '本機模式（未登入）';
    badge.setAttribute('data-tone', 'idle');
    desc.textContent = '登入全站帳號後可自動將「我的閱讀清單」、「生字本與 SRS 進度」及「閱讀偏好」雙軌備份至 Google Drive 與私人伺服器（AI API 金鑰僅存本機不上傳）。';
    if (syncBtn) syncBtn.hidden = true;
    if (authBtn) authBtn.textContent = '🔐 立即登入全站帳號';
    return;
  }

  var provLabel = u.provider === 'google' ? 'Google OAuth' : 'Oracle 私人帳號';
  if (u.noScope) {
    badge.textContent = '⛔ 無 EnglishReader 權限';
    badge.setAttribute('data-tone', 'error');
    desc.textContent = '目前以 ' + provLabel + '（帳號：' + u.account + '）登入，但未授予 EnglishReader 雲端儲存權限；資料僅儲存於本機瀏覽器。';
    if (syncBtn) syncBtn.hidden = true;
  } else {
    badge.textContent = '已連線 · ' + provLabel;
    badge.setAttribute('data-tone', 'ok');
    var trackText = formatErTrackNames(u.tracks);
    desc.textContent = '帳號：' + u.account + ' ｜ 同步軌道：' + trackText + (_erLastSyncSummary ? (' ｜ ' + _erLastSyncSummary) : '');
    if (syncBtn) syncBtn.hidden = false;
  }
  if (authBtn) authBtn.textContent = '👤 管理 / 切換帳號';
}

function buildErCloudPayload() {
  return {
    app: 'EnglishReader',
    schemaVersion: 1,
    version: (typeof window !== 'undefined' && window.APP_VERSION) || 'v1.6.0',
    updatedAt: Date.now(),
    articles: Array.isArray(state.articles) ? state.articles.slice(0, 60) : [],
    readArticleIds: Array.isArray(state.readArticleIds) ? state.readArticleIds.slice(0, 500) : [],
    vocab: Array.isArray(state.vocab) ? state.vocab : [],
    prefs: Object.assign({}, state.prefs)
  };
}

function mergeErArticles(localList, remoteList) {
  var map = Object.create(null);
  var addAll = function (arr) {
    (Array.isArray(arr) ? arr : []).forEach(function (a) {
      if (!a || !a.id) return;
      var prev = map[a.id];
      var aTs = Number(a.updatedAt || a.createdAt || 0);
      var pTs = prev ? Number(prev.updatedAt || prev.createdAt || 0) : -1;
      if (!prev || aTs >= pTs) {
        map[a.id] = a;
      }
    });
  };
  addAll(localList);
  addAll(remoteList);
  return Object.keys(map).map(function (k) { return map[k]; }).sort(function (a, b) {
    return Number(b.createdAt || 0) - Number(a.createdAt || 0);
  }).slice(0, 60);
}

function mergeErVocab(localList, remoteList) {
  var merged = Array.isArray(localList) ? localList.slice() : [];
  (Array.isArray(remoteList) ? remoteList : []).forEach(function (rv) {
    if (!rv || !rv.word) return;
    var norm = typeof normalizeWord === 'function' ? normalizeWord(rv.word) : String(rv.word).toLowerCase();
    var idx = merged.findIndex(function (lv) {
      var lNorm = typeof normalizeWord === 'function' ? normalizeWord(lv.word) : String(lv.word || '').toLowerCase();
      return lNorm === norm;
    });
    if (idx === -1) {
      merged.push(rv);
    } else {
      var lv = merged[idx];
      var lRep = Number((lv.srs && lv.srs.repetitions) || 0);
      var rRep = Number((rv.srs && rv.srs.repetitions) || 0);
      var lTs = Number(lv.updatedAt || lv.createdAt || 0);
      var rTs = Number(rv.updatedAt || rv.createdAt || 0);
      if (rRep > lRep || (rRep === lRep && rTs > lTs)) {
        merged[idx] = rv;
      }
    }
  });
  return merged;
}

function applyErRemotePayload(data, replaceMode) {
  if (!data || typeof data !== 'object') return { localHadNewerData: false };
  var remoteArticles = Array.isArray(data.articles) ? data.articles : [];
  var remoteVocab = Array.isArray(data.vocab) ? data.vocab : [];
  var remoteReadIds = Array.isArray(data.readArticleIds) ? data.readArticleIds.filter(Boolean) : [];
  var localHadNewerData = false;
  _erApplyingRemote = true;
  try {
    if (replaceMode) {
      state.articles = remoteArticles.slice(0, 60);
      state.vocab = remoteVocab.slice();
      state.readArticleIds = remoteReadIds.slice(0, 500);
    } else {
      var mergedArticles = mergeErArticles(state.articles, remoteArticles);
      var mergedVocab = mergeErVocab(state.vocab, remoteVocab);
      var localRead = Array.isArray(state.readArticleIds) ? state.readArticleIds : [];
      var readSeen = Object.create(null);
      var mergedReadIds = [];
      localRead.concat(remoteReadIds).forEach(function (id) {
        if (!id || readSeen[id]) return;
        readSeen[id] = true;
        mergedReadIds.push(id);
      });
      if (mergedArticles.length > remoteArticles.length || mergedVocab.length > remoteVocab.length || mergedReadIds.length > remoteReadIds.length) {
        localHadNewerData = true;
      } else {
        // 檢查本機是否有比雲端更新的 SRS 複習進度
        for (var i = 0; i < mergedVocab.length; i++) {
          var mv = mergedVocab[i];
          var mNorm = typeof normalizeWord === 'function' ? normalizeWord(mv.word) : String(mv.word || '').toLowerCase();
          var rv = remoteVocab.find(function (x) {
            var rNorm = typeof normalizeWord === 'function' ? normalizeWord(x.word) : String(x.word || '').toLowerCase();
            return rNorm === mNorm;
          });
          if (!rv) { localHadNewerData = true; break; }
          var mRep = Number((mv.srs && mv.srs.repetitions) || 0);
          var rRep = Number((rv.srs && rv.srs.repetitions) || 0);
          var mTs = Number(mv.updatedAt || mv.createdAt || 0);
          var rTs = Number(rv.updatedAt || rv.createdAt || 0);
          if (mRep > rRep || mTs > rTs) { localHadNewerData = true; break; }
        }
      }
      state.articles = mergedArticles;
      state.vocab = mergedVocab;
      state.readArticleIds = mergedReadIds.slice(0, 500);
    }
    if (data.prefs && typeof data.prefs === 'object') {
      state.prefs = Object.assign({}, state.prefs, data.prefs);
    }
    erStore.set('articles_v1', JSON.stringify(state.articles.slice(0, 60)));
    erStore.set('read_articles_v1', JSON.stringify(state.readArticleIds));
    erStore.set('vocab_v1', JSON.stringify(state.vocab));
    erStore.set('reader_prefs_v1', JSON.stringify(state.prefs));
  } finally {
    _erApplyingRemote = false;
  }
  if (typeof updateDueBadge === 'function') updateDueBadge();
  if (typeof applyTypographyPrefs === 'function') applyTypographyPrefs();
  if (typeof renderTldrBookshelf === 'function') renderTldrBookshelf();
  if (typeof renderMyArticles === 'function') renderMyArticles();
  if (typeof refreshVocabViews === 'function') refreshVocabViews();
  return { localHadNewerData: localHadNewerData };
}

function scheduleErCloudSync() {
  if (_erApplyingRemote) return;
  var u = getErUnifiedAuthState();
  if (!u.authenticated || u.noScope) return;
  if (_erSyncTimer) clearTimeout(_erSyncTimer);
  _erSyncTimer = setTimeout(function () {
    _erSyncTimer = null;
    pushErToCloud({ silent: true });
  }, 2500);
}

async function pushErToCloud(opts) {
  var silent = Boolean(opts && opts.silent);
  var u = getErUnifiedAuthState();
  if (!u.authenticated || u.noScope || !window.WeberCloudStorage) {
    return { ok: false, skipped: true };
  }
  if (_erSyncInFlight) return { ok: false, busy: true };
  _erSyncInFlight = true;
  updateErCloudSyncUI('同步中...', '正在上傳閱讀清單與生字進度...', 'busy');
  try {
    var payload = buildErCloudPayload();
    var res = await window.WeberCloudStorage.syncSaveJson('englishreader', payload, {
      account: u.account,
      bracketAccount: false
    });
    erStore.set('cloud_owner_id', u.ownerKey);
    if (res && res.ok) {
      var timeStr = new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
      if (res.partial) {
        updateErCloudSyncUI('部分已同步', '部分軌道同步完成 (' + timeStr + ')', 'warn');
        if (!silent && typeof showToast === 'function') showToast('🟡 部分雲端軌道已備份完成');
      } else {
        updateErCloudSyncUI('已同步', '已同步至 ' + formatErTrackNames(u.tracks) + ' (' + timeStr + ')', 'ok');
        if (!silent && typeof showToast === 'function') showToast('🟢 EnglishReader 雲端雙軌同步完成');
      }
      return res;
    }
    updateErCloudSyncUI('同步異常', '雲端上傳失敗，資料仍安全保留於本機', 'error');
    if (!silent && typeof showToast === 'function') showToast('⚠️ 雲端同步失敗，資料仍保留於本機');
    return res || { ok: false };
  } catch (err) {
    updateErCloudSyncUI('同步異常', '雲端上傳失敗：' + (err && err.message ? err.message : String(err)), 'error');
    if (!silent && typeof showToast === 'function') showToast('⚠️ 雲端同步異常：' + (err && err.message ? err.message : err));
    return { ok: false, error: err && err.message };
  } finally {
    _erSyncInFlight = false;
  }
}

async function syncErFromCloud(opts) {
  var silent = Boolean(opts && opts.silent);
  var replaceLocal = Boolean(opts && opts.replaceLocal);
  var u = getErUnifiedAuthState();
  if (!u.authenticated) {
    updateErCloudSyncUI('未登入', '目前為本機離線模式，點擊登入啟用雲端同步', 'idle');
    return { ok: false, skipped: true };
  }
  if (u.noScope) {
    updateErCloudSyncUI('無權限', '此帳號未授權 EnglishReader 雲端空間，僅存本機', 'error');
    return { ok: false, skipped: true };
  }
  if (!window.WeberCloudStorage || typeof window.WeberCloudStorage.syncLoadLatestJson !== 'function') {
    return { ok: false, skipped: true };
  }
  if (_erSyncInFlight) return { ok: false, busy: true };
  _erSyncInFlight = true;
  updateErCloudSyncUI('載入中...', '正在檢查雲端最新備份...', 'busy');

  try {
    var res = await window.WeberCloudStorage.syncLoadLatestJson('englishreader', {
      account: u.account,
      autoHeal: true
    });

    if (res && res.ok && res.data) {
      var applyInfo = applyErRemotePayload(res.data, replaceLocal);
      erStore.set('cloud_owner_id', u.ownerKey);

      var failedTracks = Array.isArray(res.failedTracks) ? res.failedTracks : [];
      var pendingHeal = Array.isArray(res.autoHealPendingTracks) ? res.autoHealPendingTracks : [];
      if (pendingHeal.length > 0 && res.healingPromise && typeof res.healingPromise.then === 'function') {
        updateErCloudSyncUI('補齊中...', '正在自動補齊 ' + formatErTrackNames(pendingHeal) + '...', 'busy');
        var healResults = await res.healingPromise.catch(function () { return []; });
        var healedOk = healResults.filter(function (x) { return x && x.ok; }).map(function (x) { return x.track; });
        var healedFail = healResults.filter(function (x) { return x && !x.ok; }).map(function (x) { return x.track; });
        var allFailed = failedTracks.concat(healedFail);
        if (allFailed.length > 0) {
          updateErCloudSyncUI('部分異常', '已載入最新備份，但 ' + formatErTrackNames(allFailed) + ' 尚未補齊', 'warn');
        } else if (healedOk.length > 0) {
          updateErCloudSyncUI('已同步', '已同步最新（自動補齊 ' + formatErTrackNames(healedOk) + '）', 'ok');
        } else {
          updateErCloudSyncUI('已同步', '已同步最新（' + formatErTrackNames(u.tracks) + '）', 'ok');
        }
      } else if (failedTracks.length > 0) {
        updateErCloudSyncUI('部分異常', '已載入雲端備份，但 ' + formatErTrackNames(failedTracks) + ' 暫時無法連線', 'warn');
      } else {
        updateErCloudSyncUI('已同步', '已同步最新（' + formatErTrackNames(u.tracks) + '）', 'ok');
      }
      if (!replaceLocal && applyInfo && applyInfo.localHadNewerData) {
        // 本機合併後有比雲端更多或更新的生字/文章，立即自動回寫雲端，確保其他裝置同步取得完整聯集
        _erSyncInFlight = false;
        await pushErToCloud({ silent: silent });
      } else if (!silent && typeof showToast === 'function') {
        showToast('🟢 已從雲端同步最新閱讀清單與生字進度');
      }
      return res;
    }

    if (res && res.notFound) {
      erStore.set('cloud_owner_id', u.ownerKey);
      var hasLocalData = (Array.isArray(state.articles) && state.articles.length > 0) || (Array.isArray(state.vocab) && state.vocab.length > 0);
      if (hasLocalData && !replaceLocal) {
        _erSyncInFlight = false;
        return await pushErToCloud({ silent: silent });
      }
      updateErCloudSyncUI('已就緒', '雲端尚無舊備份，後續新增生字或文章將自動同步', 'ok');
      return { ok: true, empty: true };
    }

    updateErCloudSyncUI('連線異常', '無法連線雲端備份，暫以本機資料運作', 'warn');
    return res || { ok: false };
  } catch (err) {
    updateErCloudSyncUI('連線異常', '雲端同步失敗：' + (err && err.message ? err.message : String(err)), 'warn');
    return { ok: false, error: err && err.message };
  } finally {
    _erSyncInFlight = false;
  }
}

async function manualErCloudSync() {
  var u = getErUnifiedAuthState();
  if (!u.authenticated) {
    if (window.WeberAuth && typeof window.WeberAuth.openLoginModal === 'function') {
      window.WeberAuth.openLoginModal();
    }
    return;
  }
  if (u.noScope) {
    if (typeof showToast === 'function') showToast('⛔ 目前帳號無 EnglishReader 雲端權限');
    return;
  }
  var loadRes = await syncErFromCloud({ silent: true, replaceLocal: false });
  if (loadRes && loadRes.ok) {
    await pushErToCloud({ silent: false });
  } else {
    await pushErToCloud({ silent: false });
  }
}

function handleErSyncBadgeClick() {
  var u = getErUnifiedAuthState();
  if (!u.authenticated) {
    if (window.WeberAuth && typeof window.WeberAuth.openLoginModal === 'function') {
      window.WeberAuth.openLoginModal();
    } else if (typeof openSettingsDialog === 'function') {
      openSettingsDialog();
    }
    return;
  }
  manualErCloudSync();
}

function handleErAuthStateChange(authState) {
  var u = getErUnifiedAuthState();
  var prevOwner = _erLastAuthIdentity || erStore.get('cloud_owner_id', '');
  var nextOwner = u.ownerKey;
  var switchedToDifferentAccount = Boolean(
    u.authenticated &&
    prevOwner &&
    prevOwner !== 'anon' &&
    prevOwner !== nextOwner
  );
  _erLastAuthIdentity = nextOwner;

  if (!u.authenticated) {
    if (_erSyncTimer) { clearTimeout(_erSyncTimer); _erSyncTimer = null; }
    updateErCloudSyncUI('未登入', '目前為本機離線模式，點擊登入啟用雲端同步', 'idle');
    return;
  }

  if (u.noScope) {
    updateErCloudSyncUI('無權限', '此帳號未授權 EnglishReader 雲端空間，僅存本機', 'error');
    return;
  }

  if (switchedToDifferentAccount) {
    // 切換至不同帳號時先清空本機舊帳號閱讀清單與生字本，避免跨帳號混雜
    _erApplyingRemote = true;
    try {
      state.articles = [];
      state.vocab = [];
      erStore.set('articles_v1', '[]');
      erStore.set('vocab_v1', '[]');
    } finally {
      _erApplyingRemote = false;
    }
    if (typeof updateDueBadge === 'function') updateDueBadge();
    if (typeof renderMyArticles === 'function') renderMyArticles();
    if (typeof refreshVocabViews === 'function') refreshVocabViews();
  }

  syncErFromCloud({ silent: true, replaceLocal: switchedToDifferentAccount });
}

async function initErCloudSync() {
  renderErCloudPanel();
  if (typeof window === 'undefined' || !window.WeberAuth) {
    updateErCloudSyncUI('本機模式', '離線本機儲存運作中', 'idle');
    return;
  }
  try {
    if (typeof window.WeberAuth.mount === 'function') {
      window.WeberAuth.mount('#weberAuthMount', { compact: true });
    }
    if (typeof window.WeberAuth.onChange === 'function') {
      window.WeberAuth.onChange(handleErAuthStateChange);
    }
    if (typeof window.WeberAuth.ready === 'function') {
      await window.WeberAuth.ready();
    }
    var u = getErUnifiedAuthState();
    var storedOwner = erStore.get('cloud_owner_id', '');
    var switched = Boolean(u.authenticated && storedOwner && storedOwner !== 'anon' && storedOwner !== u.ownerKey);
    _erLastAuthIdentity = u.ownerKey;
    if (u.authenticated && !u.noScope) {
      if (switched) {
        _erApplyingRemote = true;
        try {
          state.articles = [];
          state.vocab = [];
          erStore.set('articles_v1', '[]');
          erStore.set('vocab_v1', '[]');
        } finally {
          _erApplyingRemote = false;
        }
        if (typeof updateDueBadge === 'function') updateDueBadge();
        if (typeof renderMyArticles === 'function') renderMyArticles();
        if (typeof refreshVocabViews === 'function') refreshVocabViews();
      }
      await syncErFromCloud({ silent: true, replaceLocal: switched });
    } else if (u.authenticated && u.noScope) {
      updateErCloudSyncUI('無權限', '此帳號未授權 EnglishReader 雲端空間，僅存本機', 'error');
    } else {
      updateErCloudSyncUI('未登入', '目前為本機離線模式，點擊登入啟用雲端同步', 'idle');
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      var _erHiddenAt = 0;
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden') {
          _erHiddenAt = Date.now();
        } else if (document.visibilityState === 'visible') {
          if (_erHiddenAt > 0 && (Date.now() - _erHiddenAt) >= 10000) {
            _erHiddenAt = 0;
            var cur = getErUnifiedAuthState();
            if (cur.authenticated && !cur.noScope) {
              syncErFromCloud({ silent: true, replaceLocal: false });
            }
          }
        }
      });
    }
  } catch (e) {
    updateErCloudSyncUI('本機模式', '雲端登入初始化略過，使用本機儲存', 'idle');
  }
}
