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
  var extSignal = options && options.signal ? options.signal : null;
  var onExtAbort = null;
  if (extSignal) {
    if (extSignal.aborted) {
      try { ctrl.abort(); } catch (e) {}
    } else {
      onExtAbort = function () { try { ctrl.abort(); } catch (e) {} };
      try { extSignal.addEventListener('abort', onExtAbort, { once: true }); } catch (e) {}
    }
  }
  var timer = setTimeout(function () { try { ctrl.abort(); } catch (e) {} }, timeoutMs || 12000);
  var reqOpts = Object.assign({}, options || {}, { signal: ctrl.signal });
  try {
    return await fetch(url, reqOpts);
  } finally {
    clearTimeout(timer);
    if (extSignal && onExtAbort) {
      try { extSignal.removeEventListener('abort', onExtAbort); } catch (e) {}
    }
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

function buildGeminiGenConfig(ver, requestJsonMime, thinkingMode, maxOutputTokens) {
  var cfg = { temperature: 0.2 };
  if (requestJsonMime && ver === 'v1beta') cfg.responseMimeType = 'application/json';
  if (typeof maxOutputTokens === 'number' && maxOutputTokens > 0) cfg.maxOutputTokens = maxOutputTokens;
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

async function runSingleGeminiAttempt(apiKey, model, ver, contentsPayload, requestJsonMime, thinkingModes, timeoutMs, maxOutputTokens, externalSignal) {
  var lastErr = '';
  for (var tIdx = 0; tIdx < thinkingModes.length; tIdx++) {
    if (externalSignal && externalSignal.aborted) {
      return { ok: false, model: model, ver: ver, kind: 'aborted', error: '已取消' };
    }
    var tMode = thinkingModes[tIdx];
    var u = 'https://generativelanguage.googleapis.com/' + ver + '/models/' + encodeURIComponent(model) + ':generateContent';
    var reqStart = Date.now();
    try {
      var response = await fetchWithTimeout(u, {
        method: 'POST',
        signal: externalSignal || undefined,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: contentsPayload,
          generationConfig: buildGeminiGenConfig(ver, requestJsonMime, tMode, maxOutputTokens)
        })
      }, timeoutMs);

      if (response.ok) {
        var elapsedMs = Math.max(1, Date.now() - reqStart);
        var data = await response.json();
        var aiText = extractGeminiResponseText(data);
        return { ok: true, model: model, ver: ver, text: aiText, elapsedMs: elapsedMs, thinkingMode: tMode };
      }

      var errBody = await response.json().catch(function () { return {}; });
      lastErr = (errBody.error && errBody.error.message) || ('HTTP ' + response.status);
      var lowerErr = lastErr.toLowerCase();

      if (response.status === 404 || response.status === 410 || lowerErr.includes('not found') ||
          lowerErr.includes('no longer available') || lowerErr.includes('deprecated')) {
        return { ok: false, model: model, ver: ver, kind: 'not_found', error: lastErr, shouldSwitchModel: lowerErr.includes('no longer available') };
      }
      if (response.status === 400) {
        if (tIdx + 1 < thinkingModes.length) continue;
        var fbStart = Date.now();
        var fbBody = { contents: contentsPayload };
        if (typeof maxOutputTokens === 'number' && maxOutputTokens > 0) fbBody.generationConfig = { maxOutputTokens: maxOutputTokens };
        var fbRes = await fetchWithTimeout(u, {
          method: 'POST',
          signal: externalSignal || undefined,
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(fbBody)
        }, timeoutMs);
        if (fbRes.ok) {
          var fbMs = Math.max(1, Date.now() - fbStart);
          var fbData = await fbRes.json();
          return { ok: true, model: model, ver: ver, text: extractGeminiResponseText(fbData), elapsedMs: fbMs, thinkingMode: 'none' };
        }
        return { ok: false, model: model, ver: ver, kind: 'bad_request', error: lastErr };
      }
      if (isTransientGeminiError(response.status, lastErr)) {
        return { ok: false, model: model, ver: ver, kind: 'transient', error: lastErr };
      }
      var authHint = (response.status === 401 || response.status === 403) ? '（請確認金鑰來自 Google AI Studio 或已啟用 Generative Language API）' : '';
      return { ok: false, model: model, ver: ver, kind: 'fatal_auth', error: lastErr + authHint };
    } catch (err) {
      if (externalSignal && externalSignal.aborted) {
        return { ok: false, model: model, ver: ver, kind: 'aborted', error: '已取消' };
      }
      var isAbort = err && err.name === 'AbortError';
      return {
        ok: false,
        model: model,
        ver: ver,
        kind: isAbort ? 'timeout' : 'network',
        error: isAbort ? (model + ' 回應逾時') : '網路連線異常'
      };
    }
  }
  return { ok: false, model: model, ver: ver, kind: 'bad_request', error: lastErr || 'HTTP 400' };
}

function recordGeminiSuccess(res, primaryModel) {
  if (!state.aiConfig.modelLatencies || typeof state.aiConfig.modelLatencies !== 'object') state.aiConfig.modelLatencies = {};
  state.aiConfig.modelLatencies[res.model] = { ms: res.elapsedMs, ver: res.ver, thinkingMode: res.thinkingMode, testedAt: Date.now() };
  var isPrimary = (res.model === primaryModel);
  if (isPrimary || !state.aiConfig.model) {
    state.aiConfig.model = res.model;
    state.aiConfig.apiVersion = res.ver;
  }
  saveAiConfig();
  return {
    ok: true,
    text: res.text,
    usedModel: res.model,
    usedFallback: !isPrimary,
    primaryModel: primaryModel,
    elapsedMs: res.elapsedMs,
    thinkingMode: res.thinkingMode
  };
}

function runHedgedPrimaryPair(apiKey, primaryModel, backupModel, ver, contentsPayload, requestJsonMime, primaryModes, backupModes, timeoutMs, maxOutputTokens, hedgeDelayMs, onStatusUpdate) {
  return new Promise(function (resolve) {
    var primaryCtrl = new AbortController();
    var backupCtrl = new AbortController();
    var settled = false, primaryDone = false, backupDone = false, backupStarted = false;
    var primaryRes = null, backupRes = null;
    var hedgeTimer = null;

    var finish = function (payload) {
      if (settled) return;
      settled = true;
      if (hedgeTimer) { clearTimeout(hedgeTimer); hedgeTimer = null; }
      resolve(payload);
    };

    hedgeTimer = setTimeout(function () {
      if (settled || primaryDone) return;
      backupStarted = true;
      if (typeof onStatusUpdate === 'function') {
        onStatusUpdate('⚡ ' + primaryModel + ' 回應較慢，已並行啟動備援模型 ' + backupModel + ' 競速...');
      }
      runSingleGeminiAttempt(apiKey, backupModel, ver, contentsPayload, requestJsonMime, backupModes, timeoutMs, maxOutputTokens, backupCtrl.signal)
        .then(function (bRes) {
          backupDone = true;
          backupRes = bRes;
          if (settled) return;
          if (bRes && bRes.ok) {
            try { primaryCtrl.abort(); } catch (e) {}
            finish({ winner: bRes });
            return;
          }
          if (bRes && bRes.kind === 'fatal_auth') {
            try { primaryCtrl.abort(); } catch (e) {}
            finish({ fatal: bRes.error });
            return;
          }
          if (primaryDone) {
            finish({ fellThrough: true, hedgeLaunched: true, primaryRes: primaryRes, backupRes: backupRes });
          }
        });
    }, hedgeDelayMs);

    runSingleGeminiAttempt(apiKey, primaryModel, ver, contentsPayload, requestJsonMime, primaryModes, timeoutMs, maxOutputTokens, primaryCtrl.signal)
      .then(function (pRes) {
        primaryDone = true;
        primaryRes = pRes;
        if (settled) return;
        if (pRes && pRes.ok) {
          if (backupStarted) { try { backupCtrl.abort(); } catch (e) {} }
          finish({ winner: pRes });
          return;
        }
        if (pRes && pRes.kind === 'fatal_auth') {
          if (backupStarted) { try { backupCtrl.abort(); } catch (e) {} }
          finish({ fatal: pRes.error });
          return;
        }
        if (!backupStarted) {
          finish({ fellThrough: true, hedgeLaunched: false, primaryRes: primaryRes, backupRes: null });
          return;
        }
        if (backupDone) {
          finish({ fellThrough: true, hedgeLaunched: true, primaryRes: primaryRes, backupRes: backupRes });
        }
      });
  });
}

async function requestGeminiGenerateContent(promptText, requestJsonMime, onStatusUpdate, options) {
  var apiKey = (state.aiConfig.apiKey || '').trim();
  if (!apiKey) throw new Error('NO_API_KEY');
  var timeoutMs = (options && options.timeoutMs) || 12000;
  var maxOutputTokens = (options && typeof options.maxOutputTokens === 'number') ? options.maxOutputTokens : 0;
  var maxPrimaryAttempts = (options && typeof options.maxPrimaryAttempts === 'number') ? options.maxPrimaryAttempts : 2;
  var fastFailover = Boolean(options && options.fastFailover);
  var hedgeDelayMs = (options && typeof options.hedgeDelayMs === 'number') ? options.hedgeDelayMs : 0;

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
  var lastErrorMsg = '', hadTransientSpike = false, transientTriedCount = 0;
  var MAX_TRANSIENT_MODELS = fastFailover ? 3 : 6;
  var startIdx = 0;

  if (hedgeDelayMs > 0 && allCandidates.length >= 2 && uniqueVersions.length > 0 && typeof AbortController !== 'undefined') {
    var pLat = (state.aiConfig.modelLatencies && state.aiConfig.modelLatencies[primaryModel]) || null;
    var bModel = allCandidates[1];
    var bLat = (state.aiConfig.modelLatencies && state.aiConfig.modelLatencies[bModel]) || null;
    var pModes = buildGeminiThinkingCandidates(primaryModel, pLat && !pLat.failed ? pLat.thinkingMode : null);
    var bModes = buildGeminiThinkingCandidates(bModel, bLat && !bLat.failed ? bLat.thinkingMode : null);
    var hedgeOutcome = await runHedgedPrimaryPair(
      apiKey, primaryModel, bModel, uniqueVersions[0], contentsPayload, requestJsonMime,
      pModes, bModes, timeoutMs, maxOutputTokens, hedgeDelayMs, onStatusUpdate
    );
    if (hedgeOutcome.winner) {
      return recordGeminiSuccess(hedgeOutcome.winner, primaryModel);
    }
    if (hedgeOutcome.fatal) {
      return { ok: false, error: hedgeOutcome.fatal };
    }
    if (hedgeOutcome.primaryRes) {
      lastErrorMsg = hedgeOutcome.primaryRes.error || lastErrorMsg;
      if (hedgeOutcome.primaryRes.kind === 'transient' || hedgeOutcome.primaryRes.kind === 'timeout') {
        hadTransientSpike = true;
        transientTriedCount++;
      }
    }
    if (hedgeOutcome.hedgeLaunched && hedgeOutcome.backupRes) {
      lastErrorMsg = hedgeOutcome.backupRes.error || lastErrorMsg;
      if (hedgeOutcome.backupRes.kind === 'transient' || hedgeOutcome.backupRes.kind === 'timeout') {
        hadTransientSpike = true;
        transientTriedCount++;
      }
      startIdx = 2;
    } else {
      startIdx = 1;
    }
  }

  for (var mIdx = startIdx; mIdx < allCandidates.length; mIdx++) {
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
      var maxAttempts = isPrimary ? maxPrimaryAttempts : 1, shouldSwitchModel = false;
      for (var attempt = 1; attempt <= maxAttempts; attempt++) {
        var res = await runSingleGeminiAttempt(apiKey, model, ver, contentsPayload, requestJsonMime, thinkingModes, timeoutMs, maxOutputTokens, null);
        if (res.ok) {
          return recordGeminiSuccess(res, primaryModel);
        }
        lastErrorMsg = res.error || lastErrorMsg;
        if (res.kind === 'fatal_auth') {
          return { ok: false, error: res.error };
        }
        if (res.kind === 'not_found' || res.kind === 'bad_request') {
          if (res.shouldSwitchModel) shouldSwitchModel = true;
          break;
        }
        if (res.kind === 'transient') {
          hadTransientSpike = true;
          if (attempt < maxAttempts) {
            if (typeof onStatusUpdate === 'function') onStatusUpdate('⏳ ' + model + ' 尖峰壅塞，1 秒後自動重試...');
            await sleepMs(1200);
            continue;
          }
          transientTriedCount++;
          shouldSwitchModel = true;
          break;
        }
        if (res.kind === 'timeout') {
          hadTransientSpike = true;
          transientTriedCount++;
        }
        shouldSwitchModel = true;
        break;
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
    var oaiBody = {
      model: (cfg.model || 'gpt-4o-mini').trim(), temperature: 0.2, response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: 'You are an expert English-Traditional Chinese (zh-TW) reading tutor. Output strictly valid JSON.' }, { role: 'user', content: promptText }]
    };
    if (options && typeof options.maxOutputTokens === 'number' && options.maxOutputTokens > 0) {
      oaiBody.max_tokens = options.maxOutputTokens;
    }
    var res = await fetchWithTimeout(baseUrl + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
      body: JSON.stringify(oaiBody)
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

function mapShortPosLabel(rawPos) {
  var p = String(rawPos || '').trim().toLowerCase();
  var map = {
    noun: 'n.', verb: 'v.', adjective: 'adj.', adverb: 'adv.',
    preposition: 'prep.', conjunction: 'conj.', pronoun: 'pron.', interjection: 'interj.'
  };
  return map[p] || String(rawPos || '').trim();
}

function parseGoogleTranslatePayload(data, queryText) {
  if (!Array.isArray(data)) return null;
  var translation = '';
  if (Array.isArray(data[0])) {
    translation = data[0].map(function (seg) {
      return (Array.isArray(seg) && typeof seg[0] === 'string') ? seg[0] : '';
    }).join('').replace(/\s+/g, ' ').trim();
  }
  var dictEntries = [];
  if (Array.isArray(data[1])) {
    data[1].slice(0, 3).forEach(function (blk) {
      if (!Array.isArray(blk)) return;
      var posRaw = String(blk[0] || '').trim();
      var terms = Array.isArray(blk[1])
        ? blk[1].map(function (t) { return String(t || '').trim(); }).filter(Boolean).slice(0, 4)
        : [];
      if (terms.length) dictEntries.push({ pos: mapShortPosLabel(posRaw), terms: terms });
    });
  }
  var normQ = String(queryText || '').trim().toLowerCase();
  var isDegenerate = !translation || (translation.toLowerCase() === normQ && dictEntries.length === 0);
  if (isDegenerate && dictEntries.length === 0) return null;
  if (!translation && dictEntries.length) {
    translation = dictEntries[0].terms.slice(0, 2).join('、');
  }
  if (!translation) return null;
  var firstPos = dictEntries.length ? dictEntries[0].pos : '';
  return {
    translation: translation,
    dictEntries: dictEntries,
    pos: firstPos,
    source: 'Google 翻譯'
  };
}

async function fetchFastOnlineTranslation(targetText) {
  var q = String(targetText || '').replace(/\s+/g, ' ').trim();
  if (!q) return null;
  var cacheKey = q.toLowerCase();
  if (state.fastDictCache && state.fastDictCache[cacheKey]) {
    return Object.assign({}, state.fastDictCache[cacheKey], { _fromCache: true });
  }
  if (state.translationCache && state.translationCache['fast:' + cacheKey]) {
    var stored = Object.assign({}, state.translationCache['fast:' + cacheKey]);
    if (!state.fastDictCache) state.fastDictCache = {};
    state.fastDictCache[cacheKey] = stored;
    return Object.assign({}, stored, { _fromCache: true });
  }

  // 路徑 1：Google Translate 免 Key 端點（支援單字多詞性與片語/整句）
  try {
    var gUrl = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-TW&dt=t&dt=bd&q=' + encodeURIComponent(q);
    var gRes = await fetchWithTimeout(gUrl, {}, 2800);
    if (gRes && gRes.ok) {
      var gJson = await gRes.json();
      var parsed = parseGoogleTranslatePayload(gJson, q);
      if (parsed) {
        if (!state.fastDictCache) state.fastDictCache = {};
        state.fastDictCache[cacheKey] = parsed;
        if (q.length <= 160) {
          state.translationCache['fast:' + cacheKey] = parsed;
          saveTranslationCache();
        }
        return Object.assign({}, parsed);
      }
    }
  } catch (e) {}

  // 路徑 2：MyMemory 公開翻譯備援
  try {
    var mUrl = 'https://api.mymemory.translated.net/get?q=' + encodeURIComponent(q) + '&langpair=en|zh-TW';
    var mRes = await fetchWithTimeout(mUrl, {}, 2800);
    if (mRes && mRes.ok) {
      var mJson = await mRes.json();
      var mText = mJson && Number(mJson.responseStatus) === 200 && mJson.responseData && typeof mJson.responseData.translatedText === 'string'
        ? mJson.responseData.translatedText.trim()
        : '';
      if (mText && mText.toLowerCase() !== cacheKey) {
        var mmOut = { translation: mText, dictEntries: [], pos: '', source: 'MyMemory 翻譯' };
        if (!state.fastDictCache) state.fastDictCache = {};
        state.fastDictCache[cacheKey] = mmOut;
        if (q.length <= 160) {
          state.translationCache['fast:' + cacheKey] = mmOut;
          saveTranslationCache();
        }
        return Object.assign({}, mmOut);
      }
    }
  } catch (e) {}

  return null;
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
  var cleanSent = String(sentenceText || '').trim().slice(0, 220);
  var cleanPara = String(paragraphText || '').trim();
  var ctxLine = (cleanSent.length < 45 && cleanPara && cleanPara !== cleanSent) ? ('Ctx: "' + cleanPara.slice(0, 120) + '"\n') : '';
  var prompt = 'Explain "' + targetText + '" for zh-TW learner.\n' +
    'S: "' + cleanSent + '"\n' + ctxLine +
    'JSON ONLY: {"lemma":"","phonetic":"/.../","pos":"","meaning":"簡短繁中釋義(10字內)","contextNote":"1句繁中說明此句用法","collocations":["最多2組搭配"]}';
  var res = await callAiJson(prompt, onStatusUpdate, {
    timeoutMs: 5500,
    maxOutputTokens: 220,
    fastFailover: true,
    maxPrimaryAttempts: 1,
    hedgeDelayMs: 2600
  });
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
    'Sentence: "' + sentenceText + '"\nParagraph context: "' + String(paragraphText || '').slice(0, 420) + '"\n' +
    'Return ONLY JSON: {"translation":"zh-TW translation","note":"brief zh-TW grammar/phrase note"}';
  var res = await callAiJson(prompt, onStatusUpdate, {
    timeoutMs: 9000,
    maxOutputTokens: 380,
    fastFailover: true,
    maxPrimaryAttempts: 1,
    hedgeDelayMs: 3200
  });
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
