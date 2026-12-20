/**
 * SmartPatchBridge — Universal All-Apps Cloud Patch Dispatcher & Webhook
 * Drop this file into your existing "AI Memory App" Google Apps Script project.
 *
 * Replaces BOTH rclone and Termux for all GitHub-hosted apps under distantvision85-svg:
 *   1. pollTermuxDrops() runs every 1 minute, finds new *.patch files in PatchUpdates,
 *      auto-resolves the target GitHub repo, commits the patch + a JSON job manifest
 *      to `smart-patch-runner/incoming/`, which automatically triggers GitHub Actions
 *      via `on: push` (no workflow_dispatch PAT scope required).
 *   2. handleSmartPatchWebhook_(payload) receives SUCCESS / FAILED callbacks from
 *      GitHub Actions, archives the patch, updates patch-error-index.json in Drive,
 *      enforces the 3-retry circuit breaker, and emails [TPH-ERROR] to wake Gemini.
 *
 * Required Script Properties (already configured in AI Memory App):
 *   - GITHUB_SYNC_TOKEN  (GitHub PAT with Contents: Read and write)
 *   - APP_API_TOKEN      (Shared webhook secret)
 * Optional Script Properties (only if ENABLE_TELEGRAM = true):
 *   - TELEGRAM_BOT_TOKEN
 *   - TELEGRAM_CHAT_ID
 *
 * Hook into your existing doPost(e) in Api:
 *   if (body.action === 'tph_report') return handleSmartPatchWebhook_(body);
 */

const SP_CONFIG = {
  PATCH_UPDATES_FOLDER_ID: '1A6uPBog2Rj3V79Ym7XEp1ab2C4XdYxHl',
  GITHUB_OWNER: 'distantvision85-svg',
  RUNNER_REPO: 'smart-patch-runner',
  ALERT_EMAIL: 'distantvision85@gmail.com',
  MAX_AUTO_FIX_RETRIES: 3,
  ENABLE_TELEGRAM: false, // Set to true if you also want Telegram push pings
  // Optional overrides when a patch prefix differs from the GitHub repo name:
  REPO_ALIASES: {
    'insulation-pro': 'Insulation-Pro',
    'insulation-pro-web': 'Insulation-Pro'
  }
};

/**
 * Run this function ONCE from the Apps Script editor to create the 1-minute poller.
 */
function installSmartPatchTrigger() {
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'pollTermuxDrops') {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger('pollTermuxDrops')
    .timeBased()
    .everyMinutes(1)
    .create();
  Logger.log('Installed 1-minute pollTermuxDrops trigger.');
}

/**
 * Polls PatchUpdates every 1 minute and queues new *.patch files to GitHub Actions via push.
 */
function pollTermuxDrops() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;

  try {
    var props = PropertiesService.getScriptProperties();
    var ghToken = props.getProperty('GITHUB_SYNC_TOKEN');
    if (!ghToken) throw new Error('Missing GITHUB_SYNC_TOKEN in Script Properties');

    pruneExpiredInflightKeys_(props);

    var folder = DriveApp.getFolderById(SP_CONFIG.PATCH_UPDATES_FOLDER_ID);
    var files = folder.getFiles();

    while (files.hasNext()) {
      var file = files.next();
      var name = file.getName();
      var mime = file.getMimeType();

      // Skip non-patch files, Google Docs conversions, and archived/ignored names
      if (!name.toLowerCase().endsWith('.patch')) continue;
      if (mime === MimeType.GOOGLE_DOCS) continue;
      if (/^(OLD_DOC_|APPLIED_|FAILED_|IGNORED_)/i.test(name)) continue;

      var fileId = file.getId();
      var inflightKey = 'TPH_INFLIGHT_' + fileId;
      var inflightTs = props.getProperty(inflightKey);
      if (inflightTs && (Date.now() - Number(inflightTs)) < 15 * 60 * 1000) {
        continue; // Already running in GitHub Actions (15-min guard)
      }

      var parsed = parsePatchFilename_(name);
      var targetRepo = resolveTargetRepo_(parsed.slug, ghToken);
      if (!targetRepo) {
        recordAndNotifyFailure_({
          repo: parsed.slug,
          patch_name: name,
          version: parsed.version,
          drive_file_id: fileId,
          error_code: 'REPO_NOT_FOUND',
          log_tail: 'No GitHub repo under ' + SP_CONFIG.GITHUB_OWNER + ' matched slug "' + parsed.slug + '". Add it to SP_CONFIG.REPO_ALIASES or match the repo name.',
          run_url: ''
        });
        continue;
      }

      var patchText = file.getBlob().getDataAsString('UTF-8');
      var idPrefix = fileId.slice(0, 8);
      var incomingPath = 'incoming/' + idPrefix + '-' + name;
      var jobPath = 'incoming/' + idPrefix + '.json';

      // 1. Commit the patch file first
      commitFileToGitHub_(
        ghToken,
        SP_CONFIG.GITHUB_OWNER,
        SP_CONFIG.RUNNER_REPO,
        incomingPath,
        patchText,
        'chore(incoming): upload ' + name + ' for ' + targetRepo + ' [skip ci]'
      );

      // 2. Commit the JSON job manifest (this push triggers smart-patch.yml automatically)
      var jobManifest = JSON.stringify({
        target_repo: targetRepo,
        patch_path: incomingPath,
        patch_name: name,
        version: parsed.version,
        drive_file_id: fileId,
        queued_at: new Date().toISOString()
      }, null, 2);

      commitFileToGitHub_(
        ghToken,
        SP_CONFIG.GITHUB_OWNER,
        SP_CONFIG.RUNNER_REPO,
        jobPath,
        jobManifest,
        'chore(queue): trigger ' + name + ' for ' + targetRepo
      );

      // 3. Mark in-flight ONLY after both commits succeed
      props.setProperty(inflightKey, String(Date.now()));
      Logger.log('Queued ' + name + ' -> ' + targetRepo);
    }
  } finally {
    lock.releaseLock();
  }
}

function pruneExpiredInflightKeys_(props) {
  var allProps = props.getProperties();
  var now = Date.now();
  var maxAgeMs = 15 * 60 * 1000;
  Object.keys(allProps).forEach(function(key) {
    if (key.indexOf('TPH_INFLIGHT_') !== 0) return;
    var ts = Number(allProps[key]);
    if (!ts || isNaN(ts) || (now - ts) >= maxAgeMs) {
      props.deleteProperty(key);
    }
  });
}

/**
 * Returns SmartPatchBridge status, in-flight jobs, pending patches, and patch-error-index.json.
 * @param {string} token Shared API token from ?token=.
 * @returns {GoogleAppsScript.Content.TextOutput} JSON response.
 */
function handleSmartPatchStatus_(token) {
  var props = PropertiesService.getScriptProperties();
  var expectedToken = props.getProperty('APP_API_TOKEN');
  if (!expectedToken || String(token || '').trim() !== expectedToken) {
    return jsonResponse_({ ok: false, error: 'Unauthorized' });
  }

  pruneExpiredInflightKeys_(props);
  var allProps = props.getProperties();
  var inflight = [];
  Object.keys(allProps).forEach(function(k) {
    if (k.indexOf('TPH_INFLIGHT_') === 0) {
      inflight.push({
        fileId: k.slice('TPH_INFLIGHT_'.length),
        startedAt: new Date(Number(allProps[k])).toISOString()
      });
    }
  });

  var folder = DriveApp.getFolderById(SP_CONFIG.PATCH_UPDATES_FOLDER_ID);
  var pendingPatches = [];
  var files = folder.getFiles();
  while (files.hasNext()) {
    var f = files.next();
    var name = f.getName();
    if (!name.toLowerCase().endsWith('.patch')) continue;
    if (f.getMimeType() === MimeType.GOOGLE_DOCS) continue;
    if (/^(OLD_DOC_|APPLIED_|FAILED_|IGNORED_)/i.test(name)) continue;
    pendingPatches.push({ id: f.getId(), name: name, updatedAt: f.getLastUpdated().toISOString() });
  }

  var indexFile = null;
  if (typeof getNewestFileByName_ === 'function') {
    indexFile = getNewestFileByName_(folder, 'patch-error-index.json');
  } else {
    var iter = folder.getFilesByName('patch-error-index.json');
    if (iter.hasNext()) indexFile = iter.next();
  }
  var errorIndex = { updated_at: '', repos: {} };
  if (indexFile) {
    try {
      errorIndex = JSON.parse(indexFile.getBlob().getDataAsString('UTF-8'));
    } catch (e) {}
  }

  var triggerInstalled = ScriptApp.getProjectTriggers().some(function(t) {
    return t.getHandlerFunction() === 'pollTermuxDrops';
  });

  return jsonResponse_({
    ok: true,
    triggerInstalled: triggerInstalled,
    inflightCount: inflight.length,
    inflight: inflight,
    pendingPatches: pendingPatches,
    errorIndex: errorIndex
  });
}

/**
 * Triggers an immediate poll of PatchUpdates via pollTermuxDrops().
 * @param {string} token Shared API token from ?token=.
 * @returns {GoogleAppsScript.Content.TextOutput} JSON response.
 */
function handleSmartPatchPollNow_(token) {
  var props = PropertiesService.getScriptProperties();
  var expectedToken = props.getProperty('APP_API_TOKEN');
  if (!expectedToken || String(token || '').trim() !== expectedToken) {
    return jsonResponse_({ ok: false, error: 'Unauthorized' });
  }

  try {
    pollTermuxDrops();
    return jsonResponse_({
      ok: true,
      polled: true,
      timestamp: new Date().toISOString()
    });
  } catch (err) {
    return jsonResponse_({
      ok: false,
      error: err && err.message ? err.message : String(err)
    });
  }
}

/**
 * Webhook handler called by GitHub Actions (via your existing doPost(e) in Api).
 */
function handleSmartPatchWebhook_(payload) {
  var props = PropertiesService.getScriptProperties();
  var expectedToken = props.getProperty('APP_API_TOKEN');
  if (!expectedToken || payload.token !== expectedToken) {
    return jsonResponse_({ ok: false, error: 'Unauthorized' });
  }

  var fileId = payload.drive_file_id || '';
  if (fileId) {
    props.deleteProperty('TPH_INFLIGHT_' + fileId);
  }

  if (payload.status === 'SUCCESS') {
    moveDriveFileToSubfolder_(fileId, 'Processed');
    updateErrorIndex_(payload.repo, {
      status: 'RESOLVED',
      patch_name: payload.patch_name,
      version: payload.version,
      run_url: payload.run_url || '',
      reset_retries: true
    });
    if (SP_CONFIG.ENABLE_TELEGRAM) {
      sendTelegramPing_(
        'LIVE: ' + payload.repo + ' (' + payload.patch_name + ')\n' + (payload.run_url || '')
      );
    }
    if (typeof generateProjectStatusReport === 'function') {
      try {
        generateProjectStatusReport();
      } catch (reportErr) {
        console.warn('Status report refresh failed after SmartPatch SUCCESS: ' + reportErr.message);
      }
    }
    return jsonResponse_({ ok: true, handled: 'SUCCESS' });
  }

  recordAndNotifyFailure_(payload);
  if (typeof generateProjectStatusReport === 'function') {
    try {
      generateProjectStatusReport();
    } catch (reportErr) {
      console.warn('Status report refresh failed after SmartPatch FAILED: ' + reportErr.message);
    }
  }
  return jsonResponse_({ ok: true, handled: 'FAILED' });
}

/**
 * Updates patch-error-index.json in PatchUpdates, enforces the 3-retry circuit breaker,
 * archives the failed patch, and sends [TPH-ERROR] via MailApp to wake Gemini.
 */
function recordAndNotifyFailure_(payload) {
  var repo = payload.repo || 'unknown-repo';
  var patchName = payload.patch_name || 'unknown.patch';
  var errorCode = payload.error_code || 'UNKNOWN_ERROR';
  var logTail = (payload.log_tail || '').slice(-3500);
  var runUrl = payload.run_url || '';

  if (payload.drive_file_id) {
    moveDriveFileToSubfolder_(payload.drive_file_id, 'Failed');
  }

  var entry = updateErrorIndex_(repo, {
    status: 'OPEN',
    patch_name: patchName,
    version: payload.version || '',
    error_code: errorCode,
    log_tail: logTail,
    run_url: runUrl,
    reset_retries: false
  });

  var tripped = entry.auto_fix_retries > SP_CONFIG.MAX_AUTO_FIX_RETRIES;
  var subjectPrefix = tripped ? '[TPH-BLOCKED]' : '[TPH-ERROR]';
  var subject = subjectPrefix + ' ' + repo + ' ' + patchName + ' (' + errorCode + ')';

  var body = [
    'Repository: ' + SP_CONFIG.GITHUB_OWNER + '/' + repo,
    'Patch: ' + patchName,
    'Error Code: ' + errorCode,
    'Auto-Fix Attempt: ' + entry.auto_fix_retries + ' / ' + SP_CONFIG.MAX_AUTO_FIX_RETRIES,
    tripped ? 'CIRCUIT BREAKER TRIPPED: Manual review required.' : 'Action: Gemini patch-auto-fixer should diagnose and upload a fixed patch to PatchUpdates.',
    runUrl ? 'GitHub Actions Run: ' + runUrl : '',
    '',
    '--- Log Tail ---',
    logTail
  ].filter(Boolean).join('\n');

  MailApp.sendEmail(SP_CONFIG.ALERT_EMAIL, subject, body);

  if (SP_CONFIG.ENABLE_TELEGRAM) {
    sendTelegramPing_(subject + '\n' + (runUrl || errorCode));
  }
}

/**
 * Parses "<slug>-v<version>.patch" or "<slug>.patch".
 */
function parsePatchFilename_(filename) {
  var base = filename.replace(/\.patch$/i, '');
  var m = base.match(/^(.+?)-(v?\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.]+)?)$/i);
  if (m) {
    return { slug: m[1], version: m[2] };
  }
  return { slug: base, version: 'unversioned' };
}

/**
 * Auto-discovers matching GitHub repo under GITHUB_OWNER (cached for 10 min).
 */
function resolveTargetRepo_(slug, ghToken) {
  var normSlug = normalizeSlug_(slug);

  // Check explicit alias overrides first
  for (var alias in SP_CONFIG.REPO_ALIASES) {
    if (normalizeSlug_(alias) === normSlug) {
      return SP_CONFIG.REPO_ALIASES[alias];
    }
  }

  var cache = CacheService.getScriptCache();
  var cached = cache.get('SP_GH_REPOS');
  var repoNames;

  if (cached) {
    repoNames = JSON.parse(cached);
  } else {
    var resp = fetchWithRetry_(
      'https://api.github.com/user/repos?per_page=100&affiliation=owner&sort=updated',
      {
        method: 'get',
        headers: {
          Authorization: 'Bearer ' + ghToken,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'SmartPatchBridge-GAS'
        },
        muteHttpExceptions: true
      }
    );
    if (resp.getResponseCode() !== 200) {
      throw new Error('GitHub repo list failed (' + resp.getResponseCode() + '): ' + resp.getContentText());
    }
    var list = JSON.parse(resp.getContentText());
    repoNames = list.map(function(r) { return r.name; });
    cache.put('SP_GH_REPOS', JSON.stringify(repoNames), 600);
  }

  for (var i = 0; i < repoNames.length; i++) {
    if (normalizeSlug_(repoNames[i]) === normSlug) {
      return repoNames[i];
    }
  }
  return null;
}

function normalizeSlug_(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function commitFileToGitHub_(ghToken, owner, repo, path, contentText, message) {
  var url = 'https://api.github.com/repos/' + owner + '/' + repo + '/contents/' + encodeURI(path);
  var headers = {
    Authorization: 'Bearer ' + ghToken,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'SmartPatchBridge-GAS'
  };

  // Check if file already exists to grab its SHA
  var sha = null;
  var existing = fetchWithRetry_(url, { method: 'get', headers: headers, muteHttpExceptions: true });
  if (existing.getResponseCode() === 200) {
    sha = JSON.parse(existing.getContentText()).sha;
  }

  var payload = {
    message: message,
    content: Utilities.base64Encode(Utilities.newBlob(contentText, 'text/plain', 'patch').getBytes())
  };
  if (sha) payload.sha = sha;

  var putResp = fetchWithRetry_(url, {
    method: 'put',
    contentType: 'application/json',
    headers: headers,
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });
  var code = putResp.getResponseCode();
  if (code !== 200 && code !== 201) {
    throw new Error('GitHub commit failed (' + code + '): ' + putResp.getContentText());
  }
}

function fetchWithRetry_(url, options, maxAttempts) {
  var attempts = maxAttempts || 3;
  var lastErr = null;
  for (var attempt = 1; attempt <= attempts; attempt++) {
    try {
      var resp = UrlFetchApp.fetch(url, options);
      var code = resp.getResponseCode();
      if (code === 429) {
        var headers = resp.getHeaders() || {};
        var retryAfter = Number(headers['Retry-After'] || headers['retry-after']) || (attempt * 2);
        console.warn('Rate limited (' + url + '). Retrying in ' + retryAfter + 's...');
        Utilities.sleep(retryAfter * 1000);
        continue;
      }
      if (code >= 500 && attempt < attempts) {
        console.warn('Server error ' + code + ' (' + url + '). Attempt ' + attempt + ' retrying...');
        Utilities.sleep(Math.pow(2, attempt) * 1000);
        continue;
      }
      return resp;
    } catch (e) {
      lastErr = e;
      if (attempt < attempts) {
        console.warn('Fetch error (' + url + ') attempt ' + attempt + ': ' + e.message);
        Utilities.sleep(Math.pow(2, attempt) * 1000);
      }
    }
  }
  throw lastErr || new Error('UrlFetchApp failed after ' + attempts + ' attempts: ' + url);
}

function updateErrorIndex_(repo, update) {
  var lock = LockService.getScriptLock();
  var acquired = !lock.hasLock();
  if (acquired) lock.waitLock(10000);
  try {
    var folder = DriveApp.getFolderById(SP_CONFIG.PATCH_UPDATES_FOLDER_ID);
    var indexFile = null;
    if (typeof getNewestFileByName_ === 'function') {
      indexFile = getNewestFileByName_(folder, 'patch-error-index.json');
    } else {
      var iter = folder.getFilesByName('patch-error-index.json');
      if (iter.hasNext()) indexFile = iter.next();
    }
    var data = { updated_at: '', repos: {} };

    if (indexFile) {
      try {
        data = JSON.parse(indexFile.getBlob().getDataAsString('UTF-8'));
        if (!data.repos) data.repos = {};
      } catch (e) {
        data = { updated_at: '', repos: {} };
      }
    }

    var prev = data.repos[repo] || { auto_fix_retries: 0 };
    var retries = update.reset_retries ? 0 : (prev.auto_fix_retries || 0) + 1;

    var entry = {
      status: update.status,
      patch_name: update.patch_name || prev.patch_name || '',
      version: update.version || prev.version || '',
      error_code: update.error_code || '',
      auto_fix_retries: retries,
      circuit_breaker_tripped: retries > SP_CONFIG.MAX_AUTO_FIX_RETRIES,
      run_url: update.run_url || '',
      log_tail: update.log_tail || '',
      updated_at: new Date().toISOString()
    };

    data.updated_at = entry.updated_at;
    data.repos[repo] = entry;

    var jsonStr = JSON.stringify(data, null, 2);
    if (indexFile) {
      indexFile.setContent(jsonStr);
    } else {
      folder.createFile('patch-error-index.json', jsonStr, MimeType.PLAIN_TEXT);
    }
    return entry;
  } finally {
    if (acquired) lock.releaseLock();
  }
}

function moveDriveFileToSubfolder_(fileId, subfolderName) {
  if (!fileId) return;
  try {
    var root = DriveApp.getFolderById(SP_CONFIG.PATCH_UPDATES_FOLDER_ID);
    var subIter = root.getFoldersByName(subfolderName);
    var sub = subIter.hasNext() ? subIter.next() : root.createFolder(subfolderName);
    DriveApp.getFileById(fileId).moveTo(sub);
  } catch (e) {
    Logger.log('Could not move file ' + fileId + ': ' + e);
  }
}

function sendTelegramPing_(text) {
  var props = PropertiesService.getScriptProperties();
  var botToken = props.getProperty('TELEGRAM_BOT_TOKEN');
  var chatId = props.getProperty('TELEGRAM_CHAT_ID');
  if (!botToken || !chatId) return;
  try {
    UrlFetchApp.fetch('https://api.telegram.org/bot' + botToken + '/sendMessage', {
      method: 'post',
      contentType: 'application/json',
      payload: JSON.stringify({ chat_id: chatId, text: text }),
      muteHttpExceptions: true
    });
  } catch (e) {
    console.warn('Telegram ping failed: ' + e.message);
  }
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

