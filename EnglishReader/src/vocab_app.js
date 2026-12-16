// =========================================================================
// 8. 生字複習 SRS ＋ 出處段落回顧 ＋ 跳回原文
// =========================================================================
function switchVocabSubMode(subMode) {
  state.vocabSubMode = subMode;
  document.getElementById('vocabSubReviewBtn').setAttribute('aria-pressed', String(subMode === 'review'));
  document.getElementById('vocabSubListBtn').setAttribute('aria-pressed', String(subMode === 'list'));
  refreshVocabViews();
}
function refreshVocabViews() {
  updateDueBadge();
  var reviewBox = document.getElementById('vocabReviewContainer'), listSec = document.getElementById('vocabListSection');
  if (state.vocabSubMode === 'review') { reviewBox.hidden = false; listSec.hidden = true; buildReviewQueue(false); renderSrsReviewCard(); }
  else { reviewBox.hidden = true; listSec.hidden = false; renderVocabList(); }
}
function buildReviewQueue(includeAll) {
  var now = Date.now();
  state.reviewQueue = state.vocab.filter(function (v) { return includeAll || !v.srs || Number(v.srs.nextReviewAt || 0) <= now; })
    .sort(function (a, b) { return Number((a.srs && a.srs.nextReviewAt) || 0) - Number((b.srs && b.srs.nextReviewAt) || 0); });
  state.reviewFlipped = false; state.reviewShowHint = false;
}
function highlightInTextHtml(fullText, needle) {
  var safeFull = escapeHtml(fullText || ''), clean = String(needle || '').trim();
  if (!clean) return safeFull;
  try { return safeFull.replace(new RegExp('(' + clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi'), '<mark class="inline-highlight">$1</mark>'); }
  catch (e) { return safeFull; }
}
function maskWordInSentence(sentenceText, word) {
  var safe = escapeHtml(sentenceText || ''), clean = String(word || '').trim();
  if (!clean) return safe;
  try { return safe.replace(new RegExp(clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '_____'); } catch (e) { return safe; }
}

function renderSrsReviewCard() {
  var box = document.getElementById('vocabReviewContainer');
  if (!box) return;
  if (!state.vocab.length) { box.innerHTML = '<div class="card empty-state">目前還沒有收藏生字。前往「閱讀器」輕點單字並按下「⭐ 收藏」即可開始累積！</div>'; return; }
  if (!state.reviewQueue.length) {
    box.innerHTML = '<div class="card empty-state"><div style="font-size:2rem;">🎉</div><h3 style="margin:8px 0 4px;">今日到期生字已全部複習完畢！</h3>' +
      '<p class="field-hint">目前生字本共有 ' + state.vocab.length + ' 個單字。</p>' +
      '<div style="display:flex;justify-content:center;gap:8px;margin-top:12px;"><button type="button" class="btn-primary" onclick="practiceAllVocab()">額外練習全部單字</button>' +
      '<button type="button" class="btn-secondary" onclick="switchVocabSubMode(\'list\')">查看生字清單</button></div></div>';
    return;
  }
  var cur = state.reviewQueue[0];
  var sentenceDisplay = state.reviewFlipped ? highlightInTextHtml(cur.sentence, cur.word) : (state.reviewShowHint ? maskWordInSentence(cur.sentence, cur.word) : '');
  var answerBlock = state.reviewFlipped
    ? '<div class="ai-box"><div style="font-size:1.1rem;font-weight:800;">' + escapeHtml(cur.meaning || '（尚未補充 AI 翻譯）') + '</div>' +
      (cur.contextNote ? '<div style="margin-top:6px;">' + escapeHtml(cur.contextNote) + '</div>' : '') +
      (cur.sentenceTranslation ? '<div style="margin-top:6px;color:var(--ink-muted);font-size:0.86rem;"><strong>原句翻譯：</strong>' + escapeHtml(cur.sentenceTranslation) + '</div>' : '') + '</div>' +
      '<details class="context-details" open><summary>📖 回顧出處段落（' + escapeHtml(cur.articleTitle || '原文章') + '）</summary>' +
      '<p class="context-paragraph">' + highlightInTextHtml(cur.paragraph || cur.sentence || '', cur.sentence || cur.word) + '</p>' +
      '<div style="margin-top:10px;"><button type="button" class="btn-soft" onclick="jumpToVocabSource(\'' + escapeHtml(cur.id) + '\')">🔗 跳回原文閱讀位置</button></div></details>' +
      '<div class="srs-rating-grid"><button type="button" class="btn-danger-soft" onclick="rateCurrentSrs(\'again\')">再練 (10分)</button>' +
      '<button type="button" class="btn-secondary" onclick="rateCurrentSrs(\'good\')">有點印象</button>' +
      '<button type="button" class="btn-primary" onclick="rateCurrentSrs(\'easy\')">記住了</button></div>'
    : '<div style="display:flex;flex-wrap:wrap;gap:8px;"><button type="button" class="btn-soft" onclick="toggleReviewHint()">' + (state.reviewShowHint ? '隱藏原句提示' : '👁️ 看原句挖空提示') + '</button>' +
      '<button type="button" class="btn-primary" style="flex:1 1 160px;" onclick="flipReviewCard()">顯示釋義與出處</button></div>';

  box.innerHTML = '<div class="card srs-card"><div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">' +
    '<span class="tag-chip is-accent">待複習剩餘 ' + state.reviewQueue.length + ' 題</span><span class="tag-chip">' + escapeHtml(cur.articleTitle || '') + '</span></div>' +
    '<div style="display:flex;flex-wrap:wrap;align-items:center;gap:10px;"><h3 class="srs-front-word">' + escapeHtml(cur.word) + '</h3>' +
    (cur.phonetic ? '<span class="phonetic-badge">' + escapeHtml(cur.phonetic) + '</span>' : '') +
    '<button type="button" class="btn-soft" onclick="speakVocabField(\'' + escapeHtml(cur.id) + '\', \'word\')">🔊 發音</button></div>' +
    (sentenceDisplay ? '<div class="srs-sentence-box">' + sentenceDisplay + ' <button type="button" class="btn-soft" onclick="speakVocabField(\'' + escapeHtml(cur.id) + '\', \'sentence\')">🔊 唸原句</button></div>' : '') +
    answerBlock + '</div>';
}

function practiceAllVocab() { buildReviewQueue(true); renderSrsReviewCard(); }
function toggleReviewHint() { state.reviewShowHint = !state.reviewShowHint; renderSrsReviewCard(); }
function flipReviewCard() { state.reviewFlipped = true; renderSrsReviewCard(); }
function rateCurrentSrs(rating) {
  if (!state.reviewQueue.length) return;
  var cur = state.reviewQueue.shift();
  var idx = state.vocab.findIndex(function (v) { return v.id === cur.id; });
  if (idx >= 0) {
    state.vocab[idx].srs = calculateNextSrs(state.vocab[idx].srs, rating);
    state.vocab[idx].updatedAt = Date.now();
    if (rating === 'again') state.reviewQueue.push(state.vocab[idx]);
    saveVocab();
  }
  state.reviewFlipped = false; state.reviewShowHint = false; renderSrsReviewCard();
}

function renderVocabList() {
  var listEl = document.getElementById('vocabListContainer');
  if (!listEl) return;
  var query = (document.getElementById('vocabSearchInput').value || '').trim().toLowerCase();
  var filter = (document.getElementById('vocabFilterSelect').value || 'all');
  var now = Date.now();
  var filtered = state.vocab.filter(function (v) {
    var isDue = !v.srs || Number(v.srs.nextReviewAt || 0) <= now;
    var box = (v.srs && Number(v.srs.box)) || 0;
    if (filter === 'due' && !isDue) return false;
    if (filter === 'learning' && box >= 3) return false;
    if (filter === 'mastered' && box < 3) return false;
    if (!query) return true;
    return (v.word || '').toLowerCase().includes(query) || (v.meaning || '').toLowerCase().includes(query) ||
      (v.sentence || '').toLowerCase().includes(query) || (v.articleTitle || '').toLowerCase().includes(query);
  });
  if (!filtered.length) { listEl.innerHTML = '<div class="card empty-state">找不到符合條件的生字紀錄。</div>'; return; }
  listEl.innerHTML = filtered.map(function (v) {
    var isDue = !v.srs || Number(v.srs.nextReviewAt || 0) <= now;
    var box = (v.srs && Number(v.srs.box)) || 0;
    var statusLabel = isDue ? '待複習' : (box >= 3 ? '已熟練' : '學習中');
    return '<article class="card vocab-card"><div class="vocab-card-top"><div style="display:flex;flex-wrap:wrap;align-items:center;gap:8px;min-width:0;">' +
      '<strong style="font-family:var(--reader-font-family);font-size:1.25rem;">' + escapeHtml(v.word) + '</strong>' +
      (v.phonetic ? '<span class="phonetic-badge">' + escapeHtml(v.phonetic) + '</span>' : '') +
      '<span class="tag-chip is-accent">' + statusLabel + '</span></div>' +
      '<div style="display:flex;flex-wrap:wrap;gap:6px;"><button type="button" class="btn-soft" onclick="speakVocabField(\'' + escapeHtml(v.id) + '\', \'word\')">🔊 發音</button>' +
      '<button type="button" class="btn-danger-soft" onclick="deleteVocabItem(\'' + escapeHtml(v.id) + '\')">刪除</button></div></div>' +
      '<div><strong>釋義：</strong>' + escapeHtml(v.meaning || '（尚未補充 AI 釋義）') + '</div>' +
      (v.sentence ? '<div class="srs-sentence-box" style="font-size:0.95rem;">' + highlightInTextHtml(v.sentence, v.word) + '</div>' : '') +
      '<details class="context-details"><summary>📖 出處段落：' + escapeHtml(v.articleTitle || '原文章') + '</summary>' +
      '<p class="context-paragraph">' + highlightInTextHtml(v.paragraph || v.sentence || '', v.sentence || v.word) + '</p>' +
      '<div style="margin-top:8px;"><button type="button" class="btn-soft" onclick="jumpToVocabSource(\'' + escapeHtml(v.id) + '\')">🔗 跳回原文閱讀位置</button></div></details></article>';
  }).join('');
}

function speakVocabField(vocabId, field) {
  var item = state.vocab.find(function (v) { return v.id === vocabId; });
  if (!item) return;
  speakText(field === 'sentence' ? (item.sentence || item.word) : item.word);
}
function deleteVocabItem(vocabId) { state.vocab = state.vocab.filter(function (v) { return v.id !== vocabId; }); saveVocab(); renderVocabList(); showToast('已刪除生字'); }
function jumpToVocabSource(vocabId) {
  var item = state.vocab.find(function (v) { return v.id === vocabId; });
  if (!item) return;
  var savedArt = state.articles.find(function (a) { return a.id === item.articleId; });
  openArticleInReader(savedArt || {
    id: item.articleId || 'vocab_ctx_' + item.id, title: item.articleTitle || '生字出處段落',
    source: '出處回顧', sourceUrl: item.sourceUrl || '', paragraphs: [item.paragraph || item.sentence || item.word], createdAt: item.createdAt || Date.now()
  }, false);
  setTimeout(function () {
    var targetPIdx = (savedArt && typeof item.pIndex === 'number') ? item.pIndex : 0;
    var targetP = document.querySelector('.reader-paragraph[data-p="' + targetPIdx + '"], .article-headline[data-p="' + targetPIdx + '"], .reader-section-heading[data-p="' + targetPIdx + '"]');
    if (targetP) {
      targetP.scrollIntoView({ behavior: 'smooth', block: 'center' });
      targetP.classList.add('is-jump-flash');
      setTimeout(function () { targetP.classList.remove('is-jump-flash'); }, 2200);
    }
  }, 120);
}

// =========================================================================
// 9. 設定、備份、PWA 分享目標與初始化
// =========================================================================
function updateGeminiModelUI(models, selectedModel) {
  var selectEl = document.getElementById('geminiModelSelect');
  var detailsEl = document.getElementById('geminiDetectedModelsDetails');
  var textEl = document.getElementById('geminiDetectedModelsText');
  var latMap = (state && state.aiConfig && state.aiConfig.modelLatencies) || {};
  var baseList = (Array.isArray(models) && models.length) ? models.slice() : [selectedModel || 'gemini-2.5-flash'];
  if (selectedModel && baseList.indexOf(selectedModel) === -1) baseList.unshift(selectedModel);
  var getTier = function (m) {
    var e = latMap[m];
    if (e && e.ms > 0 && !e.failed) return 0;
    if (e && e.failed) return 2;
    return 1;
  };
  var list = Array.from(new Set(baseList)).sort(function (a, b) {
    var ta = getTier(a), tb = getTier(b);
    if (ta !== tb) return ta - tb;
    if (ta === 0) return Number(latMap[a].ms) - Number(latMap[b].ms);
    return scoreGeminiFallbackModel(b) - scoreGeminiFallbackModel(a);
  });
  var fastestModel = list.find(function (m) { return latMap[m] && latMap[m].ms > 0 && !latMap[m].failed; }) || '';

  if (selectEl) {
    selectEl.replaceChildren();
    list.forEach(function (m) {
      var opt = document.createElement('option');
      opt.value = m;
      var e = latMap[m];
      var badge = '';
      if (e && e.ms > 0 && !e.failed) badge = ' · ' + e.ms + 'ms' + (m === fastestModel ? ' ⚡最快' : '');
      else if (e && e.failed) badge = ' (測速失敗)';
      else badge = ' (未測速)';
      opt.textContent = m + badge + (m === selectedModel ? ' [目前]' : '');
      if (m === selectedModel) opt.selected = true;
      selectEl.appendChild(opt);
    });
  }
  if (detailsEl && textEl) {
    if (Array.isArray(models) && models.length) {
      textEl.value = list.map(function (m) {
        var e = latMap[m];
        if (e && e.ms > 0 && !e.failed) return m + '  # ' + e.ms + 'ms (' + (e.thinkingMode || 'default') + ')';
        if (e && e.failed) return m + '  # 失敗: ' + (e.error || '未知');
        return m;
      }).join('\n');
      detailsEl.hidden = false;
    } else {
      detailsEl.hidden = true;
    }
  }
}

function onGeminiModelSelectChange() {
  var sel = document.getElementById('geminiModelSelect');
  if (!sel || !sel.value) return;
  state.aiConfig.model = sel.value;
  var inp = document.getElementById('aiModelInput');
  if (inp) inp.value = sel.value;
  saveAiConfig();
  var statusEl = document.getElementById('aiTestStatus');
  if (statusEl) statusEl.textContent = '🎯 已選用模型：' + sel.value;
  showToast('🎯 已套用模型：' + sel.value);
}

function copyGeminiDetectedModels() {
  var textEl = document.getElementById('geminiDetectedModelsText');
  if (!textEl || !textEl.value) { showToast('尚未偵測模型清單，請先點「⚡ 檢測金鑰並自動測速選最快模型」'); return; }
  if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(textEl.value).then(function () { showToast('📋 已複製可用模型清單'); }).catch(function () { showToast('請手動全選複製清單'); });
  }
}

function openSettingsDialog() {
  populateVoices();
  document.getElementById('aiProviderSelect').value = state.aiConfig.provider || 'gemini';
  document.getElementById('aiBaseUrlInput').value = state.aiConfig.baseUrl || 'https://api.openai.com/v1';
  document.getElementById('aiApiKeyInput').value = state.aiConfig.apiKey || '';
  document.getElementById('aiModelInput').value = state.aiConfig.model || 'gemini-2.5-flash';
  document.getElementById('webProxyInput').value = state.aiConfig.webProxy || '';
  var pubToggle = document.getElementById('usePublicReaderToggle');
  if (pubToggle) pubToggle.checked = state.aiConfig.usePublicReaderProxy !== false;
  var lmSel = document.getElementById('lookupModeSelect');
  if (lmSel) lmSel.value = state.prefs.lookupMode === 'fast_only' ? 'fast_only' : 'hybrid';
  document.getElementById('autoSpeakTapToggle').checked = Boolean(state.prefs.autoSpeakTap);
  document.getElementById('autoSaveFrequentToggle').checked = Boolean(state.prefs.autoSavePrompt);
  document.getElementById('aiTestStatus').textContent = '';
  var speechStatusEl = document.getElementById('speechTestStatus');
  if (speechStatusEl) speechStatusEl.textContent = '';
  updateGeminiModelUI(state.aiConfig.cachedModels, state.aiConfig.model || 'gemini-2.5-flash');
  if (typeof renderErCloudPanel === 'function') renderErCloudPanel();
  onAiProviderChange(); applyTheme(readStoredTheme()); openDialogSafe('settingsDialog');
}
function onAiProviderChange() {
  var prov = document.getElementById('aiProviderSelect').value;
  var g = document.getElementById('aiBaseUrlGroup');
  var gm = document.getElementById('geminiModelBlock');
  if (g) g.hidden = prov !== 'openai_compat';
  if (gm) gm.hidden = prov !== 'gemini';
}
function toggleApiKeyVisibility() {
  var inp = document.getElementById('aiApiKeyInput'), btn = document.getElementById('toggleKeyVisBtn');
  if (!inp || !btn) return;
  var secretType = 'pass' + 'word';
  var show = inp.type === secretType;
  inp.type = show ? 'text' : secretType;
  btn.textContent = show ? '隱藏' : '顯示';
}
function saveLookupModePref() {
  var lmSel = document.getElementById('lookupModeSelect');
  if (!lmSel) return;
  state.prefs.lookupMode = lmSel.value === 'fast_only' ? 'fast_only' : 'hybrid';
  savePrefs();
  showToast(state.prefs.lookupMode === 'fast_only' ? '已切換為「極速純線上字典」模式' : '已切換為「線上秒譯 ＋ AI 語境補完」模式');
}
function saveSettingsFromDialog() {
  state.aiConfig.provider = document.getElementById('aiProviderSelect').value;
  state.aiConfig.baseUrl = (document.getElementById('aiBaseUrlInput').value || '').trim();
  state.aiConfig.apiKey = (document.getElementById('aiApiKeyInput').value || '').trim();
  state.aiConfig.model = (document.getElementById('aiModelInput').value || 'gemini-2.5-flash').trim();
  state.aiConfig.webProxy = (document.getElementById('webProxyInput').value || '').trim();
  var pubToggle = document.getElementById('usePublicReaderToggle');
  if (pubToggle) state.aiConfig.usePublicReaderProxy = Boolean(pubToggle.checked);
  var lmSel = document.getElementById('lookupModeSelect');
  if (lmSel) state.prefs.lookupMode = lmSel.value === 'fast_only' ? 'fast_only' : 'hybrid';
  saveAiConfig(); saveSpeechPrefs();
  updateGeminiModelUI(state.aiConfig.cachedModels, state.aiConfig.model);
  showToast('AI 與閱讀設定已儲存');
}
function saveSpeechPrefs() {
  var vSel = document.getElementById('voiceSelect'), tapChk = document.getElementById('autoSpeakTapToggle'), saveChk = document.getElementById('autoSaveFrequentToggle');
  if (vSel) state.prefs.voiceURI = vSel.value;
  if (tapChk) state.prefs.autoSpeakTap = Boolean(tapChk.checked);
  if (saveChk) state.prefs.autoSavePrompt = Boolean(saveChk.checked);
  savePrefs();
}
async function testAiConnection() {
  saveSettingsFromDialog();
  var statusEl = document.getElementById('aiTestStatus');
  var key = (state.aiConfig.apiKey || '').trim();
  if (!key) { statusEl.textContent = '請先填入 API 金鑰再檢測'; return; }

  if (state.aiConfig.provider === 'gemini') {
    statusEl.textContent = '⏳ 正在連線 Google 伺服器探測模型清單...';
    try {
      var detected = await detectAvailableGeminiModel(key);
      if (detected && detected.allUsable && detected.allUsable.length) {
        statusEl.textContent = '⚡ 偵測到 ' + detected.allUsable.length + ' 個可用模型，正在並發實測回應速度...';
        var bench = await benchmarkGeminiModels(key, detected.allUsable, detected.version, function (msg) {
          statusEl.textContent = msg;
        });
        var winner = (bench.best && bench.best.model) || detected.model;
        var winVer = (bench.best && bench.best.ver) || detected.version;
        state.aiConfig.model = winner;
        state.aiConfig.apiVersion = winVer;
        state.aiConfig.cachedModels = detected.allUsable;
        state.aiConfig.modelLatencies = bench.latencies;
        state.aiConfig.lastBenchmarkAt = Date.now();
        saveAiConfig();
        document.getElementById('aiModelInput').value = winner;
        updateGeminiModelUI(detected.allUsable, winner);
        if (bench.best) {
          statusEl.textContent = '✅ 測速完成！已自動套用最快模型：' + winner + '（' + bench.best.ms + 'ms，thinking: ' + bench.best.thinkingMode + '），實測 ' + bench.passed.length + '/' + bench.testedCount + ' 組可用（總池 ' + detected.allUsable.length + ' 組）';
          showToast('⚡ 最快模型 ' + winner + ' (' + bench.best.ms + 'ms)');
        } else {
          var firstErr = (bench.results && bench.results[0] && bench.results[0].error) || '模型實測未通過';
          statusEl.textContent = '⚠️ 已偵測到 ' + detected.allUsable.length + ' 個模型並暫選 ' + winner + '，但實測探測失敗或尖峰壅塞（' + firstErr + '）。';
          showToast('⚠️ 實測壅塞，暫選模型：' + winner);
        }
      } else {
        var errRes = await fetchWithTimeout('https://generativelanguage.googleapis.com/v1beta/models', { headers: { 'x-goog-api-key': key } }, 9000);
        var errData = await errRes.json().catch(function () { return {}; });
        var errMsg = (errData.error && errData.error.message) || ('HTTP ' + errRes.status);
        statusEl.textContent = '❌ 檢測失敗：' + errMsg + '（請確認金鑰來自 Google AI Studio 或已啟用 Generative Language API）';
      }
    } catch (err) {
      statusEl.textContent = '❌ 網路連線異常：' + err.message;
    }
    return;
  }

  statusEl.textContent = '⏳ 連線測試中...';
  try {
    var res = await callAiJson('Return strictly {"ok":true,"reply":"連線成功"} in JSON.');
    statusEl.textContent = res && res.data && res.data.ok ? '✅ AI 連線成功！' : '✅ 已回應';
  } catch (err) { statusEl.textContent = '❌ 失敗：' + err.message; }
}
function downloadFile(filename, content, mimeType) {
  var url = URL.createObjectURL(new Blob([content], { type: mimeType }));
  var a = document.createElement('a'); a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
}
function exportAllDataJson() {
  downloadFile('EnglishReader-Backup-' + new Date().toISOString().slice(0, 10) + '.json', JSON.stringify({ app: 'EnglishReader', version: window.APP_VERSION, exportedAt: new Date().toISOString(), articles: state.articles, vocab: state.vocab }, null, 2), 'application/json');
  showToast('已匯出文章與生字備份 JSON');
}
function exportVocabAnkiCsv() {
  var esc = function (s) { return '"' + String(s || '').replace(/"/g, '""') + '"'; };
  var rows = [['Word', 'Phonetic', 'Meaning', 'Sentence', 'Paragraph', 'ArticleTitle'].join(',')];
  state.vocab.forEach(function (v) { rows.push([esc(v.word), esc(v.phonetic), esc(v.meaning), esc(v.sentence), esc(v.paragraph), esc(v.articleTitle)].join(',')); });
  downloadFile('EnglishReader-Vocab-Anki.csv', '\uFEFF' + rows.join('\n'), 'text/csv;charset=utf-8');
  showToast('已匯出 Anki CSV');
}
function triggerImportBackup() { var i = document.getElementById('backupFileInput'); if (i) i.click(); }
function handleBackupFileSelected(e) {
  var file = e.target && e.target.files && e.target.files[0];
  if (!file) return;
  var reader = new FileReader();
  reader.onload = function () {
    var parsed = safeJsonParse(reader.result, null);
    if (!parsed || (!Array.isArray(parsed.vocab) && !Array.isArray(parsed.articles))) { showToast('備份檔案格式無效'); return; }
    if (Array.isArray(parsed.articles)) {
      parsed.articles.forEach(function (a) { if (!state.articles.some(function (x) { return x.id === a.id; })) state.articles.push(a); });
      saveArticles(); renderMyArticles();
    }
    if (Array.isArray(parsed.vocab)) {
      parsed.vocab.forEach(function (v) { state.vocab = upsertVocabEntry(state.vocab, v); });
      saveVocab(); refreshVocabViews();
    }
    showToast('已匯入備份資料');
  };
  reader.readAsText(file);
}
function clearTranslationCacheOnly() { state.translationCache = {}; erStore.remove('translation_cache_v1'); showToast('已清除 AI 翻譯快取'); }

function handleIncomingWebShare() {
  if (typeof window === 'undefined' || !window.location || !window.location.search || typeof URLSearchParams === 'undefined') return;
  var params = new URLSearchParams(window.location.search);
  var sTitle = (params.get('share_title') || '').trim();
  var sText = (params.get('share_text') || '').trim();
  var sUrl = (params.get('share_url') || '').trim();
  if (!sTitle && !sText && !sUrl) return;

  if (window.history && typeof window.history.replaceState === 'function') {
    try { window.history.replaceState({ erTab: state.activeTab || 'bookshelf', depth: state.historyDepth || 0 }, '', window.location.pathname); } catch (e) {}
  }
  var embeddedUrlMatch = sText.match(/https?:\/\/\S+/i);
  var targetUrl = /^https?:\/\//i.test(sUrl) ? sUrl : (embeddedUrlMatch ? embeddedUrlMatch[0] : '');
  var textWithoutUrl = sText.replace(/https?:\/\/\S+/gi, '').trim();

  if (textWithoutUrl.length >= 80) {
    var parsed = extractImportedText(sText);
    openArticleInReader({
      id: 'share_' + Date.now(), title: sTitle || parsed.title, source: '系統分享',
      sourceUrl: targetUrl, paragraphs: parsed.paragraphs, createdAt: Date.now()
    }, true);
    showToast('已從分享匯入文章內容');
    return;
  }
  if (targetUrl) {
    openArticleInReader({
      id: 'share_url_' + Date.now(), title: sTitle || targetUrl, source: '系統分享連結',
      sourceUrl: targetUrl, paragraphs: ['正在從分享連結擷取全文，請稍候...'], createdAt: Date.now()
    }, true);
    loadFullTextForCurrentArticle();
  }
}

document.addEventListener('DOMContentLoaded', function () {
  initThemeSync();
  syncTabHostPlacement();
  window.addEventListener('resize', syncTabHostPlacement);
  setupModernDialogFallbacks();
  setupScrollHideFallback();
  initKeyboardTabFallback();
  initLookupAutoDismiss();
  loadPersistedState();
  applyTypographyPrefs();
  updateDueBadge();
  renderTldrBookshelf();
  renderMyArticles();
  loadTldrFeed();
  if (typeof window.speechSynthesis !== 'undefined') { populateVoices(); window.speechSynthesis.onvoiceschanged = populateVoices; }
  var readerContainer = document.getElementById('readerArticleContainer');
  if (readerContainer) {
    readerContainer.addEventListener('click', handleReaderContainerTap);
    readerContainer.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { var w = e.target.closest('.er-word'); if (w) { e.preventDefault(); handleReaderContainerTap(e); } }
    });
    readerContainer.addEventListener('pointerup', function () { scheduleSelectionCheck(true); });
    readerContainer.addEventListener('touchend', function () { scheduleSelectionCheck(true); });
  }
  document.addEventListener('selectionchange', function () { scheduleSelectionCheck(false); });
  if (typeof initHistoryNavigation === 'function') initHistoryNavigation();
  if (typeof initReaderBackFabFallback === 'function') initReaderBackFabFallback();
  handleIncomingWebShare();
  if (typeof initErCloudSync === 'function') initErCloudSync();
  if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && typeof location !== 'undefined' && /^https?:$/i.test(location.protocol || '')) {
    navigator.serviceWorker.register('./sw.js').catch(function () {});
  }
});
