const STALE_DAYS = 14;
const MAX_EXECUTION_MS = 270000; // 4.5 minutes safety guard (Apps Script hard limit is 6 min)

function collectFilesRecursively(folder, pathPrefix, depth, maxDepth, outList, skipFolders) {
  if (depth > maxDepth) return;

  const files = folder.getFiles();
  while (files.hasNext()) {
    const f = files.next();
    outList.push({
      file: f,
      path: pathPrefix ? pathPrefix + '/' + f.getName() : f.getName()
    });
  }

  const subFolders = folder.getFolders();
  while (subFolders.hasNext()) {
    const sub = subFolders.next();
    const subName = sub.getName();
    if (skipFolders && skipFolders.indexOf(subName) !== -1) {
      continue;
    }
    const nextPrefix = pathPrefix ? pathPrefix + '/' + subName : subName;
    collectFilesRecursively(sub, nextPrefix, depth + 1, maxDepth, outList, skipFolders);
  }
}

function logToChangeLog(eventType, statusText, details) {
  try {
    const cfg = getConfig();
    if (!cfg.sheetId) return;
    const ss = SpreadsheetApp.openById(cfg.sheetId);
    const logSheet = ss.getSheetByName('System Change-Log');
    if (!logSheet) return;

    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      logSheet.appendRow([new Date().toISOString(), eventType, statusText, details]);
      CacheService.getScriptCache().remove('tab_' + cfg.sheetId.slice(-8) + '_System Change-Log');
    } finally {
      lock.releaseLock();
    }
  } catch (e) {
    Logger.log('logToChangeLog error: ' + e.message);
  }
}

function runHygieneSweep() {
  const cfg = getConfig();
  if (!cfg.sheetId) {
    throw new Error('CONTROL_HUB_SHEET_ID is missing in Script Properties.');
  }

  const ss = SpreadsheetApp.openById(cfg.sheetId);
  const indexSheet = ss.getSheetByName('Memory Index');
  if (!indexSheet) throw new Error('Tab "Memory Index" not found.');

  const indexText = indexSheet
    .getDataRange()
    .getDisplayValues()
    .flat()
    .join(' ')
    .toLowerCase();

  const now = Date.now();
  const staleCutoffMs = STALE_DAYS * 24 * 60 * 60 * 1000;

  const unindexedDatabase = [];
  const staleProcessing = [];
  const leftoverTests = [];

  // 1. Scan Memory Processing System recursively (up to 3 levels), excluding history/ and Skills & Guides/
  if (cfg.processingFolderId) {
    const procFiles = [];
    collectFilesRecursively(DriveApp.getFolderById(cfg.processingFolderId), '', 0, 3, procFiles, ['history', 'Skills & Guides']);
    procFiles.forEach(function(entry) {
      const f = entry.file;
      const name = f.getName();
      const ageMs = now - f.getLastUpdated().getTime();

      if (/^(test_|auth_test)/i.test(name)) {
        leftoverTests.push('[Processing] ' + entry.path);
      } else if (ageMs > staleCutoffMs && name !== 'embeddings.json' && name !== 'topic_packages.json') {
        const daysOld = Math.floor(ageMs / (24 * 60 * 60 * 1000));
        staleProcessing.push(entry.path + ' (' + daysOld + 'd old)');
      }
    });
  }

  // 2. Scan Memory Database recursively (up to 3 levels), excluding Archive/ and app asset folders
  if (cfg.databaseFolderId) {
    const dbFiles = [];
    collectFilesRecursively(DriveApp.getFolderById(cfg.databaseFolderId), '', 0, 3, dbFiles, ['Archive', 'gun-smith-studio', 'gun-smith-studio-refs']);
    dbFiles.forEach(function(entry) {
      const f = entry.file;
      const name = f.getName();
      const id = f.getId();

      if (/^(test_|auth_test)/i.test(name)) {
        leftoverTests.push('[Database] ' + entry.path);
        return;
      }

      const isIndexed =
        indexText.includes(name.toLowerCase()) ||
        indexText.includes(id.toLowerCase());

      if (!isIndexed) {
        unindexedDatabase.push(entry.path);
      }
    });
  }

  const totalFlags =
    unindexedDatabase.length + staleProcessing.length + leftoverTests.length;

  const summaryParts = [];
  if (unindexedDatabase.length) {
    summaryParts.push('Unindexed DB (' + unindexedDatabase.length + '): ' + unindexedDatabase.slice(0, 15).join(', '));
  }
  if (staleProcessing.length) {
    summaryParts.push('Stale Processing (' + staleProcessing.length + '): ' + staleProcessing.slice(0, 15).join(', '));
  }
  if (leftoverTests.length) {
    summaryParts.push('Test Files (' + leftoverTests.length + '): ' + leftoverTests.slice(0, 15).join(', '));
  }

  const details = totalFlags === 0 ? 'Clean — no issues found.' : summaryParts.join(' | ');
  const timestamp = new Date().toISOString();

  logToChangeLog('Hygiene Sweep', totalFlags === 0 ? 'Clean' : totalFlags + ' Flagged', details);

  const report = {
    ok: true,
    timestamp: timestamp,
    totalFlags: totalFlags,
    unindexedDatabase: unindexedDatabase,
    staleProcessing: staleProcessing,
    leftoverTests: leftoverTests,
    details: details
  };

  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

function rebuildEmbeddings() {
  const startMs = Date.now();
  const cfg = getConfig();
  if (!cfg.sheetId) throw new Error('CONTROL_HUB_SHEET_ID is missing in Script Properties.');
  if (!cfg.processingFolderId) throw new Error('PROCESSING_FOLDER_ID is missing in Script Properties.');

  const ss = SpreadsheetApp.openById(cfg.sheetId);
  const sheet = ss.getSheetByName('Memory Index');
  if (!sheet) throw new Error('Tab "Memory Index" not found.');

  const values = sheet.getDataRange().getDisplayValues();
  if (values.length < 2) {
    return { ok: true, count: 0, message: 'Memory Index has no data rows.' };
  }

  const headers = values[0];
  const rows = values.slice(1).filter(function(r) { return r.some(function(c) { return c.trim() !== ''; }); });

  const pkgByKey = {};
  try {
    const pkgLoaded = apiLoadFile('topic_packages.json', 'processing');
    if (pkgLoaded.ok && pkgLoaded.content && Array.isArray(pkgLoaded.content.packages)) {
      pkgLoaded.content.packages.forEach(function(p) {
        if (p && p.topicKey) pkgByKey[p.topicKey] = p;
      });
    }
  } catch (e) {}

  const activeProvider = cfg.embeddingProvider || 'apps-backend';
  const existingByHash = {};
  const existingMap = {};
  let cachedEngine = activeProvider;
  let cachedModel = '';
  try {
    const existing = apiLoadFile('embeddings.json', 'processing');
    if (existing.ok && existing.content && Array.isArray(existing.content.items)) {
      const prevProvider = String(existing.content.provider || 'gemini').trim().toLowerCase();
      // Only reuse cached vectors if they were built by the same provider (prevents dimension mismatch)
      if (prevProvider === activeProvider) {
        cachedEngine = existing.content.engine || activeProvider;
        cachedModel = existing.content.model || '';
        existing.content.items.forEach(function(item) {
          if (!item || !item.embedding) return;
          if (item.sourceHash) existingByHash[item.sourceHash] = item.embedding;
          if (item.sourceText) existingMap[item.sourceText] = item.embedding;
        });
      }
    }
  } catch (e) {}

  const prepared = [];
  const pendingIndices = [];
  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx];
    const recordObj = {};
    headers.forEach(function(h, colIdx) {
      if (h) recordObj[h] = row[colIdx] || '';
    });

    const title = recordObj['Topic Title'] || recordObj['Title'] || '';
    const pkg = pkgByKey[slugifyTopicKey(title)];

    let sourceText = headers
      .map(function(h, i) { return h && row[i] ? h + ': ' + row[i] : ''; })
      .filter(Boolean)
      .join(' | ');

    if (pkg && pkg.summary) {
      const facts = Array.isArray(pkg.keyFactsAndSpecs) ? pkg.keyFactsAndSpecs.slice(0, 6).join('; ') : '';
      sourceText += ' | Summary: ' + pkg.summary + (facts ? ' | Key Facts: ' + facts : '');
    }

    if (!sourceText) continue;

    const sourceHash = computeSimpleHash(sourceText);
    const cachedVec = existingByHash[sourceHash] || existingMap[sourceText] || null;
    const entry = {
      rowIndex: idx + 2,
      sourceHash: sourceHash,
      sourceText: sourceText,
      record: recordObj,
      embedding: cachedVec
    };
    prepared.push(entry);
    if (!cachedVec) pendingIndices.push(prepared.length - 1);
  }

  let newlyEmbedded = 0;
  let stoppedEarly = false;
  let billingDepleted = false;
  let rateLimited = false;
  let stopError = '';
  const BATCH_SIZE = 32;

  for (let start = 0; start < pendingIndices.length; start += BATCH_SIZE) {
    if (billingDepleted || rateLimited || Date.now() - startMs > MAX_EXECUTION_MS) {
      stoppedEarly = true;
      break;
    }
    const sliceIdx = pendingIndices.slice(start, start + BATCH_SIZE);
    const batchTexts = sliceIdx.map(function(i) { return prepared[i].sourceText; });
    try {
      const batchRes = getBatchTextEmbeddings(batchTexts);
      cachedEngine = batchRes.engine || cachedEngine;
      cachedModel = batchRes.model || cachedModel;
      for (let j = 0; j < sliceIdx.length; j++) {
        const vec = batchRes.embeddings[j];
        if (Array.isArray(vec) && vec.length > 0) {
          prepared[sliceIdx[j]].embedding = vec.map(function(v) { return Number(Number(v).toFixed(5)); });
          newlyEmbedded++;
        }
      }
    } catch (embErr) {
      if (embErr.isBillingDepleted || /HTTP 402|prepayment credits are depleted/i.test(embErr.message)) {
        billingDepleted = true;
        stopError = embErr.message;
        stoppedEarly = true;
        break;
      }
      if (embErr.isRateLimited || /HTTP 429|rate.?limit/i.test(embErr.message)) {
        rateLimited = true;
        stopError = embErr.message;
        stoppedEarly = true;
        break;
      }
      throw embErr;
    }
  }

  const items = prepared.filter(function(entry) { return Array.isArray(entry.embedding) && entry.embedding.length > 0; });

  const payload = {
    updatedAt: new Date().toISOString(),
    provider: activeProvider,
    engine: cachedEngine,
    model: cachedModel,
    count: items.length,
    items: items
  };

  apiSaveFile('embeddings.json', payload, 'processing');

  return {
    ok: !billingDepleted && !rateLimited,
    provider: activeProvider,
    engine: cachedEngine,
    model: cachedModel,
    totalIndexed: items.length,
    newlyEmbedded: newlyEmbedded,
    reusedCachedVectors: items.length - newlyEmbedded,
    stoppedEarly: stoppedEarly,
    billingDepleted: billingDepleted,
    rateLimited: rateLimited,
    error: (billingDepleted || rateLimited) ? stopError : undefined
  };
}

function buildTopicPackages(maxUpdates) {
  const startMs = Date.now();
  const cfg = getConfig();
  if (!cfg.sheetId) throw new Error('CONTROL_HUB_SHEET_ID is missing in Script Properties.');
  if (!cfg.processingFolderId) throw new Error('PROCESSING_FOLDER_ID is missing in Script Properties.');
  if (!cfg.geminiApiKey && !cfg.groqApiKey && !cfg.openRouterApiKey) {
    throw new Error('At least one LLM key (GEMINI_API_KEY, GROQ_API_KEY, or OPENROUTER_API_KEY) is required in Script Properties.');
  }

  const ss = SpreadsheetApp.openById(cfg.sheetId);
  const sheet = ss.getSheetByName('Memory Index');
  if (!sheet) throw new Error('Tab "Memory Index" not found.');

  const values = sheet.getDataRange().getDisplayValues();
  if (values.length < 2) {
    return { ok: true, totalTopics: 0, updatedCount: 0, skippedUnchanged: 0, remainingOutdated: 0 };
  }

  const headers = values[0];
  const rows = values.slice(1).filter(function(r) { return r.some(function(c) { return c.trim() !== ''; }); });
  const updateCap = typeof maxUpdates === 'number' && maxUpdates > 0 ? maxUpdates : 15;
  let billingDepleted = false;
  let billingError = '';

  let existingByKey = {};
  try {
    const loaded = apiLoadFile('topic_packages.json', 'processing');
    if (loaded.ok && loaded.content && Array.isArray(loaded.content.packages)) {
      loaded.content.packages.forEach(function(pkg) {
        if (pkg && pkg.topicKey) existingByKey[pkg.topicKey] = pkg;
      });
    }
  } catch (e) {}

  const packages = [];
  let updatedCount = 0;
  let skippedUnchanged = 0;
  let remainingOutdated = 0;

  rows.forEach(function(row, idx) {
    const rec = {};
    headers.forEach(function(h, cIdx) {
      if (h) rec[h] = (row[cIdx] || '').trim();
    });

    const title = rec['Topic Title'] || rec['Title'] || ('Row ' + (idx + 2));
    const driveLink = rec['Drive Link'] || rec['Link'] || '';
    const scope = rec['Historical Scope'] || rec['Canonical Scope'] || rec['Scope'] || '';
    const linkedDocs = rec['Dependent / Linked Docs'] || rec['Linked Docs'] || '';
    const status = rec['Status'] || '';
    const lastUpdated = rec['Last Updated'] || '';
    const topicKey = slugifyTopicKey(title);

    const sourceText = extractLinkedDriveText(driveLink);
    const fingerprint = computeSimpleHash(
      [title, scope, linkedDocs, status, lastUpdated, sourceText.slice(0, 12000)].join('||')
    );

    const prev = existingByKey[topicKey];
    if (prev && prev.fingerprint === fingerprint) {
      packages.push(prev);
      skippedUnchanged++;
      return;
    }

    if (billingDepleted || updatedCount >= updateCap || (Date.now() - startMs) > MAX_EXECUTION_MS) {
      if (prev) packages.push(prev);
      remainingOutdated++;
      return;
    }

    const extracted = extractTopicPackageWithGemini({
      title: title,
      driveLink: driveLink,
      scope: scope,
      linkedDocs: linkedDocs,
      status: status,
      lastUpdated: lastUpdated,
      sourceExcerpt: sourceText.slice(0, 14000)
    });

    if (extracted && extracted._billingDepleted) {
      billingDepleted = true;
      billingError = extracted._error || 'LLM billing depleted.';
      if (prev) packages.push(prev);
      remainingOutdated++;
      return;
    }

    if (extracted) {
      delete extracted._billingDepleted;
      delete extracted._error;
    }

    packages.push(Object.assign({
      topicKey: topicKey,
      title: title,
      driveLink: driveLink,
      status: status,
      lastUpdated: lastUpdated,
      fingerprint: fingerprint,
      packagedAt: new Date().toISOString()
    }, extracted));

    updatedCount++;
    Utilities.sleep(250);
  });

  const output = {
    updatedAt: new Date().toISOString(),
    totalTopics: packages.length,
    packages: packages
  };

  apiSaveFile('topic_packages.json', output, 'processing');

  return {
    ok: !billingDepleted,
    totalTopics: packages.length,
    updatedCount: updatedCount,
    skippedUnchanged: skippedUnchanged,
    remainingOutdated: remainingOutdated,
    billingDepleted: billingDepleted,
    error: billingDepleted ? billingError : undefined
  };
}

function enrichPendingModels(appId, maxModels) {
  const startMs = Date.now();
  const targetApp = appId || 'models';
  const cap = Math.min(Math.max(Number(maxModels) || 5, 1), 15);

  const listRes = apiListModels('processing', targetApp);
  if (!listRes.ok || !listRes.models.length) {
    return { ok: true, appId: targetApp, processed: 0, results: [], message: 'No model files found.' };
  }

  // Load each model and rank by verificationQueue length (largest gaps first)
  const candidates = [];
  listRes.models.forEach(function(item) {
    const loaded = apiGetModel(item.modelKey, 'processing', targetApp);
    if (loaded.ok && loaded.model) {
      const q = Array.isArray(loaded.model.verificationQueue) ? loaded.model.verificationQueue : [];
      if (q.length > 0) {
        candidates.push({
          modelKey: item.modelKey,
          modelName: loaded.model.modelName || item.modelKey,
          category: loaded.model.category || 'general',
          queue: q
        });
      }
    }
  });

  candidates.sort(function(a, b) { return b.queue.length - a.queue.length; });
  const batch = candidates.slice(0, cap);
  const results = [];

  for (let i = 0; i < batch.length; i++) {
    if (Date.now() - startMs > MAX_EXECUTION_MS) break;
    const c = batch[i];
    const res = researchModelSpecs({
      modelName: c.modelName,
      category: c.category,
      requestedFields: c.queue.slice(0, 12),
      appId: targetApp,
      folder: 'processing',
      saveToStore: true
    });
    results.push({
      modelKey: c.modelKey,
      ok: Boolean(res.ok),
      promotedCount: res.promotedFields ? res.promotedFields.length : 0,
      error: res.error || null
    });
    Utilities.sleep(400);
  }

  let catalogSync = null;
  if (results.some(function(r) { return r.ok && r.promotedCount > 0; }) && typeof syncProcessingModelsToCatalog === 'function') {
    try {
      catalogSync = syncProcessingModelsToCatalog(targetApp);
    } catch (e) {
      catalogSync = { ok: false, error: e.message };
    }
  }

  logToChangeLog(
    'Model Enrichment (' + targetApp + ')',
    results.length + ' Processed',
    results.map(function(r) { return r.modelKey + ' (+' + r.promotedCount + ')'; }).join(', ') || 'None pending'
  );

  return {
    ok: true,
    appId: targetApp,
    candidatesFound: candidates.length,
    processed: results.length,
    results: results,
    catalogSync: catalogSync
  };
}

function auditMemoryIndexLinks_() {
  const cfg = getConfig();
  if (!cfg.sheetId) return { ok: false, error: 'Missing CONTROL_HUB_SHEET_ID' };
  const ss = SpreadsheetApp.openById(cfg.sheetId);
  const sheet = ss.getSheetByName('Memory Index');
  if (!sheet) return { ok: true, brokenLinks: [], duplicateVersions: [] };

  const rows = sheet.getDataRange().getDisplayValues();
  const brokenLinks = [];
  const seenIds = {};
  for (let i = 1; i < rows.length; i++) {
    const rowText = rows[i].join(' ');
    const match = rowText.match(/(?:\/d\/|\/folders\/|[?&]id=)([a-zA-Z0-9_-]{20,})/);
    if (!match) continue;
    const id = match[1];
    if (seenIds[id]) continue;
    seenIds[id] = true;
    try {
      const f = DriveApp.getFileById(id);
      if (f.isTrashed()) brokenLinks.push((rows[i][0] || id) + ' (trashed)');
    } catch (e) {
      try {
        const fld = DriveApp.getFolderById(id);
        if (fld.isTrashed()) brokenLinks.push((rows[i][0] || id) + ' (trashed folder)');
      } catch (e2) {
        brokenLinks.push((rows[i][0] || id) + ' (missing)');
      }
    }
  }

  const dupVersions = [];
  if (cfg.processingFolderId) {
    const baseMap = {};
    const it = DriveApp.getFolderById(cfg.processingFolderId).getFiles();
    while (it.hasNext()) {
      const name = it.next().getName();
      const m = name.match(/^(.+?)\s+V\d+(?:\.\d+)?$/i);
      if (m) {
        const key = m[1].trim().toLowerCase();
        baseMap[key] = (baseMap[key] || []).concat(name);
      }
    }
    Object.keys(baseMap).forEach(function(k) {
      if (baseMap[k].length > 1) dupVersions.push(baseMap[k].join(' vs '));
    });
  }

  return { ok: true, brokenLinks: brokenLinks, duplicateVersions: dupVersions };
}

function runNightlyMaintenance() {
  const startMs = Date.now();
  const report = { startedAt: new Date().toISOString(), stages: {}, skipped: [], failures: [] };

  function runStage_(name, fn) {
    if (Date.now() - startMs >= MAX_EXECUTION_MS) {
      report.skipped.push(name);
      return;
    }
    try {
      const res = fn();
      report.stages[name] = res;
      if (res && res.ok === false) report.failures.push(name + ': ' + (res.error || 'failed'));
    } catch (e) {
      report.stages[name] = { ok: false, error: e.message };
      report.failures.push(name + ': ' + e.message);
    }
  }

  runStage_('hygieneSweep', function() { return runHygieneSweep(); });
  runStage_('linkAudit', function() { return auditMemoryIndexLinks_(); });
  runStage_('projectStatusReport', function() { return { ok: true, reportUrl: generateProjectStatusReport() }; });
  runStage_('photoScrape', function() { return scrapePendingModelPhotos('gun-smith-studio', 2); });
  runStage_('topicPackages', function() { return buildTopicPackages(10); });
  if (new Date().getDay() === 0) {
    runStage_('embeddings', function() { return rebuildEmbeddings(); });
  } else {
    report.stages.embeddings = { ok: true, skipped: 'weekly_sunday_only' };
  }

  report.finishedAt = new Date().toISOString();
  const audit = report.stages.linkAudit || {};
  const brokenCount = (audit.brokenLinks || []).length;
  const dupCount = (audit.duplicateVersions || []).length;

  if (report.failures.length || report.skipped.length || brokenCount || dupCount) {
    const summary = [
      report.failures.length ? 'Failures: ' + report.failures.join('; ') : '',
      report.skipped.length ? 'Skipped(timeout): ' + report.skipped.join(', ') : '',
      brokenCount ? 'Broken links(' + brokenCount + '): ' + audit.brokenLinks.slice(0, 5).join(', ') : '',
      dupCount ? 'Duplicate versions: ' + audit.duplicateVersions.join('; ') : ''
    ].filter(Boolean).join(' | ');
    try {
      logToChangeLog('Nightly Maintenance Alert', report.failures.length ? 'Needs Review' : 'Info', summary);
    } catch (e) {}
  }

  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

function setupTriggers() {
  const existing = ScriptApp.getProjectTriggers();
  let removed = 0;
  existing.forEach(function(t) {
    if (t.getHandlerFunction() === 'runNightlyMaintenance') {
      ScriptApp.deleteTrigger(t);
      removed++;
    }
  });

  ScriptApp.newTrigger('runNightlyMaintenance')
    .timeBased()
    .everyDays(1)
    .atHour(2)
    .create();

  logToChangeLog('Trigger Setup', 'Active', 'Installed daily 2:00 AM trigger for runNightlyMaintenance (replaced ' + removed + ').');

  return {
    ok: true,
    handler: 'runNightlyMaintenance',
    schedule: 'Daily at 02:00 (script timezone)',
    replacedCount: removed
  };
}

function listTriggers() {
  const triggers = ScriptApp.getProjectTriggers().map(function(t) {
    return {
      handler: t.getHandlerFunction(),
      eventType: String(t.getEventType()),
      triggerSource: String(t.getTriggerSource()),
      uniqueId: t.getUniqueId()
    };
  });
  return { ok: true, count: triggers.length, triggers: triggers };
}

function computeSimpleHash(str) {
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(str || ''));
  return digest.map(function(b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join('').slice(0, 16);
}

function extractLinkedDriveText(url) {
  const match = String(url || '').match(/(?:\/d\/|\/folders\/|[?&]id=)([a-zA-Z0-9_-]+)/);
  if (!match || !match[1]) return '';

  const id = match[1];
  try {
    const file = DriveApp.getFileById(id);
    const mime = file.getMimeType();

    if (mime === MimeType.GOOGLE_DOCS) {
      return DocumentApp.openById(id).getBody().getText() || '';
    }
    if (mime === MimeType.GOOGLE_SHEETS) {
      const ss = SpreadsheetApp.openById(id);
      return ss.getSheets().slice(0, 4).map(function(sh) {
        const vals = sh.getDataRange().getDisplayValues().slice(0, 60);
        return 'Tab: ' + sh.getName() + '\n' + vals.map(function(r) { return r.join(' | '); }).join('\n');
      }).join('\n\n');
    }
    if (mime === MimeType.FOLDER) {
      const folder = DriveApp.getFolderById(id);
      const files = folder.getFiles();
      const names = [];
      let count = 0;
      while (files.hasNext() && count < 25) {
        const f = files.next();
        names.push(f.getName() + ' (' + f.getMimeType() + ')');
        count++;
      }
      return 'Folder contents:\n' + names.join('\n');
    }
    if (mime === 'application/json' || mime.indexOf('text/') === 0) {
      return file.getBlob().getDataAsString().slice(0, 14000);
    }
  } catch (e) {
    return 'Unable to read linked item: ' + e.message;
  }

  return '';
}

function extractTopicPackageWithGemini(meta) {
  const prompt = [
    'Create a structured info package for this memory topic using ONLY the provided metadata and document text.',
    'Return ONLY valid JSON with these exact keys:',
    '{',
    '  "summary": "3-5 concise sentences summarizing the topic and current state",',
    '  "keyFactsAndSpecs": ["specific fact, model, rule, date, or parameter"],',
    '  "linkedDocs": ["referenced document or guide name"],',
    '  "openGapsOrConflicts": ["missing detail, pending item, or noted conflict"]',
    '}',
    '',
    'Topic Title: ' + meta.title,
    'Status: ' + meta.status,
    'Last Updated: ' + meta.lastUpdated,
    'Scope: ' + meta.scope,
    'Linked Docs Field: ' + meta.linkedDocs,
    '',
    'Source Excerpt:',
    meta.sourceExcerpt || '(No linked document text available; rely on Scope and Linked Docs Field.)'
  ].join('\n');

  const gen = callGeminiGenerate(prompt, {
    maxOutputTokens: 700,
    responseMimeType: 'application/json'
  });

  if (!gen.ok) {
    return {
      summary: meta.scope || meta.title,
      keyFactsAndSpecs: [],
      linkedDocs: meta.linkedDocs ? meta.linkedDocs.split(',').map(function(s) { return s.trim(); }).filter(Boolean) : [],
      openGapsOrConflicts: ['Extraction fallback: ' + gen.error],
      _billingDepleted: Boolean(gen.billingDepleted),
      _error: gen.error || ''
    };
  }

  try {
    return JSON.parse(gen.text);
  } catch (e) {
    return {
      summary: gen.text,
      keyFactsAndSpecs: [],
      linkedDocs: [],
      openGapsOrConflicts: []
    };
  }
}

// === Notification Center & Phone Push (ntfy.sh) ===

function sendTelegramPush_(title, message, clickUrl) {
  const props = PropertiesService.getScriptProperties();
  const botToken = String(props.getProperty('TELEGRAM_BOT_TOKEN') || '').trim();
  if (!botToken) return null;

  let chatId = String(props.getProperty('TELEGRAM_CHAT_ID') || '').trim();
  if (!chatId) {
    const updRes = UrlFetchApp.fetch('https://api.telegram.org/bot' + botToken + '/getUpdates', { muteHttpExceptions: true });
    try {
      const upd = JSON.parse(updRes.getContentText() || '{}');
      const list = upd.result || [];
      for (let i = list.length - 1; i >= 0; i--) {
        const msg = list[i].message || list[i].edited_message;
        if (msg && msg.chat && msg.chat.id) {
          chatId = String(msg.chat.id);
          props.setProperty('TELEGRAM_CHAT_ID', chatId);
          break;
        }
      }
    } catch (e) {}
  }
  if (!chatId) {
    return { ok: false, reason: 'missing_chat_id', body: 'Open your Telegram bot and tap Start (or send hi), then tap Test Push again.' };
  }

  const esc = function(s) {
    return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  };
  let text = '<b>' + esc(title || 'AI Memory Alert') + '</b>\n' + esc(message || '');
  if (clickUrl) text += '\n\n<a href="' + esc(clickUrl) + '">Open Link</a>';

  const res = UrlFetchApp.fetch('https://api.telegram.org/bot' + botToken + '/sendMessage', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({
      chat_id: chatId,
      text: text.slice(0, 4000),
      parse_mode: 'HTML',
      disable_web_page_preview: true
    }),
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  return { ok: code >= 200 && code < 300, provider: 'telegram', statusCode: code, body: res.getContentText().slice(0, 140) };
}

function sendPhonePushNotification_(title, message, priority, clickUrl) {
  const tgRes = sendTelegramPush_(title, message, clickUrl);
  if (tgRes) return tgRes;
  const props = PropertiesService.getScriptProperties();
  const enabled = String(props.getProperty('NTFY_ENABLED') || 'false').toLowerCase() === 'true';
  const topic = String(props.getProperty('NTFY_TOPIC') || '').trim();
  if (!enabled || !topic) return { ok: false, skipped: true, reason: !enabled ? 'disabled' : 'missing_topic' };
  const url = 'https://ntfy.sh/' + encodeURIComponent(topic);
  const token = String(props.getProperty('NTFY_TOKEN') || '').trim();
  const headers = {
    'Title': String(title || 'AI Memory Alert').slice(0, 120),
    'Priority': String(priority || 'high'),
    'Tags': 'bell,robot'
  };
  if (token) headers['Authorization'] = 'Bearer ' + token;
  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'text/plain; charset=utf-8',
    headers: headers,
    payload: String(message || ''),
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  return { ok: code >= 200 && code < 300, statusCode: code, body: res.getContentText().slice(0, 120), topic: topic };
}

function getNotificationCenterData() {
  const props = PropertiesService.getScriptProperties();
  const cfg = getConfig();
  const pushEnabled = String(props.getProperty('NTFY_ENABLED') || 'false').toLowerCase() === 'true';
  const ntfyTopic = String(props.getProperty('NTFY_TOPIC') || '').trim();
  const dismissedAt = String(props.getProperty('NOTIF_DISMISSED_AT') || '');
  const dismissedMs = dismissedAt ? new Date(dismissedAt).getTime() : 0;

  let items = [];
  if (cfg.sheetId) {
    const ss = SpreadsheetApp.openById(cfg.sheetId);
    const sh = ss.getSheetByName('System Change-Log');
    if (sh) {
      const vals = sh.getDataRange().getDisplayValues();
      const tail = vals.slice(Math.max(1, vals.length - 12)).reverse();
      items = tail.map(function(r) {
        const ts = String(r[0] || '');
        const action = String(r[1] || '');
        const status = String(r[2] || '');
        const detail = String(r[4] || r[3] || '');
        const isAlert = /alert|fail|needs review|error|broken/i.test(action + ' ' + status + ' ' + detail);
        const tsMs = ts ? new Date(ts).getTime() : 0;
        const unread = isAlert && (!dismissedMs || (tsMs && tsMs > dismissedMs));
        return { ts: ts, action: action, status: status, detail: detail, isAlert: isAlert, unread: unread };
      });
    }
  }
  const unreadCount = items.filter(function(x) { return x.unread; }).length;
  return { ok: true, pushEnabled: pushEnabled, ntfyTopic: ntfyTopic, unreadCount: unreadCount, items: items };
}

function savePushNotificationSettings(enabled, topic) {
  const props = PropertiesService.getScriptProperties();
  const cleanTopic = String(topic || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  props.setProperty('NTFY_ENABLED', enabled ? 'true' : 'false');
  props.setProperty('NTFY_TOPIC', cleanTopic);
  return { ok: true, pushEnabled: !!enabled, ntfyTopic: cleanTopic };
}

function dismissNotificationsNow() {
  PropertiesService.getScriptProperties().setProperty('NOTIF_DISMISSED_AT', new Date().toISOString());
  return { ok: true };
}

function sendTestPhonePush(enabled, topic) {
  if (typeof topic === 'string' && topic.trim()) {
    savePushNotificationSettings(enabled !== false, topic);
  }
  return sendPhonePushNotification_(
    'AI Memory Push Test',
    'Phone push notifications are active for your AI Memory nightly maintenance.',
    'high'
  );
}
