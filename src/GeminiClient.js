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
