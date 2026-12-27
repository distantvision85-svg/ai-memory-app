/**
 * GeminiClient.gs — Cost-aware Gemini + free-tier fallback client for AI Memory App
 *
 * Resolves: ReferenceError: callGeminiGenerate is not defined
 *   - Hygiene.gs (extractTopicPackageWithGemini)
 *   - EmailMonitor.gs (analyzeEmailWithGemini_)
 *
 * Cost-aware model routing:
 *   - Lightweight tasks (tier: 'lite' OR maxOutputTokens <= 550):
 *       gemini-2.5-flash-lite -> gemini-2.5-flash -> gemini-2.5-pro
 *   - Standard tasks (default):
 *       gemini-2.5-flash -> gemini-2.5-flash-lite -> gemini-2.5-pro
 *   - On HTTP 402 (prepayment credits depleted): sets 6-hour billing cooldown and
 *     immediately falls back to Groq / OpenRouter free tiers if configured.
 *   - On HTTP 429 (rate limit): tries next Gemini model, then falls back to
 *     Groq / OpenRouter free tiers if configured.
 *
 * Script Properties used (via Config.gs getConfig()):
 *   - GEMINI_API_KEY, GEMINI_MODELS (optional CSV override)
 *   - GROQ_API_KEY / GROQ_MODEL (optional free-tier fallback)
 *   - OPENROUTER_API_KEY / OPENROUTER_MODEL (optional free-tier fallback)
 *
 * Signature:
 *   callGeminiGenerate(prompt, { maxOutputTokens, responseMimeType, temperature, model, tier })
 *   -> { ok: boolean, text?: string, model?: string, provider?: string, billingDepleted?: boolean, error?: string }
 */

const GEMINI_CLIENT_COOLDOWN_KEY = 'gemini_gen_http_402';
const GEMINI_CLIENT_COOLDOWN_SEC = 21600; // 6 hours
const GEMINI_MODEL_429_COOLDOWN_SEC = 60; // 60s per-model rate-limit cooldown

function getModel429CooldownKey_(modelName) {
  return 'gemini_429_' + String(modelName || '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
}

function selectCostAwareGeminiModels_(cfgModels, opts) {
  if (opts && opts.model) return [String(opts.model).replace(/^models\//, '').trim()];

  const configured = Array.isArray(cfgModels) && cfgModels.length
    ? cfgModels.map(function(m) { return String(m).replace(/^models\//, '').trim(); }).filter(Boolean)
    : ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'];

  const maxTokens = Number(opts && opts.maxOutputTokens) || 700;
  const isLight = (opts && opts.tier === 'lite') || maxTokens <= 550;

  if (!isLight) return configured;

  // For lightweight tasks (email triage, short JSON), promote flash-lite first
  const ordered = [];
  if (configured.indexOf('gemini-2.5-flash-lite') !== -1) {
    ordered.push('gemini-2.5-flash-lite');
  } else {
    ordered.push('gemini-2.5-flash-lite');
  }
  configured.forEach(function(m) {
    if (ordered.indexOf(m) === -1) ordered.push(m);
  });
  return ordered;
}

function callGeminiGenerate(prompt, opts) {
  const options = opts || {};
  const cfg = typeof getConfig === 'function' ? getConfig() : {};
  const textPrompt = String(prompt || '').trim();
  if (!textPrompt) {
    return { ok: false, error: 'Prompt is empty.' };
  }

  const maxOutputTokens = Math.max(64, Math.min(Number(options.maxOutputTokens) || 700, 8192));
  const responseMimeType = options.responseMimeType ? String(options.responseMimeType) : '';
  const temperature = (options.temperature !== undefined) ? Number(options.temperature) : 0.2;
  const cache = CacheService.getScriptCache();
  const errs = [];

  // 1. Primary: Google Gemini Developer API (cost-aware order)
  if (cfg.geminiApiKey) {
    if (cache.get(GEMINI_CLIENT_COOLDOWN_KEY)) {
      errs.push('gemini skipped (HTTP 402 billing cooldown active)');
    } else {
      const models = selectCostAwareGeminiModels_(cfg.geminiModels, options);
      const generationConfig = {
        maxOutputTokens: maxOutputTokens,
        temperature: temperature
      };
      if (responseMimeType) {
        generationConfig.responseMimeType = responseMimeType;
      }

      const payload = JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: textPrompt }] }],
        generationConfig: generationConfig
      });

      const keyParam = encodeURIComponent(cfg.geminiApiKey);
      for (let i = 0; i < models.length; i++) {
        const modelName = models[i];
        if (!modelName) continue;
        if (cache.get(getModel429CooldownKey_(modelName))) {
          errs.push(modelName + ' skipped (HTTP 429 cooldown)');
          continue;
        }
        const url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
          encodeURIComponent(modelName) + ':generateContent?key=' + keyParam;

        try {
          const resp = UrlFetchApp.fetch(url, {
            method: 'post',
            contentType: 'application/json',
            muteHttpExceptions: true,
            payload: payload
          });
          const code = resp.getResponseCode();
          const raw = resp.getContentText() || '';

          if (code >= 200 && code < 300) {
            const data = JSON.parse(raw || '{}');
            const candidate = (data.candidates && data.candidates[0]) || null;
            const parts = (candidate && candidate.content && candidate.content.parts) || [];
            const outText = parts.map(function(p) { return p && p.text ? p.text : ''; }).join('').trim();
            if (outText) {
              return { ok: true, text: outText, model: modelName, provider: 'gemini' };
            }
            errs.push(modelName + ': empty response');
            continue;
          }

          if (code === 402 || /prepayment credits are depleted/i.test(raw)) {
            try { cache.put(GEMINI_CLIENT_COOLDOWN_KEY, '1', GEMINI_CLIENT_COOLDOWN_SEC); } catch (e) {}
            errs.push(modelName + ' HTTP 402: ' + raw.slice(0, 140));
            break; // Immediately fall back to free-tier providers below
          }

          if (code === 429) {
            try { cache.put(getModel429CooldownKey_(modelName), '1', GEMINI_MODEL_429_COOLDOWN_SEC); } catch (e) {}
            errs.push(modelName + ' HTTP 429 (rate-limited)');
            continue; // Try next model, then free-tier providers below
          }

          errs.push(modelName + ' HTTP ' + code + ': ' + raw.slice(0, 140));
        } catch (e) {
          errs.push(modelName + ' error: ' + e.message);
        }
      }
    }
  } else {
    errs.push('GEMINI_API_KEY missing');
  }

  // 2. Free-tier fallback: Groq (OpenAI-compatible)
  if (cfg.groqApiKey) {
    try {
      const body = {
        model: cfg.groqModel || 'llama-3.3-70b-versatile',
        messages: [{ role: 'user', content: textPrompt }],
        temperature: temperature,
        max_tokens: maxOutputTokens
      };
      if (responseMimeType === 'application/json') {
        body.response_format = { type: 'json_object' };
      }
      const resp = UrlFetchApp.fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'post',
        contentType: 'application/json',
        headers: { Authorization: 'Bearer ' + cfg.groqApiKey },
        muteHttpExceptions: true,
        payload: JSON.stringify(body)
      });
      const code = resp.getResponseCode();
      if (code >= 200 && code < 300) {
        const data = JSON.parse(resp.getContentText() || '{}');
        const outText = (((data.choices || [])[0] || {}).message || {}).content || '';
        if (String(outText).trim()) {
          return { ok: true, text: String(outText).trim(), model: body.model, provider: 'groq' };
        }
      } else {
        errs.push('groq HTTP ' + code);
      }
    } catch (e) {
      errs.push('groq error: ' + e.message);
    }
  }

  // 3. Free-tier fallback: OpenRouter (OpenAI-compatible)
  if (cfg.openRouterApiKey) {
    try {
      const body = {
        model: cfg.openRouterModel || 'meta-llama/llama-3.3-70b-instruct:free',
        messages: [{ role: 'user', content: textPrompt }],
        temperature: temperature,
        max_tokens: maxOutputTokens
      };
      const resp = UrlFetchApp.fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'post',
        contentType: 'application/json',
        headers: { Authorization: 'Bearer ' + cfg.openRouterApiKey },
        muteHttpExceptions: true,
        payload: JSON.stringify(body)
      });
      const code = resp.getResponseCode();
      if (code >= 200 && code < 300) {
        const data = JSON.parse(resp.getContentText() || '{}');
        const outText = (((data.choices || [])[0] || {}).message || {}).content || '';
        if (String(outText).trim()) {
          return { ok: true, text: String(outText).trim(), model: body.model, provider: 'openrouter' };
        }
      } else {
        errs.push('openrouter HTTP ' + code);
      }
    } catch (e) {
      errs.push('openrouter error: ' + e.message);
    }
  }

  const combinedErr = errs.join(' | ');
  return {
    ok: false,
    billingDepleted: /HTTP 402|prepayment credits are depleted|billing cooldown/i.test(combinedErr),
    error: combinedErr || 'No LLM provider succeeded.'
  };
}

function testGeminiCall(prompt, preferredProvider) {
  const testPrompt = String(prompt || '').trim() || 'Reply with OK and your model name in one short sentence.';
  const opts = { maxOutputTokens: 256, tier: 'lite' };
  if (preferredProvider) opts.preferredProvider = String(preferredProvider).trim();
  const res = callGeminiGenerate(testPrompt, opts);
  return {
    ok: Boolean(res && res.ok),
    text: (res && res.text) || '',
    model: (res && res.model) || '',
    provider: (res && res.provider) || '',
    billingDepleted: Boolean(res && res.billingDepleted),
    error: (res && res.error) || ''
  };
}

function analyzeImageWithGemini(prompt, imageBase64, mimeType, expectJson, maxOutputTokens) {
  const cfg = typeof getConfig === 'function' ? getConfig() : {};
  const textPrompt = String(prompt || '').trim() || 'Describe this image concisely.';
  const rawB64 = String(imageBase64 || '').trim().replace(/^data:[^;]+;base64,/i, '');
  if (!rawB64) {
    return { ok: false, error: 'imageBase64 is required.' };
  }
  if (!cfg.geminiApiKey) {
    return { ok: false, error: 'GEMINI_API_KEY missing.' };
  }

  const cache = CacheService.getScriptCache();
  if (cache.get(GEMINI_CLIENT_COOLDOWN_KEY)) {
    return { ok: false, billingDepleted: true, error: 'Gemini HTTP 402 billing cooldown active.' };
  }

  const resolvedMime = String(mimeType || 'image/jpeg').trim() || 'image/jpeg';
  const maxTokens = Math.max(128, Math.min(Number(maxOutputTokens) || 1024, 8192));
  const generationConfig = { maxOutputTokens: maxTokens, temperature: 0.2 };
  if (expectJson) generationConfig.responseMimeType = 'application/json';

  const models = selectCostAwareGeminiModels_(cfg.geminiModels, { maxOutputTokens: maxTokens });
  const payload = JSON.stringify({
    contents: [{
      role: 'user',
      parts: [
        { text: textPrompt },
        { inline_data: { mime_type: resolvedMime, data: rawB64 } }
      ]
    }],
    generationConfig: generationConfig
  });

  const keyParam = encodeURIComponent(cfg.geminiApiKey);
  const errs = [];
  let sawRateLimit = false;
  for (let i = 0; i < models.length; i++) {
    const modelName = models[i];
    if (!modelName) continue;
    if (cache.get(getModel429CooldownKey_(modelName))) {
      sawRateLimit = true;
      errs.push(modelName + ' skipped (HTTP 429 cooldown)');
      continue;
    }
    const url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
      encodeURIComponent(modelName) + ':generateContent?key=' + keyParam;
    try {
      const resp = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        muteHttpExceptions: true,
        payload: payload
      });
      const code = resp.getResponseCode();
      const raw = resp.getContentText() || '';
      if (code >= 200 && code < 300) {
        const data = JSON.parse(raw || '{}');
        const candidate = (data.candidates && data.candidates[0]) || null;
        const parts = (candidate && candidate.content && candidate.content.parts) || [];
        const outText = parts.map(function(p) { return p && p.text ? p.text : ''; }).join('').trim();
        if (outText) {
          let parsed = null;
          if (expectJson) {
            try {
              parsed = JSON.parse(outText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim());
            } catch (e) {}
          }
          return { ok: true, text: outText, data: parsed, model: modelName, provider: 'gemini' };
        }
        errs.push(modelName + ': empty response');
        continue;
      }
      if (code === 402 || /prepayment credits are depleted/i.test(raw)) {
        try { cache.put(GEMINI_CLIENT_COOLDOWN_KEY, '1', GEMINI_CLIENT_COOLDOWN_SEC); } catch (e) {}
        return { ok: false, billingDepleted: true, error: modelName + ' HTTP 402: ' + raw.slice(0, 140) };
      }
      if (code === 429) {
        sawRateLimit = true;
        try { cache.put(getModel429CooldownKey_(modelName), '1', GEMINI_MODEL_429_COOLDOWN_SEC); } catch (e) {}
        errs.push(modelName + ' HTTP 429 (rate-limited)');
        continue;
      }
      errs.push(modelName + ' HTTP ' + code + ': ' + raw.slice(0, 140));
    } catch (e) {
      errs.push(modelName + ' error: ' + e.message);
    }
  }
  return { ok: false, rateLimited: sawRateLimit, error: 'Image analysis failed: ' + errs.join(' | ') };
}

function askGroundedQuestion(question, topK, minScore, opts) {
  const cleanQuestion = String(question || '').trim();
  if (!cleanQuestion) {
    return { ok: false, error: 'question is required.' };
  }
  const searchRes = apiSemanticSearch(cleanQuestion, topK || 5, minScore, opts || {});
  if (!searchRes || !searchRes.ok) {
    return { ok: false, error: (searchRes && searchRes.error) || 'Semantic search failed.' };
  }
  const matches = Array.isArray(searchRes.matches) ? searchRes.matches : [];
  const contextLines = matches.map(function(m, idx) {
    return '[' + (idx + 1) + '] ' + (m.title || 'Untitled') + ': ' + String(m.summary || '').slice(0, 600);
  });
  const prompt = [
    'Answer the user question concisely using ONLY the grounded memory records below. Cite record numbers like [1]. If the records do not contain the answer, say so clearly.',
    '',
    'Memory records:',
    contextLines.length ? contextLines.join('\n') : '(No matching records)',
    '',
    'Question: ' + cleanQuestion
  ].join('\n');

  const gen = callGeminiGenerate(prompt, { maxOutputTokens: 700, temperature: 0.2 });
  return {
    ok: Boolean(gen && gen.ok),
    question: cleanQuestion,
    answer: (gen && gen.text) || '',
    model: (gen && gen.model) || '',
    provider: (gen && gen.provider) || '',
    billingDepleted: Boolean(gen && gen.billingDepleted),
    searchMode: searchRes.mode || '',
    matches: matches,
    error: (gen && gen.error) || ''
  };
}

function researchModelSpecs(body) {
  const req = body || {};
  const modelName = String(req.modelName || req.modelKey || '').trim();
  if (!modelName) {
    return { ok: false, error: 'modelName or modelKey is required.' };
  }
  const category = String(req.category || 'general').trim();
  const requestedFields = Array.isArray(req.requestedFields) ? req.requestedFields.filter(Boolean) : [];
  const fieldPrompt = requestedFields.length
    ? 'Focus on these fields: ' + requestedFields.join(', ') + '.'
    : 'Include key physical dimensions, weights, materials, and technical specifications.';

  const prompt = [
    'Return a strict JSON object with keys: "summary" (string), "specs" (object mapping fieldName -> { "value": ..., "unit": "", "confidence": "medium", "source": "llm_research" }), and "references" (array of strings).',
    'Subject: ' + modelName + ' (category: ' + category + ').',
    fieldPrompt,
    'Only include verifiable, factual specifications; omit unknown fields.'
  ].join('\n');

  const gen = callGeminiGenerate(prompt, {
    maxOutputTokens: 1200,
    responseMimeType: 'application/json',
    temperature: 0.1
  });
  if (!gen || !gen.ok) {
    return { ok: false, modelName: modelName, error: (gen && gen.error) || 'Model research generation failed.' };
  }

  let parsed = {};
  try {
    parsed = JSON.parse(String(gen.text || '{}').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim());
  } catch (e) {
    return { ok: false, modelName: modelName, error: 'Failed to parse research JSON: ' + e.message };
  }

  if (req.saveToStore === false) {
    return {
      ok: true,
      modelKey: slugifyTopicKey(req.modelKey || modelName),
      modelName: modelName,
      summary: parsed.summary || '',
      specs: parsed.specs || {},
      references: Array.isArray(parsed.references) ? parsed.references : [],
      provider: gen.provider || '',
      modelUsed: gen.model || ''
    };
  }

  const upsertRes = apiUpsertModel({
    modelKey: req.modelKey || modelName,
    modelName: modelName,
    category: category,
    requestedFields: requestedFields,
    summary: parsed.summary || '',
    specs: parsed.specs || {},
    references: Array.isArray(parsed.references) ? parsed.references : [],
    folder: req.folder || 'processing',
    appId: req.appId || 'models',
    forceOverwrite: Boolean(req.forceOverwrite)
  });
  upsertRes.provider = gen.provider || '';
  upsertRes.modelUsed = gen.model || '';
  return upsertRes;
}

