/**
 * Gun-Smith Studio — Google Apps Script Backend (Code.gs, v5.3)
 * Bound to: Gun & Gunstock Specification Database
 *
 * Capabilities (v5.3):
 * 1. Concurrency-safe Drive JSON writes via LockService.getScriptLock().
 * 2. Batch endpoints (batchSaveContours, batchUpdateModels, updateJobStatus, propagateFootprint).
 * 3. Sharded & delta sync endpoints (getModelBundle, getDelta, getPendingJobs, resolveModelComponents).
 * 4. 3-tier global component inheritance (Model-Specific -> Footprint/Family -> Parametric Baseline).
 * 5. Chunked catalog/index rebuild trigger (runChunkedCatalogRebuild) within 6-min GAS limits.
 * 6. Fixed syncRowToSheet_ matching Model & Platform (col 4) + Validation Status sync.
 */

const CONFIG = {
  APPS_FOLDER_ID: '15YFTPMRsVYZfMTxgAp7X4P9KtGGVOTQH',
  SPEC_SPREADSHEET_ID: '1GYR0VWyxxDG9HqF-6_7sBu08ZPwZ8qAmXUzaC1Haef4',
  DB_FILENAME: 'gun_gunstock_database.json',
  CONTOURS_FILENAME: 'part_contours.json',
  FOOTPRINTS_FILENAME: 'footprints.json',
  INDEX_FILENAME: 'index.json',
  TAG_INDEX_FILENAME: 'tag_index.json',
  MANIFEST_FILENAME: 'pipeline_manifest.json',
  LOCK_TIMEOUT_MS: 15000
};

const VALID_FIDELITY = [
  'needs_trace',
  'parametric_baseline',
  'inherited_footprint',
  'verified_specs',
  'verified_bom_and_specs',
  'verified_traced'
];

function doGet(e) {
  const params = (e && e.parameter) ? e.parameter : {};
  const action = String(params.action || '').trim().toLowerCase();
  const pretty = String(params.pretty || '').trim().toLowerCase() === 'true' || String(params.pretty || '').trim() === '1';

  try {
    if (action === 'tph_wake' || action === 'wake_and_scan') {
      return handleSmartPatchWake_();
    }

    const cfg = typeof getConfig === 'function' ? getConfig() : {};
    const expectedToken = cfg.apiToken || '';
    const providedToken = String(params.token || '').trim();

    if (!expectedToken || providedToken !== expectedToken) {
      return jsonError_(401, 'UNAUTHORIZED', 'Unauthorized: invalid or missing ?token= parameter.', null, pretty);
    }

    if (action === 'ui' || (!action && params.q === undefined)) {
      return HtmlService.createHtmlOutputFromFile('Index')
        .setTitle('AI Memory Backend Dashboard');
    }

    if (action === 'status') {
      return jsonOut({
        status: 'ok',
        version: '5.3',
        service: 'Gun-Smith Studio Apps Script Backend',
        endpoints: [
          'GET  (root) or ?action=ui (AI Memory Backend Dashboard)',
          'GET  ?action=status (API status & endpoints)',
          'GET  ?action=statusReport&format=json|md&refresh=0|1 (detailed Gemini & web state report)',
          'GET  ?action=geminiContext&refresh=0|1&limit=25 (single-call Gemini session context bundle)',
          'GET  ?q=<firearm_name> (server-side parts & specs scraper)',
          'GET  ?action=getDb&include=database,contours,footprints (database, contours, footprints)',
          'GET  ?action=getIndex&category=&fidelity=&footprintId= (lightweight index.json with optional filters)',
          'GET  ?action=getContours (part_contours.json)',
          'GET  ?action=getModelBundle&id=<modelId> (sharded model + footprint + contours)',
          'GET  ?action=resolveModelComponents&id=<modelId> (3-tier inherited components)',
          'GET  ?action=getDelta&since=<ISO_timestamp> (models & contours modified since timestamp)',
          'GET  ?action=getPendingJobs&limit=25 (queue items awaiting local Python processing)',
          'POST ?action=saveFirearm (single normalized model save + Sheets sync)',
          'POST ?action=saveContour (single contour save + byModel index)',
          'POST ?action=batchSaveContours (atomic multi-contour commit)',
          'POST ?action=batchUpdateModels (atomic multi-model update + manifest update)',
          'POST ?action=propagateFootprint (inherit traced template across sibling models)',
          'POST ?action=updateJobStatus (update pipeline_manifest.json from local worker)'
        ]
      }, pretty);
    }

    if (action === 'statusreport') {
      const format = String(params.format || 'json').trim().toLowerCase();
      const refresh = String(params.refresh || '').trim().toLowerCase() === 'true' || String(params.refresh || '').trim() === '1';
      const payload = getStatusReportPayload({ refresh: refresh, format: format });
      if (format === 'md' || format === 'markdown') {
        return ContentService.createTextOutput(payload.markdown || '').setMimeType(ContentService.MimeType.TEXT);
      }
      return jsonOut(payload, pretty);
    }

    if (action === 'geminicontext') {
      const refresh = String(params.refresh || '').trim().toLowerCase() === 'true' || String(params.refresh || '').trim() === '1';
      let limit = 25;
      if (params.limit !== undefined && String(params.limit).trim() !== '') {
        const parsedLimit = parseInt(params.limit, 10);
        if (isNaN(parsedLimit) || parsedLimit < 1) {
          return jsonError_(400, 'INVALID_PARAMETER', 'Invalid ?limit= parameter. Expected a positive integer.', { parameter: 'limit', value: params.limit }, pretty);
        }
        limit = Math.min(100, parsedLimit);
      }
      return jsonOut(getGeminiContextPayload({ refresh: refresh, limit: limit }), pretty);
    }

    if (action === 'scrape' || (!action && params.q !== undefined)) {
      const query = String(params.q || '').trim();
      if (!query) {
        return jsonError_(400, 'MISSING_PARAMETER', 'Missing required query parameter ?q=<firearm_name>.', { parameter: 'q' }, pretty);
      }
      return jsonOut(scrapeFirearmData(query), pretty);
    }

    if (action === 'getdb') {
      const includeRaw = String(params.include || '').trim();
      const allowedSections = ['database', 'contours', 'footprints'];
      let sections = allowedSections;

      if (includeRaw) {
        sections = includeRaw.split(',').map(function(s) { return s.trim().toLowerCase(); }).filter(Boolean);
        const invalid = sections.filter(function(s) { return allowedSections.indexOf(s) === -1; });
        if (invalid.length > 0 || sections.length === 0) {
          return jsonError_(
            400,
            'INVALID_PARAMETER',
            'Invalid ?include= value. Allowed sections: database, contours, footprints.',
            { parameter: 'include', invalid: invalid },
            pretty
          );
        }
      }

      const payload = {};
      if (sections.indexOf('database') !== -1) {
        payload.database = readDriveJson_(CONFIG.DB_FILENAME) || { encyclopedia_entries: [] };
      }
      if (sections.indexOf('contours') !== -1) {
        payload.contours = readDriveJson_(CONFIG.CONTOURS_FILENAME) || { components: {}, byModel: {} };
      }
      if (sections.indexOf('footprints') !== -1) {
        payload.footprints = readDriveJson_(CONFIG.FOOTPRINTS_FILENAME) || { footprints: {} };
      }
      return jsonOut(payload, pretty);
    }

    if (action === 'getindex') {
      const indexData = readDriveJson_(CONFIG.INDEX_FILENAME) || { version: '3.1-modular', models: [] };
      const categoryFilter = String(params.category || '').trim().toLowerCase();
      const fidelityFilter = String(params.fidelity || '').trim().toLowerCase();
      const footprintFilter = String(params.footprintId || '').trim().toLowerCase();

      if (categoryFilter || fidelityFilter || footprintFilter) {
        const filteredModels = (indexData.models || []).filter(function(m) {
          if (categoryFilter && String(m.category || '').toLowerCase() !== categoryFilter) return false;
          if (fidelityFilter && String(m.fidelity_status || '').toLowerCase() !== fidelityFilter) return false;
          if (footprintFilter && String(m.footprintId || '').toLowerCase() !== footprintFilter) return false;
          return true;
        });
        return jsonOut(Object.assign({}, indexData, {
          total: filteredModels.length,
          filtered: true,
          models: filteredModels
        }), pretty);
      }

      return jsonOut(indexData, pretty);
    }

    if (action === 'getcontours') {
      return jsonOut(readDriveJson_(CONFIG.CONTOURS_FILENAME) || { components: {}, byModel: {} }, pretty);
    }

    if (action === 'getmodelbundle') {
      const modelId = String(params.id || '').trim();
      if (!modelId) {
        return jsonError_(400, 'MISSING_PARAMETER', 'Missing required query parameter ?id=<modelId>.', { parameter: 'id' }, pretty);
      }
      const bundle = getModelBundle_(modelId);
      if (bundle && bundle.error) {
        return jsonError_(404, 'NOT_FOUND', bundle.error, { id: modelId }, pretty);
      }
      return jsonOut(bundle, pretty);
    }

    if (action === 'resolvemodelcomponents') {
      const modelId = String(params.id || '').trim();
      if (!modelId) {
        return jsonError_(400, 'MISSING_PARAMETER', 'Missing required query parameter ?id=<modelId>.', { parameter: 'id' }, pretty);
      }
      const resolved = resolveModelComponents_(modelId);
      if (resolved && resolved.error) {
        return jsonError_(404, 'NOT_FOUND', resolved.error, { id: modelId }, pretty);
      }
      return jsonOut(resolved, pretty);
    }

    if (action === 'getdelta') {
      const since = String(params.since || '').trim();
      if (since && isNaN(Date.parse(since))) {
        return jsonError_(400, 'INVALID_PARAMETER', 'Invalid ?since= timestamp. Expected an ISO-8601 date string.', { parameter: 'since', value: since }, pretty);
      }
      return jsonOut(getDeltaSince_(since), pretty);
    }

    if (action === 'getpendingjobs') {
      let limit = 25;
      if (params.limit !== undefined && String(params.limit).trim() !== '') {
        const parsedLimit = parseInt(params.limit, 10);
        if (isNaN(parsedLimit) || parsedLimit < 1) {
          return jsonError_(400, 'INVALID_PARAMETER', 'Invalid ?limit= parameter. Expected a positive integer.', { parameter: 'limit', value: params.limit }, pretty);
        }
        limit = Math.min(100, parsedLimit);
      }
      return jsonOut(getPendingJobs_(limit), pretty);
    }

    if (action === 'tph_status') {
      return handleSmartPatchStatus_(providedToken);
    }

    if (action === 'tph_poll_now') {
      return handleSmartPatchPollNow_(providedToken);
    }

    return jsonError_(
      400,
      'UNKNOWN_ACTION',
      'Unknown GET action: ' + action + '. Supported actions: ui, status, statusReport, geminiContext, scrape, getDb, getIndex, getContours, getModelBundle, resolveModelComponents, getDelta, getPendingJobs, tph_status, tph_poll_now.',
      { action: action },
      pretty
    );
  } catch (err) {
    return jsonError_(500, 'INTERNAL_ERROR', err && err.message ? err.message : String(err), null, pretty);
  }
}

function handleCatalogPost_(action, body) {
  try {
    if (action === 'savefirearm' && body.id) {
      return jsonOut(withScriptLock_(function() {
        return saveModelsBatch_([body]);
      }));
    }

    if (action === 'batchupdatemodels' && Array.isArray(body.models)) {
      return jsonOut(withScriptLock_(function() {
        return saveModelsBatch_(body.models);
      }));
    }

    if (action === 'savecontour' && body.key && body.entry) {
      return jsonOut(withScriptLock_(function() {
        return saveContoursBatch_([{ key: body.key, entry: body.entry }]);
      }));
    }

    if (action === 'batchsavecontours' && Array.isArray(body.items)) {
      return jsonOut(withScriptLock_(function() {
        return saveContoursBatch_(body.items);
      }));
    }

    if (action === 'propagatefootprint' && body.footprintId) {
      return jsonOut(withScriptLock_(function() {
        return propagateFootprint_(body.footprintId, body.sourceModelId || null, body.partFilter || null);
      }));
    }

    if (action === 'updatejobstatus' && (body.modelId || Array.isArray(body.updates))) {
      return jsonOut(withScriptLock_(function() {
        const list = Array.isArray(body.updates) ? body.updates : [body];
        return updateManifestJobs_(list);
      }));
    }

    return jsonOut({
      error: 'Unknown POST action. Supported: saveFirearm, batchUpdateModels, saveContour, batchSaveContours, propagateFootprint, updateJobStatus.'
    });
  } catch (err) {
    return jsonOut({ error: String(err) });
  }
}

/**
 * Concurrency guard for all Drive JSON read-modify-write operations.
 */
function withScriptLock_(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    throw new Error('Server busy: could not acquire Drive write lock within ' + CONFIG.LOCK_TIMEOUT_MS + 'ms.');
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

/**
 * Bridges per-model JSON records from PROCESSING_FOLDER_ID into gun_gunstock_database.json
 * and the Rifles Catalog spreadsheet.
 * @param {string=} appId App folder namespace (defaults to 'gun-smith-studio').
 * @param {number=} maxModels Optional cap on models synced in one run.
 * @returns {Object} Sync summary.
 */
function syncProcessingModelsToCatalog(appId, maxModels) {
  const targetApp = appId || 'gun-smith-studio';
  if (typeof apiListModels !== 'function' || typeof apiGetModel !== 'function') {
    return { ok: false, error: 'Model store helpers (apiListModels/apiGetModel) are unavailable.' };
  }

  const listRes = apiListModels('processing', targetApp);
  if (!listRes.ok || !listRes.models.length) {
    return { ok: true, appId: targetApp, synced: 0, message: 'No processing models found to sync.' };
  }

  const cap = maxModels ? Math.min(Math.max(Number(maxModels), 1), 100) : listRes.models.length;
  const batch = [];

  for (let i = 0; i < Math.min(listRes.models.length, cap); i++) {
    const item = listRes.models[i];
    const loaded = apiGetModel(item.modelKey, 'processing', targetApp);
    if (!loaded.ok || !loaded.model) continue;

    const rec = loaded.model;
    const entry = {
      id: rec.modelKey || item.modelKey,
      model: rec.modelName || rec.modelKey || item.modelKey,
      category: rec.category || 'Custom'
    };

    if (rec.specs && typeof rec.specs === 'object') {
      Object.keys(rec.specs).forEach(function(k) {
        const rawVal = rec.specs[k];
        if (rawVal && typeof rawVal === 'object' && rawVal.value !== undefined) {
          entry[k] = rawVal.value;
        } else if (rawVal !== undefined && rawVal !== null) {
          entry[k] = rawVal;
        }
      });
    }

    if (!entry.fidelity_status) {
      const queue = Array.isArray(rec.verificationQueue) ? rec.verificationQueue : [];
      entry.fidelity_status = queue.length === 0 ? 'verified_specs' : 'parametric_baseline';
    }

    batch.push(entry);
  }

  if (!batch.length) {
    return { ok: true, appId: targetApp, synced: 0, message: 'No valid model records loaded.' };
  }

  const saveRes = withScriptLock_(function() {
    return saveModelsBatch_(batch);
  });

  return {
    ok: true,
    appId: targetApp,
    synced: saveRes.count,
    ids: saveRes.ids,
    totalCatalogModels: saveRes.total,
    updatedAt: saveRes.updatedAt
  };
}

function saveModelsBatch_(models) {
  const db = readDriveJson_(CONFIG.DB_FILENAME) || {
    database_name: 'Gun & Gunstock Reference Database',
    version: '5.3',
    encyclopedia_entries: []
  };
  const nowIso = new Date().toISOString();
  const today = nowIso.slice(0, 10);
  const indexById = {};
  db.encyclopedia_entries.forEach(function(item, i) { indexById[item.id] = i; });

  const savedIds = [];
  models.forEach(function(raw) {
    if (!raw || !raw.id) return;
    const normalized = normalizeFirearmEntry_(raw);
    normalized.updatedAt = nowIso;
    if (indexById[normalized.id] !== undefined) {
      const idx = indexById[normalized.id];
      db.encyclopedia_entries[idx] = Object.assign({}, db.encyclopedia_entries[idx], normalized);
    } else {
      indexById[normalized.id] = db.encyclopedia_entries.length;
      db.encyclopedia_entries.push(normalized);
    }
    savedIds.push(normalized.id);
    syncRowToSheet_(db.encyclopedia_entries[indexById[normalized.id]]);
  });

  db.version = '5.3';
  db.updated = today;
  db.updatedAt = nowIso;
  db.total_encyclopedia_entries = db.encyclopedia_entries.length;
  writeDriveJson_(CONFIG.DB_FILENAME, db);

  return {
    status: 'saved',
    count: savedIds.length,
    ids: savedIds,
    total: db.total_encyclopedia_entries,
    updatedAt: nowIso
  };
}

function saveContoursBatch_(items) {
  const contours = readDriveJson_(CONFIG.CONTOURS_FILENAME) || {
    version: '3.4',
    schema: 'declarative_multi_primitive_v3.2',
    components: {},
    byModel: {}
  };
  contours.components = contours.components || {};
  contours.byModel = contours.byModel || {};

  const nowIso = new Date().toISOString();
  const savedKeys = [];
  const touchedModels = {};

  items.forEach(function(item) {
    if (!item || !item.key || !item.entry) return;
    const entry = Object.assign({}, item.entry, { updatedAt: nowIso });
    contours.components[item.key] = entry;
    savedKeys.push(item.key);

    const modelId = item.key.indexOf(':') > 0 ? item.key.split(':')[0] : null;
    if (modelId) {
      touchedModels[modelId] = true;
      const list = contours.byModel[modelId] || [];
      if (list.indexOf(item.key) < 0) list.push(item.key);
      contours.byModel[modelId] = list.sort();
    }
  });

  contours.version = '3.4';
  contours.updated = nowIso.slice(0, 10);
  contours.updatedAt = nowIso;
  writeDriveJson_(CONFIG.CONTOURS_FILENAME, contours);

  // Reflect contour updates in pipeline_manifest.json
  const manifestUpdates = Object.keys(touchedModels).map(function(mid) {
    return { modelId: mid, contour_status: 'verified', last_contour_sync: nowIso };
  });
  if (manifestUpdates.length) updateManifestJobs_(manifestUpdates);

  return {
    status: 'saved',
    count: savedKeys.length,
    keys: savedKeys,
    total: Object.keys(contours.components).length,
    updatedAt: nowIso
  };
}

/**
 * Sharded model bundle: returns only the requested firearm, its footprint,
 * its direct contours, and its resolved 3-tier component set.
 */
function getModelBundle_(modelId) {
  const db = readDriveJson_(CONFIG.DB_FILENAME) || { encyclopedia_entries: [] };
  const contours = readDriveJson_(CONFIG.CONTOURS_FILENAME) || { components: {}, byModel: {} };
  const footprints = readDriveJson_(CONFIG.FOOTPRINTS_FILENAME) || { footprints: {} };

  const model = db.encyclopedia_entries.find(function(x) { return x.id === modelId; });
  if (!model) return { error: 'Model not found: ' + modelId };

  const fpId = model.footprintId || null;
  const footprint = (fpId && footprints.footprints) ? (footprints.footprints[fpId] || null) : null;
  const resolved = resolveComponentsFromLoaded_(model, contours, footprints);

  return {
    id: modelId,
    model: model,
    footprint: footprint,
    resolved_components: resolved
  };
}

function resolveModelComponents_(modelId) {
  const db = readDriveJson_(CONFIG.DB_FILENAME) || { encyclopedia_entries: [] };
  const contours = readDriveJson_(CONFIG.CONTOURS_FILENAME) || { components: {}, byModel: {} };
  const footprints = readDriveJson_(CONFIG.FOOTPRINTS_FILENAME) || { footprints: {} };
  const model = db.encyclopedia_entries.find(function(x) { return x.id === modelId; });
  if (!model) return { error: 'Model not found: ' + modelId };
  return {
    id: modelId,
    footprintId: model.footprintId || null,
    actionFamily: model.actionFamily || null,
    resolved_components: resolveComponentsFromLoaded_(model, contours, footprints)
  };
}

/**
 * 3-Tier Component Inheritance Resolver:
 * Tier 1: Model-specific traced contour (modelId:partNo) -> fidelity: verified_traced
 * Tier 2: Footprint / Action-Family template (footprint:<fpId>:partNo or family:<actionFamily>:partNo) -> inherited_footprint
 * Tier 3: Parametric baseline fallback metadata
 */
function resolveComponentsFromLoaded_(model, contours, footprints) {
  const comps = (contours && contours.components) ? contours.components : {};
  const byModel = (contours && contours.byModel) ? contours.byModel : {};
  const resolved = {};

  // Tier 2B: Action-family template prefix
  const famKey = 'family:' + slugify_(model.actionFamily || 'unknown') + ':';
  Object.keys(comps).forEach(function(k) {
    if (k.indexOf(famKey) === 0) {
      const partNo = k.slice(famKey.length);
      resolved[partNo] = Object.assign({}, comps[k], {
        _resolutionTier: 2,
        _sourceKey: k,
        _inheritanceMode: 'action_family'
      });
    }
  });

  // Tier 2A: Footprint template prefix (overrides action family)
  if (model.footprintId) {
    const fpPrefix = 'footprint:' + model.footprintId + ':';
    Object.keys(comps).forEach(function(k) {
      if (k.indexOf(fpPrefix) === 0) {
        const partNo = k.slice(fpPrefix.length);
        resolved[partNo] = Object.assign({}, comps[k], {
          _resolutionTier: 2,
          _sourceKey: k,
          _inheritanceMode: 'footprint'
        });
      }
    });
  }

  // Tier 1: Model-specific traced contours (highest precedence)
  const directKeys = byModel[model.id] || [];
  directKeys.forEach(function(k) {
    if (comps[k]) {
      const partNo = k.indexOf(':') > 0 ? k.split(':').slice(1).join(':') : k;
      resolved[partNo] = Object.assign({}, comps[k], {
        _resolutionTier: 1,
        _sourceKey: k,
        _inheritanceMode: 'model_specific'
      });
    }
  });

  return {
    tier1_count: Object.keys(resolved).filter(function(p) { return resolved[p]._resolutionTier === 1; }).length,
    tier2_count: Object.keys(resolved).filter(function(p) { return resolved[p]._resolutionTier === 2; }).length,
    fallback_tier: Object.keys(resolved).length === 0 ? 'parametric_baseline' : null,
    parts: resolved
  };
}

/**
 * Propagate traced contours from a source model (or footprint template) to all
 * sibling models sharing footprintId without overwriting verified_traced parts.
 */
function propagateFootprint_(footprintId, sourceModelId, partFilter) {
  const db = readDriveJson_(CONFIG.DB_FILENAME) || { encyclopedia_entries: [] };
  const contours = readDriveJson_(CONFIG.CONTOURS_FILENAME) || { components: {}, byModel: {} };
  const nowIso = new Date().toISOString();

  // Promote source model contours into footprint:<footprintId>:<partNo> templates if sourceModelId given
  let promotedTemplates = 0;
  if (sourceModelId && contours.byModel && contours.byModel[sourceModelId]) {
    contours.byModel[sourceModelId].forEach(function(key) {
      const partNo = key.split(':').slice(1).join(':');
      if (partFilter && Array.isArray(partFilter) && partFilter.indexOf(partNo) < 0) return;
      const fpKey = 'footprint:' + footprintId + ':' + partNo;
      contours.components[fpKey] = Object.assign({}, contours.components[key], {
        templateOriginModel: sourceModelId,
        footprintId: footprintId,
        updatedAt: nowIso
      });
      promotedTemplates++;
    });
  }

  const updatedSiblings = [];
  db.encyclopedia_entries.forEach(function(entry) {
    if (entry.footprintId !== footprintId) return;
    if (entry.fidelity_status === 'verified_traced') return; // never downgrade verified models
    entry.fidelity_status = 'inherited_footprint';
    entry.updatedAt = nowIso;
    updatedSiblings.push(entry.id);
  });

  contours.updatedAt = nowIso;
  db.updatedAt = nowIso;
  writeDriveJson_(CONFIG.CONTOURS_FILENAME, contours);
  writeDriveJson_(CONFIG.DB_FILENAME, db);

  return {
    status: 'propagated',
    footprintId: footprintId,
    promotedTemplates: promotedTemplates,
    updatedSiblingCount: updatedSiblings.length,
    updatedSiblings: updatedSiblings
  };
}

function getDeltaSince_(sinceIso) {
  const db = readDriveJson_(CONFIG.DB_FILENAME) || { encyclopedia_entries: [] };
  const contours = readDriveJson_(CONFIG.CONTOURS_FILENAME) || { components: {} };
  const cutoff = sinceIso ? Date.parse(sinceIso) : 0;

  const changedModels = db.encyclopedia_entries.filter(function(m) {
    return !cutoff || (m.updatedAt && Date.parse(m.updatedAt) > cutoff);
  });
  const changedContours = {};
  Object.keys(contours.components || {}).forEach(function(k) {
    const c = contours.components[k];
    if (!cutoff || (c.updatedAt && Date.parse(c.updatedAt) > cutoff)) {
      changedContours[k] = c;
    }
  });

  return {
    since: sinceIso || null,
    serverTime: new Date().toISOString(),
    modelsCount: changedModels.length,
    contoursCount: Object.keys(changedContours).length,
    models: changedModels,
    contours: changedContours
  };
}

function getPendingJobs_(limit) {
  const manifest = readDriveJson_(CONFIG.MANIFEST_FILENAME) || { version: '1.0', models: {} };
  const pending = [];
  const keys = Object.keys(manifest.models || {});
  for (let i = 0; i < keys.length && pending.length < limit; i++) {
    const mid = keys[i];
    const rec = manifest.models[mid];
    if (rec.contour_status !== 'verified' || rec.hull_status === 'pending' || rec.validation_status === 'pending') {
      pending.push(Object.assign({ modelId: mid }, rec));
    }
  }
  return {
    totalTracked: keys.length,
    returned: pending.length,
    jobs: pending
  };
}

function updateManifestJobs_(updates) {
  const manifest = readDriveJson_(CONFIG.MANIFEST_FILENAME) || { version: '1.0', models: {} };
  manifest.models = manifest.models || {};
  const nowIso = new Date().toISOString();

  updates.forEach(function(u) {
    if (!u || !u.modelId) return;
    const prev = manifest.models[u.modelId] || {};
    manifest.models[u.modelId] = Object.assign({}, prev, u, { updatedAt: nowIso });
  });

  manifest.updatedAt = nowIso;
  writeDriveJson_(CONFIG.MANIFEST_FILENAME, manifest);
  return { status: 'updated', count: updates.length, updatedAt: nowIso };
}

/**
 * Chunked maintenance job safe for Apps Script time-driven triggers.
 * Rebuilds lightweight index.json, tag_index.json, and seeds pipeline_manifest.json.
 */
function runChunkedCatalogRebuild() {
  return withScriptLock_(function() {
    const db = readDriveJson_(CONFIG.DB_FILENAME) || { encyclopedia_entries: [] };
    const contours = readDriveJson_(CONFIG.CONTOURS_FILENAME) || { byModel: {} };
    const manifest = readDriveJson_(CONFIG.MANIFEST_FILENAME) || { version: '1.0', models: {} };
    const nowIso = new Date().toISOString();

    const indexModels = [];
    const tagMap = {};

    db.encyclopedia_entries.forEach(function(m) {
      const norm = normalizeFirearmEntry_(m);
      const contourCount = (contours.byModel && contours.byModel[norm.id]) ? contours.byModel[norm.id].length : 0;
      indexModels.push({
        id: norm.id,
        make: norm.make || '',
        model: norm.model || norm.name || norm.id,
        category: norm.category || 'Custom',
        actionFamily: norm.actionFamily || 'unknown',
        footprintId: norm.footprintId || null,
        fidelity_status: norm.fidelity_status,
        contourCount: contourCount,
        updatedAt: norm.updatedAt || nowIso
      });
      (norm.tags || []).forEach(function(t) {
        if (!tagMap[t]) tagMap[t] = [];
        tagMap[t].push(norm.id);
      });
      if (!manifest.models[norm.id]) {
        manifest.models[norm.id] = {
          fidelity_status: norm.fidelity_status,
          contour_status: contourCount > 0 ? 'verified' : 'pending',
          hull_status: 'pending',
          validation_status: 'pending',
          updatedAt: nowIso
        };
      }
    });

    writeDriveJson_(CONFIG.INDEX_FILENAME, {
      version: '3.1-modular',
      updatedAt: nowIso,
      total: indexModels.length,
      models: indexModels
    });
    writeDriveJson_(CONFIG.TAG_INDEX_FILENAME, {
      version: '3.1',
      updatedAt: nowIso,
      total_tags: Object.keys(tagMap).length,
      tags: tagMap
    });
    manifest.updatedAt = nowIso;
    writeDriveJson_(CONFIG.MANIFEST_FILENAME, manifest);

    return { status: 'rebuilt', models: indexModels.length, tags: Object.keys(tagMap).length };
  });
}

function slugify_(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

function normalizeFirearmEntry_(raw) {
  const entry = Object.assign({}, raw);
  ['bareWeight', 'breechOD', 'midBarrelOD', 'muzzleOD', 'receiverWidth', 'receiverLength', 'inletFootprint'].forEach(function(k) {
    delete entry[k];
  });
  if (entry.category === 'Modern Bolt-Action') entry.category = 'Modern Centerfire Bolt';
  if (VALID_FIDELITY.indexOf(entry.fidelity_status) < 0) {
    entry.fidelity_status = 'parametric_baseline';
  }
  if (entry.crossCompatibility) {
    delete entry.crossCompatibility.dropInModels;
    delete entry.crossCompatibility.footprintCode;
  }
  if (!Array.isArray(entry.tags) || entry.tags.length === 0) {
    entry.tags = [
      'action:' + slugify_(entry.actionFamily || 'unknown'),
      'category:' + slugify_(entry.category || 'custom'),
      'fidelity:' + entry.fidelity_status,
      'class:' + slugify_(entry.canadianClass || 'Non-Restricted'),
      'footprint:' + (entry.footprintId || 'CUSTOM'),
      entry.verified_parts && entry.verified_parts.length ? 'parts:verified' : 'parts:none'
    ];
  }
  return entry;
}

function scrapeFirearmData(query) {
  const parts = [];
  const sources = [];
  const fetchOpts = { muteHttpExceptions: true, followRedirects: true, headers: { 'User-Agent': 'GunSmithStudio/1.0' } };

  try {
    const wsUrl = 'https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=' + encodeURIComponent(query) + '&srlimit=1&format=json';
    const wsJson = JSON.parse(UrlFetchApp.fetch(wsUrl, fetchOpts).getContentText());
    const hit = wsJson.query && wsJson.query.search && wsJson.query.search[0];
    if (hit && hit.title) {
      sources.push({ label: 'Wikipedia: ' + hit.title, url: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(hit.title.replace(/ /g, '_')) });
      const extUrl = 'https://en.wikipedia.org/w/api.php?action=query&titles=' + encodeURIComponent(hit.title) + '&prop=extracts&explaintext=1&exchars=3500&format=json';
      const extJson = JSON.parse(UrlFetchApp.fetch(extUrl, fetchOpts).getContentText());
      const pages = extJson.query && extJson.query.pages ? Object.keys(extJson.query.pages) : [];
      const text = pages.length ? (extJson.query.pages[pages[0]].extract || '') : '';
      extractPartsFromText_(text, parts);
    }
  } catch (e) {}

  try {
    sources.push({ label: 'Numrich Parts Search', url: 'https://www.gunpartscorp.com/search#query=' + encodeURIComponent(query) });
    sources.push({ label: 'MidwayUSA Schematics', url: 'https://www.midwayusa.com/schematics?query=' + encodeURIComponent(query) });
  } catch (e) {}

  return { query: query, scrapedAt: new Date().toISOString(), parts: parts, sources: sources };
}

function extractPartsFromText_(text, outParts) {
  const lower = (text || '').toLowerCase();
  const catalog = [
    ['01', 'Receiver', 'Receiver frame / front ring', /receiver|frame/],
    ['02', 'Barrel & Sights', 'Rifled barrel & sight base', /barrel/],
    ['03', 'Bolt Assembly', 'Rotating / sliding bolt & locking lugs', /bolt|locking lug/],
    ['04', 'Bolt Assembly', 'Extractor & ejector assembly', /extractor|ejector/],
    ['05', 'Bolt Assembly', 'Firing pin & mainspring', /firing pin|striker/],
    ['06', 'Fire Control', 'Trigger, sear & safety mechanism', /trigger|safety|sear/],
    ['07', 'Magazine System', 'Magazine body, follower & spring', /magazine|clip|tubular|rotary/],
    ['08', 'Stock & Hardware', 'Stock, recoil lug & action screws', /stock|forend|recoil/],
    ['09', 'Lever / Operating', 'Operating lever / rack & pinion linkage', /lever|rack|pinion/],
    ['10', 'Gas / Recoil', 'Gas piston / gas tube / recoil spring', /gas[- ]operated|piston|direct impingement|recoil spring/]
  ];
  catalog.forEach(function(item) {
    if (item[3].test(lower)) {
      outParts.push({ partNo: item[0], subsystem: item[1], part: item[2], status: 'Web-Parsed' });
    }
  });
}

function readDriveJson_(filename) {
  const folder = DriveApp.getFolderById(CONFIG.APPS_FOLDER_ID);
  const file = getNewestFileByName_(folder, filename);
  if (!file) return null;
  return JSON.parse(file.getBlob().getDataAsString('UTF-8'));
}

function writeDriveJson_(filename, dataObj) {
  const folder = DriveApp.getFolderById(CONFIG.APPS_FOLDER_ID);
  const existing = getNewestFileByName_(folder, filename);
  const content = JSON.stringify(dataObj, null, 2);
  if (existing) {
    existing.setContent(content);
  } else {
    folder.createFile(filename, content, 'application/json');
  }
}

/**
 * Fixed v5.3 column mapping for Rifles Catalog:
 * Col 1: Canadian Class | Col 2: Category | Col 3: Manufacturer / Make | Col 4: Model & Platform
 * Col 5: Primary Caliber | Col 6: Action Mechanism | Col 7: Barrel Length (in) | Col 8: Overall Length (in)
 * Col 9: Weight (lb) | ... | Col 14: Validation Status
 */
function syncRowToSheet_(firearm) {
  const ss = SpreadsheetApp.openById(CONFIG.SPEC_SPREADSHEET_ID);
  const sheet = ss.getSheetByName('Rifles Catalog');
  if (!sheet) return;
  const rows = sheet.getDataRange().getValues();
  const modelName = String(firearm.model || firearm.name || firearm.id).toLowerCase();

  for (let i = 1; i < rows.length; i++) {
    const cellModel = String(rows[i][3] || '').toLowerCase();
    if (cellModel === modelName) {
      if (firearm.barrelLength_in) sheet.getRange(i + 1, 7).setValue(firearm.barrelLength_in);
      if (firearm.overallLength_in) sheet.getRange(i + 1, 8).setValue(firearm.overallLength_in);
      if (firearm.bareWeight_lb) sheet.getRange(i + 1, 9).setValue(firearm.bareWeight_lb);
      if (firearm.fidelity_status) sheet.getRange(i + 1, 14).setValue(firearm.fidelity_status);
      return;
    }
  }

  sheet.appendRow([
    firearm.canadianClass || 'Non-Restricted',
    firearm.category || 'Custom',
    firearm.make || '',
    firearm.model || firearm.name || firearm.id,
    firearm.caliber || '',
    firearm.actionType || firearm.actionFamily || '',
    firearm.barrelLength_in || '',
    firearm.overallLength_in || '',
    firearm.bareWeight_lb || '',
    firearm.actionScrewSpacing_in || '',
    firearm.recoilLugNotes || '',
    firearm.standardLop_in || 13.5,
    firearm.inletNotes || '',
    firearm.fidelity_status || 'parametric_baseline',
    firearm.primarySource || 'Gun-Smith Studio Sync'
  ]);
}

function jsonError_(statusCode, code, message, details, pretty) {
  const payload = {
    ok: false,
    status: 'error',
    statusCode: statusCode,
    code: code,
    error: message
  };
  if (details) payload.details = details;
  return jsonOut(payload, pretty);
}

function jsonOut(obj, pretty) {
  const text = pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj);
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.JSON);
}

function getSystemStatus() {
  try {
    var cfg = getConfig();
    var spreadsheetName = '—';
    var tabs = [];
    if (cfg.sheetId) {
      try {
        var ss = SpreadsheetApp.openById(cfg.sheetId);
        spreadsheetName = ss.getName();
        tabs = ss.getSheets().map(function(s) { return s.getName(); });
      } catch (e) {
        spreadsheetName = 'Error: ' + e.message;
      }
    }
    var processingFolder = '—';
    if (cfg.processingFolderId) {
      try { processingFolder = DriveApp.getFolderById(cfg.processingFolderId).getName(); } catch (e) {}
    }
    var databaseFolder = '—';
    if (cfg.databaseFolderId) {
      try { databaseFolder = DriveApp.getFolderById(cfg.databaseFolderId).getName(); } catch (e) {}
    }
    return {
      ok: true,
      hasApiKey: Boolean(cfg.geminiApiKey),
      hasApiToken: Boolean(cfg.apiToken),
      spreadsheetName: spreadsheetName,
      tabs: tabs,
      processingFolder: processingFolder,
      databaseFolder: databaseFolder,
      models: cfg.geminiModels || []
    };
  } catch (err) {
    return { ok: false, message: err.message };
  }
}
