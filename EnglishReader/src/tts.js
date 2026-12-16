// =========================================================================
// 6. 語音朗讀與反白即時唸
// =========================================================================
var cachedVoices = [];
var activeSpeechUtterance = null;
var activeSpeechTimer = null;
var speechCallSeq = 0;
var activeHumanAudio = null;

function pickPreferredEnglishVoice(voices, preferredUri) {
  var enVoices = (Array.isArray(voices) ? voices : []).filter(function (v) {
    return v && /^en(?:[-_]|$)/i.test(v.lang || '');
  });
  if (!enVoices.length) return null;
  if (preferredUri) {
    var exact = enVoices.find(function (v) { return v.voiceURI === preferredUri || v.name === preferredUri; });
    if (exact) return exact;
  }
  return enVoices.find(function (v) { return v.localService !== false && /^en[-_]us$/i.test(v.lang || ''); }) ||
    enVoices.find(function (v) { return v.localService !== false; }) ||
    enVoices.find(function (v) { return /^en[-_]us$/i.test(v.lang || ''); }) ||
    enVoices[0];
}

function getAvailableEnglishVoices() {
  if (typeof window === 'undefined' || typeof window.speechSynthesis === 'undefined' || typeof window.speechSynthesis.getVoices !== 'function') {
    return cachedVoices;
  }
  var list = (window.speechSynthesis.getVoices() || []).filter(function (v) {
    return v && /^en(?:[-_]|$)/i.test(v.lang || '');
  });
  list.sort(function (a, b) {
    var al = a.localService !== false ? 0 : 1, bl = b.localService !== false ? 0 : 1;
    if (al !== bl) return al - bl;
    var au = /^en[-_]us$/i.test(a.lang || '') ? 0 : 1, bu = /^en[-_]us$/i.test(b.lang || '') ? 0 : 1;
    if (au !== bu) return au - bu;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
  if (list.length) cachedVoices = list;
  return cachedVoices;
}

function populateVoices() {
  var voices = getAvailableEnglishVoices();
  var sel = document.getElementById('voiceSelect');
  if (!sel) return;
  var autoLabel = '自動選擇本機英語語音（推薦' + (voices.length ? ' · 共 ' + voices.length + ' 個' : '') + '）';
  sel.innerHTML = '<option value="">' + escapeHtml(autoLabel) + '</option>' + voices.map(function (v) {
    var tag = (v.lang || 'en') + (v.localService === false ? ' · 網路' : ' · 本機');
    var val = v.voiceURI || v.name || '';
    return '<option value="' + escapeHtml(val) + '"' + (val === state.prefs.voiceURI ? ' selected' : '') + '>' + escapeHtml(v.name + ' (' + tag + ')') + '</option>';
  }).join('');
}

function playAudioUrlDirect(url) {
  var normUrl = String(url || '').trim().replace(/^\/\//, 'https://');
  if (!normUrl) return Promise.reject(new Error('EMPTY_AUDIO_URL'));
  if (activeHumanAudio) {
    try { activeHumanAudio.pause(); activeHumanAudio.currentTime = 0; } catch (e) {}
    activeHumanAudio = null;
  }
  var audio = new Audio(normUrl);
  activeHumanAudio = audio;
  return audio.play();
}

function speakText(text, rateOverride, onEndCallback, options) {
  var clean = String(text || '').trim();
  var opts = options || {};
  if (!clean) return;
  if (typeof window === 'undefined' || typeof window.speechSynthesis === 'undefined' || typeof window.SpeechSynthesisUtterance === 'undefined') {
    if (typeof opts.onDiag === 'function') opts.onDiag({ status: 'unavailable', detail: 'no-speech-api', voicesCount: 0 });
    if (onEndCallback) onEndCallback();
    return;
  }
  var seq = ++speechCallSeq;
  if (activeSpeechTimer) { clearTimeout(activeSpeechTimer); activeSpeechTimer = null; }
  var synth = window.speechSynthesis;
  var voices = getAvailableEnglishVoices();
  try {
    var chosenVoice = opts.forceNoVoice ? null : pickPreferredEnglishVoice(voices, state.prefs.voiceURI);
    var utter = new SpeechSynthesisUtterance(clean);
    utter.volume = 1.0;
    utter.pitch = 1.0;
    utter.rate = typeof rateOverride === 'number' ? rateOverride : (SPEED_STEPS[Number(state.prefs.rateIdx) || 2] || 1.0);
    if (chosenVoice) {
      utter.voice = chosenVoice;
      utter.lang = chosenVoice.lang || 'en-US';
    } else {
      utter.lang = 'en-US';
    }
    activeSpeechUtterance = utter;

    var started = false, finished = false, startTs = Date.now();
    var voiceLabel = chosenVoice
      ? (chosenVoice.name + ' [' + chosenVoice.lang + (chosenVoice.localService === false ? '·網路' : '·本機') + ']')
      : '系統預設 (en-US)';

    var finish = function (status, detail) {
      if (finished || seq !== speechCallSeq) return;
      finished = true;
      if (activeSpeechTimer) { clearTimeout(activeSpeechTimer); activeSpeechTimer = null; }
      if (activeSpeechUtterance === utter) activeSpeechUtterance = null;
      if (status === 'error' || status === 'timeout') {
        if (chosenVoice && !opts.forceNoVoice) {
          if (typeof opts.onDiag === 'function') opts.onDiag({ status: 'retry', detail: detail, voiceLabel: voiceLabel, voicesCount: voices.length });
          speakText(clean, rateOverride, onEndCallback, Object.assign({}, opts, { forceNoVoice: true }));
          return;
        }
        var fbUrl = opts.fallbackAudioUrl || (state.activeLookup && state.activeLookup.word === clean ? state.dictAudioUrl : '');
        if (fbUrl) {
          playAudioUrlDirect(fbUrl).then(function () {
            if (typeof opts.onDiag === 'function') opts.onDiag({ status: 'fallback-mp3', voiceLabel: voiceLabel, voicesCount: voices.length, elapsedMs: Date.now() - startTs });
          }).catch(function () {});
        }
      }
      if (typeof opts.onDiag === 'function') {
        opts.onDiag({ status: status, detail: detail, voiceLabel: voiceLabel, elapsedMs: Date.now() - startTs, voicesCount: voices.length });
      }
      if (typeof onEndCallback === 'function') onEndCallback();
    };

    utter.onstart = function () {
      if (seq !== speechCallSeq) return;
      started = true;
      if (activeSpeechTimer) { clearTimeout(activeSpeechTimer); activeSpeechTimer = null; }
      if (typeof opts.onDiag === 'function') opts.onDiag({ status: 'started', voiceLabel: voiceLabel, voicesCount: voices.length });
    };
    utter.onend = function () { finish('ended', ''); };
    utter.onerror = function (ev) {
      var errCode = (ev && ev.error) || 'synthesis-failed';
      if (errCode === 'canceled' || errCode === 'interrupted') {
        finished = true;
        if (activeSpeechTimer) { clearTimeout(activeSpeechTimer); activeSpeechTimer = null; }
        if (activeSpeechUtterance === utter) activeSpeechUtterance = null;
        return;
      }
      finish('error', errCode);
    };

    activeSpeechTimer = setTimeout(function () {
      if (!started && !finished && seq === speechCallSeq && !synth.speaking) {
        finish('timeout', 'watchdog-timeout');
      }
    }, 2200);

    // Android Chrome 若在閒置時先 cancel() 再立刻 speak() 常會吞掉本次發音，僅在進行中才取消並延遲 45ms
    var wasBusy = Boolean(synth.speaking || synth.pending || synth.paused);
    var doSpeak = function () {
      if (seq !== speechCallSeq || finished) return;
      try {
        if (synth.paused && typeof synth.resume === 'function') synth.resume();
        synth.speak(utter);
      } catch (e) {
        finish('error', (e && e.message) || 'speak-exception');
      }
    };
    if (wasBusy) {
      try { synth.cancel(); } catch (e) {}
      setTimeout(doSpeak, 45);
    } else {
      doSpeak();
    }
  } catch (e) {
    if (activeSpeechTimer) { clearTimeout(activeSpeechTimer); activeSpeechTimer = null; }
    if (typeof opts.onDiag === 'function') opts.onDiag({ status: 'error', detail: (e && e.message) || 'speak-init-error', voicesCount: voices.length });
    if (onEndCallback) onEndCallback();
  }
}

function testSpeechSynthesis() {
  saveSpeechPrefs();
  populateVoices();
  var statusEl = document.getElementById('speechTestStatus');
  var voices = getAvailableEnglishVoices();
  if (statusEl) statusEl.textContent = '⏳ 正在呼叫系統英語發音…（偵測到 ' + voices.length + ' 個英文語音）';
  speakText('Testing English pronunciation on your tablet.', undefined, null, {
    onDiag: function (info) {
      if (!statusEl) return;
      if (info.status === 'started') {
        statusEl.textContent = '🔊 播放中…（語音：' + info.voiceLabel + '，英文庫 ' + info.voicesCount + ' 個）';
      } else if (info.status === 'retry') {
        statusEl.textContent = '⚠️ 綁定語音失敗 (' + info.detail + ')，自動改用系統預設語音重試…';
      } else if (info.status === 'ended') {
        statusEl.textContent = '✅ 測試語音已播放完成（' + info.elapsedMs + 'ms · ' + info.voiceLabel + ' · 共 ' + info.voicesCount + ' 個英文語音）';
      } else if (info.status === 'fallback-mp3') {
        statusEl.textContent = '⚠️ 系統 TTS 無回應，已自動切換字典 MP3 播放';
      } else if (info.status === 'unavailable') {
        statusEl.textContent = '❌ 此瀏覽器不支援 Web SpeechSynthesis 語音引擎';
      } else {
        statusEl.textContent = '❌ 系統語音無回應（' + (info.detail || info.status) + ' · ' + info.voiceLabel + '）。Android 平板請至「系統設定 → 文字轉語音輸出」按系統「播放」測試並確認已下載英文語音資料，或先點右側「🎵 測試媒體音效」檢查喇叭通道。';
      }
    }
  });
}

async function testMediaAudioTone() {
  var statusEl = document.getElementById('speechTestStatus');
  var AudioCtx = (typeof window !== 'undefined') && (window.AudioContext || window.webkitAudioContext);
  if (!AudioCtx) {
    if (statusEl) statusEl.textContent = '❌ 此瀏覽器不支援 Web Audio API 媒體音效測試';
    return;
  }
  try {
    var ctx = new AudioCtx();
    if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
      await Promise.race([ctx.resume().catch(function () {}), sleepMs(250)]);
    }
    var osc = ctx.createOscillator();
    var gain = ctx.createGain();
    var t0 = ctx.currentTime;
    osc.type = 'sine';
    osc.frequency.setValueAtTime(440, t0);
    osc.frequency.setValueAtTime(660, t0 + 0.12);
    gain.gain.setValueAtTime(0.001, t0);
    gain.gain.exponentialRampToValueAtTime(0.18, t0 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.25);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + 0.26);
    setTimeout(function () { try { ctx.close(); } catch (e) {} }, 400);
    if (statusEl) statusEl.textContent = '✅ 媒體音效（440→660Hz 提示音）已觸發（與 YouTube 同媒體音量通道；若這有聲但語音沒聲，即可確認是平板系統 TTS 設定問題）';
  } catch (e) {
    if (statusEl) statusEl.textContent = '❌ 媒體音效播放失敗：' + (e && e.message ? e.message : '未知錯誤');
  }
}

function speakSentenceByIndex(pIndex, sIndex) { var s = getSentenceObj(pIndex, sIndex); if (s) speakText(s.text); }
function speakLookupTarget(slow) { if (state.activeLookup) speakText(state.activeLookup.word, slow ? 0.68 : undefined); }
function playHumanDictionaryAudio() {
  if (!state.dictAudioUrl) return;
  playAudioUrlDirect(state.dictAudioUrl).catch(function () { if (state.activeLookup) speakText(state.activeLookup.word, undefined, null, { fallbackAudioUrl: '' }); });
}

function toggleReadAll() {
  if (state.isReadingAll) { stopReadAll(); return; }
  var queue = [];
  if (state.segmentedTitle && state.segmentedTitle.hasEnglishWords && state.segmentedTitle.text) {
    queue.push({ pIndex: -1, sIndex: 0, text: state.segmentedTitle.text });
  }
  state.segmentedParagraphs.forEach(function (p) {
    p.sentences.forEach(function (s) { queue.push({ pIndex: p.pIndex, sIndex: s.sIndex, text: s.text }); });
  });
  if (!queue.length) return;
  state.isReadingAll = true; updateReadAllButton();
  var idx = 0;
  (function nextSentence() {
    if (!state.isReadingAll || idx >= queue.length) { stopReadAll(); return; }
    var cur = queue[idx++];
    document.querySelectorAll('.er-sentence.is-speaking-sentence').forEach(function (el) { el.classList.remove('is-speaking-sentence'); });
    var el = document.querySelector('.er-sentence[data-p="' + cur.pIndex + '"][data-s="' + cur.sIndex + '"]');
    if (el) { el.classList.add('is-speaking-sentence'); try { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (e) {} }
    speakText(cur.text, undefined, function () { if (state.isReadingAll) nextSentence(); });
  })();
}

function stopReadAll() {
  speechCallSeq++;
  state.isReadingAll = false;
  if (activeSpeechTimer) { clearTimeout(activeSpeechTimer); activeSpeechTimer = null; }
  activeSpeechUtterance = null;
  if (typeof window.speechSynthesis !== 'undefined') try { window.speechSynthesis.cancel(); } catch (e) {}
  document.querySelectorAll('.er-sentence.is-speaking-sentence').forEach(function (el) { el.classList.remove('is-speaking-sentence'); });
  updateReadAllButton();
}
function updateReadAllButton() {
  var lbl = document.getElementById('readAllLabel'), btn = document.getElementById('readAllBtn');
  if (lbl) lbl.textContent = state.isReadingAll ? '停止朗讀' : '全文朗讀';
  if (btn) btn.setAttribute('aria-pressed', String(state.isReadingAll));
}

var selectionDebounce = null;
function scheduleSelectionCheck(allowSpeak) {
  if (selectionDebounce) clearTimeout(selectionDebounce);
  selectionDebounce = setTimeout(function () { checkReaderSelection(allowSpeak); }, 240);
}
function checkReaderSelection(allowAutoSpeak) {
  if (state.activeTab !== 'reader') return;
  var container = document.getElementById('readerArticleContainer');
  if (!container || typeof document.getSelection !== 'function') return;
  var sel = document.getSelection();
  if (!sel || !sel.rangeCount || sel.isCollapsed) { hideSelectionBar(); return; }
  var range = sel.getRangeAt(0);
  if (!container.contains(range.commonAncestorContainer)) { hideSelectionBar(); return; }
  var startEl = range.startContainer && (range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement);
  if (startEl && typeof startEl.closest === 'function' && startEl.closest('.sent-translation-box, .article-footer-nav, .story-meta, button')) {
    hideSelectionBar(); return;
  }
  var text = sel.toString().replace(/\s+/g, ' ').trim();
  if (text.length < 2 || text.length > 420 || !/[A-Za-z]/.test(text)) { hideSelectionBar(); return; }
  state.pendingSelectionText = text;
  var rect = range.getBoundingClientRect();
  var bar = document.getElementById('selectionActionBar');
  if (bar) {
    bar.removeAttribute('hidden');
    var bw = bar.offsetWidth || 230;
    bar.style.left = Math.round(Math.max(12, Math.min(window.innerWidth - bw - 12, rect.left + rect.width / 2 - bw / 2))) + 'px';
    bar.style.top = Math.round(rect.top > 64 ? (rect.top - 50) : Math.min(window.innerHeight - 60, rect.bottom + 10)) + 'px';
  }
  if (allowAutoSpeak && state.prefs.autoSpeakSelection) speakText(text);
}
function hideSelectionBar() { var b = document.getElementById('selectionActionBar'); if (b) b.setAttribute('hidden', ''); }
function speakCurrentSelection() { if (state.pendingSelectionText) speakText(state.pendingSelectionText); }
function lookupCurrentSelection() {
  if (!state.pendingSelectionText) return;
  var text = state.pendingSelectionText; hideSelectionBar();
  var pIndex = 0, sIndex = 0, anchorEl = null, anchorRect = null;
  try {
    var sel = document.getSelection();
    if (sel && sel.rangeCount) {
      var range = sel.getRangeAt(0);
      anchorRect = range.getBoundingClientRect();
      var node = range.startContainer;
      var el = node.nodeType === 1 ? node : node.parentElement;
      if (el) {
        anchorEl = el.closest('.er-word') || null;
        var sentEl = el.closest('.er-sentence');
        if (sentEl) {
          var parsedP = Number(sentEl.dataset.p);
          var parsedS = Number(sentEl.dataset.s);
          pIndex = Number.isFinite(parsedP) ? parsedP : 0;
          sIndex = Number.isFinite(parsedS) ? parsedS : 0;
        }
      }
    }
  } catch (e) {}
  openPhraseLookup(text, pIndex, sIndex, anchorEl, anchorRect);
}
