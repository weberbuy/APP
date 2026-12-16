// =========================================================================
// 4. TLDR 每日書架、站內載入全文與匯入文章
// =========================================================================
var lastTldrCheckAt = 0;
var isRefreshingTldr = false;
var _tldrVisibilityBound = false;

function formatTldrSyncTime(isoStr) {
  if (!isoStr) return '';
  var d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return String(isoStr).slice(0, 10);
  try {
    return new Intl.DateTimeFormat('zh-TW', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(d);
  } catch (e) {
    return String(isoStr).slice(0, 10);
  }
}

function getLatestTldrIssueDate(feed) {
  var editions = (feed && Array.isArray(feed.editions)) ? feed.editions : [];
  var latest = '';
  for (var i = 0; i < editions.length; i++) {
    var issues = Array.isArray(editions[i].issues) ? editions[i].issues : [];
    for (var j = 0; j < issues.length; j++) {
      var d = issues[j] && issues[j].date ? String(issues[j].date) : '';
      if (d && d > latest) latest = d;
    }
  }
  return latest;
}

async function loadTldrFeed(options) {
  var force = Boolean(options && options.force);
  var prevUpdatedAt = (state.tldrFeed && state.tldrFeed.updatedAt) || '';
  var prevLatestDate = getLatestTldrIssueDate(state.tldrFeed);
  var ok = false;
  var changed = false;
  try {
    var url = force ? ('./data/tldr_feed.json?t=' + Date.now()) : './data/tldr_feed.json';
    var res = await fetch(url, { cache: force ? 'reload' : 'no-cache' });
    if (res && res.ok) {
      var data = await res.json();
      if (data && Array.isArray(data.editions) && data.editions.length > 0) {
        var nextLatestDate = getLatestTldrIssueDate(data);
        var nextUpdatedAt = data.updatedAt || '';
        changed = Boolean(
          (nextLatestDate && nextLatestDate !== prevLatestDate) ||
          (nextUpdatedAt && nextUpdatedAt !== prevUpdatedAt)
        );
        var prevActiveEd = getActiveEdition();
        var prevNewestInEd = (prevActiveEd && Array.isArray(prevActiveEd.issues) && prevActiveEd.issues[0])
          ? prevActiveEd.issues[0].date : '';
        var wasViewingNewest = !state.activeIssueDate || state.activeIssueDate === prevNewestInEd;

        state.tldrFeed = data;
        lastTldrCheckAt = Date.now();
        ok = true;

        var nextActiveEd = getActiveEdition();
        var nextNewestInEd = (nextActiveEd && Array.isArray(nextActiveEd.issues) && nextActiveEd.issues[0])
          ? nextActiveEd.issues[0].date : '';
        if (wasViewingNewest && nextNewestInEd && nextNewestInEd !== prevNewestInEd) {
          state.activeIssueDate = '';
        }
      }
    }
  } catch (e) {}
  renderTldrBookshelf();
  return {
    ok: ok,
    changed: changed,
    latestDate: getLatestTldrIssueDate(state.tldrFeed),
    updatedAt: (state.tldrFeed && state.tldrFeed.updatedAt) || ''
  };
}

async function refreshTldrFeedManual() {
  if (isRefreshingTldr) return;
  isRefreshingTldr = true;
  var btn = typeof document !== 'undefined' ? document.getElementById('refreshTldrBtn') : null;
  var labelSpan = btn ? btn.querySelector('span:last-child') : null;
  if (btn) btn.setAttribute('aria-disabled', 'true');
  if (labelSpan) labelSpan.textContent = '更新中...';
  try {
    var res = await loadTldrFeed({ force: true });
    if (typeof showToast === 'function') {
      if (res.ok && res.changed) {
        showToast('✅ 已更新 TLDR 書架（最新期數 ' + (res.latestDate || '最新') + '）');
      } else if (res.ok) {
        showToast('已是最新期數（' + (res.latestDate || '無') + '；TLDR 美國週一至週五出刊）');
      } else {
        showToast('⚠️ 無法連線取得最新期數，目前顯示快取內容');
      }
    }
  } finally {
    isRefreshingTldr = false;
    if (btn) btn.setAttribute('aria-disabled', 'false');
    if (labelSpan) labelSpan.textContent = '刷新書架';
  }
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !_tldrVisibilityBound) {
  _tldrVisibilityBound = true;
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible' || isRefreshingTldr) return;
    if (Date.now() - lastTldrCheckAt > 30 * 60 * 1000) {
      loadTldrFeed({ force: false });
    }
  });
}

function getActiveEdition() {
  var eds = (state.tldrFeed && state.tldrFeed.editions) || [];
  return eds.find(function (e) { return e.id === state.activeEditionId; }) || eds[0] || null;
}
function getActiveIssue() {
  var ed = getActiveEdition();
  if (!ed || !Array.isArray(ed.issues) || !ed.issues.length) return null;
  return ed.issues.find(function (iss) { return iss.date === state.activeIssueDate; }) || ed.issues[0];
}

function renderTldrBookshelf() {
  var strip = document.getElementById('tldrEditionStrip');
  var sel = document.getElementById('tldrIssueSelect');
  var listEl = document.getElementById('tldrFeedList');
  var updatedEl = document.getElementById('tldrUpdatedLabel');
  if (!strip || !sel || !listEl) return;

  var latestDate = getLatestTldrIssueDate(state.tldrFeed);
  var syncText = formatTldrSyncTime(state.tldrFeed && state.tldrFeed.updatedAt);
  var statusParts = [];
  if (latestDate) statusParts.push('最新 ' + latestDate);
  if (syncText) statusParts.push('同步 ' + syncText);
  var statusPrefix = statusParts.join(' · ');
  if (updatedEl && statusPrefix) updatedEl.textContent = statusPrefix + '（平日出刊）';

  var editions = state.tldrFeed.editions || [];
  var activeEd = getActiveEdition();
  if (activeEd) state.activeEditionId = activeEd.id;

  strip.innerHTML = editions.map(function (ed) {
    return '<button type="button" class="edition-pill" aria-pressed="' + (ed.id === state.activeEditionId) + '" onclick="selectTldrEdition(\'' + escapeHtml(ed.id) + '\')">' + escapeHtml(ed.name) + '</button>';
  }).join('');

  if (!activeEd || !activeEd.issues.length) {
    sel.innerHTML = '<option value="">尚無期數</option>';
    listEl.innerHTML = '<div class="card empty-state">目前沒有可顯示的 TLDR 電子報內容。</div>';
    return;
  }

  var activeIssue = getActiveIssue();
  state.activeIssueDate = activeIssue.date;
  sel.innerHTML = activeEd.issues.map(function (iss) {
    return '<option value="' + escapeHtml(iss.date) + '"' + (iss.date === activeIssue.date ? ' selected' : '') + '>' + escapeHtml(iss.date) + '（' + iss.items.length + ' 則）</option>';
  }).join('');

  var visible = filterTldrItems(activeIssue.items, state.showSponsors);
  if (!visible.length) {
    if (updatedEl && statusPrefix) updatedEl.textContent = statusPrefix + '（平日出刊）';
    listEl.innerHTML = '<div class="card empty-state">此期無非贊助文章，可勾選「顯示贊助項目」查看全部。</div>';
    return;
  }
  var readFn = typeof isArticleRead === 'function' ? isArticleRead : function () { return false; };
  var unreadCount = visible.filter(function (it) { return !readFn('tldr_' + it.id); }).length;
  if (updatedEl) {
    var prefix = statusPrefix ? (statusPrefix + ' · ') : '';
    updatedEl.textContent = prefix + '未讀 ' + unreadCount + ' / ' + visible.length + '（平日出刊）';
  }
  var sortedVisible = visible.slice().sort(function (a, b) {
    var aRead = readFn('tldr_' + a.id) ? 1 : 0;
    var bRead = readFn('tldr_' + b.id) ? 1 : 0;
    return aRead - bRead;
  });
  listEl.innerHTML = sortedVisible.map(function (item) {
    var readKey = 'tldr_' + item.id;
    var isRead = readFn(readKey);
    var safeUrl = /^https?:\/\//i.test(item.url || '') ? escapeHtml(item.url) : '';
    return '<article class="card story-card' + (isRead ? ' is-read' : '') + '"><div>' +
      '<div class="story-meta"><span class="tag-chip is-accent">' + escapeHtml(item.section || 'Top Stories') + '</span>' +
      (item.readTime ? '<span class="tag-chip">' + escapeHtml(item.readTime) + '</span>' : '') +
      (item.isSponsor ? '<span class="tag-chip">Sponsor</span>' : '') +
      (isRead ? '<span class="tag-chip is-read-badge">✓ 已讀</span>' : '') + '</div>' +
      '<h3 class="story-title">' + escapeHtml(item.title) + '</h3>' +
      '<p class="story-summary">' + escapeHtml(item.summary || '') + '</p></div>' +
      '<div class="card-actions"><button type="button" class="btn-primary" onclick="openTldrStory(\'' + escapeHtml(item.id) + '\')">' + (isRead ? '重讀這則' : '點讀這則') + '</button>' +
      (safeUrl ? '<a href="' + safeUrl + '" target="_blank" rel="noopener noreferrer" class="btn-secondary">原文 ↗</a>' : '') +
      '<button type="button" class="btn-secondary" onclick="toggleArticleReadState(\'' + escapeHtml(readKey) + '\')">' + (isRead ? '標為未讀' : '✓ 標為已讀') + '</button>' +
      '</div></article>';
  }).join('');
}

function selectTldrEdition(edId) { state.activeEditionId = edId; state.activeIssueDate = ''; renderTldrBookshelf(); }
function onTldrIssueChange() { var s = document.getElementById('tldrIssueSelect'); if (s) { state.activeIssueDate = s.value; renderTldrBookshelf(); } }
function onTldrSponsorChange() { var c = document.getElementById('tldrSponsorToggle'); state.showSponsors = Boolean(c && c.checked); renderTldrBookshelf(); }

function openTldrStory(itemId) {
  var iss = getActiveIssue(); var ed = getActiveEdition();
  if (!iss) return;
  var item = iss.items.find(function (x) { return x.id === itemId; });
  if (!item) return;
  var summaryList = (Array.isArray(item.paragraphs) && item.paragraphs.length) ? item.paragraphs.slice() : [item.summary || ''];
  openArticleInReader({
    id: 'tldr_' + item.id, title: item.title, source: (ed ? ed.name : 'TLDR') + ' · ' + iss.date,
    sourceUrl: item.url || iss.issueUrl || '',
    paragraphs: summaryList,
    summaryParagraphs: summaryList.slice(),
    viewMode: 'summary',
    createdAt: Date.now()
  }, true);
}

function openWholeTldrIssue() {
  var iss = getActiveIssue(); var ed = getActiveEdition();
  if (!iss) return;
  var items = filterTldrItems(iss.items, state.showSponsors);
  if (!items.length) { showToast('此期沒有可匯入的文章'); return; }
  var paragraphs = [];
  items.forEach(function (it) {
    paragraphs.push('[' + (it.section || 'Story') + '] ' + it.title);
    (it.paragraphs || [it.summary || '']).forEach(function (p) { if (p) paragraphs.push(p); });
  });
  openArticleInReader({
    id: 'tldr_issue_' + (ed ? ed.id : 'tldr') + '_' + iss.date,
    title: (ed ? ed.name : 'TLDR') + ' 全期精選（' + iss.date + '）',
    source: 'TLDR 全期合併', sourceUrl: iss.issueUrl || '', paragraphs: paragraphs, createdAt: Date.now()
  }, true);
}

function renderMyArticles() {
  var listEl = document.getElementById('myArticlesList');
  var countEl = document.getElementById('myArticlesCountLabel');
  if (!listEl) return;
  var readFn = typeof isArticleRead === 'function' ? isArticleRead : function () { return false; };
  var unreadCount = state.articles.filter(function (a) { return !readFn(a.id); }).length;
  if (countEl) countEl.textContent = state.articles.length + ' 篇已儲存' + (state.articles.length ? ' · 未讀 ' + unreadCount + ' 篇' : '');
  if (!state.articles.length) {
    listEl.innerHTML = '<div class="card empty-state" style="grid-column:1/-1;">還沒有自訂匯入文章，可點上方「從剪貼簿開讀」或打開任何一篇 TLDR 開始！</div>';
    return;
  }
  var sortedArticles = state.articles.slice().sort(function (a, b) {
    var aRead = readFn(a.id) ? 1 : 0;
    var bRead = readFn(b.id) ? 1 : 0;
    return aRead - bRead;
  });
  listEl.innerHTML = sortedArticles.map(function (art) {
    var isRead = readFn(art.id);
    var vocabCount = state.vocab.filter(function (v) { return v.articleId === art.id; }).length;
    var preview = (art.paragraphs && art.paragraphs[0]) ? art.paragraphs[0] : '';
    var dateLabel = new Date(art.createdAt || Date.now()).toLocaleDateString('zh-TW');
    return '<article class="card story-card' + (isRead ? ' is-read' : '') + '"><div>' +
      '<div class="story-meta"><span class="tag-chip is-accent">' + escapeHtml(art.source || '文章') + '</span>' +
      '<span class="tag-chip">' + escapeHtml(dateLabel) + '</span><span class="tag-chip">已存 ' + vocabCount + ' 字</span>' +
      (art.fullTextParagraphs && art.fullTextParagraphs.length ? '<span class="tag-chip">含全文</span>' : '') +
      (isRead ? '<span class="tag-chip is-read-badge">✓ 已讀</span>' : '') + '</div>' +
      '<h3 class="story-title">' + escapeHtml(art.title) + '</h3>' +
      '<p class="story-summary">' + escapeHtml(preview) + '</p></div>' +
      '<div class="card-actions"><button type="button" class="btn-primary" onclick="openSavedArticle(\'' + escapeHtml(art.id) + '\')">' + (isRead ? '重讀文章' : '繼續閱讀') + '</button>' +
      '<button type="button" class="btn-secondary" onclick="toggleArticleReadState(\'' + escapeHtml(art.id) + '\')">' + (isRead ? '標為未讀' : '✓ 標為已讀') + '</button>' +
      '<button type="button" class="btn-danger-soft" onclick="deleteSavedArticle(\'' + escapeHtml(art.id) + '\')">刪除</button></div></article>';
  }).join('');
}

function openSavedArticle(artId) { var a = state.articles.find(function (x) { return x.id === artId; }); if (a) openArticleInReader(a, false); }
function deleteSavedArticle(artId) { state.articles = state.articles.filter(function (x) { return x.id !== artId; }); saveArticles(); renderMyArticles(); showToast('已從閱讀清單移除'); }
function saveArticleToLibrary(article) {
  var idx = state.articles.findIndex(function (a) { return a.id === article.id; });
  if (idx >= 0) state.articles[idx] = Object.assign({}, state.articles[idx], article);
  else state.articles.unshift(article);
  saveArticles(); renderMyArticles();
}
function openImportDialog() { openDialogSafe('importDialog'); }

function extractImportedText(raw) {
  var cleaned = String(raw || '').trim();
  if (/<[a-z][\s\S]*>/i.test(cleaned)) {
    try { var doc = new DOMParser().parseFromString(cleaned, 'text/html'); if (doc.body && doc.body.textContent) cleaned = doc.body.textContent; } catch (e) {}
  }
  var lines = cleaned.replace(/\r\n/g, '\n').split(/\n{2,}/).map(function (x) { return x.replace(/\s+/g, ' ').trim(); }).filter(Boolean);
  var title = '英文閱讀文章';
  if (lines.length > 1 && lines[0].length <= 120) title = lines.shift();
  else if (lines.length === 1) title = lines[0].split(/(?<=[.!?])\s+/)[0].slice(0, 72);
  return { title: title, paragraphs: lines.length ? lines : [cleaned], url: '' };
}

async function quickImportFromClipboard() {
  if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.readText !== 'function') {
    openImportDialog(); showToast('瀏覽器未開放剪貼簿快捷讀取，請手動貼上'); return;
  }
  try {
    var text = (await navigator.clipboard.readText() || '').trim();
    if (!text) { openImportDialog(); showToast('剪貼簿目前是空的，請貼上英文文章'); return; }
    var parsed = extractImportedText(text);
    openArticleInReader({ id: 'clip_' + Date.now(), title: parsed.title, source: '剪貼簿 / Email', sourceUrl: '', paragraphs: parsed.paragraphs, createdAt: Date.now() }, true);
    showToast('已匯入剪貼簿文章，點擊任意單字即可查閱發音');
  } catch (e) { openImportDialog(); showToast('請授權剪貼簿或直接於此貼上文章'); }
}

async function fetchArticleFromUrl() {
  var urlInput = document.getElementById('importUrlInput');
  var btn = document.getElementById('fetchUrlBtn');
  var rawUrl = (urlInput && urlInput.value || '').trim();
  if (!/^https?:\/\//i.test(rawUrl)) { showToast('請輸入有效的 http/https 網址'); return; }
  if (btn) { btn.disabled = true; btn.textContent = '擷取中...'; }
  try {
    var extracted = await extractFullArticleFromUrl(rawUrl);
    if (extracted.title) document.getElementById('importTitleInput').value = extracted.title;
    document.getElementById('importBodyInput').value = extracted.paragraphs.join('\n\n');
    document.getElementById('importSourceSelect').value = 'Web';
    showToast('已擷取網頁正文（' + extracted.paragraphs.length + ' 段），按「儲存並開讀」');
  } catch (err) {
    showToast(err && err.message ? err.message : '該網站阻擋抓取，請改為複製內文貼上');
  } finally { if (btn) { btn.disabled = false; btn.textContent = '抓取'; } }
}

function submitImportArticle() {
  var title = (document.getElementById('importTitleInput').value || '').trim();
  var source = (document.getElementById('importSourceSelect').value || 'Email').trim();
  var body = (document.getElementById('importBodyInput').value || '').trim();
  var url = (document.getElementById('importUrlInput').value || '').trim();
  if (!body) { showToast('請貼上英文內文'); return; }
  var parsed = extractImportedText(body);
  var article = {
    id: 'art_' + Date.now(), title: title || parsed.title, source: source,
    sourceUrl: /^https?:\/\//i.test(url) ? url : '',
    paragraphs: body.split(/\n{2,}/).map(function (p) { return p.replace(/\s+/g, ' ').trim(); }).filter(Boolean),
    createdAt: Date.now()
  };
  closeDialogSafe('importDialog');
  document.getElementById('importTitleInput').value = '';
  document.getElementById('importBodyInput').value = '';
  document.getElementById('importUrlInput').value = '';
  openArticleInReader(article, true);
}

async function loadFullTextForCurrentArticle() {
  var art = state.currentArticle;
  if (!art || !/^https?:\/\//i.test(art.sourceUrl || '')) {
    showToast('此文章沒有外部原文連結'); return;
  }
  var btn = document.getElementById('loadFullTextBtn');
  var noticeEl = document.getElementById('articleFullTextNotice');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 載入全文中...'; }
  var updateNotice = function (msg, showActions) {
    if (!noticeEl) return;
    noticeEl.hidden = false;
    if (!showActions) {
      noticeEl.textContent = msg;
      return;
    }
    var safeUrl = escapeHtml(art.sourceUrl);
    noticeEl.innerHTML = '<span>' + escapeHtml(msg) + '</span> ' +
      '<a href="' + safeUrl + '" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-weight:700;margin-inline-start:6px;">開原網頁 ↗</a> ' +
      '<button type="button" class="btn-soft" style="min-height:28px;padding:2px 10px;margin-inline-start:4px;" onclick="quickImportFromClipboard()">📋 貼上剪貼簿</button>';
  };
  updateNotice('📖 正在擷取原文全文（不離開閱讀器）...', false);
  var artId = art.id;
  try {
    var extracted = await extractFullArticleFromUrl(art.sourceUrl, function (msg) {
      if (state.currentArticle && state.currentArticle.id === artId) updateNotice(msg, false);
    });
    if (!state.currentArticle || state.currentArticle.id !== artId) return;
    if (!Array.isArray(art.summaryParagraphs) || !art.summaryParagraphs.length) {
      art.summaryParagraphs = Array.isArray(art.paragraphs) ? art.paragraphs.slice() : [];
    }
    art.fullTextParagraphs = extracted.paragraphs.slice();
    art.viewMode = 'full';
    art.paragraphs = art.fullTextParagraphs.slice();
    saveArticleToLibrary(art);
    openArticleInReader(art, false);
    showToast('✅ 已載入站內全文（' + art.fullTextParagraphs.length + ' 段），點擊單字即可查詢');
  } catch (err) {
    if (!state.currentArticle || state.currentArticle.id !== artId) return;
    if (btn) { btn.disabled = false; btn.textContent = '🔄 重試載入全文'; }
    updateNotice('⚠️ ' + (err && err.message ? err.message : '無法自動擷取此網站全文'), true);
    showToast('無法自動擷取該站全文，請看提示改用分享或複製貼上');
  }
}

function toggleArticleFullTextView() {
  var art = state.currentArticle;
  if (!art) return;
  if (!Array.isArray(art.fullTextParagraphs) || !art.fullTextParagraphs.length) {
    loadFullTextForCurrentArticle();
    return;
  }
  var toSummary = art.viewMode !== 'summary';
  art.viewMode = toSummary ? 'summary' : 'full';
  art.paragraphs = (toSummary ? (art.summaryParagraphs || art.paragraphs) : art.fullTextParagraphs).slice();
  saveArticleToLibrary(art);
  openArticleInReader(art, false);
  showToast(toSummary ? '已切回精簡摘要' : '已切換回站內全文');
}

// =========================================================================
// 5. 互動閱讀器（自適應浮動氣泡 / 平板分欄查字 / 點字點句）
// =========================================================================
function openArticleInReader(article, shouldSave) {
  if (typeof stopReadAll === 'function') stopReadAll();
  closeLookupSheet();
  state.currentArticle = article;
  state.sentenceTranslations = {};
  state.phraseAnchor = null;
  state._suppressWordClickUntil = 0;
  state.segmentedTitle = typeof buildSegmentedTitle === 'function'
    ? buildSegmentedTitle(article && article.title ? article.title : '')
    : null;
  state.segmentedParagraphs = segmentArticle(article.paragraphs || []);
  if (shouldSave) saveArticleToLibrary(article);
  if (article && article.id && typeof markArticleRead === 'function') {
    markArticleRead(article.id, true, { skipRender: false });
  }
  renderReaderArticle();
  switchMainTab('reader');
  if (typeof syncDocumentTitleForTab === 'function') syncDocumentTitleForTab('reader');
  if (typeof window.scrollTo === 'function') {
    var reducedMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    window.scrollTo({ top: 0, behavior: reducedMotion ? 'auto' : 'smooth' });
  }
}

function setReaderMode(mode) {
  state.prefs.mode = mode; state.phraseAnchor = null; savePrefs();
  updateReaderModeUI(); clearWordSelectionMarks();
}

function updateReaderModeUI() {
  var mode = state.prefs.mode || 'word';
  [['word', 'modeWordBtn'], ['sentence', 'modeSentenceBtn'], ['phrase', 'modePhraseBtn']].forEach(function (pair) {
    var el = document.getElementById(pair[1]);
    if (el) el.setAttribute('aria-pressed', String(pair[0] === mode));
  });
  var container = document.getElementById('readerArticleContainer');
  if (container && typeof container.setAttribute === 'function') {
    container.setAttribute('data-reader-mode', mode);
  }
  var hints = {
    word: '單字模式：輕點單字即時發音查義；直接在單字上「橫向拖拉（或微停再滑）」即可免切換查片語；標題與句尾「譯」可翻整句。',
    sentence: '整句模式：輕點任意句子即可翻譯整句與文法解析，並朗讀該句。',
    phrase: '選片語模式：先點「起始單字」，再點「結尾單字」（免拖拉反白）即可查詢片語與即時發音。'
  };
  var hintEl = document.getElementById('readerModeHintText');
  if (hintEl) hintEl.textContent = hints[mode] || hints.word;
  var clearBtn = document.getElementById('clearPhraseAnchorBtn');
  if (clearBtn) clearBtn.hidden = !(mode === 'phrase' && state.phraseAnchor);
}

function applyTypographyPrefs() {
  var idx = Math.max(0, Math.min(FONT_STEPS.length - 1, Number(state.prefs.fontIdx) || 1));
  state.prefs.fontIdx = idx;
  if (document.documentElement && document.documentElement.style && document.documentElement.style.setProperty) {
    document.documentElement.style.setProperty('--reader-font-size', FONT_STEPS[idx].size);
  }
  var rIdx = Math.max(0, Math.min(SPEED_STEPS.length - 1, Number(state.prefs.rateIdx) || 2));
  state.prefs.rateIdx = rIdx;
  var rateBtn = document.getElementById('rateCycleBtn');
  if (rateBtn) rateBtn.textContent = SPEED_STEPS[rIdx].toFixed(2).replace(/\.00$/, '.0') + 'x';
  var selChk = document.getElementById('autoSpeakSelectionToggle');
  if (selChk) selChk.checked = Boolean(state.prefs.autoSpeakSelection);
}

function adjustReaderFont(delta) {
  state.prefs.fontIdx = Math.max(0, Math.min(FONT_STEPS.length - 1, (state.prefs.fontIdx || 1) + delta));
  savePrefs(); applyTypographyPrefs();
}
function cycleSpeechRate() {
  state.prefs.rateIdx = ((Number(state.prefs.rateIdx) || 2) + 1) % SPEED_STEPS.length;
  savePrefs(); applyTypographyPrefs(); showToast('語速設定為 ' + SPEED_STEPS[state.prefs.rateIdx] + 'x');
}
function toggleAutoSpeakSelection() {
  var chk = document.getElementById('autoSpeakSelectionToggle');
  state.prefs.autoSpeakSelection = Boolean(chk && chk.checked);
  savePrefs(); showToast(state.prefs.autoSpeakSelection ? '已開啟「反白即唸」' : '已關閉自動朗讀反白');
}

function getSavedNormSet() {
  var set = new Set();
  state.vocab.forEach(function (v) { if (v.normalized) set.add(v.normalized); });
  return set;
}

function renderWordTokensHtml(pIndex, sIndex, tokens, savedSet) {
  return (Array.isArray(tokens) ? tokens : []).map(function (tk) {
    if (!tk.isWord) return escapeHtml(tk.text);
    var cls = savedSet.has(tk.norm) ? ' is-saved-word' : '';
    return '<span class="er-word' + cls + '" role="button" tabindex="0" data-p="' + pIndex + '" data-s="' + sIndex + '" data-w="' + tk.wIndex + '" data-norm="' + escapeHtml(tk.norm) + '">' + escapeHtml(tk.text) + '</span>';
  }).join('');
}

function renderReaderArticle() {
  var container = document.getElementById('readerArticleContainer');
  if (!container) return;
  var art = state.currentArticle;
  if (!art) { container.innerHTML = '<div class="empty-state">請先從「書架」挑選一篇文章或貼上英文內容。</div>'; return; }
  if (typeof container.setAttribute === 'function') {
    container.setAttribute('data-reader-mode', state.prefs.mode || 'word');
  }
  var savedSet = getSavedNormSet();
  var safeSourceUrl = /^https?:\/\//i.test(art.sourceUrl || '') ? escapeHtml(art.sourceUrl) : '';
  var hasFull = Array.isArray(art.fullTextParagraphs) && art.fullTextParagraphs.length > 0;
  var isFullMode = hasFull && art.viewMode !== 'summary';
  var fullBtnHtml = '';
  if (safeSourceUrl) {
    fullBtnHtml = hasFull
      ? '<button type="button" class="btn-secondary" id="loadFullTextBtn" style="min-height:34px;padding:4px 12px;font-size:0.78rem;" onclick="toggleArticleFullTextView()">' + (isFullMode ? '📄 切回摘要' : '📖 切回全文') + '</button>' +
        '<span class="tag-chip' + (isFullMode ? ' is-accent' : '') + '">' + (isFullMode ? '全文模式' : '摘要模式') + '</span>'
      : '<button type="button" class="btn-primary" id="loadFullTextBtn" style="min-height:34px;padding:4px 12px;font-size:0.78rem;" onclick="loadFullTextForCurrentArticle()">📖 站內載入全文</button>';
  }

  if (!state.segmentedTitle && art.title && typeof buildSegmentedTitle === 'function') {
    state.segmentedTitle = buildSegmentedTitle(art.title);
  }
  var headlineHtml = '<h2 class="article-headline" data-p="-1">' + escapeHtml(art.title) + '</h2>';
  if (state.segmentedTitle && state.segmentedTitle.sentences && state.segmentedTitle.sentences[0]) {
    var titleSent = state.segmentedTitle.sentences[0];
    var titleTransData = state.sentenceTranslations['-1:0'];
    var titleTransHtml = titleTransData ? renderSentenceTranslationHtml(-1, 0, titleTransData) : '';
    var titleBtnHtml = state.segmentedTitle.hasEnglishWords
      ? '<button type="button" class="sent-trans-btn title-trans-btn" aria-expanded="' + Boolean(titleTransData) + '" aria-label="翻譯並朗讀文章標題" data-trans-p="-1" data-trans-s="0">譯</button>'
      : '';
    headlineHtml = '<h2 class="article-headline" data-p="-1"><span class="er-sentence" data-p="-1" data-s="0">' +
      renderWordTokensHtml(-1, 0, titleSent.tokens, savedSet) + titleBtnHtml + '</span></h2>' + titleTransHtml;
  }

  var headerHtml = '<header class="article-header"><div class="story-meta">' +
    '<span class="tag-chip is-accent">' + escapeHtml(art.source || 'Article') + '</span>' +
    fullBtnHtml +
    (safeSourceUrl ? '<a href="' + safeSourceUrl + '" target="_blank" rel="noopener noreferrer" class="tag-chip tag-link">查看原文連結 ↗</a>' : '') +
    '</div><div id="articleFullTextNotice" class="field-hint" style="margin-top:8px;" hidden></div>' +
    headlineHtml +
    '<div class="article-submeta"><span>共 ' + state.segmentedParagraphs.length + ' 段 · 標題與內文皆可點字、拖拉選片語，句尾「譯」可翻整句</span></div></header>';

  var bodyHtml = state.segmentedParagraphs.map(function (para) {
    if (/^\[[^\]]+\]\s+/.test(para.text) && para.text.length < 180) {
      var secHasEn = para.sentences.some(function (s) { return s.tokens.some(function (t) { return t.isWord; }); });
      if (!secHasEn) {
        return '<h3 class="reader-section-heading" data-p="' + para.pIndex + '">' + escapeHtml(para.text) + '</h3>';
      }
      var secTransData = state.sentenceTranslations[para.pIndex + ':0'];
      var secTransHtml = secTransData ? renderSentenceTranslationHtml(para.pIndex, 0, secTransData) : '';
      var secInner = para.sentences.map(function (sent) {
        return '<span class="er-sentence" data-p="' + para.pIndex + '" data-s="' + sent.sIndex + '">' +
          renderWordTokensHtml(para.pIndex, sent.sIndex, sent.tokens, savedSet) + '</span>';
      }).join(' ');
      return '<h3 class="reader-section-heading" data-p="' + para.pIndex + '">' + secInner +
        '<button type="button" class="sent-trans-btn" aria-expanded="' + Boolean(secTransData) + '" aria-label="翻譯並朗讀此小節標題" data-trans-p="' + para.pIndex + '" data-trans-s="0">譯</button></h3>' +
        secTransHtml;
    }
    var sentHtml = para.sentences.map(function (sent) {
      var tokensHtml = renderWordTokensHtml(para.pIndex, sent.sIndex, sent.tokens, savedSet);
      var transData = state.sentenceTranslations[para.pIndex + ':' + sent.sIndex];
      var transHtml = transData ? renderSentenceTranslationHtml(para.pIndex, sent.sIndex, transData) : '';
      return '<span class="er-sentence" data-p="' + para.pIndex + '" data-s="' + sent.sIndex + '">' + tokensHtml +
        '<button type="button" class="sent-trans-btn" aria-expanded="' + Boolean(transData) + '" aria-label="翻譯並朗讀此句" data-trans-p="' + para.pIndex + '" data-trans-s="' + sent.sIndex + '">譯</button></span>' + transHtml + ' ';
    }).join('');
    return '<div class="reader-paragraph" data-p="' + para.pIndex + '">' + sentHtml + '</div>';
  }).join('');

  var footerNavHtml = '<nav class="article-footer-nav" aria-label="文章結尾導覽">' +
    '<button type="button" class="btn-secondary" style="min-height:44px;padding:8px 16px;" onclick="returnToBookshelf()">← 返回書架</button>' +
    '<button type="button" class="btn-soft" style="min-height:44px;padding:8px 16px;" onclick="scrollReaderToTop()">↑ 回到篇首</button>' +
    '</nav>';

  container.innerHTML = headerHtml + '<div class="reader-prose" id="readerProseBody">' + bodyHtml + '</div>' + footerNavHtml;
  updateReaderModeUI();
  applyTypographyPrefs();
}

function renderSentenceTranslationHtml(pIndex, sIndex, transData) {
  var boxAttr = 'data-trans-box="' + pIndex + ':' + sIndex + '"';
  if (transData.loading) {
    if (transData.fastTranslation) {
      return '<div class="sent-translation-box" ' + boxAttr + '>' +
        '<div><strong>中文翻譯：</strong>' + escapeHtml(transData.fastTranslation) + '</div>' +
        '<div class="lookup-source-row"><span class="lookup-source-badge">⚡ ' + escapeHtml(transData.fastSource || '線上翻譯') + '</span>' +
        (transData.statusText ? '<span class="field-hint">' + escapeHtml(transData.statusText) + '</span>' : '') + '</div></div>';
    }
    return '<div class="sent-translation-box" ' + boxAttr + '>' + escapeHtml(transData.statusText || '⏳ 正在翻譯中...') + '</div>';
  }
  if (transData.error && !transData.translation) {
    return '<div class="sent-translation-box" ' + boxAttr + '>' +
      '<div style="color:var(--danger);font-weight:700;">⚠️ ' + escapeHtml(transData.error) + '</div>' +
      '<div class="sent-trans-actions">' +
        '<button type="button" class="btn-soft" onclick="toggleSentenceTranslation(' + pIndex + ',' + sIndex + ',true)">🔄 立即重試</button>' +
        '<button type="button" class="btn-soft" onclick="openSettingsDialog()">⚙️ 檢測模型 / 設定</button>' +
        '<button type="button" class="btn-soft" onclick="closeSentenceTranslation(' + pIndex + ',' + sIndex + ')">收合</button>' +
      '</div></div>';
  }
  return '<div class="sent-translation-box" ' + boxAttr + '>' +
    (transData._fallbackNotice ? '<div class="field-hint" style="color:var(--accent);font-weight:700;margin-bottom:4px;">' + escapeHtml(transData._fallbackNotice) + '</div>' : '') +
    '<div><strong>中文翻譯：</strong>' + escapeHtml(transData.translation || '') + '</div>' +
    (transData.note ? '<div style="margin-top:4px;color:var(--ink-muted);font-size:0.84rem;"><strong>句構重點：</strong>' + escapeHtml(transData.note) + '</div>' : '') +
    (transData._sourceLabel ? '<div class="lookup-source-row"><span class="lookup-source-badge">⚡ ' + escapeHtml(transData._sourceLabel) + '</span>' + (transData.error ? '<span class="field-hint" style="color:var(--danger);">' + escapeHtml(transData.error) + '</span>' : '') + '</div>' : '') +
    '<div class="sent-trans-actions"><button type="button" class="btn-soft" onclick="speakSentenceByIndex(' + pIndex + ',' + sIndex + ')">🔊 朗讀整句</button>' +
    (transData._canRunAi ? '<button type="button" class="btn-soft" onclick="toggleSentenceTranslation(' + pIndex + ',' + sIndex + ',true)">✨ AI 語法解析</button>' : '') +
    '<button type="button" class="btn-soft" onclick="closeSentenceTranslation(' + pIndex + ',' + sIndex + ')">收合</button></div></div>';
}
function closeSentenceTranslation(pIndex, sIndex) { delete state.sentenceTranslations[pIndex + ':' + sIndex]; renderReaderArticle(); }

function clearWordSelectionMarks() {
  document.querySelectorAll('.er-word.is-active-word, .er-word.is-phrase-anchor, .er-word.is-phrase-range, .er-word.is-lookup-anchor')
    .forEach(function (el) { el.classList.remove('is-active-word', 'is-phrase-anchor', 'is-phrase-range', 'is-lookup-anchor'); });
}
function clearPhraseSelection() { state.phraseAnchor = null; clearWordSelectionMarks(); updateReaderModeUI(); }
function getParagraphObj(pIndex) {
  if (Number(pIndex) === -1) return state.segmentedTitle || null;
  return state.segmentedParagraphs.find(function (p) { return p.pIndex === Number(pIndex); }) || null;
}
function getSentenceObj(pIndex, sIndex) {
  var p = getParagraphObj(pIndex);
  return p ? (p.sentences.find(function (s) { return s.sIndex === sIndex; }) || null) : null;
}

function collectParagraphTokens(pObj) {
  var allTokens = [];
  if (!pObj || !Array.isArray(pObj.sentences)) return allTokens;
  pObj.sentences.forEach(function (sent) {
    (sent.tokens || []).forEach(function (tk) {
      allTokens.push({ sIndex: sent.sIndex, wIndex: tk.wIndex, text: tk.text, isWord: Boolean(tk.isWord) });
    });
  });
  return allTokens;
}

function buildPhraseSlice(pObj, startRef, endRef) {
  if (!pObj || !startRef || !endRef) return null;
  if (Number(startRef.pIndex) !== Number(pObj.pIndex) || Number(endRef.pIndex) !== Number(pObj.pIndex)) return null;
  var allTokens = collectParagraphTokens(pObj);
  var idx1 = allTokens.findIndex(function (x) { return x.sIndex === Number(startRef.sIndex) && x.wIndex === Number(startRef.wIndex); });
  var idx2 = allTokens.findIndex(function (x) { return x.sIndex === Number(endRef.sIndex) && x.wIndex === Number(endRef.wIndex); });
  if (idx1 === -1 || idx2 === -1 || idx1 === idx2) return null;
  var start = Math.min(idx1, idx2), end = Math.max(idx1, idx2);
  var slice = allTokens.slice(start, end + 1);
  var phraseText = slice.map(function (x) { return x.text; }).join('').replace(/\s+/g, ' ').trim();
  if (!phraseText || !/[A-Za-z]/.test(phraseText)) return null;
  return {
    start: start,
    end: end,
    allTokens: allTokens,
    slice: slice,
    phraseText: phraseText,
    firstSentenceIndex: slice[0].sIndex
  };
}

function highlightPhraseRange(pIndex, allTokens, start, end, anchorRef) {
  clearWordSelectionMarks();
  var firstEl = null;
  var lastEl = null;
  var minLeft = Infinity, minTop = Infinity, maxRight = -Infinity, maxBottom = -Infinity;
  document.querySelectorAll('.er-word[data-p="' + pIndex + '"]').forEach(function (el) {
    var sIdx = Number(el.dataset.s), wIdx = Number(el.dataset.w);
    var pos = allTokens.findIndex(function (x) { return x.sIndex === sIdx && x.wIndex === wIdx; });
    if (pos >= start && pos <= end) {
      el.classList.add('is-phrase-range');
      if (anchorRef && sIdx === Number(anchorRef.sIndex) && wIdx === Number(anchorRef.wIndex)) {
        el.classList.add('is-phrase-anchor');
      }
      if (!firstEl) firstEl = el;
      lastEl = el;
      if (typeof el.getBoundingClientRect === 'function') {
        var r = el.getBoundingClientRect();
        if (r && r.width > 0 && r.height > 0) {
          if (r.left < minLeft) minLeft = r.left;
          if (r.top < minTop) minTop = r.top;
          if (r.right > maxRight) maxRight = r.right;
          if (r.bottom > maxBottom) maxBottom = r.bottom;
        }
      }
    }
  });
  var unionRect = minLeft < Infinity
    ? { left: minLeft, top: minTop, right: maxRight, bottom: maxBottom, width: maxRight - minLeft, height: maxBottom - minTop }
    : (firstEl && typeof firstEl.getBoundingClientRect === 'function' ? firstEl.getBoundingClientRect() : null);
  return { firstEl: firstEl, lastEl: lastEl, unionRect: unionRect };
}

function findWordAtPoint(clientX, clientY, targetPIndex) {
  if (typeof document === 'undefined' || typeof document.elementFromPoint !== 'function') return null;
  var hit = document.elementFromPoint(clientX, clientY);
  var wordEl = hit && typeof hit.closest === 'function' ? hit.closest('.er-word') : null;
  if (wordEl && Number(wordEl.dataset.p) === Number(targetPIndex)) return wordEl;

  // 空白或標點間隙平滑補抓：於同行找水平距離 <= 36px 的最近單字
  var bestEl = null;
  var bestDist = Infinity;
  document.querySelectorAll('.er-word[data-p="' + targetPIndex + '"]').forEach(function (el) {
    if (typeof el.getBoundingClientRect !== 'function') return;
    var r = el.getBoundingClientRect();
    if (!r || (r.width === 0 && r.height === 0)) return;
    if (clientY < r.top - 10 || clientY > r.bottom + 10) return;
    var dx = clientX < r.left ? (r.left - clientX) : (clientX > r.right ? (clientX - r.right) : 0);
    if (dx <= 36) {
      var dy = clientY < r.top ? (r.top - clientY) : (clientY > r.bottom ? (clientY - r.bottom) : 0);
      var score = dx + dy * 2;
      if (score < bestDist) {
        bestDist = score;
        bestEl = el;
      }
    }
  });
  return bestEl;
}

function updatePhraseDragPreview(text, anchorRect, isTouch) {
  if (typeof document === 'undefined') return;
  var el = document.getElementById('phraseDragPreview');
  if (!el) return;
  if (!text) {
    el.setAttribute('hidden', '');
    return;
  }
  el.textContent = text;
  el.removeAttribute('hidden');
  if (anchorRect && typeof window !== 'undefined') {
    var vw = window.innerWidth || 390;
    var vh = window.innerHeight || 700;
    var pw = el.offsetWidth || Math.min(vw - 24, 220);
    var ph = el.offsetHeight || 30;
    var centerX = (anchorRect.left + (anchorRect.right || (anchorRect.left + (anchorRect.width || 0)))) / 2;
    var left = Math.round(Math.max(12, Math.min(vw - pw - 12, centerX - pw / 2)));
    var gap = isTouch ? 52 : 36;
    var top = anchorRect.top > (gap + 24)
      ? Math.round(anchorRect.top - gap)
      : Math.round(Math.min(vh - ph - 12, (anchorRect.bottom || anchorRect.top) + 14));
    el.style.left = left + 'px';
    el.style.top = top + 'px';
  }
}

function hidePhraseDragPreview() {
  if (typeof document === 'undefined') return;
  var el = document.getElementById('phraseDragPreview');
  if (el) el.setAttribute('hidden', '');
}

function handleReaderContainerTap(e) {
  if (state._suppressWordClickUntil && Date.now() < state._suppressWordClickUntil) return;
  var transBtn = e.target && typeof e.target.closest === 'function' ? e.target.closest('.sent-trans-btn') : null;
  if (transBtn) { e.preventDefault(); toggleSentenceTranslation(Number(transBtn.dataset.transP), Number(transBtn.dataset.transS)); return; }
  var wordEl = e.target && typeof e.target.closest === 'function' ? e.target.closest('.er-word') : null;
  if (!wordEl) return;
  var sel = typeof document.getSelection === 'function' ? document.getSelection() : null;
  if (sel && sel.toString().trim().length > 1) return;

  var pIndex = Number(wordEl.dataset.p), sIndex = Number(wordEl.dataset.s), wIndex = Number(wordEl.dataset.w);
  if (state.prefs.mode === 'sentence') { toggleSentenceTranslation(pIndex, sIndex); return; }
  if (state.prefs.mode === 'phrase') { handlePhraseTap(pIndex, sIndex, wIndex, wordEl); return; }

  var rawWord = wordEl.textContent.trim();
  if (state.prefs.autoSpeakTap) speakText(rawWord);
  openWordLookup(rawWord, pIndex, sIndex, wIndex, wordEl);
}

function handlePhraseTap(pIndex, sIndex, wIndex, wordEl) {
  if (!state.phraseAnchor || state.phraseAnchor.pIndex !== pIndex) {
    clearWordSelectionMarks();
    state.phraseAnchor = { pIndex: pIndex, sIndex: sIndex, wIndex: wIndex };
    wordEl.classList.add('is-phrase-anchor');
    updateReaderModeUI();
    showToast('已選取起點「' + wordEl.textContent.trim() + '」，請再點結尾單字');
    return;
  }
  var a = state.phraseAnchor;
  if (a.sIndex === sIndex && a.wIndex === wIndex) { clearPhraseSelection(); return; }
  var pObj = getParagraphObj(pIndex);
  if (!pObj) return;
  var sliceInfo = buildPhraseSlice(pObj, a, { pIndex: pIndex, sIndex: sIndex, wIndex: wIndex });
  if (!sliceInfo) return;

  var hl = highlightPhraseRange(pIndex, sliceInfo.allTokens, sliceInfo.start, sliceInfo.end, null);
  state.phraseAnchor = null; updateReaderModeUI();
  if (state.prefs.autoSpeakTap) speakText(sliceInfo.phraseText);
  openPhraseLookup(sliceInfo.phraseText, pIndex, sliceInfo.firstSentenceIndex, hl.firstEl, hl.unionRect);
}

function extendSelectionFromLookup() {
  if (!state.activeLookup) return;
  var targetAnchor = { pIndex: state.activeLookup.pIndex, sIndex: state.activeLookup.sIndex, wIndex: state.activeLookup.wIndex || 0 };
  state.prefs.mode = 'phrase'; savePrefs();
  closeLookupSheet();
  state.phraseAnchor = targetAnchor;
  var anchorEl = document.querySelector('.er-word[data-p="' + targetAnchor.pIndex + '"][data-s="' + targetAnchor.sIndex + '"][data-w="' + targetAnchor.wIndex + '"]');
  if (anchorEl) anchorEl.classList.add('is-phrase-anchor');
  updateReaderModeUI(); showToast('已鎖定起點，請在文章中點擊片語結尾單字');
}

// =========================================================================
// 7B. 自適應浮動氣泡與平板橫向右側分欄查字面板
// =========================================================================
function isSplitLookupLayout() {
  return Boolean(typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 900px)').matches);
}

async function toggleSentenceTranslation(pIndex, sIndex, forceRetry) {
  var pIdx = Number(pIndex);
  var sIdx = pIdx === -1 ? 0 : Number(sIndex);
  var key = pIdx + ':' + sIdx;
  if (!forceRetry && state.sentenceTranslations[key] && !state.sentenceTranslations[key].loading) {
    delete state.sentenceTranslations[key]; renderReaderArticle(); return;
  }
  var pObj = getParagraphObj(pIdx), sObj = getSentenceObj(pIdx, sIdx);
  if (!pObj || !sObj) return;
  var sourceText = sObj.text;
  if (/^\[[^\]]+\]\s+/.test(pObj.text) && pObj.text.length < 180 && sIdx === 0) {
    sourceText = pObj.text.replace(/^\[[^\]]+\]\s+/, '').trim() || sObj.text;
  }
  var contextText = pObj.text;
  if (pIdx === -1 && state.segmentedParagraphs && state.segmentedParagraphs[0]) {
    contextText = pObj.text + '\n' + state.segmentedParagraphs[0].text;
  }
  if (state.prefs.autoSpeakTap) speakText(sourceText);

  var hasApiKey = Boolean((state.aiConfig.apiKey || '').trim());
  var runAi = hasApiKey && (state.prefs.lookupMode !== 'fast_only' || Boolean(forceRetry));
  var reqToken = (state._sentTransSeq = (state._sentTransSeq || 0) + 1);
  state.sentenceTranslations[key] = {
    loading: true,
    _token: reqToken,
    fastTranslation: '',
    fastSource: '',
    statusText: runAi ? '⚡ 線上秒譯載入中，並同步準備 AI 語法解析...' : '⚡ 線上即時翻譯中...'
  };
  renderReaderArticle();

  var isSameReq = function () {
    return state.sentenceTranslations[key] && state.sentenceTranslations[key]._token === reqToken;
  };
  var fastResult = null;
  var fastPromise = (typeof fetchFastOnlineTranslation === 'function'
    ? fetchFastOnlineTranslation(sourceText).catch(function () { return null; })
    : Promise.resolve(null)
  ).then(function (fRes) {
    fastResult = fRes || null;
    if (!isSameReq()) return fastResult;
    if (state.sentenceTranslations[key].loading && fastResult && fastResult.translation) {
      state.sentenceTranslations[key].fastTranslation = fastResult.translation;
      state.sentenceTranslations[key].fastSource = fastResult.source || '線上翻譯';
      state.sentenceTranslations[key].statusText = runAi ? '✨ AI 語法剖析補完中...' : '';
      var box = document.querySelector('.sent-translation-box[data-trans-box="' + key + '"]');
      if (box) box.outerHTML = renderSentenceTranslationHtml(pIdx, sIdx, state.sentenceTranslations[key]);
    }
    return fastResult;
  });

  if (!runAi) {
    var fOnly = await fastPromise;
    if (!isSameReq()) return;
    if (fOnly && fOnly.translation) {
      state.sentenceTranslations[key] = {
        translation: fOnly.translation,
        note: '',
        _sourceLabel: fOnly.source || '線上翻譯',
        _canRunAi: hasApiKey
      };
    } else {
      state.sentenceTranslations[key] = {
        error: hasApiKey
          ? '線上翻譯暫時無法連線，可點下方重試 AI 翻譯。'
          : '請先點右上角「設定」填入免費 Gemini API Key，或檢查網路連線以使用即時翻譯。'
      };
    }
    renderReaderArticle();
    return;
  }

  try {
    var aiPromise = translateSentenceWithAI(sourceText, contextText, function (msg) {
      if (isSameReq() && state.sentenceTranslations[key].loading) {
        state.sentenceTranslations[key].statusText = msg;
        var box = document.querySelector('.sent-translation-box[data-trans-box="' + key + '"]');
        if (box) box.outerHTML = renderSentenceTranslationHtml(pIdx, sIdx, state.sentenceTranslations[key]);
      }
    });
    var aiOut = await aiPromise;
    if (!isSameReq()) return;
    state.sentenceTranslations[key] = aiOut;
  } catch (err) {
    await fastPromise;
    if (!isSameReq()) return;
    if (fastResult && fastResult.translation) {
      state.sentenceTranslations[key] = {
        translation: fastResult.translation,
        note: '',
        _sourceLabel: fastResult.source || '線上翻譯',
        error: err.message === 'NO_API_KEY' ? '' : ('AI 語法解析暫時失敗：' + err.message),
        _canRunAi: hasApiKey
      };
    } else {
      state.sentenceTranslations[key] = {
        error: err.message === 'NO_API_KEY'
          ? '請先點右上角「設定」填入免費 Gemini API Key，即可解鎖 AI 整句翻譯與文法剖析。'
          : ('翻譯失敗：' + err.message)
      };
    }
  }
  renderReaderArticle();
}

async function openWordLookup(rawWord, pIndex, sIndex, wIndex, wordEl) {
  clearWordSelectionMarks();
  if (wordEl) wordEl.classList.add('is-active-word', 'is-lookup-anchor');
  state.lookupAnchorEl = wordEl || null;
  state.lookupAnchorRect = (wordEl && typeof wordEl.getBoundingClientRect === 'function') ? wordEl.getBoundingClientRect() : null;
  var norm = normalizeWord(rawWord);
  state.lookupCounts[norm] = (state.lookupCounts[norm] || 0) + 1;
  await runLookupSheet(rawWord, pIndex, sIndex, wIndex);
}

async function openPhraseLookup(phraseText, pIndex, sIndex, anchorEl, anchorRect) {
  document.querySelectorAll('.er-word.is-lookup-anchor').forEach(function (el) { el.classList.remove('is-lookup-anchor'); });
  if (anchorEl) anchorEl.classList.add('is-lookup-anchor');
  state.lookupAnchorEl = anchorEl || null;
  state.lookupAnchorRect = anchorRect || (anchorEl && typeof anchorEl.getBoundingClientRect === 'function' ? anchorEl.getBoundingClientRect() : null);
  await runLookupSheet(phraseText, pIndex, sIndex, 0);
}

async function retryActiveLookup() {
  if (!state.activeLookup) return;
  await runLookupSheet(state.activeLookup.word, state.activeLookup.pIndex, state.activeLookup.sIndex, state.activeLookup.wIndex || 0, { forceAi: true });
}

async function triggerAiForActiveLookup() {
  if (!state.activeLookup) return;
  await runLookupSheet(state.activeLookup.word, state.activeLookup.pIndex, state.activeLookup.sIndex, state.activeLookup.wIndex || 0, { forceAi: true });
}

async function rebenchmarkAndRetryLookup() {
  if (!state.activeLookup) return;
  var key = (state.aiConfig.apiKey || '').trim();
  if (!key) { openSettingsDialog(); return; }
  if (state.aiConfig.provider !== 'gemini') { await retryActiveLookup(); return; }
  var miniBox = document.getElementById('lookupMiniBox');
  var targetWord = state.activeLookup.word;
  var updateStatus = function (msg) {
    if (miniBox && state.activeLookup && state.activeLookup.word === targetWord) {
      miniBox.innerHTML = '<div class="field-hint">' + escapeHtml(msg) + '</div>';
    }
  };
  updateStatus('🔍 正在探測可用模型並重新測速...');
  var detected = await detectAvailableGeminiModel(key);
  if (detected && detected.allUsable && detected.allUsable.length) {
    var bench = await benchmarkGeminiModels(key, detected.allUsable, detected.version, updateStatus);
    state.aiConfig.cachedModels = detected.allUsable;
    state.aiConfig.modelLatencies = bench.latencies;
    state.aiConfig.lastBenchmarkAt = Date.now();
    if (bench.best) {
      state.aiConfig.model = bench.best.model;
      state.aiConfig.apiVersion = bench.best.ver;
      showToast('⚡ 已切換最快模型：' + bench.best.model + ' (' + bench.best.ms + 'ms)');
    }
    saveAiConfig();
  }
  await retryActiveLookup();
}

function computeSmartLookupDock(anchorRect, viewportHeight, headerBottom) {
  if (!anchorRect || typeof anchorRect.top !== 'number' || typeof anchorRect.bottom !== 'number') {
    return 'bottom';
  }
  var vh = Number(viewportHeight) || 700;
  var midY = (anchorRect.top + anchorRect.bottom) / 2;
  var minClearTop = (Number(headerBottom) || 0) + 12;
  if (midY > vh * 0.48 && vh - minClearTop > 220) {
    return 'top';
  }
  return 'bottom';
}

function getLookupAnchorRect() {
  if (state.lookupAnchorEl && state.lookupAnchorEl.isConnected && typeof state.lookupAnchorEl.getBoundingClientRect === 'function') {
    return state.lookupAnchorEl.getBoundingClientRect();
  }
  return state.lookupAnchorRect || null;
}

function updateLookupDockButtonUI() {
  var btn = document.getElementById('lookupDockToggleBtn');
  if (!btn) return;
  if (state.lookupDockSide === 'top') {
    btn.textContent = '↓';
    btn.title = '將查字卡移至螢幕下方';
    btn.setAttribute('aria-label', '將查字卡移至螢幕下方');
  } else {
    btn.textContent = '↑';
    btn.title = '將查字卡移至螢幕上方';
    btn.setAttribute('aria-label', '將查字卡移至螢幕上方');
  }
}

var _lookupLiveTimer = null;
function announceLookupPosition(msg) {
  if (typeof document === 'undefined') return;
  var el = document.getElementById('lookupLiveRegion');
  if (!el) return;
  el.textContent = msg || '';
  if (_lookupLiveTimer) clearTimeout(_lookupLiveTimer);
  _lookupLiveTimer = setTimeout(function () { el.textContent = ''; }, 1200);
}

function moveLookupSheetTo(left, top) {
  var sheet = document.getElementById('lookupSheet');
  if (!sheet || typeof window === 'undefined') return;
  var vw = window.innerWidth || 390;
  var vh = window.innerHeight || 700;
  var sw = sheet.offsetWidth || Math.min(vw - 20, 460);
  var sh = sheet.offsetHeight || 200;
  var maxLeft = Math.max(6, vw - sw - 6);
  var maxTop = Math.max(6, vh - sh - 6);
  var clampedLeft = Math.round(Math.max(6, Math.min(left, maxLeft)));
  var clampedTop = Math.round(Math.max(6, Math.min(top, maxTop)));
  state.lookupManualPos = { left: clampedLeft, top: clampedTop };
  sheet.classList.add('is-floating', 'is-manual-pos');
  sheet.classList.remove('dock-top');
  sheet.style.left = clampedLeft + 'px';
  sheet.style.top = clampedTop + 'px';
  sheet.style.bottom = '';
}

function toggleLookupDockPosition() {
  var nextSide = state.lookupDockSide === 'top' ? 'bottom' : 'top';
  state.lookupManualPos = null;
  state.lookupDockOverride = nextSide;
  positionLookupBubble();
  announceLookupPosition(nextSide === 'top' ? '查字卡已停靠螢幕上方' : '查字卡已停靠螢幕下方');
}

function positionLookupBubble() {
  var sheet = document.getElementById('lookupSheet');
  if (!sheet) return;
  if (isSplitLookupLayout()) {
    sheet.classList.remove('is-floating', 'dock-top', 'is-manual-pos', 'uses-css-anchor', 'prefer-above', 'prefer-below');
    sheet.style.top = '';
    sheet.style.left = '';
    sheet.style.bottom = '';
    return;
  }
  if (!sheet.classList.contains('is-open')) return;
  sheet.classList.add('is-floating');
  sheet.classList.remove('uses-css-anchor', 'prefer-above', 'prefer-below');

  if (state.lookupManualPos) {
    moveLookupSheetTo(state.lookupManualPos.left, state.lookupManualPos.top);
    updateLookupDockButtonUI();
    return;
  }

  sheet.classList.remove('is-manual-pos');
  sheet.style.left = '';

  var vh = (typeof window !== 'undefined' && window.innerHeight) || 700;
  var topBar = (typeof document !== 'undefined') ? document.getElementById('topBar') : null;
  var headerBottom = 0;
  if (topBar && typeof topBar.getBoundingClientRect === 'function') {
    var tr = topBar.getBoundingClientRect();
    if (tr.bottom > 0 && tr.top >= -4) headerBottom = tr.bottom;
  }

  var rect = getLookupAnchorRect();
  var dockSide = (state.lookupDockOverride === 'top' || state.lookupDockOverride === 'bottom')
    ? state.lookupDockOverride
    : computeSmartLookupDock(rect, vh, headerBottom);
  state.lookupDockSide = dockSide;

  if (dockSide === 'top') {
    sheet.classList.add('dock-top');
    sheet.style.top = Math.max(10, Math.round(headerBottom + 8)) + 'px';
    sheet.style.bottom = '';
  } else {
    sheet.classList.remove('dock-top');
    sheet.style.top = '';
    sheet.style.bottom = '';
  }
  updateLookupDockButtonUI();

  if (rect && typeof sheet.getBoundingClientRect === 'function' && typeof window.scrollBy === 'function') {
    var sr = sheet.getBoundingClientRect();
    if (sr.height > 0 && rect.bottom + 8 > sr.top && rect.top - 8 < sr.bottom) {
      var delta = 0;
      if (dockSide === 'bottom') {
        delta = Math.round(rect.bottom - sr.top + 18);
      } else if (dockSide === 'top' && (window.scrollY || 0) > 0) {
        delta = -Math.min(window.scrollY || 0, Math.round(sr.bottom - rect.top + 18));
      }
      if (delta !== 0) {
        state._lookupAutoScrollAt = Date.now();
        window.scrollBy({ top: delta, behavior: 'auto' });
        state.lookupOpenY = window.scrollY || 0;
      }
    }
  }
}

function toggleLookupExpanded(forceVal) {
  var next = typeof forceVal === 'boolean' ? forceVal : !state.lookupExpanded;
  state.lookupExpanded = next;
  var sheet = document.getElementById('lookupSheet');
  var btn = document.getElementById('lookupExpandBtn');
  if (sheet) sheet.classList.toggle('is-expanded', next);
  if (btn) {
    btn.setAttribute('aria-expanded', String(next));
    btn.textContent = next ? '收合' : '詳情';
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(positionLookupBubble);
  else positionLookupBubble();
}

function syncSavedVocabWithActiveLookup() {
  if (!state.activeLookup || !isCurrentLookupSaved()) return;
  state.vocab = upsertVocabEntry(state.vocab, state.activeLookup);
  saveVocab();
}

async function runLookupSheet(targetText, pIndex, sIndex, wIndex, opts) {
  var seq = ++state.lookupSeq;
  var pObj = getParagraphObj(pIndex), sObj = getSentenceObj(pIndex, sIndex);
  var sentenceText = sObj ? sObj.text : (pObj ? pObj.text : targetText);
  var paragraphText = pObj ? pObj.text : sentenceText;
  var art = state.currentArticle || {};
  state.activeLookup = {
    word: targetText, normalized: normalizeWord(targetText), phonetic: '', pos: '', meaning: '', contextNote: '', collocations: [],
    sentence: sentenceText, paragraph: paragraphText, _fallbackNotice: '', _metaText: '',
    articleId: art.id || 'custom', articleTitle: art.title || '英文文章', sourceUrl: art.sourceUrl || '', pIndex: pIndex, sIndex: sIndex, wIndex: wIndex
  };
  state.dictAudioUrl = '';
  state.lookupExpanded = false;
  state.lookupManualPos = null;
  state.lookupDockOverride = null;
  state.lookupOpenY = (typeof window !== 'undefined' && window.scrollY) || 0;

  document.getElementById('lookupHeadword').textContent = targetText;
  document.getElementById('lookupPhonetic').hidden = true;
  document.getElementById('lookupPos').hidden = true;
  document.getElementById('lookupHumanAudioBtn').hidden = true;
  var expBtn = document.getElementById('lookupExpandBtn');
  if (expBtn) { expBtn.setAttribute('aria-expanded', 'false'); expBtn.textContent = '詳情'; }
  updateLookupSaveBtn();

  var sheet = document.getElementById('lookupSheet');
  if (sheet) {
    sheet.removeAttribute('hidden');
    sheet.classList.remove('is-expanded', 'dock-top', 'is-manual-pos');
    sheet.style.top = '';
    sheet.style.left = '';
    sheet.style.bottom = '';
    sheet.classList.add('is-open', 'has-active-lookup');
  }
  if (typeof document !== 'undefined' && document.body) document.body.classList.add('has-lookup-open');

  var isSingleWord = !/\s/.test(targetText.trim());
  var hasApiKey = Boolean((state.aiConfig.apiKey || '').trim());
  var runAi = hasApiKey && (state.prefs.lookupMode !== 'fast_only' || Boolean(opts && opts.forceAi));

  var fastState = { done: false, data: null };
  var dictState = { done: !isSingleWord, data: null };
  var aiState = !hasApiKey
    ? { done: true, data: { _noKey: true }, status: '' }
    : (runAi
        ? { done: false, data: null, status: '✨ AI 語境解析補完中...' }
        : { done: true, data: { _manualFastOnly: true }, status: '' });
  var isCurrent = function () { return state.lookupSeq === seq && state.activeLookup && state.activeLookup.word === targetText; };

  renderLookupSheetResult(dictState, aiState, fastState);
  positionLookupBubble();

  var tasks = [];
  if (typeof fetchFastOnlineTranslation === 'function') {
    tasks.push(
      fetchFastOnlineTranslation(targetText).catch(function () { return null; }).then(function (fastRes) {
        if (!isCurrent()) return;
        fastState = { done: true, data: fastRes || null };
        if (fastRes) {
          if (!state.activeLookup.meaning && fastRes.translation) state.activeLookup.meaning = fastRes.translation;
          if (!state.activeLookup.pos && fastRes.pos) state.activeLookup.pos = fastRes.pos;
        }
        renderLookupSheetResult(dictState, aiState, fastState);
      })
    );
  } else {
    fastState = { done: true, data: null };
  }

  if (isSingleWord) {
    tasks.push(
      fetchFreeDictionary(targetText).catch(function () { return null; }).then(function (dictRes) {
        if (!isCurrent()) return;
        dictState = { done: true, data: dictRes || null };
        if (dictRes) {
          if (!state.activeLookup.phonetic && dictRes.phonetic) state.activeLookup.phonetic = dictRes.phonetic;
          if (dictRes.audioUrl) state.dictAudioUrl = dictRes.audioUrl;
        }
        renderLookupSheetResult(dictState, aiState, fastState);
      })
    );
  }

  if (runAi) {
    tasks.push(
      lookupWithAI(targetText, sentenceText, paragraphText, function (msg) {
        if (!isCurrent() || aiState.done) return;
        aiState.status = msg;
        renderLookupSheetResult(dictState, aiState, fastState);
      }).then(function (aiRes) {
        if (!isCurrent()) return;
        state.activeLookup.phonetic = aiRes.phonetic || state.activeLookup.phonetic;
        state.activeLookup.pos = aiRes.pos || state.activeLookup.pos;
        state.activeLookup.meaning = aiRes.meaning || state.activeLookup.meaning;
        state.activeLookup.contextNote = aiRes.contextNote || '';
        state.activeLookup.collocations = Array.isArray(aiRes.collocations) ? aiRes.collocations : [];
        state.activeLookup._fallbackNotice = aiRes._fallbackNotice || '';
        state.activeLookup._metaText = aiRes._metaText || '';
        aiState = { done: true, data: aiRes, status: '' };
        syncSavedVocabWithActiveLookup();
        renderLookupSheetResult(dictState, aiState, fastState);
        if (!state.dictAudioUrl && aiRes && aiRes.lemma) {
          var lemmaNorm = normalizeWord(aiRes.lemma);
          if (lemmaNorm && !/\s/.test(lemmaNorm) && lemmaNorm !== normalizeWord(targetText)) {
            return fetchFreeDictionary(lemmaNorm).catch(function () { return null; }).then(function (lemmaDict) {
              if (!isCurrent() || !lemmaDict) return;
              var changed = false;
              if (!state.activeLookup.phonetic && lemmaDict.phonetic) { state.activeLookup.phonetic = lemmaDict.phonetic; changed = true; }
              if (!state.dictAudioUrl && lemmaDict.audioUrl) { state.dictAudioUrl = lemmaDict.audioUrl; changed = true; }
              if (!dictState.data && lemmaDict.meanings && lemmaDict.meanings.length) { dictState = { done: true, data: lemmaDict }; changed = true; }
              if (changed) renderLookupSheetResult(dictState, aiState, fastState);
            });
          }
        }
      }).catch(function (e) {
        if (!isCurrent()) return;
        aiState = { done: true, data: { _aiError: e.message }, status: '' };
        renderLookupSheetResult(dictState, aiState, fastState);
      })
    );
  }

  await Promise.all(tasks);
}

function renderFastDictTermsHtml(fastRes) {
  if (!fastRes || !Array.isArray(fastRes.dictEntries) || !fastRes.dictEntries.length) return '';
  return '<div class="lookup-fast-dict-list">' + fastRes.dictEntries.slice(0, 2).map(function (ent) {
    return '<div>' + (ent.pos ? '<strong>[' + escapeHtml(ent.pos) + ']</strong> ' : '') + escapeHtml(ent.terms.join('、')) + '</div>';
  }).join('') + '</div>';
}

function renderLookupSheetResult(dictArg, aiArg, fastArg) {
  var cur = state.activeLookup;
  if (!cur) return;
  var dDone = (dictArg && typeof dictArg.done === 'boolean') ? dictArg.done : true;
  var dictRes = (dictArg && typeof dictArg.done === 'boolean') ? dictArg.data : dictArg;
  var aDone = (aiArg && typeof aiArg.done === 'boolean') ? aiArg.done : true;
  var aiRes = (aiArg && typeof aiArg.done === 'boolean') ? aiArg.data : aiArg;
  var aiStatus = (aiArg && aiArg.status) || '';
  var fDone = (fastArg && typeof fastArg.done === 'boolean') ? fastArg.done : true;
  var fastRes = (fastArg && typeof fastArg.done === 'boolean') ? fastArg.data : (fastArg || null);

  var phEl = document.getElementById('lookupPhonetic'), posEl = document.getElementById('lookupPos'), audioBtn = document.getElementById('lookupHumanAudioBtn');
  if (phEl) { phEl.textContent = cur.phonetic || ''; phEl.hidden = !cur.phonetic; }
  if (posEl) { posEl.textContent = cur.pos || ''; posEl.hidden = !cur.pos; }
  if (audioBtn) audioBtn.hidden = !state.dictAudioUrl;

  var miniParts = [];
  var hasFastMeaning = Boolean(fastRes && fastRes.translation);
  var hasAiMeaning = Boolean(aDone && aiRes && !aiRes._aiError && !aiRes._noKey && !aiRes._manualFastOnly && aiRes.meaning);

  if (!aDone) {
    if (hasFastMeaning) {
      miniParts.push('<div class="lookup-fast-meaning">' + escapeHtml(fastRes.translation) + '</div>');
      miniParts.push(renderFastDictTermsHtml(fastRes));
      miniParts.push('<div class="lookup-source-row"><span class="lookup-source-badge">⚡ ' + escapeHtml(fastRes.source || '線上翻譯') + '</span><span class="field-hint">' + escapeHtml(aiStatus || '✨ AI 語境解析補完中...') + '</span></div>');
    } else {
      miniParts.push('<div class="field-hint">' + escapeHtml(fDone ? (aiStatus || '✨ AI 語境解析查詢中...') : '⏳ 即時查詢線上字典與 AI 語境中...') + '</div>');
      if (dictRes && dictRes.meanings && dictRes.meanings[0]) {
        miniParts.push('<div style="margin-top:4px;font-size:0.86rem;color:var(--ink-muted);">[' + escapeHtml(dictRes.meanings[0].pos) + '] ' + escapeHtml(dictRes.meanings[0].def) + '</div>');
      }
    }
  } else if (hasAiMeaning) {
    if (cur._fallbackNotice) miniParts.push('<div class="field-hint" style="color:var(--accent);font-weight:700;margin-bottom:4px;">' + escapeHtml(cur._fallbackNotice) + '</div>');
    miniParts.push('<div class="lookup-fast-meaning">' + escapeHtml(cur.meaning) + '</div>');
    if (cur._metaText) miniParts.push('<div class="field-hint" style="margin-top:4px;">' + escapeHtml(cur._metaText) + '</div>');
  } else if (aiRes && aiRes._manualFastOnly) {
    if (hasFastMeaning) {
      miniParts.push('<div class="lookup-fast-meaning">' + escapeHtml(fastRes.translation) + '</div>');
      miniParts.push(renderFastDictTermsHtml(fastRes));
    } else if (dictRes && dictRes.meanings && dictRes.meanings[0]) {
      miniParts.push('<div style="font-size:0.9rem;">[' + escapeHtml(dictRes.meanings[0].pos) + '] ' + escapeHtml(dictRes.meanings[0].def) + '</div>');
    } else if (!fDone) {
      miniParts.push('<div class="field-hint">⏳ 正在取得線上字典釋義...</div>');
    } else {
      miniParts.push('<div class="field-hint">線上字典查無此條目，可點擊下方進行 AI 語境解析。</div>');
    }
    miniParts.push('<div class="lookup-source-row">' +
      (hasFastMeaning ? '<span class="lookup-source-badge">⚡ ' + escapeHtml(fastRes.source || '線上翻譯') + '</span>' : '') +
      '<button type="button" class="btn-soft" style="min-height:30px;padding:3px 10px;font-size:0.78rem;" onclick="triggerAiForActiveLookup()">✨ AI 語境解析</button>' +
      '</div>');
  } else if (aiRes && aiRes._noKey) {
    if (hasFastMeaning) {
      miniParts.push('<div class="lookup-fast-meaning">' + escapeHtml(fastRes.translation) + '</div>');
      miniParts.push(renderFastDictTermsHtml(fastRes));
      miniParts.push('<div class="lookup-source-row"><span class="lookup-source-badge">⚡ ' + escapeHtml(fastRes.source || '線上翻譯') + '</span><button type="button" class="btn-soft" style="min-height:28px;padding:2px 9px;font-size:0.76rem;" onclick="openSettingsDialog()">設定免費 AI Key 看語境</button></div>');
    } else {
      var dictQuick = (dictRes && dictRes.meanings && dictRes.meanings[0])
        ? ('<div style="font-size:0.88rem;margin-bottom:6px;">[' + escapeHtml(dictRes.meanings[0].pos) + '] ' + escapeHtml(dictRes.meanings[0].def) + '</div>')
        : '';
      miniParts.push(dictQuick + '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:10px;background:var(--surface);border:1px solid var(--border);"><span class="field-hint">' + (fDone ? '設定免費 Gemini Key 即可顯示完整語境解釋' : '⏳ 正在取得線上即時翻譯...') + '</span><button type="button" class="btn-soft" onclick="openSettingsDialog()">設定 Key</button></div>');
    }
  } else if (aiRes && aiRes._aiError) {
    if (hasFastMeaning) {
      miniParts.push('<div class="lookup-fast-meaning">' + escapeHtml(fastRes.translation) + '</div>');
      miniParts.push(renderFastDictTermsHtml(fastRes));
    }
    miniParts.push('<div style="margin-top:6px;padding:8px 10px;border-radius:10px;background:var(--danger-soft);border:1px solid color-mix(in srgb, var(--danger) 28%, transparent);"><div class="field-hint" style="color:var(--danger);font-weight:700;">⚠️ ' + escapeHtml(aiRes._aiError) + '</div><div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;"><button type="button" class="btn-soft" onclick="retryActiveLookup()">🔄 重試 AI</button><button type="button" class="btn-soft" onclick="rebenchmarkAndRetryLookup()">⚡ 測速換模</button><button type="button" class="btn-soft" onclick="openSettingsDialog()">⚙️ 設定</button></div></div>');
  } else if (cur.meaning) {
    miniParts.push('<div class="lookup-fast-meaning">' + escapeHtml(cur.meaning) + '</div>');
  } else if (dictRes && dictRes.meanings && dictRes.meanings[0]) {
    miniParts.push('<div style="font-size:0.9rem;">[' + escapeHtml(dictRes.meanings[0].pos) + '] ' + escapeHtml(dictRes.meanings[0].def) + '</div>');
  }

  var detailParts = [];
  if (cur.contextNote) detailParts.push('<div><strong>語境解析：</strong>' + escapeHtml(cur.contextNote) + '</div>');
  if (cur.collocations && cur.collocations.length) {
    detailParts.push('<div style="margin-top:6px;"><strong>常見搭配：</strong>' + cur.collocations.map(function (c) { return '<span class="tag-chip" style="margin-inline-end:4px;">' + escapeHtml(c) + '</span>'; }).join('') + '</div>');
  }
  if (hasFastMeaning && hasAiMeaning) {
    detailParts.push('<div style="margin-top:6px;padding-top:6px;border-top:1px solid var(--border);font-size:0.84rem;color:var(--ink-muted);"><strong>' + escapeHtml(fastRes.source || '線上字典') + '：</strong>' + escapeHtml(fastRes.translation) + renderFastDictTermsHtml(fastRes) + '</div>');
  }
  if (dictRes && dictRes.meanings && dictRes.meanings.length) {
    detailParts.push('<div style="margin-top:6px;padding-top:6px;border-top:1px solid var(--border);font-size:0.84rem;color:var(--ink-muted);"><strong>英英字典：</strong>' +
      dictRes.meanings.map(function (m) { return '<div>[' + escapeHtml(m.pos) + '] ' + escapeHtml(m.def) + '</div>'; }).join('') + '</div>');
  } else if (!dDone) {
    detailParts.push('<div class="field-hint">⏳ 同步讀取英英字典與發音中...</div>');
  }
  var count = state.lookupCounts[cur.normalized] || 0;
  if (state.prefs.autoSavePrompt && count >= 2 && !isCurrentLookupSaved()) {
    detailParts.push('<div class="field-hint" style="color:var(--accent);font-weight:700;margin-top:6px;">💡 已查詢過 ' + count + ' 次，建議按「⭐ 收藏生字」納入複習！</div>');
  }

  var miniBox = document.getElementById('lookupMiniBox');
  var detailBox = document.getElementById('lookupDetailBox');
  if (miniBox) miniBox.innerHTML = miniParts.join('') || '<div class="field-hint">點擊下方「⭐ 收藏生字」可保留此字與原句。</div>';
  if (detailBox) detailBox.innerHTML = detailParts.join('') || '<div class="field-hint">點擊上方「📝 翻這整句」或句尾「譯」可看整句解析。</div>';
  updateLookupSaveBtn();

  if (!isSplitLookupLayout()) {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(positionLookupBubble);
    else positionLookupBubble();
  }
}

function isCurrentLookupSaved() { return Boolean(state.activeLookup && state.vocab.some(function (v) { return v.normalized === state.activeLookup.normalized; })); }
function updateLookupSaveBtn() {
  var b = document.getElementById('lookupSaveBtn');
  if (!b) return;
  var saved = isCurrentLookupSaved();
  b.textContent = saved ? '✅ 已收藏' : '⭐ 收藏生字';
  b.setAttribute('aria-pressed', String(saved));
  b.classList.toggle('is-saved', saved);
}
function toggleSaveLookupToVocab() {
  if (!state.activeLookup) return;
  if (isCurrentLookupSaved()) {
    state.vocab = state.vocab.filter(function (v) { return v.normalized !== state.activeLookup.normalized; });
    saveVocab(); updateLookupSaveBtn(); renderReaderArticle(); showToast('已從生字本移除'); return;
  }
  state.vocab = upsertVocabEntry(state.vocab, state.activeLookup);
  saveVocab(); updateLookupSaveBtn(); renderReaderArticle(); showToast('已收藏「' + state.activeLookup.word + '」與完整出處段落');
}
function translateSentenceFromLookup() {
  if (!state.activeLookup) return;
  var p = state.activeLookup.pIndex, s = state.activeLookup.sIndex;
  if (!isSplitLookupLayout()) closeLookupSheet();
  toggleSentenceTranslation(p, s);
}
function closeLookupSheet() {
  var s = document.getElementById('lookupSheet');
  if (s) {
    s.classList.remove('is-open', 'has-active-lookup', 'is-expanded', 'is-floating', 'dock-top', 'is-manual-pos', 'uses-css-anchor', 'prefer-above', 'prefer-below');
    s.style.top = '';
    s.style.left = '';
    s.style.bottom = '';
  }
  if (typeof document !== 'undefined' && document.body) document.body.classList.remove('has-lookup-open');
  state.activeLookup = null;
  state.lookupAnchorEl = null;
  state.lookupAnchorRect = null;
  state.lookupExpanded = false;
  state.lookupManualPos = null;
  state.lookupDockOverride = null;
  state.lookupDragging = false;
  hidePhraseDragPreview();
  clearWordSelectionMarks();
}

var _phraseDragBound = false;

function initWordModePhraseDrag() {
  if (_phraseDragBound) return;
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  var container = document.getElementById('readerArticleContainer');
  if (!container || typeof container.addEventListener !== 'function') return;
  if (typeof window.addEventListener !== 'function') return;
  _phraseDragBound = true;

  var drag = null;

  function readWordRef(el) {
    if (!el || !el.dataset) return null;
    var p = Number(el.dataset.p), s = Number(el.dataset.s), w = Number(el.dataset.w);
    if (!Number.isFinite(p) || !Number.isFinite(s) || !Number.isFinite(w)) return null;
    return { pIndex: p, sIndex: s, wIndex: w };
  }

  function clearDragTimers() {
    if (drag && drag.holdTimer) {
      clearTimeout(drag.holdTimer);
      drag.holdTimer = null;
    }
  }

  function cleanupVisuals(preserveMarks) {
    container.classList.remove('is-phrase-dragging');
    hidePhraseDragPreview();
    if (!preserveMarks) clearWordSelectionMarks();
  }

  function activateDrag(isHold) {
    if (!drag || drag.active) return;
    drag.active = true;
    clearDragTimers();
    container.classList.add('is-phrase-dragging');
    try {
      var sel = typeof document.getSelection === 'function' ? document.getSelection() : null;
      if (sel && typeof sel.removeAllRanges === 'function') sel.removeAllRanges();
    } catch (e) {}
    if (drag.startEl) {
      clearWordSelectionMarks();
      drag.startEl.classList.add('is-phrase-anchor');
    }
    var startText = drag.startEl ? drag.startEl.textContent.trim() : '';
    var rect = drag.startEl && typeof drag.startEl.getBoundingClientRect === 'function'
      ? drag.startEl.getBoundingClientRect() : null;
    updatePhraseDragPreview(startText ? ('↔ 拖拉選片語：' + startText) : '', rect, drag.pointerType === 'touch');
    if (isHold && typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
      try { navigator.vibrate(10); } catch (e) {}
    }
  }

  function cancelDrag(preserveMarks) {
    if (!drag) return;
    clearDragTimers();
    cleanupVisuals(Boolean(preserveMarks));
    drag = null;
  }

  function updateDragTarget(clientX, clientY) {
    if (!drag || !drag.active) return;
    var targetEl = findWordAtPoint(clientX, clientY, drag.startWord.pIndex);
    if (!targetEl) return;
    var ref = readWordRef(targetEl);
    if (!ref || ref.pIndex !== drag.startWord.pIndex) return;
    if (drag.endWord && drag.endWord.sIndex === ref.sIndex && drag.endWord.wIndex === ref.wIndex) return;
    drag.endWord = ref;

    var pObj = getParagraphObj(drag.startWord.pIndex);
    var sliceInfo = pObj ? buildPhraseSlice(pObj, drag.startWord, drag.endWord) : null;
    if (sliceInfo) {
      var hl = highlightPhraseRange(drag.startWord.pIndex, sliceInfo.allTokens, sliceInfo.start, sliceInfo.end, drag.startWord);
      updatePhraseDragPreview('✨ ' + sliceInfo.phraseText, hl.unionRect, drag.pointerType === 'touch');
    } else {
      clearWordSelectionMarks();
      if (drag.startEl) drag.startEl.classList.add('is-phrase-anchor');
      var wText = drag.startEl ? drag.startEl.textContent.trim() : '';
      var rect = drag.startEl && typeof drag.startEl.getBoundingClientRect === 'function'
        ? drag.startEl.getBoundingClientRect() : null;
      updatePhraseDragPreview(wText ? ('↔ 拖拉選片語：' + wText) : '', rect, drag.pointerType === 'touch');
    }
  }

  container.addEventListener('pointerdown', function (e) {
    if ((state.prefs.mode || 'word') !== 'word') return;
    if (e.pointerType === 'mouse' && typeof e.button === 'number' && e.button !== 0) return;
    if (!e.target || typeof e.target.closest !== 'function') return;
    if (e.target.closest('.sent-trans-btn')) return;
    var wordEl = e.target.closest('.er-word');
    if (!wordEl) return;
    var startRef = readWordRef(wordEl);
    if (!startRef) return;

    cancelDrag(true);
    var pointerId = e.pointerId != null ? e.pointerId : 1;
    drag = {
      pointerId: pointerId,
      pointerType: e.pointerType || 'mouse',
      startX: Number(e.clientX) || 0,
      startY: Number(e.clientY) || 0,
      startWord: startRef,
      endWord: startRef,
      startEl: wordEl,
      active: false,
      holdTimer: null
    };

    if (drag.pointerType === 'touch') {
      drag.holdTimer = setTimeout(function () {
        if (!drag || drag.pointerId !== pointerId || drag.active) return;
        activateDrag(true);
      }, 220);
    }
  });

  window.addEventListener('pointermove', function (e) {
    if (!drag) return;
    var pointerId = e.pointerId != null ? e.pointerId : 1;
    if (pointerId !== drag.pointerId) return;
    var cx = Number(e.clientX) || 0;
    var cy = Number(e.clientY) || 0;
    var dx = cx - drag.startX;
    var dy = cy - drag.startY;
    var dist = Math.hypot(dx, dy);

    if (!drag.active) {
      if (drag.pointerType === 'touch') {
        if (dist >= 10 && Math.abs(dy) > Math.abs(dx) * 1.15) {
          cancelDrag(true);
          return;
        }
        if (Math.abs(dx) >= 12 && Math.abs(dx) >= Math.abs(dy) * 1.15) {
          activateDrag(false);
        }
      } else {
        if (dist >= 6) {
          activateDrag(false);
        }
      }
    }

    if (drag && drag.active) {
      updateDragTarget(cx, cy);
    }
  });

  window.addEventListener('touchmove', function (e) {
    if (drag && drag.active && e.cancelable && typeof e.preventDefault === 'function') {
      e.preventDefault();
    }
  }, { passive: false });

  container.addEventListener('contextmenu', function (e) {
    if ((drag && drag.active) || (state._suppressWordClickUntil && Date.now() < state._suppressWordClickUntil)) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
    }
  });

  window.addEventListener('pointerup', function (e) {
    if (!drag) return;
    var pointerId = e.pointerId != null ? e.pointerId : 1;
    if (pointerId !== drag.pointerId) return;

    var curDrag = drag;
    clearDragTimers();
    drag = null;
    container.classList.remove('is-phrase-dragging');
    hidePhraseDragPreview();

    if (!curDrag.active) return;

    state._suppressWordClickUntil = Date.now() + 400;
    if (typeof e.clientX === 'number' && typeof e.clientY === 'number') {
      var finalTarget = findWordAtPoint(e.clientX, e.clientY, curDrag.startWord.pIndex);
      var finalRef = readWordRef(finalTarget);
      if (finalRef && finalRef.pIndex === curDrag.startWord.pIndex) {
        curDrag.endWord = finalRef;
      }
    }

    var pObj = getParagraphObj(curDrag.startWord.pIndex);
    var sliceInfo = pObj ? buildPhraseSlice(pObj, curDrag.startWord, curDrag.endWord) : null;
    if (sliceInfo) {
      var hl = highlightPhraseRange(curDrag.startWord.pIndex, sliceInfo.allTokens, sliceInfo.start, sliceInfo.end, null);
      if (state.prefs.autoSpeakTap || state.prefs.autoSpeakSelection) speakText(sliceInfo.phraseText);
      openPhraseLookup(sliceInfo.phraseText, curDrag.startWord.pIndex, sliceInfo.firstSentenceIndex, hl.firstEl, hl.unionRect);
    } else if (curDrag.startEl) {
      var rawWord = curDrag.startEl.textContent.trim();
      if (state.prefs.autoSpeakTap) speakText(rawWord);
      openWordLookup(rawWord, curDrag.startWord.pIndex, curDrag.startWord.sIndex, curDrag.startWord.wIndex, curDrag.startEl);
    }
  });

  window.addEventListener('pointercancel', function (e) {
    if (!drag) return;
    var pointerId = e.pointerId != null ? e.pointerId : 1;
    if (pointerId !== drag.pointerId) return;
    cancelDrag(false);
  });
}

function initLookupDrag() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  var handle = document.getElementById('lookupDragHandle');
  var sheet = document.getElementById('lookupSheet');
  if (!handle || !sheet || typeof handle.addEventListener !== 'function') return;

  var activePointerId = null;
  var startX = 0, startY = 0, offsetX = 0, offsetY = 0, didDrag = false;

  handle.addEventListener('pointerdown', function (e) {
    if (isSplitLookupLayout()) return;
    if (typeof e.button === 'number' && e.button !== 0) return;
    var rect = sheet.getBoundingClientRect();
    activePointerId = e.pointerId;
    startX = e.clientX;
    startY = e.clientY;
    offsetX = e.clientX - rect.left;
    offsetY = e.clientY - rect.top;
    didDrag = false;
    state.lookupDragging = false;
    if (typeof handle.setPointerCapture === 'function') {
      try { handle.setPointerCapture(e.pointerId); } catch (err) {}
    }
  });

  handle.addEventListener('pointermove', function (e) {
    if (activePointerId === null || e.pointerId !== activePointerId) return;
    if (!didDrag) {
      if (Math.hypot(e.clientX - startX, e.clientY - startY) < 4) return;
      didDrag = true;
      state.lookupDragging = true;
      handle.classList.add('dragging');
    }
    moveLookupSheetTo(e.clientX - offsetX, e.clientY - offsetY);
  });

  var endDrag = function (e) {
    if (activePointerId === null || (e && typeof e.pointerId === 'number' && e.pointerId !== activePointerId)) return;
    activePointerId = null;
    handle.classList.remove('dragging');
    if (didDrag) {
      announceLookupPosition('已移動查字卡位置');
    }
    didDrag = false;
    state.lookupDragging = false;
  };
  handle.addEventListener('lostpointercapture', endDrag);
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);

  handle.addEventListener('keydown', function (e) {
    if (isSplitLookupLayout()) return;
    var dx = 0, dy = 0, step = 18;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowUp') dy = -step;
    else if (e.key === 'ArrowDown') dy = step;
    else return;
    e.preventDefault();
    var rect = sheet.getBoundingClientRect();
    var baseLeft = state.lookupManualPos ? state.lookupManualPos.left : rect.left;
    var baseTop = state.lookupManualPos ? state.lookupManualPos.top : rect.top;
    moveLookupSheetTo(baseLeft + dx, baseTop + dy);
    announceLookupPosition('已調整查字卡位置');
  });
}

function initLookupAutoDismiss() {
  initLookupDrag();
  initWordModePhraseDrag();
  document.addEventListener('click', function (e) {
    if (state._suppressWordClickUntil && Date.now() < state._suppressWordClickUntil) return;
    if (isSplitLookupLayout()) return;
    var sheet = document.getElementById('lookupSheet');
    if (!sheet || !sheet.classList.contains('is-open')) return;
    if (sheet.contains(e.target)) return;
    if (e.target && e.target.closest && (e.target.closest('.er-word') || e.target.closest('#selectionActionBar') || e.target.closest('.sent-trans-btn'))) return;
    closeLookupSheet();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var sheet = document.getElementById('lookupSheet');
    if (sheet && sheet.classList.contains('is-open') && !document.querySelector('dialog[open]')) {
      closeLookupSheet();
    }
  });
  window.addEventListener('scroll', function () {
    if (isSplitLookupLayout() || state.lookupExpanded || state.lookupManualPos || state.lookupDragging) return;
    if (state._lookupAutoScrollAt && (Date.now() - state._lookupAutoScrollAt) < 350) return;
    var sheet = document.getElementById('lookupSheet');
    if (!sheet || !sheet.classList.contains('is-open')) return;
    if (Math.abs((window.scrollY || 0) - state.lookupOpenY) > 150) closeLookupSheet();
  }, { passive: true });
  window.addEventListener('resize', function () {
    var sheet = document.getElementById('lookupSheet');
    if (sheet && (sheet.classList.contains('is-open') || isSplitLookupLayout())) positionLookupBubble();
  });
}
