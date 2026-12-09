// =========================================================================
// 7A. AI 語境翻譯引擎、模型自動測速與站內原文全文擷取
// =========================================================================
function buildCacheKey(prefix, target, sentence) {
  var hash = 0, s = String(sentence || '');
  for (var i = 0; i < s.length; i++) { hash = ((hash << 5) - hash) + s.charCodeAt(i); hash |= 0; }
  return prefix + ':' + target.toLowerCase() + ':' + hash;
}

function sleepMs(ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); }

async function fetchWithTimeout(url, options, timeoutMs) {
  if (typeof AbortController === 'undefined') {
    return fetch(url, options);
  }
  var ctrl = new AbortController();
  var timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, timeoutMs || 12000);
  var reqOpts = Object.assign({}, options || {}, { signal: ctrl.signal });
  try {
    return await fetch(url, reqOpts);
  } finally {
    clearTimeout(timer);
  }
}

function extractGeminiResponseText(data) {
  var parts = data && data.candidates && data.candidates[0] && data.candidates[0].content && data.candidates[0].content.parts;
  if (!Array.isArray(parts) || !parts.length) return '';
  var normalText = parts
    .filter(function (p) { return p && p.thought !== true && typeof p.text === 'string'; })
    .map(function (p) { return p.text; })
    .join('');
  if (normalText) return normalText;
  return parts.map(function (p) { return (p && typeof p.text === 'string') ? p.text : ''; }).join('');
}

function isTextChatGeminiModel(modelName) {
  if (!modelName) return false;
  var m = String(modelName).toLowerCase();
  if (!m.includes('gemini')) return false;
  var excluded = ['embedding', 'aqa', 'imagen', 'veo', 'tts', 'audio', 'image', 'robotics', 'computer-use', 'deep-research', 'transcribe', 'live', 'vision'];
  return !excluded.some(function (k) { return m.includes(k); });
}

function isTransientGeminiError(status, errMsg) {
  if ([429, 500, 502, 503, 504].includes(Number(status))) return true;
  var msg = String(errMsg || '').toLowerCase();
  return msg.includes('high demand') || msg.includes('overloaded') || msg.includes('unavailable') ||
    msg.includes('try again later') || msg.includes('resource exhausted') || msg.includes('rate limit') || msg.includes('quota exceeded');
}

function scoreGeminiFallbackModel(modelName) {
  var m = String(modelName || '').toLowerCase();
  var isLite = m.includes('lite');
  var isFlash = m.includes('flash');
  var isPro = m.includes('pro');
  var isLatestAlias = m.endsWith('-latest');
  var isPreview = /preview|exp/i.test(m);
  var verMatch = m.match(/gemini-(\d+(?:\.\d+)?)/);
  var verNum = verMatch ? parseFloat(verMatch[1]) : 2.5;
  var score = verNum * 20;
  if (isFlash && isLite) score += 24;
  else if (isFlash) score += 16;
  else if (isLite) score += 14;
  else if (isPro) score -= 12;
  if (!isPreview && !isLatestAlias) score += 8;
  if (isPreview) score -= 4;
  if (isLatestAlias) score -= 6;
  if (verNum > 0 && verNum <= 2.0) score -= 45;
  return score;
}

function buildGeminiThinkingCandidates(modelName, preferredMode) {
  var m = String(modelName || '').toLowerCase();
  var isPro = m.includes('pro');
  var verMatch = m.match(/gemini-(\d+(?:\.\d+)?)/);
  var verNum = verMatch ? parseFloat(verMatch[1]) : 0;
  var list;
  if (verNum >= 4) {
    list = ['low', 'none'];
  } else if (verNum >= 3) {
    list = (verNum >= 3.7 || isPro) ? ['low', 'none'] : ['minimal', 'low', 'none'];
  } else if (verNum >= 2.5) {
    list = isPro ? ['none'] : ['budget0', 'minimal', 'low', 'none'];
  } else if (verNum > 0) {
    list = ['none'];
  } else {
    list = ['minimal', 'low', 'budget0', 'none'];
  }
  if (preferredMode === 'minimal' || preferredMode === 'low' || preferredMode === 'budget0' || preferredMode === 'none') {
    list = [preferredMode].concat(list.filter(function (x) { return x !== preferredMode; }));
  }
  return list;
}

function buildGeminiGenConfig(ver, requestJsonMime, thinkingMode) {
  var cfg = { temperature: 0.2 };
  if (requestJsonMime && ver === 'v1beta') cfg.responseMimeType = 'application/json';
  if (thinkingMode === 'minimal') cfg.thinkingConfig = { thinkingLevel: 'MINIMAL' };
  else if (thinkingMode === 'low') cfg.thinkingConfig = { thinkingLevel: 'LOW' };
  else if (thinkingMode === 'budget0') cfg.thinkingConfig = { thinkingBudget: 0 };
  return cfg;
}

function pickBestGeminiModel(models) {
  if (!Array.isArray(models) || !models.length) return null;
  var chatModels = models.filter(isTextChatGeminiModel);
  var pool = chatModels.length ? chatModels : models;
  var ranked = pool.slice().sort(function (a, b) { return scoreGeminiFallbackModel(b) - scoreGeminiFallbackModel(a); });
  return ranked[0] || pool[0];
}

function buildOrderedFallbackModels(primaryModel, cachedModels, modelLatencies) {
  var latMap = modelLatencies || (state && state.aiConfig && state.aiConfig.modelLatencies) || {};
  var validCached = Array.isArray(cachedModels) ? cachedModels.filter(isTextChatGeminiModel) : [];
  var poolSet = new Set(validCached);
  if (poolSet.size === 0) {
    ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-flash-lite-latest', 'gemini-flash-latest'].forEach(function (m) { poolSet.add(m); });
  }
  if (primaryModel) poolSet.delete(primaryModel);
  var getTier = function (m) {
    var e = latMap[m];
    if (e && e.ms > 0 && !e.failed) return 0;
    if (e && e.failed) return 2;
    return 1;
  };
  var rankedBackups = Array.from(poolSet).sort(function (a, b) {
    var ta = getTier(a), tb = getTier(b);
    if (ta !== tb) return ta - tb;
    if (ta === 0) return Number(latMap[a].ms) - Number(latMap[b].ms);
    return scoreGeminiFallbackModel(b) - scoreGeminiFallbackModel(a);
  });
  return primaryModel ? [primaryModel].concat(rankedBackups) : rankedBackups;
}

function selectBenchmarkCandidates(models, maxCount) {
  var chatModels = Array.from(new Set((Array.isArray(models) ? models : []).filter(isTextChatGeminiModel)));
  var nonPro = chatModels.filter(function (m) { return !String(m).toLowerCase().includes('pro'); });
  var pool = nonPro.length >= 2 ? nonPro : chatModels;
  return pool.slice().sort(function (a, b) { return scoreGeminiFallbackModel(b) - scoreGeminiFallbackModel(a); }).slice(0, maxCount || 4);
}

async function detectAvailableGeminiModel(apiKey) {
  if (!apiKey) return null;
  var key = String(apiKey).trim();
  var versions = ['v1beta', 'v1'];
  for (var v = 0; v < versions.length; v++) {
    var ver = versions[v];
    try {
      var res = await fetchWithTimeout('https://generativelanguage.googleapis.com/' + ver + '/models', {
        headers: { 'x-goog-api-key': key }
      }, 9000);
      if (res.ok) {
        var data = await res.json();
        if (data && Array.isArray(data.models)) {
          var allGen = data.models
            .filter(function (m) { return m.supportedGenerationMethods && m.supportedGenerationMethods.includes('generateContent'); })
            .map(function (m) { return String(m.name || '').replace(/^models\//, ''); });
          var chatOnly = allGen.filter(isTextChatGeminiModel);
          var usable = chatOnly.length ? chatOnly : allGen;
          if (usable.length) {
            return { model: pickBestGeminiModel(usable), version: ver, allUsable: usable };
          }
        }
      }
    } catch (e) {}
  }
  return null;
}

async function probeGeminiModelSpeed(apiKey, modelName, apiVersion, timeoutMs) {
  var key = String(apiKey || '').trim();
  var ver = apiVersion || 'v1beta';
  var latEntry = (state && state.aiConfig && state.aiConfig.modelLatencies && state.aiConfig.modelLatencies[modelName]) || null;
  var cachedMode = latEntry && !latEntry.failed ? latEntry.thinkingMode : null;
  var thinkingList = buildGeminiThinkingCandidates(modelName, cachedMode);
  var url = 'https://generativelanguage.googleapis.com/' + ver + '/models/' + encodeURIComponent(modelName) + ':generateContent';
  var probePrompt = 'Return ONLY JSON: {"meaning":"快速的","pos":"adj"} for the English word "fast".';
  var lastErr = 'HTTP 400';

  for (var tIdx = 0; tIdx < thinkingList.length; tIdx++) {
    var mode = thinkingList[tIdx];
    var reqStart = Date.now();
    try {
      var res = await fetchWithTimeout(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: probePrompt }] }],
          generationConfig: buildGeminiGenConfig(ver, true, mode)
        })
      }, timeoutMs || 7000);

      if (res.ok) {
        var elapsedMs = Math.max(1, Date.now() - reqStart);
        var data = await res.json();
        var text = extractGeminiResponseText(data);
        var parsed = parseAiJsonText(text);
        if (!parsed || typeof parsed.meaning !== 'string' || !parsed.meaning.trim()) {
          return { ok: false, model: modelName, error: '回傳 JSON 缺少必要欄位', transient: false };
        }
        return { ok: true, model: modelName, ms: elapsedMs, ver: ver, thinkingMode: mode };
      }

      var errBody = await res.json().catch(function () { return {}; });
      lastErr = (errBody.error && errBody.error.message) || ('HTTP ' + res.status);
      if (res.status === 400 && tIdx + 1 < thinkingList.length) continue;
      return { ok: false, model: modelName, error: lastErr, transient: isTransientGeminiError(res.status, lastErr) };
    } catch (err) {
      var isAbort = err && err.name === 'AbortError';
      return {
        ok: false,
        model: modelName,
        error: isAbort ? '測速逾時' : (err && err.message ? err.message : '網路連線異常'),
        transient: true
      };
    }
  }
  return { ok: false, model: modelName, error: lastErr, transient: false };
}

async function benchmarkGeminiModels(apiKey, models, apiVersion, onStatusUpdate) {
  var candidates = selectBenchmarkCandidates(models, 4);
  var latencies = Object.assign({}, (state && state.aiConfig && state.aiConfig.modelLatencies) || {});
  if (!candidates.length) {
    return { best: null, results: [], passed: [], latencies: latencies, testedCount: 0 };
  }
  if (typeof onStatusUpdate === 'function') {
    onStatusUpdate('⚡ 正在並發實測 ' + candidates.length + ' 組模型速度（' + candidates.join(', ') + '）...');
  }
  var results = await Promise.all(candidates.map(function (m) {
    return probeGeminiModelSpeed(apiKey, m, apiVersion || 'v1beta', 7000);
  }));
  var now = Date.now();
  results.forEach(function (r) {
    if (r.ok) {
      latencies[r.model] = { ms: r.ms, ver: r.ver, thinkingMode: r.thinkingMode, testedAt: now };
    } else {
      latencies[r.model] = { failed: true, error: r.error || '測速失敗', testedAt: now };
    }
  });
  var passed = results.filter(function (r) { return r.ok; }).sort(function (a, b) { return a.ms - b.ms; });
  return { best: passed[0] || null, results: results, passed: passed, latencies: latencies, testedCount: candidates.length };
}

function parseAiJsonText(raw) {
  var cleaned = String(raw || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(cleaned); } catch (e) {}
  var start = cleaned.indexOf('{');
  if (start !== -1) {
    var depth = 0, inStr = false, esc = false;
    for (var i = start; i < cleaned.length; i++) {
      var ch = cleaned[i];
      if (esc) { esc = false; continue; }
      if (ch === '\\' && inStr) { esc = true; continue; }
      if (ch === '"') { inStr = !inStr; continue; }
      if (!inStr) {
        if (ch === '{') depth++;
        else if (ch === '}' && --depth === 0) {
          return JSON.parse(cleaned.slice(start, i + 1));
        }
      }
    }
  }
  throw new Error('AI 回傳格式無法解析為 JSON');
}

async function requestGeminiGenerateContent(promptText, requestJsonMime, onStatusUpdate, options) {
  var apiKey = (state.aiConfig.apiKey || '').trim();
  if (!apiKey) throw new Error('NO_API_KEY');
  var timeoutMs = (options && options.timeoutMs) || 12000;

  var cachedModels = Array.isArray(state.aiConfig.cachedModels) ? state.aiConfig.cachedModels.slice() : [];
  if (!cachedModels.length) {
    if (typeof onStatusUpdate === 'function') onStatusUpdate('🔍 首次連線自動探測可用 Gemini 模型...');
    var detected = await detectAvailableGeminiModel(apiKey);
    if (detected && detected.allUsable && detected.allUsable.length) {
      cachedModels = detected.allUsable;
      state.aiConfig.cachedModels = detected.allUsable;
      var bench = await benchmarkGeminiModels(apiKey, detected.allUsable, detected.version, onStatusUpdate);
      state.aiConfig.modelLatencies = bench.latencies;
      state.aiConfig.lastBenchmarkAt = Date.now();
      if (bench.best) {
        state.aiConfig.model = bench.best.model;
        state.aiConfig.apiVersion = bench.best.ver;
      } else {
        if (!state.aiConfig.model) state.aiConfig.model = detected.model;
        state.aiConfig.apiVersion = detected.version;
      }
      saveAiConfig();
    }
  }

  var primaryModel = (state.aiConfig.model || cachedModels[0] || 'gemini-2.5-flash').trim();
  var allCandidates = buildOrderedFallbackModels(primaryModel, cachedModels, state.aiConfig.modelLatencies);
  var uniqueVersions = Array.from(new Set([state.aiConfig.apiVersion, 'v1beta', 'v1'].filter(Boolean)));
  var contentsPayload = [{ role: 'user', parts: [{ text: promptText }] }];
  var lastErrorMsg = '', hadTransientSpike = false, transientTriedCount = 0, MAX_TRANSIENT_MODELS = 6;

  for (var mIdx = 0; mIdx < allCandidates.length; mIdx++) {
    if (transientTriedCount >= MAX_TRANSIENT_MODELS) break;
    var model = allCandidates[mIdx], isPrimary = (mIdx === 0);
    if (!isPrimary && typeof onStatusUpdate === 'function') {
      onStatusUpdate('⚡ 自動切換備援模型 (' + model + ') 查詢中...');
    }
    var latEntry = (state.aiConfig.modelLatencies && state.aiConfig.modelLatencies[model]) || null;
    var cachedThinkingMode = latEntry && !latEntry.failed ? latEntry.thinkingMode : null;
    var thinkingModes = buildGeminiThinkingCandidates(model, cachedThinkingMode);

    for (var vIdx = 0; vIdx < uniqueVersions.length; vIdx++) {
      var ver = uniqueVersions[vIdx];
      var maxAttempts = isPrimary ? 2 : 1, shouldSwitchModel = false;
      for (var attempt = 1; attempt <= maxAttempts; attempt++) {
        var breakAttemptLoop = false;
        var needRetryAttempt = false;
        for (var tIdx = 0; tIdx < thinkingModes.length; tIdx++) {
          var tMode = thinkingModes[tIdx];
          var u = 'https://generativelanguage.googleapis.com/' + ver + '/models/' + encodeURIComponent(model) + ':generateContent';
          var reqStart = Date.now();
          try {
            var response = await fetchWithTimeout(u, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
              body: JSON.stringify({ contents: contentsPayload, generationConfig: buildGeminiGenConfig(ver, requestJsonMime, tMode) })
            }, timeoutMs);

            if (response.ok) {
              var elapsedMs = Math.max(1, Date.now() - reqStart);
              var data = await response.json();
              var aiText = extractGeminiResponseText(data);
              if (!state.aiConfig.modelLatencies || typeof state.aiConfig.modelLatencies !== 'object') state.aiConfig.modelLatencies = {};
              state.aiConfig.modelLatencies[model] = { ms: elapsedMs, ver: ver, thinkingMode: tMode, testedAt: Date.now() };
              if (isPrimary || !state.aiConfig.model) {
                state.aiConfig.model = model;
                state.aiConfig.apiVersion = ver;
              }
              saveAiConfig();
              return { ok: true, text: aiText, usedModel: model, usedFallback: !isPrimary, primaryModel: primaryModel, elapsedMs: elapsedMs, thinkingMode: tMode };
            }

            var errBody = await response.json().catch(function () { return {}; });
            lastErrorMsg = (errBody.error && errBody.error.message) || ('HTTP ' + response.status);
            var lowerErr = lastErrorMsg.toLowerCase();

            if (response.status === 404 || response.status === 410 || lowerErr.includes('not found') ||
                lowerErr.includes('no longer available') || lowerErr.includes('deprecated')) {
              if (lowerErr.includes('no longer available')) shouldSwitchModel = true;
              breakAttemptLoop = true;
              break;
            }
            if (response.status === 400) {
              if (tIdx + 1 < thinkingModes.length) continue;
              var fbStart = Date.now();
              var fbRes = await fetchWithTimeout(u, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
                body: JSON.stringify({ contents: contentsPayload })
              }, timeoutMs);
              if (fbRes.ok) {
                var fbMs = Math.max(1, Date.now() - fbStart);
                var fbData = await fbRes.json();
                var fbText = extractGeminiResponseText(fbData);
                if (!state.aiConfig.modelLatencies || typeof state.aiConfig.modelLatencies !== 'object') state.aiConfig.modelLatencies = {};
                state.aiConfig.modelLatencies[model] = { ms: fbMs, ver: ver, thinkingMode: 'none', testedAt: Date.now() };
                saveAiConfig();
                return { ok: true, text: fbText, usedModel: model, usedFallback: !isPrimary, primaryModel: primaryModel, elapsedMs: fbMs, thinkingMode: 'none' };
              }
              breakAttemptLoop = true;
              break;
            }
            if (isTransientGeminiError(response.status, lastErrorMsg)) {
              hadTransientSpike = true;
              if (attempt < maxAttempts) {
                if (typeof onStatusUpdate === 'function') onStatusUpdate('⏳ ' + model + ' 尖峰壅塞，1 秒後自動重試...');
                await sleepMs(1200);
                needRetryAttempt = true;
                break;
              }
              transientTriedCount++;
              shouldSwitchModel = true;
              breakAttemptLoop = true;
              break;
            }
            var authHint = (response.status === 401 || response.status === 403) ? '（請確認金鑰來自 Google AI Studio 或已啟用 Generative Language API）' : '';
            return { ok: false, error: lastErrorMsg + authHint };
          } catch (err) {
            var isAbort = err && err.name === 'AbortError';
            if (isAbort) {
              hadTransientSpike = true;
              lastErrorMsg = model + ' 回應逾時';
              transientTriedCount++;
            } else {
              lastErrorMsg = '網路連線異常';
            }
            shouldSwitchModel = true;
            breakAttemptLoop = true;
            break;
          }
        }
        if (needRetryAttempt) continue;
        if (breakAttemptLoop) break;
      }
      if (shouldSwitchModel) break;
    }
  }
  if (hadTransientSpike) {
    return {
      ok: false,
      error: 'Google 伺服器多組模型目前尖峰壅塞或回應逾時（已重試並切換 ' + transientTriedCount + ' 組模型：' + lastErrorMsg + '）。請點「立即重試」或「自動測速換最快模型」。'
    };
  }
  return { ok: false, error: '無法存取所選 Gemini 模型（' + (lastErrorMsg || '404 Not Found') + '），建議點「⚡ 自動測速換最快模型」或至設定重新檢測。' };
}

async function callAiJson(promptText, onStatusUpdate, options) {
  var cfg = state.aiConfig, apiKey = (cfg.apiKey || '').trim();
  if (!apiKey) throw new Error('NO_API_KEY');
  if (cfg.provider === 'openai_compat') {
    var baseUrl = (cfg.baseUrl || 'https://api.openai.com/v1').trim().replace(/\/+$/, '');
    var oaiStart = Date.now();
    var res = await fetchWithTimeout(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
      body: JSON.stringify({
        model: (cfg.model || 'gpt-4o-mini').trim(), temperature: 0.2, response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: 'You are an expert English-Traditional Chinese (zh-TW) reading tutor. Output strictly valid JSON.' }, { role: 'user', content: promptText }]
      })
    }, (options && options.timeoutMs) || 12000);
    if (!res.ok) throw new Error('API 錯誤 (' + res.status + ')');
    var data = await res.json();
    return {
      data: parseAiJsonText(data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content),
      usedModel: cfg.model || 'gpt-4o-mini', usedFallback: false, primaryModel: cfg.model || 'gpt-4o-mini',
      elapsedMs: Math.max(1, Date.now() - oaiStart)
    };
  }
  var gRes = await requestGeminiGenerateContent(promptText, true, onStatusUpdate, options);
  if (!gRes.ok) throw new Error(gRes.error || 'Gemini 呼叫失敗');
  return {
    data: parseAiJsonText(gRes.text),
    usedModel: gRes.usedModel, usedFallback: gRes.usedFallback, primaryModel: gRes.primaryModel,
    elapsedMs: gRes.elapsedMs, thinkingMode: gRes.thinkingMode
  };
}

async function fetchFreeDictionary(word) {
  var norm = normalizeWord(word);
  if (!norm || /\s/.test(norm)) return null;
  if (state.dictCache[norm]) return state.dictCache[norm];
  try {
    var res = await fetchWithTimeout('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(norm), {}, 3500);
    if (!res.ok) return null;
    var arr = await res.json();
    if (!Array.isArray(arr) || !arr[0]) return null;
    var entry = arr[0], phonetic = entry.phonetic || '', audioUrl = '';
    (entry.phonetics || []).forEach(function (ph) {
      if (!phonetic && ph.text) phonetic = ph.text;
      var candidateAudio = String(ph.audio || '').trim().replace(/^\/\//, 'https://');
      if (candidateAudio && (!audioUrl || (/-us\.mp3$/i.test(candidateAudio) && !/-us\.mp3$/i.test(audioUrl)))) {
        audioUrl = candidateAudio;
      }
    });
    var meanings = (entry.meanings || []).slice(0, 2).map(function (m) {
      return { pos: m.partOfSpeech || '', def: (m.definitions && m.definitions[0] ? m.definitions[0].definition : '') };
    });
    state.dictCache[norm] = { phonetic: phonetic, audioUrl: audioUrl, meanings: meanings };
    return state.dictCache[norm];
  } catch (e) { return null; }
}

async function lookupWithAI(targetText, sentenceText, paragraphText, onStatusUpdate) {
  var key = buildCacheKey('lookup', targetText, sentenceText);
  if (state.translationCache[key]) return Object.assign({}, state.translationCache[key], { _fromCache: true, _metaText: '⚡ 已從本機快取秒開' });
  var cleanSent = String(sentenceText || '').trim();
  var cleanPara = String(paragraphText || '').trim();
  var ctxLine = (cleanPara && cleanPara !== cleanSent) ? ('Context: "' + cleanPara.slice(0, 240) + '"\n') : '';
  var prompt = 'Explain "' + targetText + '" for a Traditional Chinese (Taiwan) learner.\n' +
    'Sentence: "' + cleanSent + '"\n' + ctxLine +
    'Return ONLY JSON: {"lemma":"","phonetic":"/.../","pos":"","meaning":"簡短繁中釋義","contextNote":"1句繁中說明此句用法","collocations":["最多2組常用搭配"]}';
  var res = await callAiJson(prompt, onStatusUpdate);
  state.translationCache[key] = res.data; saveTranslationCache();
  var out = Object.assign({}, res.data);
  if (res.usedModel) {
    var secText = typeof res.elapsedMs === 'number' ? (' · ' + (res.elapsedMs / 1000).toFixed(2) + 's') : '';
    out._metaText = '⚡ ' + res.usedModel + secText;
  }
  if (res.usedFallback && res.usedModel) {
    out._fallbackNotice = '⚡ 主模型 (' + res.primaryModel + ') 尖峰壅塞，已自動切換 ' + res.usedModel + ' 完成查詢';
  }
  return out;
}

async function translateSentenceWithAI(sentenceText, paragraphText, onStatusUpdate) {
  var key = buildCacheKey('sent', sentenceText, paragraphText);
  if (state.translationCache[key]) return Object.assign({}, state.translationCache[key]);
  var prompt = 'Translate this English sentence into natural Traditional Chinese (Taiwan) and explain key grammar/idioms briefly.\n' +
    'Sentence: "' + sentenceText + '"\nParagraph context: "' + String(paragraphText || '').slice(0, 600) + '"\n' +
    'Return ONLY JSON: {"translation":"zh-TW translation","note":"brief zh-TW grammar/phrase note"}';
  var res = await callAiJson(prompt, onStatusUpdate);
  state.translationCache[key] = res.data; saveTranslationCache();
  var out = Object.assign({}, res.data);
  if (res.usedFallback && res.usedModel) {
    out._fallbackNotice = '⚡ 主模型 (' + res.primaryModel + ') 尖峰壅塞，已自動切換 ' + res.usedModel + ' 完成翻譯';
  }
  return out;
}

async function extractFullArticleFromUrl(rawUrl, onStatusUpdate) {
  var targetUrl = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(targetUrl)) throw new Error('無效的文章網址');
  var proxy = (state.aiConfig.webProxy || '').trim();
  var allowPublic = state.aiConfig.usePublicReaderProxy !== false;

  // 路徑 1：優先使用使用者自訂 CORS 代理擷取原始 HTML 正文
  if (proxy) {
    if (typeof onStatusUpdate === 'function') onStatusUpdate('📖 正在透過自訂代理擷取原文正文...');
    try {
      var pRes = await fetchWithTimeout(proxy + encodeURIComponent(targetUrl), {}, 12000);
      if (pRes.ok) {
        var htmlText = await pRes.text();
        var doc = new DOMParser().parseFromString(htmlText, 'text/html');
        Array.from(doc.querySelectorAll('script, style, nav, header, footer, aside, noscript')).forEach(function (n) { n.remove(); });
        var docTitle = (doc.querySelector('title') && doc.querySelector('title').textContent || '').trim();
        var paras = Array.from(doc.querySelectorAll('article p, main p, [role="main"] p, p'))
          .map(function (n) { return (n.textContent || '').replace(/\s+/g, ' ').trim(); })
          .filter(function (p) { return p.length >= 25; })
          .slice(0, 120);
        var joined = paras.join(' ');
        if (paras.length >= 2 && joined.length >= 160 && !isPaywallOrBlockedText(joined)) {
          return { title: docTitle, paragraphs: paras, via: 'custom-proxy' };
        }
      }
    } catch (e) {}
  }

  // 路徑 2：免後端公開正文提取 (r.jina.ai Reader API)
  if (allowPublic) {
    if (typeof onStatusUpdate === 'function') onStatusUpdate('📖 正在透過公開閱讀模式擷取原文全文...');
    try {
      var rUrl = 'https://r.jina.ai/' + targetUrl;
      var jRes = await fetchWithTimeout(rUrl, { headers: { Accept: 'text/plain' } }, 15000);
      if (jRes.ok) {
        var mdText = await jRes.text();
        var parsed = parseReaderMarkdownToArticle(mdText, '');
        var mdJoined = (parsed.paragraphs || []).join(' ');
        if (parsed.paragraphs.length >= 2 && mdJoined.length >= 180 && !isPaywallOrBlockedText(mdJoined)) {
          return { title: parsed.title, paragraphs: parsed.paragraphs, via: 'r.jina.ai' };
        }
        if (isPaywallOrBlockedText(mdText)) {
          throw new Error('該網站啟用防爬驗證或付費牆，無法自動擷取');
        }
      }
    } catch (err) {
      if (err && err.message && err.message.includes('付費牆')) throw err;
    }
  }

  throw new Error('目標網站阻擋公開擷取或需登入，建議點「查看原文連結 ↗」後在瀏覽器選「分享 → EnglishReader」或全選複製貼上');
}
