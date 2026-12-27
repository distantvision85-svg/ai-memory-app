const DEFAULT_ALLOWED_SHEET_IDS = [
  '1kvK_cdz-6MbDLQhnLTs5iZmUngdg8HyI69EhT8mWlVw', // Steyr M95M Sporter Stock - CAD Specification Database
  '1CxEkLKCnTFBa2jlnU-LTJejKoaNdGMiVfJ9ALE9bGds', // Sako VL63 Finnwolf (.243 Win) Stock - CAD Specification Database
  '1GYR0VWyxxDG9HqF-6_7sBu08ZPwZ8qAmXUzaC1Haef4'  // Gun & Gunstock Specification Database
];

const DEFAULT_MEDIA_DOMAINS = [
  'upload.wikimedia.org',
  'commons.wikimedia.org',
  'en.wikipedia.org',
  'wikipedia.org',
  'wikimedia.org'
];

function getConfig() {
  const props = PropertiesService.getScriptProperties();
  const rawModels = props.getProperty('GEMINI_MODELS');
  const models = rawModels
    ? rawModels.split(',').map(function(m) { return m.trim(); }).filter(Boolean)
    : ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'];

  const controlHubId = props.getProperty('CONTROL_HUB_SHEET_ID');
  const rawExtraSheets = props.getProperty('ALLOWED_SHEET_IDS') || '';
  const extraSheets = rawExtraSheets.split(',').map(function(s) { return s.trim(); }).filter(Boolean);
  const allowedSheetIds = [];
  [controlHubId].concat(DEFAULT_ALLOWED_SHEET_IDS).concat(extraSheets).forEach(function(id) {
    if (id && allowedSheetIds.indexOf(id) === -1) allowedSheetIds.push(id);
  });

  const rawExtraDomains = props.getProperty('ALLOWED_MEDIA_DOMAINS') || '';
  const extraDomains = rawExtraDomains.split(',').map(function(d) { return d.trim().toLowerCase(); }).filter(Boolean);
  const allowedMediaDomains = DEFAULT_MEDIA_DOMAINS.concat(extraDomains);

  return {
    sheetId: controlHubId,
    allowedSheetIds: allowedSheetIds,
    allowedMediaDomains: allowedMediaDomains,
    processingFolderId: props.getProperty('PROCESSING_FOLDER_ID'),
    databaseFolderId: props.getProperty('DATABASE_FOLDER_ID'),
    repoMirrorsFolderId: props.getProperty('REPO_MIRRORS_FOLDER_ID') || '1q0aEoPebcbN07uWDewPY1VhhFZkjqF1k',
    geminiApiKey: props.getProperty('GEMINI_API_KEY'),
    groqApiKey: props.getProperty('GROQ_API_KEY') || '',
    groqModel: props.getProperty('GROQ_MODEL') || 'llama-3.3-70b-versatile',
    openRouterApiKey: props.getProperty('OPENROUTER_API_KEY') || '',
    openRouterModel: props.getProperty('OPENROUTER_MODEL') || 'meta-llama/llama-3.3-70b-instruct:free',
    tavilyApiKey: props.getProperty('TAVILY_API_KEY') || '',
    braveApiKey: props.getProperty('BRAVE_API_KEY') || '',
    apiToken: props.getProperty('APP_API_TOKEN'),
    defaultProvider: (props.getProperty('DEFAULT_LLM_PROVIDER') || '').trim().toLowerCase(),
    appsBackendUrl: (props.getProperty('APPS_BACKEND_URL') || 'https://apps-backend-659234514529.us-west1.run.app').trim().replace(/\/+$/, ''),
    appsBackendToken: (props.getProperty('APPS_BACKEND_TOKEN') || props.getProperty('GSS_API_TOKEN') || '').trim(),
    appsBackendUser: (props.getProperty('APPS_BACKEND_USER') || props.getProperty('GSS_AUTH_USER') || '').trim(),
    appsBackendPass: (props.getProperty('APPS_BACKEND_PASS') || props.getProperty('GSS_AUTH_PASS') || '').trim(),
    embeddingProvider: (props.getProperty('EMBEDDING_PROVIDER') || 'apps-backend').trim().toLowerCase(),
    allowGeminiEmbedFallback: /^(1|true|yes)$/i.test(String(props.getProperty('ALLOW_GEMINI_EMBED_FALLBACK') || '').trim()),
    geminiModels: models
  };
}

function resolveAllowedSheetId(requestedSheetId) {
  const cfg = getConfig();
  if (!requestedSheetId) return cfg.sheetId;
  const cleanId = String(requestedSheetId).trim();
  if (cfg.allowedSheetIds.indexOf(cleanId) === -1) {
    throw new Error('Sheet ID is not in ALLOWED_SHEET_IDS.');
  }
  return cleanId;
}

function slugifyTopicKey(text) {
  return String(text || 'topic')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
}

function sanitizeAppId(appId) {
  if (!appId) return '';
  return String(appId).trim().replace(/[^a-zA-Z0-9._-]/g, '_');
}

function sanitizeFileName(fileName) {
  const clean = String(fileName || '').trim().replace(/[\/\\]+/g, '_');
  if (!clean || clean === '.' || clean === '..') {
    throw new Error('Invalid fileName.');
  }
  return clean;
}