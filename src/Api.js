function doPost(e) {
  try {
    const params = (e && e.parameter) ? e.parameter : {};
    const queryAction = String(params.action || '').trim().toLowerCase();
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const cfg = getConfig();
    const providedToken = String((body && body.token) || params.token || '').trim();

    const resolvedPostAction = String((body && body.action) || queryAction || '').trim().toLowerCase();
    if (resolvedPostAction === 'tph_report' || resolvedPostAction === 'tph_webhook') {
      body.token = providedToken;
      return handleSmartPatchWebhook_(body);
    }
    if (resolvedPostAction === 'tph_poll_now') {
      return handleSmartPatchPollNow_(providedToken);
    }
    if (resolvedPostAction === 'tph_wake' || resolvedPostAction === 'wake_and_scan') {
      return handleSmartPatchWake_();
    }

    if (queryAction && !body.action) {
      if (!cfg.apiToken || providedToken !== cfg.apiToken) {
        return jsonOut({ ok: false, error: 'Unauthorized: invalid token.' });
      }
      return handleCatalogPost_(queryAction, body);
    }

    if (!cfg.apiToken || providedToken !== cfg.apiToken) {
      return jsonResponse({ ok: false, error: 'Unauthorized: invalid token.' });
    }

    if (body.action === 'batch') {
      return jsonResponse(apiBatch(body.requests));
    }

    return jsonResponse(dispatchAction(body));
  } catch (err) {
    return jsonResponse({ ok: false, error: err.message });
  }
}

function dispatchAction(body) {
  switch (body.action) {
    case 'ping':
      return { ok: true, message: 'Backend API online.' };

    case 'systemStatus':
      return getSystemStatus();

    case 'getTab':
      return apiGetTab(body.tabName || 'Memory Index', body.skipCache, body.sheetId);

    case 'appendRow':
      return apiAppendRow(body.tabName, body.row, body.sheetId);

    case 'updateRow':
      return apiUpdateRow(body.tabName, body.matchColumn, body.matchValue, body.updates, body.sheetId);

    case 'upsertRow':
      return apiUpsertRow(body.tabName, body.matchColumn, body.matchValue, body.rowObject, body.sheetId);

    case 'askGemini':
      return testGeminiCall(body.prompt, body.preferredProvider);

    case 'analyzeImage':
      return analyzeImageWithGemini(
        body.prompt,
        body.imageBase64 || body.base64Data,
        body.mimeType,
        Boolean(body.expectJson),
        body.maxOutputTokens
      );

    case 'fetchMedia':
      return apiFetchMedia(body.url, Boolean(body.asBase64));

    // Domain-agnostic Model Spec & Research Store
    case 'researchModel':
      return researchModelSpecs(body);

    case 'getModel':
      return apiGetModel(body.modelKey || body.modelName, body.folder, body.appId);

    case 'upsertModel':
      return apiUpsertModel(body);

    case 'listModels':
      return apiListModels(body.folder, body.appId);

    case 'saveFile':
      return apiSaveFile(
        body.fileName,
        body.content,
        body.folder,
        body.appId,
        body.isBase64,
        body.mimeType
      );

    case 'saveVersionedFile':
      return apiSaveVersionedFile(
        body.fileName,
        body.content,
        body.folder,
        body.appId,
        body.isBase64,
        body.mimeType,
        body.maxHistory
      );

    case 'listFileVersions':
      return apiListFileVersions(body.fileName, body.folder, body.appId);

    case 'restoreFileVersion':
      return apiRestoreFileVersion(body.fileName, body.versionFileName, body.folder, body.appId);

    case 'loadFile':
      return apiLoadFile(body.fileName, body.folder, body.appId, body.asBase64);

    case 'listFiles':
      return apiListFiles(body.folder, body.appId);

    case 'deleteFile':
      return apiDeleteFile(body.fileName, body.folder, body.appId);

    case 'searchDrive':
      return apiSearchDrive(body.query, body.folder, body.appId);

    case 'semanticSearch':
      return apiSemanticSearch(body.query, body.topK, body.minScore, {
        includeArchived: body.includeArchived,
        statusFilter: body.statusFilter
      });

    case 'askGrounded':
      return askGroundedQuestion(body.question, body.topK, body.minScore, {
        includeArchived: body.includeArchived,
        statusFilter: body.statusFilter
      });

    case 'runHygieneSweep':
      return runHygieneSweep();

    case 'rebuildEmbeddings':
      return rebuildEmbeddings();

    case 'buildTopicPackages':
      return buildTopicPackages(body.maxUpdates);

    case 'enrichPendingModels':
      return enrichPendingModels(body.appId, body.maxModels);

    case 'syncModelsToCatalog':
      return syncProcessingModelsToCatalog(body.appId, body.maxModels);

    case 'rebuildCatalog':
      return runChunkedCatalogRebuild();

    case 'pollNewEmails':
      return pollNewEmails(body.maxCount);

    case 'dispatchCloudRunJobs':
      return dispatchCloudRunJobs(body.limit, body.jobType, body.endpointUrl, body.payload);

    case 'scrapeModelPhotos':
      return scrapeModelPhotos(body);

    case 'scrapePendingModelPhotos':
      return scrapePendingModelPhotos(body.appId, body.maxModels);

    case 'getPhotoDatabase':
      return { ok: true, database: loadPhotoDatabase() };

    case 'generateProjectStatusReport':
      return { ok: true, reportUrl: generateProjectStatusReport() };

    case 'getProjectStatusReport':
      return getStatusReportPayload({
        refresh: Boolean(body.refresh),
        format: body.format || 'json'
      });

    case 'getGeminiContext':
      return getGeminiContextPayload({
        refresh: Boolean(body.refresh),
        limit: body.limit
      });

    case 'setupTriggers':
      return setupTriggers();

    case 'listTriggers':
      return listTriggers();

    default:
      return { ok: false, error: 'Unknown action: ' + body.action };
  }
}

/**
 * Submits pending pipeline_manifest.json jobs (or a single custom payload) to the
 * Cloud Run /api/jobs/submit endpoint using { type, payload } and optional Basic Auth.
 * @param {number=} limit Maximum pending jobs to dispatch (default 10, max 50).
 * @param {string=} jobType Job type ('compile_cad', 'validate_global', 'propagate_footprint', or 'auto').
 * @param {string=} endpointOverride Optional Cloud Run job endpoint URL override.
 * @param {Object=} customPayload Optional explicit payload object for a single job submission.
 * @returns {Object} Dispatch result and manifest update summary.
 */
function dispatchCloudRunJobs(limit, jobType, endpointOverride, customPayload) {
  const DEFAULT_CLOUD_RUN_JOBS_URL = 'https://apps-backend-659234514529.us-west1.run.app/api/jobs/submit';
  const SUPPORTED_JOB_TYPES = ['compile_cad', 'validate_global', 'propagate_footprint'];

  const requestedType = String(jobType || 'auto').trim();
  if (requestedType !== 'auto' && SUPPORTED_JOB_TYPES.indexOf(requestedType) === -1) {
    return {
      ok: false,
      error: 'Unsupported jobType "' + requestedType + '". Supported types: ' + SUPPORTED_JOB_TYPES.join(', ') + ', or auto.'
    };
  }

  const props = PropertiesService.getScriptProperties();
  const jobsUrl = String(
    endpointOverride ||
    props.getProperty('CLOUD_RUN_JOBS_URL') ||
    DEFAULT_CLOUD_RUN_JOBS_URL
  ).trim();

  const headers = {};
  const apiToken = String(props.getProperty('GSS_API_TOKEN') || '').trim();
  const authUser = String(props.getProperty('GSS_AUTH_USER') || '').trim();
  const authPass = String(props.getProperty('GSS_AUTH_PASS') || '').trim();
  if (apiToken) {
    headers['Authorization'] = 'Bearer ' + apiToken;
  } else if (authUser && authPass) {
    headers['Authorization'] = 'Basic ' + Utilities.base64Encode(authUser + ':' + authPass);
  }

  // Direct single-job submission when an explicit payload is provided
  if (customPayload && typeof customPayload === 'object') {
    const directType = requestedType === 'auto' ? 'compile_cad' : requestedType;
    const res = UrlFetchApp.fetch(jobsUrl, {
      method: 'post',
      contentType: 'application/json',
      headers: headers,
      muteHttpExceptions: true,
      payload: JSON.stringify({
        type: directType,
        payload: customPayload
      })
    });

    const code = res.getResponseCode();
    const text = res.getContentText();
    if (code < 200 || code >= 300) {
      console.error('Cloud Run job submit failed (' + directType + ') HTTP ' + code + ': ' + text);
      return {
        ok: false,
        statusCode: code,
        jobType: directType,
        error: 'Cloud Run returned HTTP ' + code + ': ' + text
      };
    }

    let parsed = {};
    try {
      parsed = JSON.parse(text || '{}');
    } catch (e) {
      parsed = { raw: text };
    }

    logToChangeLog('Cloud Run Dispatch', '1 Dispatched', 'HTTP ' + code + ' (' + directType + ')');
    return {
      ok: true,
      dispatched: 1,
      statusCode: code,
      jobType: directType,
      workerResponse: parsed
    };
  }

  const cap = Math.min(Math.max(Number(limit) || 10, 1), 50);
  const pending = getPendingJobs_(cap);

  if (!pending.jobs || pending.jobs.length === 0) {
    return {
      ok: true,
      dispatched: 0,
      totalTracked: pending.totalTracked || 0,
      message: 'No pending jobs in pipeline_manifest.json.'
    };
  }

  const resolvedJobs = pending.jobs.map(function(job) {
    let type = requestedType;
    if (type === 'auto') {
      if (job.hull_status === 'pending') {
        type = 'compile_cad';
      } else if (job.validation_status === 'pending') {
        type = 'validate_global';
      } else {
        type = 'compile_cad';
      }
    }
    return {
      modelId: job.modelId,
      type: type,
      request: {
        url: jobsUrl,
        method: 'post',
        contentType: 'application/json',
        headers: headers,
        muteHttpExceptions: true,
        payload: JSON.stringify({
          type: type,
          payload: job
        })
      }
    };
  });

  const responses = UrlFetchApp.fetchAll(resolvedJobs.map(function(item) { return item.request; }));
  const nowIso = new Date().toISOString();
  const manifestUpdates = [];
  const results = [];
  let failedCount = 0;

  responses.forEach(function(res, idx) {
    const item = resolvedJobs[idx];
    const code = res.getResponseCode();
    const text = res.getContentText();
    let parsed = {};
    try {
      parsed = JSON.parse(text || '{}');
    } catch (e) {
      parsed = { raw: text };
    }

    if (code >= 200 && code < 300) {
      if (Array.isArray(parsed.updates) && parsed.updates.length) {
        parsed.updates.forEach(function(u) { manifestUpdates.push(u); });
      } else {
        manifestUpdates.push({
          modelId: item.modelId,
          last_dispatched_at: nowIso,
          last_job_type: item.type
        });
      }
      results.push({
        modelId: item.modelId,
        type: item.type,
        ok: true,
        statusCode: code,
        response: parsed
      });
    } else {
      failedCount++;
      console.error('Cloud Run job submit failed for ' + item.modelId + ' (' + item.type + ') HTTP ' + code + ': ' + text);
      results.push({
        modelId: item.modelId,
        type: item.type,
        ok: false,
        statusCode: code,
        error: text
      });
    }
  });

  const manifestRes = manifestUpdates.length
    ? withScriptLock_(function() { return updateManifestJobs_(manifestUpdates); })
    : { status: 'skipped', count: 0 };

  const succeededCount = results.length - failedCount;
  logToChangeLog(
    'Cloud Run Dispatch',
    succeededCount + '/' + results.length + ' Dispatched',
    failedCount > 0 ? failedCount + ' failed' : 'All succeeded'
  );

  return {
    ok: failedCount === 0,
    dispatched: succeededCount,
    failed: failedCount,
    totalPending: pending.jobs.length,
    manifestUpdate: manifestRes,
    results: results
  };
}

function resolveModelsFolder(folderKey, appId, createIfMissing) {
  const parent = resolveTargetFolder(folderKey, appId || 'models', createIfMissing);
  if (!parent) return null;
  if (!appId) return parent;

  const subs = parent.getFoldersByName('models');
  if (subs.hasNext()) return subs.next();
  return createIfMissing ? parent.createFolder('models') : null;
}

function apiSaveModelRecord(record, folderKey, appId) {
  const fileName = sanitizeFileName(record.modelKey + '.json');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const folder = resolveModelsFolder(folderKey, appId, true);
    const existing = folder.getFilesByName(fileName);
    const textContent = JSON.stringify(record, null, 2);
    let file;
    let status;

    if (existing.hasNext()) {
      file = existing.next();
      const historyFolder = getHistoryFolder(folder, true);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      file.makeCopy(stamp + '__' + fileName, historyFolder);
      file.setContent(textContent);
      status = 'updated';
    } else {
      file = folder.createFile(fileName, textContent, 'application/json');
      status = 'created';
    }

    return {
      ok: true,
      status: status,
      fileName: file.getName(),
      fileUrl: file.getUrl(),
      lastUpdated: file.getLastUpdated().toISOString()
    };
  } finally {
    lock.releaseLock();
  }
}

function apiGetModel(modelKeyOrName, folderKey, appId) {
  if (!modelKeyOrName) {
    return { ok: false, error: 'modelKey or modelName is required.' };
  }
  const key = slugifyTopicKey(modelKeyOrName);
  const fileName = sanitizeFileName(key + '.json');
  const folder = resolveModelsFolder(folderKey, appId, false);
  if (!folder) {
    return { ok: false, error: 'Model not found: ' + key };
  }

  const files = folder.getFilesByName(fileName);
  if (!files.hasNext()) {
    return { ok: false, error: 'Model not found: ' + key };
  }

  const file = files.next();
  const parsed = JSON.parse(file.getBlob().getDataAsString());
  return {
    ok: true,
    modelKey: key,
    fileUrl: file.getUrl(),
    lastUpdated: file.getLastUpdated().toISOString(),
    model: parsed
  };
}

function mergeModelRecord(existing, incomingSpecs, incomingRefs, meta, forceOverwrite) {
  const nowIso = new Date().toISOString();
  const base = (existing && typeof existing === 'object') ? JSON.parse(JSON.stringify(existing)) : {};
  const info = meta || {};
  const record = {
    modelKey: info.modelKey || base.modelKey || slugifyTopicKey(info.modelName || 'model'),
    modelName: info.modelName || base.modelName || '',
    category: info.category || base.category || 'general',
    summary: base.summary || '',
    specs: (base.specs && typeof base.specs === 'object') ? base.specs : {},
    references: Array.isArray(base.references) ? base.references.slice() : [],
    requestedFields: Array.isArray(info.requestedFields) && info.requestedFields.length
      ? info.requestedFields.slice()
      : (Array.isArray(base.requestedFields) ? base.requestedFields.slice() : []),
    createdAt: base.createdAt || nowIso,
    updatedAt: nowIso
  };

  const tierRank = function(entry) {
    const c = String((entry && typeof entry === 'object' ? (entry.tier || entry.confidence) : '') || '').toLowerCase();
    if (c === 'verified' || c === 'measured' || c === 'oem' || c === 'high') return 3;
    if (c === 'medium' || c === 'standard') return 2;
    if (c === 'low' || c === 'estimate') return 1;
    return 1;
  };

  const promoted = [];
  const skippedLowerTier = [];
  const specsObj = (incomingSpecs && typeof incomingSpecs === 'object') ? incomingSpecs : {};
  Object.keys(specsObj).forEach(function(k) {
    const incomingVal = specsObj[k];
    if (incomingVal === null || incomingVal === undefined || incomingVal === '') return;
    const prevVal = record.specs[k];
    if (prevVal === undefined || prevVal === null || prevVal === '' || forceOverwrite) {
      record.specs[k] = incomingVal;
      promoted.push(k);
    } else if (tierRank(incomingVal) >= tierRank(prevVal)) {
      record.specs[k] = incomingVal;
      promoted.push(k);
    } else {
      skippedLowerTier.push(k);
    }
  });

  if (Array.isArray(incomingRefs)) {
    incomingRefs.forEach(function(ref) {
      if (ref && record.references.indexOf(ref) === -1) {
        record.references.push(ref);
      }
    });
  }

  return { record: record, promoted: promoted, skippedLowerTier: skippedLowerTier };
}


function apiUpsertModel(body) {
  const modelName = String(body.modelName || body.modelKey || '').trim();
  if (!modelName) {
    return { ok: false, error: 'modelName or modelKey is required.' };
  }

  const modelKey = slugifyTopicKey(body.modelKey || modelName);
  const folderKey = body.folder || 'processing';
  const appId = body.appId || 'models';

  const loaded = apiGetModel(modelKey, folderKey, appId);
  const existing = loaded.ok ? loaded.model : null;

  const merged = mergeModelRecord(
    existing,
    body.specs || {},
    body.references || [],
    {
      modelKey: modelKey,
      modelName: modelName,
      category: body.category || (existing && existing.category) || 'general',
      requestedFields: body.requestedFields || []
    },
    Boolean(body.forceOverwrite)
  );

  if (body.summary) merged.record.summary = body.summary;
  const saveRes = apiSaveModelRecord(merged.record, folderKey, appId);

  return {
    ok: true,
    modelKey: modelKey,
    promotedFields: merged.promoted,
    skippedLowerTier: merged.skippedLowerTier,
    saved: saveRes,
    model: merged.record
  };
}

function apiListModels(folderKey, appId) {
  const folder = resolveModelsFolder(folderKey, appId, false);
  if (!folder) {
    return { ok: true, appId: sanitizeAppId(appId) || 'models', count: 0, models: [] };
  }

  const files = folder.getFiles();
  const list = [];
  while (files.hasNext()) {
    const f = files.next();
    if (!f.getName().endsWith('.json')) continue;
    list.push({
      modelKey: f.getName().replace(/\.json$/i, ''),
      fileName: f.getName(),
      sizeBytes: f.getSize(),
      fileUrl: f.getUrl(),
      lastUpdated: f.getLastUpdated().toISOString()
    });
  }
  list.sort(function(a, b) { return b.lastUpdated.localeCompare(a.lastUpdated); });

  return {
    ok: true,
    appId: sanitizeAppId(appId) || 'models',
    count: list.length,
    models: list
  };
}

function apiSemanticSearch(query, topK, minScore, options) {
  if (!query || !String(query).trim()) {
    return { ok: false, error: 'query is required.' };
  }

  const cleanQuery = String(query).trim();
  const opts = options || {};
  const loadedContent = loadCachedProcessingJson('embeddings.json', 'emb_cache');
  if (!loadedContent || !Array.isArray(loadedContent.items)) {
    return { ok: false, error: 'embeddings.json not found. Run rebuildEmbeddings first.' };
  }

  const limit = Math.min(Math.max(Number(topK) || 5, 1), 25);
  const threshold = typeof minScore === 'number' ? minScore : 0;
  const includeArchived = Boolean(opts.includeArchived);
  const statusFilter = opts.statusFilter ? String(opts.statusFilter).trim().toLowerCase() : '';

  const filteredItems = loadedContent.items.filter(function(item) {
    const rec = item.record || {};
    const status = String(rec['Status'] || '').trim().toLowerCase();
    if (statusFilter) {
      return status === statusFilter;
    }
    if (!includeArchived && (status === 'superseded' || status === 'archived')) {
      return false;
    }
    return true;
  });

  // 1. Primary path: delegate hybrid Dense + Okapi BM25 + RRF search to apps-backend
  const cfg = getConfig();
  let backendFallbackReason = null;
  if (cfg.appsBackendUrl && cfg.embeddingProvider !== 'gemini') {
    try {
      const resp = UrlFetchApp.fetch(cfg.appsBackendUrl + '/api/retrieval/search', {
        method: 'post',
        contentType: 'application/json',
        headers: getAppsBackendHeaders_(cfg),
        muteHttpExceptions: true,
        payload: JSON.stringify({
          query: cleanQuery,
          items: filteredItems,
          topK: limit,
          minScore: threshold,
          rerank: Boolean(opts.rerank)
        })
      });
      const code = resp.getResponseCode();
      const raw = resp.getContentText() || '';
      if (code >= 200 && code < 300) {
        const data = JSON.parse(raw);
        if (data && data.ok && Array.isArray(data.matches)) {
          return data;
        }
      }
      backendFallbackReason = 'apps-backend /api/retrieval/search HTTP ' + code + ': ' + raw.slice(0, 140);
    } catch (err) {
      backendFallbackReason = String(err && err.message ? err.message : err).slice(0, 180);
    }
  }

  // 2. Fallback path: local Apps Script vector / keyword scoring
  let queryVec = null;
  let searchMode = 'vector';
  let fallbackReason = backendFallbackReason;
  try {
    queryVec = getTextEmbedding(cleanQuery);
  } catch (err) {
    searchMode = 'keyword_fallback';
    fallbackReason = String(err && err.message ? err.message : err).slice(0, 180);
  }

  const stopWords = { the:1, and:1, for:1, with:1, from:1, into:1, that:1, this:1, of:1, to:1, in:1, on:1, at:1, by:1, an:1, is:1, it:1, or:1, be:1, as:1 };
  const qLower = cleanQuery.toLowerCase();
  const qTokens = Array.from(new Set(
    qLower.split(/[^a-z0-9]+/).filter(function(t) { return t.length >= 2 && !stopWords[t]; })
  ));

  const scored = filteredItems
    .map(function(item) {
      const rec = item.record || {};
      const title = String(rec['Topic Title'] || rec['Title'] || '').trim();
      const sourceText = String(item.sourceText || '');
      let score = 0;

      if (queryVec && Array.isArray(item.embedding) && item.embedding.length === queryVec.length) {
        score = cosineSimilarity(queryVec, item.embedding);
      } else if (qTokens.length > 0) {
        const hay = sourceText.toLowerCase();
        const titleLow = title.toLowerCase();
        let hits = 0;
        let titleHits = 0;
        qTokens.forEach(function(tok) {
          if (hay.indexOf(tok) !== -1) hits++;
          if (titleLow.indexOf(tok) !== -1) titleHits++;
        });
        if (hits > 0) {
          const phraseHit = qLower.length >= 4 && hay.indexOf(qLower) !== -1;
          score = Math.min(0.99, (hits / qTokens.length) * 0.8 + (titleHits / qTokens.length) * 0.15 + (phraseHit ? 0.15 : 0));
        }
      }

      return {
        score: Number(score.toFixed(4)),
        rowIndex: item.rowIndex,
        title: title,
        summary: sourceText.slice(0, 400),
        record: rec
      };
    })
    .filter(function(entry) { return entry.score >= threshold; })
    .sort(function(a, b) { return b.score - a.score; })
    .slice(0, limit);

  const out = {
    ok: true,
    mode: searchMode,
    query: cleanQuery,
    count: scored.length,
    matches: scored
  };
  if (fallbackReason) out.fallbackReason = fallbackReason;
  return out;
}

function apiBatch(requests) {
  if (!Array.isArray(requests) || requests.length === 0) {
    return { ok: false, error: 'requests (non-empty array) is required.' };
  }
  if (requests.length > 20) {
    return { ok: false, error: 'Batch limit exceeded (max 20 requests).' };
  }

  const results = requests.map(function(req, index) {
    try {
      if (!req || !req.action) {
        return { index: index, ok: false, error: 'Missing action.' };
      }
      if (req.action === 'batch') {
        return { index: index, ok: false, error: 'Nested batch calls are not allowed.' };
      }
      return Object.assign({ index: index, action: req.action }, dispatchAction(req));
    } catch (err) {
      return { index: index, action: req && req.action, ok: false, error: err.message };
    }
  });

  return { ok: true, count: results.length, results: results };
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

function apiGetTab(tabName, skipCache, requestedSheetId) {
  const sheetId = resolveAllowedSheetId(requestedSheetId);
  const cache = CacheService.getScriptCache();
  const cacheKey = 'tab_' + sheetId.slice(-8) + '_' + tabName;

  if (!skipCache) {
    const cached = cache.get(cacheKey);
    if (cached) return JSON.parse(cached);
  }

  const ss = SpreadsheetApp.openById(sheetId);
  const sheet = ss.getSheetByName(tabName);
  if (!sheet) return { ok: false, error: 'Tab not found: ' + tabName };

  const values = sheet.getDataRange().getDisplayValues();
  const result = {
    ok: true,
    spreadsheetName: ss.getName(),
    tabName: tabName,
    headers: values.length ? values[0] : [],
    rows: values.slice(1).filter(function(r) { return r.some(function(c) { return c.trim() !== ''; }); })
  };

  const serialized = JSON.stringify(result);
  if (serialized.length < 95000) {
    cache.put(cacheKey, serialized, 300);
  }

  return result;
}

function apiAppendRow(tabName, rowArray, requestedSheetId) {
  if (!tabName || !Array.isArray(rowArray)) {
    return { ok: false, error: 'tabName and row (array) are required.' };
  }

  const sheetId = resolveAllowedSheetId(requestedSheetId);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    const ss = SpreadsheetApp.openById(sheetId);
    const sheet = ss.getSheetByName(tabName);
    if (!sheet) return { ok: false, error: 'Tab not found: ' + tabName };

    sheet.appendRow(rowArray);
    CacheService.getScriptCache().remove('tab_' + sheetId.slice(-8) + '_' + tabName);
    return { ok: true, spreadsheetName: ss.getName(), message: 'Row appended to ' + tabName };
  } finally {
    lock.releaseLock();
  }
}

function apiUpdateRow(tabName, matchColumn, matchValue, updates, requestedSheetId) {
  if (!tabName || !matchColumn || matchValue === undefined || !updates || typeof updates !== 'object') {
    return { ok: false, error: 'tabName, matchColumn, matchValue, and updates (object) are required.' };
  }

  const sheetId = resolveAllowedSheetId(requestedSheetId);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    const ss = SpreadsheetApp.openById(sheetId);
    const sheet = ss.getSheetByName(tabName);
    if (!sheet) return { ok: false, error: 'Tab not found: ' + tabName };

    const data = sheet.getDataRange().getDisplayValues();
    if (data.length < 2) return { ok: false, error: 'No data rows in ' + tabName };

    const headers = data[0];
    const matchColIdx = headers.indexOf(matchColumn);
    if (matchColIdx === -1) {
      return { ok: false, error: 'Column not found: ' + matchColumn };
    }

    const targetRowIdx = data.findIndex(function(row, i) {
      return i > 0 && row[matchColIdx] === String(matchValue);
    });
    if (targetRowIdx === -1) {
      return { ok: false, error: 'No row matched ' + matchColumn + ' = ' + matchValue };
    }

    const updatedCols = [];
    Object.keys(updates).forEach(function(colName) {
      const colIdx = headers.indexOf(colName);
      if (colIdx !== -1) {
        sheet.getRange(targetRowIdx + 1, colIdx + 1).setValue(updates[colName]);
        updatedCols.push(colName);
      }
    });

    if (updatedCols.length === 0) {
      return { ok: false, error: 'None of the update keys matched sheet headers.' };
    }

    CacheService.getScriptCache().remove('tab_' + sheetId.slice(-8) + '_' + tabName);
    return {
      ok: true,
      spreadsheetName: ss.getName(),
      tabName: tabName,
      rowNumber: targetRowIdx + 1,
      updatedColumns: updatedCols
    };
  } finally {
    lock.releaseLock();
  }
}

function apiUpsertRow(tabName, matchColumn, matchValue, rowObject, requestedSheetId) {
  if (!tabName || !matchColumn || matchValue === undefined || !rowObject || typeof rowObject !== 'object') {
    return { ok: false, error: 'tabName, matchColumn, matchValue, and rowObject (object) are required.' };
  }

  const updateRes = apiUpdateRow(tabName, matchColumn, matchValue, rowObject, requestedSheetId);
  if (updateRes.ok) {
    return Object.assign({ status: 'updated' }, updateRes);
  }

  if ((updateRes.error && updateRes.error.indexOf('No row matched') === 0) || updateRes.error === 'No data rows in ' + tabName) {
    const tab = apiGetTab(tabName, true, requestedSheetId);
    if (!tab.ok) return tab;

    const rowArray = tab.headers.map(function(h) {
      if (h === matchColumn && rowObject[h] === undefined) return String(matchValue);
      return rowObject[h] !== undefined ? rowObject[h] : '';
    });
    const appendRes = apiAppendRow(tabName, rowArray, requestedSheetId);
    if (!appendRes.ok) return appendRes;
    return { ok: true, status: 'inserted', tabName: tabName };
  }

  return updateRes;
}

function apiFetchMedia(url, asBase64) {
  if (!url || !/^https:\/\//i.test(String(url).trim())) {
    return { ok: false, error: 'A valid https:// url is required.' };
  }

  const cleanUrl = String(url).trim();
  const hostMatch = cleanUrl.match(/^https:\/\/([^\/:?#]+)/i);
  const host = hostMatch ? hostMatch[1].toLowerCase() : '';
  const cfg = getConfig();

  const allowed = cfg.allowedMediaDomains.some(function(domain) {
    return host === domain || host.endsWith('.' + domain);
  });
  if (!allowed) {
    return { ok: false, error: 'Domain not allowlisted for fetchMedia: ' + host };
  }

  const res = UrlFetchApp.fetch(cleanUrl, {
    muteHttpExceptions: true,
    followRedirects: true,
    headers: { 'User-Agent': 'AI-Memory-Backend/1.0 (Google Apps Script)' }
  });

  const code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    return { ok: false, error: 'Upstream HTTP ' + code };
  }

  const blob = res.getBlob();
  const bytes = blob.getBytes();
  if (bytes.length > 5 * 1024 * 1024) {
    return { ok: false, error: 'Remote resource exceeds 5 MB limit.' };
  }

  const mimeType = blob.getContentType() || 'application/octet-stream';
  if (asBase64 || /^image\//i.test(mimeType)) {
    const b64 = Utilities.base64Encode(bytes);
    return {
      ok: true,
      url: cleanUrl,
      mimeType: mimeType,
      sizeBytes: bytes.length,
      encoding: 'base64',
      dataUrl: 'data:' + mimeType + ';base64,' + b64,
      content: b64
    };
  }

  const text = blob.getDataAsString();
  let parsed = null;
  if (mimeType.indexOf('json') !== -1) {
    try { parsed = JSON.parse(text); } catch (e) {}
  }

  return {
    ok: true,
    url: cleanUrl,
    mimeType: mimeType,
    sizeBytes: bytes.length,
    content: parsed !== null ? parsed : text
  };
}

function resolveTargetFolder(folderKey, appId, createIfMissing) {
  const cfg = getConfig();
  let targetId = cfg.processingFolderId;
  if (folderKey === 'database') {
    targetId = cfg.databaseFolderId;
  } else if (folderKey === 'repoMirrors') {
    targetId = cfg.repoMirrorsFolderId;
  }
  if (!targetId) {
    throw new Error('Folder ID not configured in Script Properties for: ' + (folderKey || 'processing'));
  }

  const baseFolder = DriveApp.getFolderById(targetId);
  const safeAppId = sanitizeAppId(appId);
  if (!safeAppId) return baseFolder;

  const subFolders = baseFolder.getFoldersByName(safeAppId);
  if (subFolders.hasNext()) {
    return subFolders.next();
  }

  return createIfMissing ? baseFolder.createFolder(safeAppId) : null;
}

function getHistoryFolder(parentFolder, createIfMissing) {
  const subs = parentFolder.getFoldersByName('history');
  if (subs.hasNext()) return subs.next();
  return createIfMissing ? parentFolder.createFolder('history') : null;
}

function apiSaveVersionedFile(fileName, content, folderKey, appId, isBase64, mimeType, maxHistory) {
  if (!fileName || content === undefined) {
    return { ok: false, error: 'fileName and content are required.' };
  }

  const cleanName = sanitizeFileName(fileName);
  const keepCount = Math.min(Math.max(Number(maxHistory) || 10, 1), 50);
  let snapshotName = null;

  const folder = resolveTargetFolder(folderKey, appId, true);
  const existing = folder.getFilesByName(cleanName);
  if (existing.hasNext()) {
    const prevFile = existing.next();
    const historyFolder = getHistoryFolder(folder, true);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    snapshotName = stamp + '__' + cleanName;
    prevFile.makeCopy(snapshotName, historyFolder);

    const snapshots = [];
    const hFiles = historyFolder.getFiles();
    while (hFiles.hasNext()) {
      const hf = hFiles.next();
      if (hf.getName().endsWith('__' + cleanName)) {
        snapshots.push(hf);
      }
    }
    snapshots.sort(function(a, b) {
      return b.getLastUpdated().getTime() - a.getLastUpdated().getTime();
    });
    for (let i = keepCount; i < snapshots.length; i++) {
      snapshots[i].setTrashed(true);
    }
  }

  const saveRes = apiSaveFile(cleanName, content, folderKey, appId, isBase64, mimeType);
  if (!saveRes.ok) return saveRes;
  saveRes.snapshotCreated = snapshotName;
  return saveRes;
}

function apiListFileVersions(fileName, folderKey, appId) {
  if (!fileName) return { ok: false, error: 'fileName is required.' };
  const cleanName = sanitizeFileName(fileName);
  const folder = resolveTargetFolder(folderKey, appId, false);
  if (!folder) return { ok: true, fileName: cleanName, count: 0, versions: [] };

  const historyFolder = getHistoryFolder(folder, false);
  if (!historyFolder) return { ok: true, fileName: cleanName, count: 0, versions: [] };

  const versions = [];
  const files = historyFolder.getFiles();
  while (files.hasNext()) {
    const f = files.next();
    if (f.getName().endsWith('__' + cleanName)) {
      versions.push({
        versionFileName: f.getName(),
        sizeBytes: f.getSize(),
        lastUpdated: f.getLastUpdated().toISOString()
      });
    }
  }
  versions.sort(function(a, b) { return b.lastUpdated.localeCompare(a.lastUpdated); });

  return {
    ok: true,
    fileName: cleanName,
    count: versions.length,
    versions: versions
  };
}

function apiRestoreFileVersion(fileName, versionFileName, folderKey, appId) {
  if (!fileName || !versionFileName) {
    return { ok: false, error: 'fileName and versionFileName are required.' };
  }
  const cleanName = sanitizeFileName(fileName);
  const cleanVer = sanitizeFileName(versionFileName);
  const folder = resolveTargetFolder(folderKey, appId, false);
  if (!folder) return { ok: false, error: 'Target folder not found.' };

  const historyFolder = getHistoryFolder(folder, false);
  if (!historyFolder) return { ok: false, error: 'History folder not found.' };

  const matches = historyFolder.getFilesByName(cleanVer);
  if (!matches.hasNext()) {
    return { ok: false, error: 'Snapshot not found: ' + cleanVer };
  }

  const snapFile = matches.next();
  const blob = snapFile.getBlob();
  const isText = /^(text\/|application\/json)/i.test(blob.getContentType()) || cleanName.endsWith('.json');
  const content = isText ? blob.getDataAsString() : Utilities.base64Encode(blob.getBytes());

  const saveRes = apiSaveVersionedFile(cleanName, content, folderKey, appId, !isText, blob.getContentType());
  if (!saveRes.ok) return saveRes;
  saveRes.restoredFrom = cleanVer;
  return saveRes;
}

function apiSaveFile(fileName, content, folderKey, appId, isBase64, mimeType) {
  if (!fileName || content === undefined) {
    return { ok: false, error: 'fileName and content are required.' };
  }

  const cleanName = sanitizeFileName(fileName);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    const folder = resolveTargetFolder(folderKey, appId, true);
    const existing = folder.getFilesByName(cleanName);
    let file;
    let status;

    if (isBase64) {
      const cleanBase64 = String(content).replace(/^data:[^;]+;base64,/, '');
      const bytes = Utilities.base64Decode(cleanBase64);
      const resolvedMime = mimeType || 'application/octet-stream';
      const blob = Utilities.newBlob(bytes, resolvedMime, cleanName);

      if (existing.hasNext()) {
        while (existing.hasNext()) {
          existing.next().setTrashed(true);
        }
        status = 'updated';
      } else {
        status = 'created';
      }

      file = folder.createFile(blob);
    } else {
      const textContent = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
      const resolvedMime = mimeType || (cleanName.endsWith('.json') ? 'application/json' : MimeType.PLAIN_TEXT);

      if (existing.hasNext()) {
        file = existing.next();
        file.setContent(textContent);
        status = 'updated';
      } else {
        file = folder.createFile(cleanName, textContent, resolvedMime);
        status = 'created';
      }
    }

    if (cleanName === 'embeddings.json') clearChunkedCache('emb_cache');
    if (cleanName === 'topic_packages.json') clearChunkedCache('pkg_cache');

    return {
      ok: true,
      status: status,
      fileName: file.getName(),
      folder: folder.getName(),
      appId: sanitizeAppId(appId) || null,
      mimeType: file.getMimeType(),
      fileUrl: file.getUrl(),
      lastUpdated: file.getLastUpdated().toISOString()
    };
  } finally {
    lock.releaseLock();
  }
}

function apiLoadFile(fileName, folderKey, appId, asBase64) {
  if (!fileName) {
    return { ok: false, error: 'fileName is required.' };
  }

  const cleanName = sanitizeFileName(fileName);
  const folder = resolveTargetFolder(folderKey, appId, false);
  if (!folder) {
    return { ok: false, error: 'App folder not found: ' + appId };
  }

  const files = folder.getFilesByName(cleanName);
  if (!files.hasNext()) {
    return { ok: false, error: 'File not found: ' + cleanName };
  }

  const file = files.next();
  const blob = file.getBlob();

  if (asBase64) {
    return {
      ok: true,
      fileName: file.getName(),
      folder: folder.getName(),
      appId: sanitizeAppId(appId) || null,
      mimeType: file.getMimeType(),
      lastUpdated: file.getLastUpdated().toISOString(),
      encoding: 'base64',
      content: Utilities.base64Encode(blob.getBytes())
    };
  }

  const rawText = blob.getDataAsString();
  let parsed = null;

  if (cleanName.endsWith('.json')) {
    try {
      parsed = JSON.parse(rawText);
    } catch (e) {
      // Leave parsed as null if malformed JSON
    }
  }

  return {
    ok: true,
    fileName: file.getName(),
    folder: folder.getName(),
    appId: sanitizeAppId(appId) || null,
    mimeType: file.getMimeType(),
    lastUpdated: file.getLastUpdated().toISOString(),
    content: parsed !== null ? parsed : rawText
  };
}

function apiListFiles(folderKey, appId) {
  const folder = resolveTargetFolder(folderKey, appId, false);
  if (!folder) {
    return {
      ok: true,
      folder: null,
      appId: sanitizeAppId(appId) || null,
      count: 0,
      files: []
    };
  }

  const files = folder.getFiles();
  const list = [];

  while (files.hasNext()) {
    const f = files.next();
    list.push({
      fileName: f.getName(),
      mimeType: f.getMimeType(),
      sizeBytes: f.getSize(),
      fileUrl: f.getUrl(),
      lastUpdated: f.getLastUpdated().toISOString()
    });
  }

  list.sort(function(a, b) { return b.lastUpdated.localeCompare(a.lastUpdated); });

  return {
    ok: true,
    folder: folder.getName(),
    appId: sanitizeAppId(appId) || null,
    count: list.length,
    files: list
  };
}

function apiSearchDrive(query, folderKey, appId) {
  if (!query || !String(query).trim()) {
    return { ok: false, error: 'query is required.' };
  }
  const listRes = apiListFiles(folderKey, appId);
  if (!listRes.ok) return listRes;

  const q = String(query).trim().toLowerCase();
  const matches = listRes.files.filter(function(f) {
    return f.fileName.toLowerCase().indexOf(q) !== -1;
  });

  return {
    ok: true,
    query: String(query).trim(),
    folder: listRes.folder,
    count: matches.length,
    files: matches
  };
}

function apiDeleteFile(fileName, folderKey, appId) {
  if (!fileName) {
    return { ok: false, error: 'fileName is required.' };
  }

  const cleanName = sanitizeFileName(fileName);
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);

  try {
    const folder = resolveTargetFolder(folderKey, appId, false);
    if (!folder) {
      return { ok: false, error: 'App folder not found: ' + appId };
    }

    const files = folder.getFilesByName(cleanName);
    if (!files.hasNext()) {
      return { ok: false, error: 'File not found: ' + cleanName };
    }

    let trashedCount = 0;
    while (files.hasNext()) {
      files.next().setTrashed(true);
      trashedCount++;
    }

    if (cleanName === 'embeddings.json') clearChunkedCache('emb_cache');
    if (cleanName === 'topic_packages.json') clearChunkedCache('pkg_cache');

    return {
      ok: true,
      fileName: cleanName,
      folder: folder.getName(),
      appId: sanitizeAppId(appId) || null,
      trashedCount: trashedCount
    };
  } finally {
    lock.releaseLock();
  }
}


function getChunkedCache(prefix) {
  if (!prefix) return null;
  try {
    const cache = CacheService.getScriptCache();
    const rawCount = cache.get(prefix + '_count');
    const count = parseInt(rawCount, 10);
    if (isNaN(count) || count <= 0 || count > 20) return null;
    const keys = [];
    for (let i = 0; i < count; i++) keys.push(prefix + '_' + i);
    const map = cache.getAll(keys);
    const parts = [];
    for (let i = 0; i < count; i++) {
      const part = map[prefix + '_' + i];
      if (typeof part !== 'string') return null;
      parts.push(part);
    }
    return parts.join('');
  } catch (e) {
    return null;
  }
}

function putChunkedCache(prefix, content, ttlSec) {
  if (!prefix || typeof content !== 'string' || !content) return false;
  try {
    const CHUNK_SIZE = 85000;
    const MAX_CHUNKS = 20;
    const count = Math.ceil(content.length / CHUNK_SIZE);
    if (count > MAX_CHUNKS) return false;
    const ttl = Math.max(60, Math.min(Number(ttlSec) || 1800, 21600));
    const entries = {};
    entries[prefix + '_count'] = String(count);
    for (let i = 0; i < count; i++) {
      entries[prefix + '_' + i] = content.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE);
    }
    CacheService.getScriptCache().putAll(entries, ttl);
    return true;
  } catch (e) {
    return false;
  }
}


function clearChunkedCache(prefix) {
  if (!prefix) return;
  try {
    const cache = CacheService.getScriptCache();
    const keys = [prefix, prefix + '_meta', prefix + '_count'];
    const rawCount = cache.get(prefix + '_count') || cache.get(prefix + '_meta');
    const parsedCount = parseInt(rawCount, 10);
    const maxChunks = (!isNaN(parsedCount) && parsedCount > 0 && parsedCount <= 50) ? parsedCount : 20;
    for (let i = 0; i < maxChunks; i++) {
      keys.push(prefix + '_' + i);
    }
    cache.removeAll(keys);
  } catch (e) {}
}


function loadCachedProcessingJson(fileName, cachePrefix) {
  if (cachePrefix && typeof getChunkedCache === 'function') {
    try {
      const cached = getChunkedCache(cachePrefix);
      if (cached) return cached;
    } catch (e) {}
  }
  const res = apiLoadFile(fileName, 'processing');
  if (!res || !res.ok || !res.content) return null;
  if (cachePrefix && typeof putChunkedCache === 'function') {
    try { putChunkedCache(cachePrefix, res.content); } catch (e) {}
  }
  return res.content;
}


function getAppsBackendHeaders_(cfg) {
  const headers = {};
  if (cfg.appsBackendToken) {
    headers['Authorization'] = 'Bearer ' + cfg.appsBackendToken;
  } else if (cfg.appsBackendUser && cfg.appsBackendPass) {
    headers['Authorization'] = 'Basic ' + Utilities.base64Encode(cfg.appsBackendUser + ':' + cfg.appsBackendPass);
  }
  return headers;
}

function getBatchTextEmbeddings(texts) {
  if (!Array.isArray(texts) || texts.length === 0) {
    return { embeddings: [], engine: 'none', model: 'none' };
  }
  const cfg = getConfig();
  const canFallbackToGemini = Boolean(cfg.allowGeminiEmbedFallback && cfg.geminiApiKey);
  if (cfg.appsBackendUrl && cfg.embeddingProvider !== 'gemini') {
    let backendErr = null;
    try {
      const resp = UrlFetchApp.fetch(cfg.appsBackendUrl + '/api/retrieval/embed', {
        method: 'post',
        contentType: 'application/json',
        headers: getAppsBackendHeaders_(cfg),
        muteHttpExceptions: true,
        payload: JSON.stringify({
          texts: texts.map(function(t) { return String(t || '').slice(0, 8000); })
        })
      });
      const code = resp.getResponseCode();
      const raw = resp.getContentText() || '';
      if (code >= 200 && code < 300) {
        const data = JSON.parse(raw);
        if (data && data.ok && Array.isArray(data.embeddings) && data.embeddings.length === texts.length) {
          return {
            embeddings: data.embeddings,
            engine: data.engine || 'apps-backend',
            model: data.model || 'apps-backend'
          };
        }
      }
      backendErr = new Error('apps-backend /api/retrieval/embed HTTP ' + code + ': ' + raw.slice(0, 160));
    } catch (err) {
      backendErr = err;
    }
    if (!canFallbackToGemini) {
      throw backendErr;
    }
  }

  // Per-text Gemini embeddings only when EMBEDDING_PROVIDER=gemini or ALLOW_GEMINI_EMBED_FALLBACK=true
  const vectors = texts.map(function(t) {
    const v = getGeminiTextEmbedding_(t);
    Utilities.sleep(120);
    return v;
  });
  return { embeddings: vectors, engine: 'gemini', model: 'models/gemini-embedding-001' };
}

function getTextEmbedding(text) {
  const cfg = getConfig();
  const canFallbackToGemini = Boolean(cfg.allowGeminiEmbedFallback && cfg.geminiApiKey);
  if (cfg.appsBackendUrl && cfg.embeddingProvider !== 'gemini') {
    let backendErr = null;
    try {
      const resp = UrlFetchApp.fetch(cfg.appsBackendUrl + '/api/retrieval/embed', {
        method: 'post',
        contentType: 'application/json',
        headers: getAppsBackendHeaders_(cfg),
        muteHttpExceptions: true,
        payload: JSON.stringify({ text: String(text || '').slice(0, 8000) })
      });
      const code = resp.getResponseCode();
      const raw = resp.getContentText() || '';
      if (code >= 200 && code < 300) {
        const data = JSON.parse(raw);
        if (data && data.ok && Array.isArray(data.embedding) && data.embedding.length > 0) {
          return data.embedding;
        }
      }
      backendErr = new Error('apps-backend /api/retrieval/embed HTTP ' + code + ': ' + raw.slice(0, 160));
    } catch (err) {
      backendErr = err;
    }
    if (!canFallbackToGemini) {
      throw backendErr;
    }
  }
  return getGeminiTextEmbedding_(text);
}

function getGeminiTextEmbedding_(text) {
  const cfg = getConfig();
  if (!cfg.geminiApiKey) {
    throw new Error('GEMINI_API_KEY is missing in Script Properties.');
  }
  const cache = CacheService.getScriptCache();
  if (cache.get('gemini_embed_http_402')) {
    const cooldownErr = new Error('HTTP 402 billing cooldown active (models/gemini-embedding-001 prepayment credits depleted).');
    cooldownErr.isBillingDepleted = true;
    throw cooldownErr;
  }
  if (cache.get('gemini_embed_http_429')) {
    const rateCooldownErr = new Error('HTTP 429 rate-limit cooldown active for Gemini embeddings.');
    rateCooldownErr.isRateLimited = true;
    throw rateCooldownErr;
  }

  const keyParam = encodeURIComponent(cfg.geminiApiKey);
  const candidates = ['models/gemini-embedding-001'];
  let discoveredModels = false;

  const errs = [];
  for (let i = 0; i < candidates.length; i++) {
    const fullModel = candidates[i];
    const url = 'https://generativelanguage.googleapis.com/v1beta/' +
      fullModel + ':embedContent?key=' + keyParam;
    const resp = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      muteHttpExceptions: true,
      payload: JSON.stringify({
        model: fullModel,
        content: { parts: [{ text: String(text || '').slice(0, 8000) }] }
      })
    });
    const code = resp.getResponseCode();
    const raw = resp.getContentText() || '';
    if (code >= 200 && code < 300) {
      const data = JSON.parse(raw);
      const values = data && data.embedding && data.embedding.values;
      if (Array.isArray(values) && values.length > 0) {
        return values;
      }
    }
    if (code === 402 || /prepayment credits are depleted/i.test(raw)) {
      try { cache.put('gemini_embed_http_402', '1', 21600); } catch (e) {}
      const billingErr = new Error(fullModel + ' HTTP 402: ' + raw.slice(0, 140));
      billingErr.isBillingDepleted = true;
      throw billingErr;
    }
    if (code === 429) {
      try { cache.put('gemini_embed_http_429', '1', 120); } catch (e) {}
      const rateErr = new Error(fullModel + ' HTTP 429: ' + raw.slice(0, 140));
      rateErr.isRateLimited = true;
      throw rateErr;
    }
    if (code === 404 && !discoveredModels) {
      discoveredModels = true;
      try {
        const listResp = UrlFetchApp.fetch(
          'https://generativelanguage.googleapis.com/v1beta/models?key=' + keyParam,
          { method: 'get', muteHttpExceptions: true }
        );
        if (listResp.getResponseCode() === 200) {
          const listData = JSON.parse(listResp.getContentText());
          (listData.models || []).forEach(function(m) {
            const methods = m.supportedGenerationMethods || [];
            if (methods.indexOf('embedContent') !== -1 && m.name && candidates.indexOf(m.name) === -1) {
              candidates.push(m.name);
            }
          });
        }
      } catch (e) {}
    }
    errs.push(fullModel + ' HTTP ' + code + ': ' + raw.slice(0, 140));
  }
  throw new Error(errs.join(' | '));
}


function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
