/**
 * Gun-Smith Studio — Complete Drive File Structure, Live Cloud Run & Apps Script Status Reporter
 * Saves/updates GSS_File_Structure_and_Status.md directly in your Gun-Smith Studio Apps folder.
 */
const STATUS_CONFIG = {
  OUTPUT_FILENAME: 'GSS_File_Structure_and_Status.md',
  SYSTEM_MAP_FILENAME: 'system_map.json',
  CLOUD_RUN_HEALTH_URL: 'https://apps-backend-659234514529.us-west1.run.app/api/health',
  MAX_DEPTH: 3,
  TARGET_FOLDER_ID: '' // Optional override; leave blank to use CONFIG.APPS_FOLDER_ID or auto-detect
};

/**
 * Generates and saves the Markdown status report in Drive.
 * @returns {string} The Drive URL of the saved report file.
 */
function generateProjectStatusReport() {
  const report = buildStatusReportData_();
  const file = upsertMarkdownFile_(report.rootFolder, STATUS_CONFIG.OUTPUT_FILENAME, report.markdown);
  const mapFile = upsertJsonFile_(report.rootFolder, STATUS_CONFIG.SYSTEM_MAP_FILENAME, report.state);
  Logger.log(`Status report saved: ${file.getName()} -> ${file.getUrl()}`);
  Logger.log(`System map saved: ${mapFile.getName()} -> ${mapFile.getUrl()}`);
  return file.getUrl();
}

/**
 * Returns live status state and Markdown for the dashboard viewer and API endpoints.
 * @param {Object=} options Optional settings: { refresh?: boolean, format?: string }.
 * @returns {Object} Payload containing ok, generatedAt, reportUrl, markdown, and state.
 */
function getStatusReportPayload(options) {
  const opts = options || {};
  try {
    const report = buildStatusReportData_();
    let reportUrl = null;
    let systemMapUrl = null;

    if (opts.refresh) {
      const file = upsertMarkdownFile_(report.rootFolder, STATUS_CONFIG.OUTPUT_FILENAME, report.markdown);
      const mapFile = upsertJsonFile_(report.rootFolder, STATUS_CONFIG.SYSTEM_MAP_FILENAME, report.state);
      reportUrl = file.getUrl();
      systemMapUrl = mapFile.getUrl();
    } else {
      const existing = report.rootFolder.getFilesByName(STATUS_CONFIG.OUTPUT_FILENAME);
      if (existing.hasNext()) {
        reportUrl = existing.next().getUrl();
      }
      const existingMap = report.rootFolder.getFilesByName(STATUS_CONFIG.SYSTEM_MAP_FILENAME);
      if (existingMap.hasNext()) {
        systemMapUrl = existingMap.next().getUrl();
      }
    }

    return {
      ok: true,
      generatedAt: report.generatedAt,
      reportUrl: reportUrl,
      systemMapUrl: systemMapUrl,
      markdown: report.markdown,
      state: report.state
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
}

/**
 * Bundles the live status report, schema.json, pending manifest jobs, and active topic packages
 * into a single context payload for Gemini development sessions.
 * @param {Object=} options Optional settings: { refresh?: boolean, limit?: number }.
 * @returns {Object} Combined Gemini context payload.
 */
function getGeminiContextPayload(options) {
  const opts = options || {};
  const limit = Math.min(Math.max(Number(opts.limit) || 25, 1), 100);

  try {
    const rootFolder = resolveTargetFolder_();
    const statusPayload = getStatusReportPayload({
      refresh: Boolean(opts.refresh),
      format: 'both'
    });

    const schema = readJsonFromFolder_(rootFolder, 'schema.json');

    let pendingJobs = null;
    if (typeof getPendingJobs_ === 'function') {
      pendingJobs = getPendingJobs_(limit);
    } else {
      const manifest = readJsonFromFolder_(rootFolder, 'pipeline_manifest.json');
      const models = (manifest && manifest.models) ? manifest.models : {};
      const jobs = [];
      const keys = Object.keys(models);
      for (let i = 0; i < keys.length && jobs.length < limit; i++) {
        const mid = keys[i];
        const rec = models[mid];
        if (rec && (rec.contour_status !== 'verified' || rec.hull_status === 'pending' || rec.validation_status === 'pending')) {
          jobs.push(Object.assign({ modelId: mid }, rec));
        }
      }
      pendingJobs = { totalTracked: keys.length, returned: jobs.length, jobs: jobs };
    }

    let topicPackages = [];
    if (typeof apiLoadFile === 'function') {
      try {
        const pkgRes = apiLoadFile('topic_packages.json', 'processing');
        if (pkgRes && pkgRes.ok && pkgRes.content && Array.isArray(pkgRes.content.packages)) {
          topicPackages = pkgRes.content.packages
            .filter(function(p) {
              const st = String((p && p.status) || '').toLowerCase();
              return st.indexOf('archived') === -1 && st.indexOf('superseded') === -1;
            })
            .map(function(p) {
              return {
                topicKey: p.topicKey,
                title: p.title,
                status: p.status,
                summary: p.summary,
                openGapsOrConflicts: p.openGapsOrConflicts || []
              };
            });
        }
      } catch (_) {}
    }

    return {
      ok: true,
      generatedAt: new Date().toISOString(),
      statusReport: statusPayload,
      schema: schema,
      pendingJobs: pendingJobs,
      topicPackages: topicPackages
    };
  } catch (err) {
    return {
      ok: false,
      error: err && err.message ? err.message : String(err)
    };
  }
}

function buildStatusReportData_() {
  const rootFolder = resolveTargetFolder_();
  const now = new Date();
  const generatedAt = now.toISOString();
  const lines = [];

  lines.push('# Gun-Smith Studio — File Structure & Status Report');
  lines.push(`Generated: ${generatedAt}`);
  lines.push(`Root Folder: ${rootFolder.getName()} (${rootFolder.getUrl()})`);
  lines.push('');

  // 1. Live Cloud Run Backend Status
  const cloudRunState = fetchCloudRunHealthState_(STATUS_CONFIG.CLOUD_RUN_HEALTH_URL);
  lines.push('## 1. Live Cloud Run Status');
  lines.push(formatCloudRunHealthMarkdown_(cloudRunState));
  lines.push('');

  // 2. Recursive Drive File Tree + Stats
  const stats = { folders: 0, files: 0, totalBytes: 0, latestFile: null, latestTime: 0 };
  const treeLines = [];
  walkFolder_(rootFolder, 0, treeLines, stats);

  lines.push('## 2. Folder Summary');
  lines.push(`- **Folders:** ${stats.folders}`);
  lines.push(`- **Files:** ${stats.files}`);
  lines.push(`- **Total Size:** ${formatBytes_(stats.totalBytes)}`);
  if (stats.latestFile) {
    lines.push(`- **Most Recently Modified:** ${stats.latestFile.getName()} (${stats.latestFile.getLastUpdated().toISOString()})`);
  }
  lines.push('');

  lines.push('## 3. File Structure');
  lines.push('```text');
  lines.push(`${rootFolder.getName()}/`);
  treeLines.forEach(l => lines.push(l));
  lines.push('```');
  lines.push('');

  // 4 & 5. Apps Script Project Settings, Triggers & Script Properties
  const meta = collectAppsScriptMeta_();
  lines.push(formatAppsScriptMetaMarkdown_(meta));
  lines.push('');

  // 6. GSS Pipeline & Fidelity Summary
  const gssPipeline = collectGssPipelineState_(rootFolder);
  lines.push(formatGssPipelineMarkdown_(gssPipeline));

  const state = {
    generatedAt: generatedAt,
    rootFolder: {
      id: rootFolder.getId(),
      name: rootFolder.getName(),
      url: rootFolder.getUrl()
    },
    cloudRun: cloudRunState,
    folderSummary: {
      folders: stats.folders,
      files: stats.files,
      totalBytes: stats.totalBytes,
      totalSizeFormatted: formatBytes_(stats.totalBytes),
      mostRecentlyModified: stats.latestFile
        ? {
            name: stats.latestFile.getName(),
            updatedAt: stats.latestFile.getLastUpdated().toISOString()
          }
        : null
    },
    appsScript: meta,
    gssPipeline: gssPipeline
  };

  return {
    rootFolder: rootFolder,
    generatedAt: generatedAt,
    markdown: lines.join('\n'),
    state: state
  };
}

function resolveTargetFolder_() {
  if (STATUS_CONFIG.TARGET_FOLDER_ID) {
    return DriveApp.getFolderById(STATUS_CONFIG.TARGET_FOLDER_ID);
  }

  if (typeof CONFIG !== 'undefined' && CONFIG && CONFIG.APPS_FOLDER_ID) {
    return DriveApp.getFolderById(CONFIG.APPS_FOLDER_ID);
  }

  // Fallback: auto-locate the Gun-Smith Studio Apps folder via its saved bundle
  const hits = DriveApp.searchFiles("title contains 'gun_smith_studio_' and trashed = false");
  if (hits.hasNext()) {
    const parents = hits.next().getParents();
    if (parents.hasNext()) return parents.next();
  }

  try {
    const ssId = (typeof CONFIG !== 'undefined' && CONFIG.SPEC_SPREADSHEET_ID) ||
      PropertiesService.getScriptProperties().getProperty('CONTROL_HUB_SHEET_ID');
    if (ssId) {
      const parents = DriveApp.getFileById(ssId).getParents();
      if (parents.hasNext()) return parents.next();
    }
  } catch (e) {}

  return DriveApp.getRootFolder();
}

function walkFolder_(folder, depth, outLines, stats) {
  if (depth >= STATUS_CONFIG.MAX_DEPTH) return;

  const indent = ' '.repeat(depth + 1);

  const subFolders = [];
  const fIt = folder.getFolders();
  while (fIt.hasNext()) subFolders.push(fIt.next());
  subFolders.sort((a, b) => a.getName().localeCompare(b.getName()));

  subFolders.forEach(sf => {
    stats.folders++;
    outLines.push(`${indent}[DIR] ${sf.getName()}/`);
    walkFolder_(sf, depth + 1, outLines, stats);
  });

  const files = [];
  const it = folder.getFiles();
  while (it.hasNext()) files.push(it.next());
  files.sort((a, b) => b.getLastUpdated().getTime() - a.getLastUpdated().getTime());

  files.forEach(f => {
    stats.files++;
    const sz = f.getSize() || 0;
    stats.totalBytes += sz;

    const mod = f.getLastUpdated();
    if (mod.getTime() > stats.latestTime && f.getName() !== STATUS_CONFIG.OUTPUT_FILENAME && f.getName() !== STATUS_CONFIG.SYSTEM_MAP_FILENAME) {
      stats.latestTime = mod.getTime();
      stats.latestFile = f;
    }

    const stamp = mod.toISOString().slice(0, 16).replace('T', ' ');
    outLines.push(`${indent}- ${f.getName()} (${formatBytes_(sz)}, updated ${stamp}Z)`);
  });
}

function fetchCloudRunHealthState_(url) {
  try {
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    const code = res.getResponseCode();
    if (code !== 200) {
      return {
        url: url,
        ok: false,
        statusCode: code
      };
    }

    const data = JSON.parse(res.getContentText());
    const cad = Object.entries(data.cad || {}).filter(([, v]) => v).map(([k]) => k);
    const seg = Object.entries(data.segmentation || {}).filter(([, v]) => v).map(([k]) => k);

    return {
      url: url,
      ok: true,
      statusCode: 200,
      status: data.status,
      workers: data.workers,
      cadEngines: cad,
      segmentationEngines: seg
    };
  } catch (err) {
    return {
      url: url,
      ok: false,
      error: err.message
    };
  }
}

function formatCloudRunHealthMarkdown_(health) {
  if (!health.ok) {
    if (health.statusCode) {
      return `- **Status:** HTTP ${health.statusCode} (${health.url})`;
    }
    return `- **Status:** Unreachable (${health.error || 'Unknown error'})`;
  }

  return [
    `- **Endpoint:** ${health.url} (\`HTTP 200\`, status: \`${health.status}\`, workers: \`${health.workers}\`)`,
    `- **Active CAD Engines:** ${health.cadEngines.join(', ') || 'none'}`,
    `- **Active Vision Engines:** ${health.segmentationEngines.join(', ') || 'none'}`
  ].join('\n');
}

function fetchCloudRunHealth_(url) {
  return formatCloudRunHealthMarkdown_(fetchCloudRunHealthState_(url));
}

function collectAppsScriptMeta_() {
  let webAppUrl = 'Not deployed / unavailable';
  try {
    webAppUrl = ScriptApp.getService().getUrl() || webAppUrl;
  } catch (_) {}

  const triggers = ScriptApp.getProjectTriggers().map(t => ({
    handlerFunction: t.getHandlerFunction(),
    eventType: String(t.getEventType()),
    triggerSource: String(t.getTriggerSource())
  }));

  const props = PropertiesService.getScriptProperties().getProperties();
  const keys = Object.keys(props).sort();
  const secretRx = /(key|token|secret|pass|auth|bearer|cred)/i;
  const scriptProperties = {};

  keys.forEach(k => {
    const val = String(props[k] || '');
    scriptProperties[k] = secretRx.test(k) ? `[REDACTED — ${val.length} chars]` : val;
  });

  return {
    scriptId: ScriptApp.getScriptId(),
    timeZone: Session.getScriptTimeZone(),
    webAppUrl: webAppUrl,
    triggers: triggers,
    scriptProperties: scriptProperties
  };
}

function formatAppsScriptMetaMarkdown_(meta) {
  const out = [];

  out.push('## 4. Apps Script Project Settings & Triggers');
  out.push(`- **Script ID:** \`${meta.scriptId}\``);
  out.push(`- **Time Zone:** \`${meta.timeZone}\``);
  out.push(`- **Web App URL:** ${meta.webAppUrl}`);

  out.push(`- **Active Triggers (${meta.triggers.length}):**`);
  if (!meta.triggers.length) {
    out.push(' - None');
  } else {
    meta.triggers.forEach(t => {
      out.push(` - \`${t.handlerFunction}()\` — ${t.eventType} (${t.triggerSource})`);
    });
  }

  out.push('');
  out.push('## 5. Script Properties');

  const keys = Object.keys(meta.scriptProperties);
  if (!keys.length) {
    out.push('- None set');
  } else {
    keys.forEach(k => {
      const val = meta.scriptProperties[k];
      const display = val.startsWith('[REDACTED') ? val : `\`${val}\``;
      out.push(`- **${k}:** ${display}`);
    });
  }

  return out.join('\n');
}

function buildAppsScriptMetaSection_() {
  return formatAppsScriptMetaMarkdown_(collectAppsScriptMeta_());
}

function collectGssPipelineState_(rootFolder) {
  const indexName = (typeof CONFIG !== 'undefined' && CONFIG.INDEX_FILENAME) ? CONFIG.INDEX_FILENAME : 'index.json';
  const manifestName = (typeof CONFIG !== 'undefined' && CONFIG.MANIFEST_FILENAME) ? CONFIG.MANIFEST_FILENAME : 'pipeline_manifest.json';

  const indexData = readJsonFromFolder_(rootFolder, indexName);
  const indexSummary = {
    available: Boolean(indexData && Array.isArray(indexData.models)),
    totalModels: 0,
    byFidelity: {}
  };
  if (indexSummary.available) {
    indexSummary.totalModels = indexData.models.length;
    indexData.models.forEach(function(m) {
      const fid = String((m && m.fidelity_status) || 'unknown');
      indexSummary.byFidelity[fid] = (indexSummary.byFidelity[fid] || 0) + 1;
    });
  }

  const manifestData = readJsonFromFolder_(rootFolder, manifestName);
  const manifestSummary = {
    available: Boolean(manifestData && manifestData.models),
    totalTracked: 0,
    pendingContour: 0,
    pendingHull: 0,
    pendingValidation: 0,
    samplePendingModelIds: []
  };
  if (manifestSummary.available) {
    const modelIds = Object.keys(manifestData.models);
    manifestSummary.totalTracked = modelIds.length;
    modelIds.forEach(function(mid) {
      const rec = manifestData.models[mid] || {};
      let isPending = false;
      if (rec.contour_status !== 'verified') {
        manifestSummary.pendingContour++;
        isPending = true;
      }
      if (rec.hull_status === 'pending') {
        manifestSummary.pendingHull++;
        isPending = true;
      }
      if (rec.validation_status === 'pending') {
        manifestSummary.pendingValidation++;
        isPending = true;
      }
      if (isPending && manifestSummary.samplePendingModelIds.length < 10) {
        manifestSummary.samplePendingModelIds.push(mid);
      }
    });
  }

  let photoData = null;
  if (typeof loadPhotoDatabase === 'function') {
    try {
      photoData = loadPhotoDatabase();
    } catch (_) {}
  }
  if (!photoData) {
    photoData = readJsonFromFolder_(rootFolder, 'photo_database.json');
  }

  const photoSummary = {
    available: Boolean(photoData && photoData.models),
    totalModels: 0,
    modelsWithPhotos: 0
  };
  if (photoSummary.available) {
    const keys = Object.keys(photoData.models);
    photoSummary.totalModels = keys.length;
    keys.forEach(function(k) {
      const rec = photoData.models[k];
      if (rec && Array.isArray(rec.photos) && rec.photos.length > 0) {
        photoSummary.modelsWithPhotos++;
      }
    });
  }

  return {
    index: indexSummary,
    manifest: manifestSummary,
    photos: photoSummary
  };
}

function formatGssPipelineMarkdown_(gss) {
  const out = [];
  out.push('## 6. GSS Pipeline & Fidelity Summary');

  if (!gss.index.available) {
    out.push('- **Catalog Index (`index.json`):** Not found in root folder');
  } else {
    const fidParts = Object.keys(gss.index.byFidelity)
      .sort()
      .map(function(k) { return k + ': ' + gss.index.byFidelity[k]; });
    out.push('- **Catalog Index (`index.json`):** ' + gss.index.totalModels + ' models (' + (fidParts.join(', ') || 'none') + ')');
  }

  if (!gss.manifest.available) {
    out.push('- **Pipeline Manifest (`pipeline_manifest.json`):** Not found in root folder');
  } else {
    out.push(
      '- **Pipeline Manifest (`pipeline_manifest.json`):** ' +
      gss.manifest.totalTracked + ' tracked — pending contour: ' +
      gss.manifest.pendingContour + ', pending hull: ' +
      gss.manifest.pendingHull + ', pending validation: ' +
      gss.manifest.pendingValidation
    );
    if (gss.manifest.samplePendingModelIds.length) {
      out.push('- **Sample Pending Models:** ' + gss.manifest.samplePendingModelIds.join(', '));
    }
  }

  if (!gss.photos.available) {
    out.push('- **Photo Database (`photo_database.json`):** Not available');
  } else {
    out.push(
      '- **Photo Database (`photo_database.json`):** ' +
      gss.photos.modelsWithPhotos + ' of ' + gss.photos.totalModels + ' models have saved photos'
    );
  }

  return out.join('\n');
}

function readJsonFromFolder_(folder, filename) {
  if (!folder || !filename) return null;
  try {
    const files = folder.getFilesByName(filename);
    if (!files.hasNext()) return null;
    return JSON.parse(files.next().getBlob().getDataAsString('UTF-8'));
  } catch (_) {
    return null;
  }
}

function upsertMarkdownFile_(folder, filename, content) {
  const existing = folder.getFilesByName(filename);
  if (existing.hasNext()) {
    const file = existing.next();
    file.setContent(content);
    return file;
  }
  return folder.createFile(filename, content, MimeType.PLAIN_TEXT);
}

function upsertJsonFile_(folder, filename, obj) {
  const content = JSON.stringify(obj, null, 2);
  const existing = folder.getFilesByName(filename);
  if (existing.hasNext()) {
    const file = existing.next();
    file.setContent(content);
    return file;
  }
  return folder.createFile(filename, content, 'application/json');
}

function formatBytes_(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}
