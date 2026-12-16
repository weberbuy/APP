// =========================================================================
// 1. 跨 App 隔離命名空間儲存 (er_*) 與核心純函式
// =========================================================================
function createFallbackStore(prefix) {
  return {
    get: function (name, fallback) {
      try { var v = localStorage.getItem(prefix + name); return v === null ? (fallback === undefined ? '' : fallback) : v; }
      catch (e) { return fallback === undefined ? '' : fallback; }
    },
    set: function (name, value) {
      try { localStorage.setItem(prefix + name, String(value)); return true; } catch (e) { return false; }
    },
    remove: function (name) {
      try { localStorage.removeItem(prefix + name); return true; } catch (e) { return false; }
    }
  };
}

var erStore = (typeof window !== 'undefined' && window.WeberStorage && window.WeberStorage.createScopedStorage)
  ? window.WeberStorage.createScopedStorage('er_')
  : createFallbackStore('er_');

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try { return JSON.parse(raw); } catch (e) { return fallback; }
}

function normalizeWord(raw) {
  return String(raw || '').trim().replace(/[’‘]/g, "'").toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9']+$/g, '');
}

var ABBR_REGEX = /\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|e\.g|i\.e|U\.S|U\.K|Inc|Ltd|Corp|No|Fig|Jan|Feb|Mar|Apr|Aug|Sept|Oct|Nov|Dec)\./gi;

function splitSentencesFallback(paragraphText) {
  var clean = String(paragraphText || '').trim();
  if (!clean) return [];
  var placeholders = [];
  var masked = clean.replace(ABBR_REGEX, function (m) {
    var token = '__ABBR_' + placeholders.length + '__';
    placeholders.push(m);
    return token;
  });
  return masked.split(/(?<=[.!?]["'”’)]*)\s+(?=[A-Z0-9“"'(])/).map(function (part) {
    return part.replace(/__ABBR_(\d+)__/g, function (_, idx) { return placeholders[Number(idx)] || ''; }).trim();
  }).filter(Boolean);
}

function tokenizeWordsFallback(sentenceText) {
  var tokens = [];
  var re = /([A-Za-z]+(?:['’][A-Za-z]+)?|[^A-Za-z]+)/g;
  var m;
  while ((m = re.exec(sentenceText)) !== null) {
    var val = m[0];
    var isWord = /^[A-Za-z]/.test(val);
    tokens.push({ text: val, isWord: isWord, norm: isWord ? normalizeWord(val) : '' });
  }
  return tokens;
}

function tokenizeSingleSentence(sText, wordSeg) {
  var str = String(sText || '');
  var seg = wordSeg;
  if (!seg && typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    seg = new Intl.Segmenter('en', { granularity: 'word' });
  }
  if (seg) {
    var tokens = [];
    var wIdx = 0;
    for (var wStep of seg.segment(str)) {
      var isW = Boolean(wStep.isWordLike && /[A-Za-z]/.test(wStep.segment));
      tokens.push({ wIndex: wIdx++, text: wStep.segment, isWord: isW, norm: isW ? normalizeWord(wStep.segment) : '' });
    }
    return tokens;
  }
  return tokenizeWordsFallback(str).map(function (tk, i) {
    return { wIndex: i, text: tk.text, isWord: tk.isWord, norm: tk.norm };
  });
}

function buildSegmentedTitle(titleText) {
  var clean = String(titleText || '').trim();
  if (!clean) return null;
  var tokens = tokenizeSingleSentence(clean);
  return {
    pIndex: -1,
    text: clean,
    hasEnglishWords: tokens.some(function (t) { return t.isWord; }),
    sentences: [{ sIndex: 0, text: clean, tokens: tokens }]
  };
}

function segmentArticle(paragraphsInput) {
  var rawList = Array.isArray(paragraphsInput) ? paragraphsInput : String(paragraphsInput || '').split(/\n{2,}/);
  var paragraphs = rawList.map(function (p) { return String(p || '').trim(); }).filter(Boolean);
  var hasSeg = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function';
  var sentSeg = hasSeg ? new Intl.Segmenter('en', { granularity: 'sentence' }) : null;
  var wordSeg = hasSeg ? new Intl.Segmenter('en', { granularity: 'word' }) : null;

  return paragraphs.map(function (pText, pIndex) {
    var rawSentences;
    if (sentSeg) {
      rawSentences = [];
      var buf = '';
      for (var step of sentSeg.segment(pText)) {
        buf += step.segment;
        var trimmed = buf.trim();
        if (trimmed && !/(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|U\.S|U\.K|e\.g|i\.e)\.$/i.test(trimmed)) {
          rawSentences.push(trimmed);
          buf = '';
        }
      }
      if (buf.trim()) rawSentences.push(buf.trim());
    } else {
      rawSentences = splitSentencesFallback(pText);
    }

    var sentences = rawSentences.map(function (sText, sIndex) {
      return { sIndex: sIndex, text: sText, tokens: tokenizeSingleSentence(sText, wordSeg) };
    });
    return { pIndex: pIndex, text: pText, sentences: sentences };
  });
}

function filterTldrItems(items, showSponsors) {
  var list = Array.isArray(items) ? items : [];
  if (showSponsors) return list.slice();
  return list.filter(function (item) { return !item.isSponsor && !/\(Sponsor\)/i.test(item.title || ''); });
}

function isPaywallOrBlockedText(text) {
  var lower = String(text || '').toLowerCase();
  if (!lower) return false;
  var cues = [
    'just a moment...',
    'enable javascript and cookies to continue',
    'verify you are human',
    'checking your browser before accessing',
    'cloudflare ray id',
    'access denied',
    '403 forbidden',
    'subscribe to continue reading',
    'already a subscriber? sign in',
    'please complete the security check'
  ];
  return cues.some(function (cue) { return lower.includes(cue); });
}

function parseReaderMarkdownToArticle(rawText, fallbackTitle) {
  var text = String(rawText || '').replace(/\r\n/g, '\n');
  var title = String(fallbackTitle || '').trim();
  var titleMatch = text.match(/^Title:\s*(.+)$/im);
  if (titleMatch && titleMatch[1].trim()) title = titleMatch[1].trim();

  var mdMarker = text.indexOf('Markdown Content:');
  var body = mdMarker !== -1 ? text.slice(mdMarker + 'Markdown Content:'.length) : text;

  // 清除圖片、程式碼區塊圍欄、分隔線與雜訊行
  body = body.replace(/```[\s\S]*?```/g, '\n');
  body = body.replace(/!\[[^\]]*\]\([^)]*\)/g, '');
  body = body.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');

  var navBoilerplate = /^(?:skip to(?: main)? content|sign in|log in|sign up|subscribe|accept(?: all)? cookies|cookie policy|privacy policy|terms of service|share this|table of contents|read more|related articles|back to top|advertisement|sponsored)$/i;
  var lines = body.split('\n');
  var cleanLines = [];
  for (var i = 0; i < lines.length; i++) {
    var ln = lines[i].trim();
    if (!ln) { cleanLines.push(''); continue; }
    if (/^(?:[-*_]{3,}|[=+]{3,})$/.test(ln)) continue;
    if (/^https?:\/\/\S+$/i.test(ln)) continue;
    if (/^(?:Title|URL Source|Published Time|Warning):/i.test(ln) && mdMarker === -1) continue;
    var headingMatch = ln.match(/^#{1,6}\s+(.+)$/);
    if (headingMatch) {
      var hText = headingMatch[1].replace(/[*_`~]/g, '').trim();
      if (!title && hText.length >= 6 && hText.length <= 140) title = hText;
      if (hText && !navBoilerplate.test(hText)) {
        cleanLines.push('');
        cleanLines.push('[小節] ' + hText);
        cleanLines.push('');
      }
      continue;
    }
    var stripped = ln.replace(/^>\s?/, '').replace(/^[-*+]\s+/, '').replace(/[*_`~]/g, '').replace(/\s+/g, ' ').trim();
    if (!stripped || navBoilerplate.test(stripped)) continue;
    if (stripped.length < 18 && !/[.!?]$/.test(stripped)) continue;
    cleanLines.push(stripped);
  }

  var paragraphs = cleanLines.join('\n').split(/\n{2,}/).map(function (blk) {
    return blk.replace(/\s+/g, ' ').trim();
  }).filter(function (p) {
    if (!p) return false;
    if (/^\[小節\]\s+/.test(p)) return true;
    return p.length >= 28;
  }).slice(0, 120);

  return {
    title: title || '英文閱讀文章',
    paragraphs: paragraphs
  };
}

function calculateNextSrs(currentSrs, rating, nowMs) {
  var now = typeof nowMs === 'number' ? nowMs : Date.now();
  var base = currentSrs && typeof currentSrs === 'object' ? currentSrs : { box: 0, intervalDays: 0, ease: 2.5, reviews: 0, lapses: 0 };
  var box = Number(base.box) || 0;
  var ease = Number(base.ease) || 2.5;
  var reviews = (Number(base.reviews) || 0) + 1;
  var lapses = Number(base.lapses) || 0;
  var intervalDays = Number(base.intervalDays) || 0;
  var nextReviewAt = now;

  if (rating === 'again') {
    box = 0; intervalDays = 0; lapses += 1; ease = Math.max(1.3, ease - 0.2);
    nextReviewAt = now + 10 * 60 * 1000;
  } else if (rating === 'good') {
    var goodSeq = [1, 3, 7, 14, 30];
    intervalDays = box < goodSeq.length ? goodSeq[box] : Math.round(intervalDays * ease);
    box += 1;
    nextReviewAt = now + intervalDays * 24 * 60 * 60 * 1000;
  } else if (rating === 'easy') {
    var easySeq = [3, 7, 16, 35, 60];
    intervalDays = box < easySeq.length ? easySeq[box] : Math.round(intervalDays * ease * 1.25);
    box += 2; ease = Math.min(3.0, ease + 0.1);
    nextReviewAt = now + intervalDays * 24 * 60 * 60 * 1000;
  }
  return { box: box, intervalDays: intervalDays, ease: Number(ease.toFixed(2)), reviews: reviews, lapses: lapses, nextReviewAt: nextReviewAt };
}

function upsertVocabEntry(vocabList, entry) {
  var list = Array.isArray(vocabList) ? vocabList.slice() : [];
  var norm = normalizeWord(entry.normalized || entry.word || '');
  if (!norm) return list;
  var now = Date.now();
  var idx = list.findIndex(function (item) { return item.normalized === norm && item.articleId === entry.articleId; });
  if (idx === -1) idx = list.findIndex(function (item) { return item.normalized === norm; });
  if (idx >= 0) {
    var prev = list[idx];
    list[idx] = Object.assign({}, prev, entry, {
      id: prev.id, normalized: norm,
      srs: prev.srs || { box: 0, intervalDays: 0, ease: 2.5, reviews: 0, lapses: 0, nextReviewAt: now },
      createdAt: prev.createdAt || now, updatedAt: now
    });
  } else {
    list.unshift(Object.assign({}, entry, {
      id: entry.id || ('v_' + now + '_' + Math.random().toString(36).slice(2, 7)),
      normalized: norm,
      srs: entry.srs || { box: 0, intervalDays: 0, ease: 2.5, reviews: 0, lapses: 0, nextReviewAt: now },
      createdAt: now, updatedAt: now
    }));
  }
  return list;
}

// =========================================================================
// 2. 狀態與主題同步 (weber_theme)
// =========================================================================
var STARTER_TLDR_FEED = {
  updatedAt: '2026-12-08T00:00:00Z',
  editions: [{
    id: 'tech', name: 'TLDR Tech',
    issues: [{
      date: '2026-12-08', issueUrl: 'https://tldr.tech/tech/archives',
      items: [{
        id: 'starter-tech-1', section: 'Big Tech & Startups',
        title: 'Welcome to EnglishReader Built-in TLDR Bookshelf (2 minute read)',
        readTime: '2 min', url: 'https://tldr.tech/tech/archives',
        summary: 'Tap any word below to hear instant pronunciation and inspect its contextual meaning. Use the sentence button to translate full sentences, or switch to Phrase mode to tap start and end words without dragging.',
        paragraphs: [
          'Tap any word below to hear instant pronunciation and inspect its contextual meaning. Use the sentence button to translate full sentences, or switch to Phrase mode to tap start and end words without dragging.',
          'Saved vocabulary cards keep the original sentence and the full source paragraph, so you can always recall exactly how a phrase was used in context.'
        ],
        isSponsor: false
      }]
    }]
  }]
};

var FONT_STEPS = [{ label: '小', size: '0.98rem' }, { label: '標準', size: '1.12rem' }, { label: '大', size: '1.26rem' }, { label: '特大', size: '1.42rem' }];
var SPEED_STEPS = [0.75, 0.9, 1.0, 1.15];

var state = {
  activeTab: 'bookshelf', tldrFeed: STARTER_TLDR_FEED, activeEditionId: 'tech', activeIssueDate: '', showSponsors: false,
  articles: [], readArticleIds: [], vocab: [],
  aiConfig: {
    provider: 'gemini', apiKey: '', model: 'gemini-2.5-flash', apiVersion: 'v1beta',
    cachedModels: [], modelLatencies: {}, lastBenchmarkAt: 0,
    baseUrl: 'https://api.openai.com/v1', webProxy: '', usePublicReaderProxy: true
  },
  prefs: { mode: 'word', lookupMode: 'hybrid', autoSpeakTap: true, autoSpeakSelection: false, autoSavePrompt: true, rateIdx: 2, fontIdx: 1, voiceURI: '' },
  translationCache: {}, fastDictCache: {}, lookupCounts: {}, currentArticle: null, segmentedTitle: null, segmentedParagraphs: [], sentenceTranslations: {},
  phraseAnchor: null, _suppressWordClickUntil: 0, activeLookup: null, lookupSeq: 0,
  lookupExpanded: false, lookupAnchorEl: null, lookupAnchorRect: null, lookupOpenY: 0,
  lookupDockSide: 'bottom', lookupDockOverride: null, lookupManualPos: null, lookupDragging: false,
  dictAudioUrl: '', dictCache: {}, vocabSubMode: 'review',
  reviewQueue: [], reviewFlipped: false, reviewShowHint: false, isReadingAll: false, pendingSelectionText: '',
  bookshelfScrollY: 0, readerOriginTab: 'bookshelf', historyDepth: 0
};

function readStoredTheme() {
  try { var s = localStorage.getItem('weber_theme'); return (s === 'dark' || s === 'light') ? s : null; } catch (e) { return null; }
}
function writeStoredTheme(value) {
  try {
    if (value === 'dark' || value === 'light') localStorage.setItem('weber_theme', value);
    else localStorage.removeItem('weber_theme');
  } catch (e) {}
}
function getSystemScheme() {
  return (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-color-scheme: dark)').matches) ? 'dark' : 'light';
}
function applyTheme(stored) {
  var valid = (stored === 'dark' || stored === 'light') ? stored : null;
  var meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.content = valid || 'light dark';
  var isDark = (valid || getSystemScheme()) === 'dark';
  document.documentElement.classList.toggle('dark', isDark);
  var icon = document.getElementById('themeToggleIcon');
  if (icon) icon.textContent = isDark ? '☀️' : '🌙';
  var sel = document.getElementById('themeModeSelect');
  if (sel) sel.value = valid || 'system';
}
function toggleThemeQuick() {
  var target = document.documentElement.classList.contains('dark') ? 'light' : 'dark';
  var nextStored = (target === getSystemScheme()) ? null : target;
  writeStoredTheme(nextStored);
  applyTheme(nextStored);
}
function onThemeSelectChange() {
  var sel = document.getElementById('themeModeSelect');
  if (!sel) return;
  var nextStored = (sel.value === 'light' || sel.value === 'dark') ? sel.value : null;
  writeStoredTheme(nextStored);
  applyTheme(nextStored);
}
function initThemeSync() {
  applyTheme(readStoredTheme());
  window.addEventListener('storage', function (e) { if (e.key === 'weber_theme') applyTheme(readStoredTheme()); });
  if (typeof window.matchMedia === 'function') {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', function () { if (!readStoredTheme()) applyTheme(null); });
  }
}

// =========================================================================
// 3. 分頁、Dialog 與工具函式
// =========================================================================
function syncTabHostPlacement() {
  var tablist = document.getElementById('mainTablist');
  var desktopSlot = document.getElementById('desktopTabHost');
  var mobileHost = document.getElementById('mobileTabHost');
  if (!tablist || !desktopSlot || !mobileHost) return;
  var target = window.innerWidth >= 760 ? desktopSlot : mobileHost;
  if (tablist.parentElement !== target) target.appendChild(tablist);
}

function syncDocumentTitleForTab(tabId) {
  if (typeof document === 'undefined') return;
  if (tabId === 'reader') {
    var artTitle = state.currentArticle && state.currentArticle.title ? String(state.currentArticle.title).trim() : '';
    document.title = artTitle ? (artTitle + ' · EnglishReader') : '閱讀器 · EnglishReader';
  } else if (tabId === 'vocab') {
    document.title = '生字複習 · EnglishReader';
  } else {
    document.title = 'EnglishReader · AI 英文點讀與生字複習';
  }
}

function switchMainTab(tabId, options) {
  var opts = options || {};
  var prevTab = state.activeTab;
  if (prevTab === 'bookshelf' && tabId !== 'bookshelf') {
    state.bookshelfScrollY = (typeof window !== 'undefined' && typeof window.scrollY === 'number') ? window.scrollY : 0;
  }
  if (tabId === 'reader' && prevTab !== 'reader') {
    state.readerOriginTab = prevTab || 'bookshelf';
  }
  state.activeTab = tabId;
  var map = { bookshelf: ['tab-bookshelf', 'panel-bookshelf'], reader: ['tab-reader', 'panel-reader'], vocab: ['tab-vocab', 'panel-vocab'] };
  Object.keys(map).forEach(function (key) {
    var tEl = document.getElementById(map[key][0]);
    var pEl = document.getElementById(map[key][1]);
    var active = key === tabId;
    if (tEl) {
      tEl.setAttribute('aria-selected', String(active));
      if (typeof tEl.toggleAttribute === 'function') tEl.toggleAttribute('focusgroupstart', active);
      if (active && typeof tEl.scrollIntoView === 'function') {
        try { tEl.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } catch (e) {}
      }
    }
    if (pEl) {
      if (active) { pEl.removeAttribute('hidden'); pEl.setAttribute('tabindex', '0'); }
      else { pEl.setAttribute('hidden', 'until-found'); pEl.removeAttribute('tabindex'); }
    }
  });
  if (tabId !== 'reader') {
    if (typeof stopReadAll === 'function') stopReadAll();
    if (typeof hideSelectionBar === 'function') hideSelectionBar();
    if (typeof closeLookupSheet === 'function') closeLookupSheet();
  }
  if (tabId === 'vocab' && typeof refreshVocabViews === 'function') refreshVocabViews();
  if (!opts.fromPopstate && prevTab !== tabId && typeof window !== 'undefined' && window.history && typeof window.history.pushState === 'function') {
    try {
      if (opts.replaceHistory) {
        window.history.replaceState({ erTab: tabId, depth: state.historyDepth }, '', '#' + tabId);
      } else {
        state.historyDepth += 1;
        window.history.pushState({ erTab: tabId, depth: state.historyDepth, prevTab: prevTab }, '', '#' + tabId);
      }
    } catch (e) {}
  }
  if (tabId === 'bookshelf' && opts.restoreScroll && typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
    var targetY = state.bookshelfScrollY || 0;
    var restoreFn = function () { window.scrollTo({ top: targetY, behavior: 'auto' }); };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restoreFn);
    else restoreFn();
  }
  syncDocumentTitleForTab(tabId);
}

function returnToBookshelf() {
  if (state.activeTab === 'bookshelf') return;
  if (typeof window !== 'undefined' && window.history && typeof window.history.back === 'function' && state.historyDepth > 0 && state.readerOriginTab === 'bookshelf') {
    try { window.history.back(); return; } catch (e) {}
  }
  switchMainTab('bookshelf', { fromPopstate: true, restoreScroll: true });
  state.historyDepth = 0;
  if (typeof window !== 'undefined' && window.history && typeof window.history.replaceState === 'function') {
    try { window.history.replaceState({ erTab: 'bookshelf', depth: 0 }, '', window.location.pathname + (window.location.search || '')); } catch (e) {}
  }
}

function scrollReaderToTop() {
  if (typeof window === 'undefined' || typeof window.scrollTo !== 'function') return;
  var reducedMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  window.scrollTo({ top: 0, behavior: reducedMotion ? 'auto' : 'smooth' });
}

function initHistoryNavigation() {
  if (typeof window === 'undefined' || !window.history) return;
  if (typeof window.history.replaceState === 'function') {
    try {
      window.history.replaceState({ erTab: state.activeTab || 'bookshelf', depth: 0 }, '', window.location.pathname + (window.location.search || ''));
    } catch (e) {}
  }
  state.historyDepth = 0;
  window.addEventListener('popstate', function (e) {
    var st = (e && e.state && typeof e.state === 'object') ? e.state : null;
    var targetTab = (st && (st.erTab === 'bookshelf' || st.erTab === 'reader' || st.erTab === 'vocab')) ? st.erTab : 'bookshelf';
    state.historyDepth = (st && typeof st.depth === 'number') ? st.depth : 0;
    switchMainTab(targetTab, { fromPopstate: true, restoreScroll: targetTab === 'bookshelf' });
  });
}

function initReaderBackFabFallback() {
  if (typeof document === 'undefined') return;
  var fab = document.getElementById('readerBackFab');
  if (fab) {
    fab.addEventListener('focusout', function (e) {
      if (e && e.relatedTarget === null && typeof window !== 'undefined' && (window.scrollY || 0) <= 40) {
        var panel = document.getElementById('panel-reader');
        if (panel && !panel.hasAttribute('hidden') && typeof panel.focus === 'function') {
          panel.focus({ preventScroll: true });
        }
      }
    });
  }
  var supportsScrollState = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('container-type', 'scroll-state');
  if (supportsScrollState) return;
  var sentinel = document.getElementById('readerScrollSentinel');
  var root = document.documentElement;
  if (sentinel && typeof IntersectionObserver === 'function') {
    var obs = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        root.classList.toggle('is-scrolled', !entry.isIntersecting);
      });
    }, { threshold: 0 });
    obs.observe(sentinel);
    return;
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('scroll', function () {
      root.classList.toggle('is-scrolled', (window.scrollY || 0) > 80);
    }, { passive: true });
  }
}

function setupModernDialogFallbacks() {
  ['importDialog', 'settingsDialog'].forEach(function (id) {
    var dlg = document.getElementById(id);
    if (!dlg) return;
    dlg.addEventListener('close', function () { dlg.returnValue = ''; });
    if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
      var pressedOut = false;
      var outside = function (e) {
        var r = dlg.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      dlg.addEventListener('pointerdown', function (e) { pressedOut = outside(e); });
      dlg.addEventListener('pointerup', function (e) { if (pressedOut && outside(e) && dlg.open) dlg.close(); });
    }
  });
}

function openDialogSafe(id) {
  var dlg = document.getElementById(id);
  if (!dlg) return;
  if (typeof dlg.showModal === 'function') { if (!dlg.open) dlg.showModal(); } else dlg.setAttribute('open', '');
}
function closeDialogSafe(id) {
  var dlg = document.getElementById(id);
  if (!dlg) return;
  if (typeof dlg.close === 'function' && dlg.open) dlg.close(); else dlg.removeAttribute('open');
}

function setupScrollHideFallback() {
  if (typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('container-type', 'scroll-state')) return;
  var bar = document.getElementById('topBar');
  if (!bar) return;
  var lastY = window.scrollY || 0;
  window.addEventListener('scroll', function () {
    var maxY = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
    var y = Math.max(0, Math.min(window.scrollY || 0, maxY));
    if (y === lastY) return;
    bar.classList.toggle('is-hidden', y > lastY && y > bar.offsetHeight);
    lastY = y;
  }, { passive: true });
}

var toastTimer = null;
function showToast(msg) {
  var el = document.getElementById('toastBanner');
  if (!el) return;
  el.textContent = msg;
  el.removeAttribute('hidden');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(function () { el.setAttribute('hidden', ''); }, 2800);
}

function loadPersistedState() {
  state.articles = safeJsonParse(erStore.get('articles_v1', '[]'), []);
  state.vocab = safeJsonParse(erStore.get('vocab_v1', '[]'), []);
  state.aiConfig = Object.assign({}, state.aiConfig, safeJsonParse(erStore.get('ai_config_v1', '{}'), {}));
  if (!state.aiConfig.modelLatencies || typeof state.aiConfig.modelLatencies !== 'object' || Array.isArray(state.aiConfig.modelLatencies)) {
    state.aiConfig.modelLatencies = {};
  }
  if (!Array.isArray(state.aiConfig.cachedModels)) {
    state.aiConfig.cachedModels = [];
  }
  if (typeof state.aiConfig.usePublicReaderProxy !== 'boolean') {
    state.aiConfig.usePublicReaderProxy = true;
  }
  state.prefs = Object.assign({}, state.prefs, safeJsonParse(erStore.get('reader_prefs_v1', '{}'), {}));
  state.prefs.lookupMode = state.prefs.lookupMode === 'fast_only' ? 'fast_only' : 'hybrid';
  state.translationCache = safeJsonParse(erStore.get('translation_cache_v1', '{}'), {});
  var rawRead = erStore.get('read_articles_v1', '');
  if (!rawRead) {
    state.readArticleIds = state.articles.map(function (a) { return a && a.id; }).filter(Boolean).slice(0, 500);
    erStore.set('read_articles_v1', JSON.stringify(state.readArticleIds));
  } else {
    var parsedRead = safeJsonParse(rawRead, []);
    state.readArticleIds = Array.isArray(parsedRead) ? parsedRead.filter(Boolean).slice(0, 500) : [];
  }
}
function saveReadArticles() {
  erStore.set('read_articles_v1', JSON.stringify(state.readArticleIds.slice(0, 500)));
  if (typeof scheduleErCloudSync === 'function') scheduleErCloudSync();
}
function isArticleRead(artId) {
  return Boolean(artId && Array.isArray(state.readArticleIds) && state.readArticleIds.indexOf(artId) !== -1);
}
function markArticleRead(artId, read, opts) {
  if (!artId) return;
  if (!Array.isArray(state.readArticleIds)) state.readArticleIds = [];
  var idx = state.readArticleIds.indexOf(artId);
  var changed = false;
  if (read !== false) {
    if (idx === -1) {
      state.readArticleIds.unshift(artId);
      if (state.readArticleIds.length > 500) state.readArticleIds = state.readArticleIds.slice(0, 500);
      changed = true;
    }
  } else if (idx !== -1) {
    state.readArticleIds.splice(idx, 1);
    changed = true;
  }
  if (changed) {
    saveReadArticles();
    if (!opts || !opts.skipRender) {
      if (typeof renderTldrBookshelf === 'function') renderTldrBookshelf();
      if (typeof renderMyArticles === 'function') renderMyArticles();
    }
  }
}
function toggleArticleReadState(artId) {
  if (!artId) return;
  var nextRead = !isArticleRead(artId);
  markArticleRead(artId, nextRead, { skipRender: false });
  showToast(nextRead ? '已標記為已讀' : '已標記為未讀，已排回前方');
}
function saveArticles() { erStore.set('articles_v1', JSON.stringify(state.articles.slice(0, 60))); if (typeof scheduleErCloudSync === 'function') scheduleErCloudSync(); }
function saveVocab() { erStore.set('vocab_v1', JSON.stringify(state.vocab)); updateDueBadge(); if (typeof scheduleErCloudSync === 'function') scheduleErCloudSync(); }
function saveAiConfig() { erStore.set('ai_config_v1', JSON.stringify(state.aiConfig)); }
function savePrefs() { erStore.set('reader_prefs_v1', JSON.stringify(state.prefs)); if (typeof scheduleErCloudSync === 'function') scheduleErCloudSync(); }
function saveTranslationCache() {
  var keys = Object.keys(state.translationCache);
  if (keys.length > 350) keys.slice(0, keys.length - 300).forEach(function (k) { delete state.translationCache[k]; });
  erStore.set('translation_cache_v1', JSON.stringify(state.translationCache));
}
function updateDueBadge() {
  var now = Date.now();
  var dueCount = state.vocab.filter(function (v) { return !v.srs || Number(v.srs.nextReviewAt || 0) <= now; }).length;
  var badge = document.getElementById('navDueBadge');
  if (badge) { badge.textContent = String(dueCount); badge.setAttribute('data-count', String(dueCount)); }
  var sumLabel = document.getElementById('vocabSummaryLabel');
  if (sumLabel) sumLabel.textContent = '共收藏 ' + state.vocab.length + ' 個生字 · 今日待複習 ' + dueCount + ' 個';
}

function initKeyboardTabFallback() {
  var tablist = document.getElementById('mainTablist');
  if (!tablist) return;
  var order = ['bookshelf', 'reader', 'vocab'];
  tablist.addEventListener('keydown', function (e) {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    var nextIdx = e.key === 'ArrowRight' ? (order.indexOf(state.activeTab) + 1) % order.length : (order.indexOf(state.activeTab) - 1 + order.length) % order.length;
    switchMainTab(order[nextIdx]);
    var nextBtn = document.getElementById('tab-' + order[nextIdx]);
    if (nextBtn) nextBtn.focus();
  });
  ['panel-bookshelf', 'panel-reader', 'panel-vocab'].forEach(function (pid) {
    var p = document.getElementById(pid);
    if (p) p.addEventListener('beforematch', function () { switchMainTab(pid.replace('panel-', '')); });
  });
}
