/**
 * SmartPatchBridge — Universal All-Apps Cloud Patch Dispatcher, Webhook & Live Dashboard API
 * Drop this file into your existing "AI Memory App" Google Apps Script project.
 *
 * Replaces BOTH rclone and Termux for all GitHub-hosted apps under distantvision85-svg:
 *   1. pollPatchDrops() runs every 1 minute, finds new *.patch files in PatchUpdates,
 *      auto-resolves each target GitHub repo, uploads the patch to `smart-patch-runner/incoming/`
 *      with `[skip ci]`, and triggers per-repo parallel `workflow_dispatch` runs (with automatic
 *      fallback to `on: push` JSON manifest if Actions write scope is unavailable).
 *   2. handleSmartPatchWebhook_(payload) receives SUCCESS / FAILED callbacks from
 *      GitHub Actions, archives the patch, updates patch-error-index.json in Drive,
 *      enforces the 3-retry circuit breaker, and emails [TPH-ERROR] to wake Gemini.
 *   3. handleSmartPatchStatus_(token) & handleSmartPatchPollNow_(token) power the
 *      Patch Handler Cloud Dashboard PWA with real-time 0%-100% progress & live terminal logs.
 *
 * Required Script Properties (already configured in AI Memory App):
 *   - GITHUB_SYNC_TOKEN  (GitHub PAT with Contents: Read and write + Actions: Read and write for parallel workflow_dispatch)
 *   - APP_API_TOKEN      (Shared API & webhook secret)
 * Optional Script Properties (only if ENABLE_TELEGRAM = true):
 *   - TELEGRAM_BOT_TOKEN
 *   - TELEGRAM_CHAT_ID
 *
 * Hook into your existing doGet(e) in Api:
 *   if (e.parameter.action === 'tph_status') return handleSmartPatchStatus_(e.parameter.token);
 *   if (e.parameter.action === 'tph_poll_now') return handleSmartPatchPollNow_(e.parameter.token);
 *
 * Hook into your existing doPost(e) in Api:
 *   if (body.action === 'tph_report') return handleSmartPatchWebhook_(body);
 *   if (body.action === 'tph_poll_now') return handleSmartPatchPollNow_(body.token);
 */

const SP_CONFIG = {
  PATCH_UPDATES_FOLDER_ID: '1A6uPBog2Rj3V79Ym7XEp1ab2C4XdYxHl',
  GITHUB_OWNER: 'distantvision85-svg',
  RUNNER_REPO: 'smart-patch-runner',
  RUNNER_WORKFLOW_FILE: 'smart-patch.yml',
  USE_WORKFLOW_DISPATCH: true,
  ALERT_EMAIL: 'distantvision85@gmail.com',
  MAX_AUTO_FIX_RETRIES: 3,
  INFLIGHT_TTL_MS: 60 * 60 * 1000,
  MAX_DISPATCH_PER_POLL: 6,
  ACTIVE_POLL_MINUTES: 1,
  IDLE_POLL_MINUTES: 30,
  ACTIVE_COOLDOWN_MS: 20 * 60 * 1000, // Drop to 30-min idle polling after 20 min of quiet
  WAKE_RATE_LIMIT_SEC: 15,
  EVENT_LOG_MAX_BYTES: 7500, // Safety margin under Apps Script's 9 KB per-property limit
  ENABLE_TELEGRAM: false,
  NON_PAGES_REPOS: {
    'Ringer-Factory': { label: 'Android APK build', url: 'https://github.com/distantvision85-svg/Ringer-Factory/releases' },
    'Ultra-Amp': { label: 'Android APK build', url: 'https://github.com/distantvision85-svg/Ultra-Amp/releases' },
    'Retro-Amp': { label: 'Android APK build', url: 'https://github.com/distantvision85-svg/Retro-Amp/releases' },
    'apps-backend': { label: 'Cloud Run deploy', url: 'https://github.com/distantvision85-svg/apps-backend/actions' },
    'ai-memory-app': { label: 'Apps Script deploy', url: 'https://github.com/distantvision85-svg/ai-memory-app/actions' }
  },
  REPO_ALIASES: {
    'insulation-pro': 'Insulation-Pro',
    'insulation-pro-web': 'Insulation-Pro',
    'app-factory': 'App-Factory',
    'apps-backend': 'apps-backend',
    'ai-memory-app': 'ai-memory-app',
    'smart-patch-runner': 'smart-patch-runner',
    'ultra-amp': 'Ultra-Amp',
    'retro-amp': 'Retro-Amp',
    'gun-smith-studio': 'gun-smith-studio',
    'aegis-paws': 'Aegis-Paws',
    'bead-wizard': 'Bead-Wizard',
    'bc-agate-explorer': 'BC-Agate-Explorer',
    'distant-vision-global': 'Distant-Vision-Global',
    'multiaxis-cam': 'MultiAxis-Cam',
    'rockid-pro': 'RockID-Pro',
    'ringer-factory': 'Ringer-Factory'
  }
};

/**
 * Run this function ONCE from the Apps Script editor to create the 1-minute poller.
 */
function installSmartPatchTrigger() {
  var props = PropertiesService.getScriptProperties();
  props.setProperty('TPH_LAST_ACTIVITY_MS', String(Date.now()));
  ensurePollMode_('ACTIVE', props, 'manual install', true);
}

/**
 * Switches the pollPatchDrops time trigger between ACTIVE (1-min) and IDLE (30-min)
 * without churning triggers when already in the requested mode.
 */
function ensurePollMode_(targetMode, props, reason, forceRecreate) {
  var mode = targetMode === 'IDLE' ? 'IDLE' : 'ACTIVE';
  var currentMode = props.getProperty('TPH_POLL_MODE') || '';
  var existing = ScriptApp.getProjectTriggers().filter(function(t) {
    var fn = t.getHandlerFunction();
    return fn === 'pollPatchDrops' || fn === 'pollTermuxDrops';
  });

  if (!forceRecreate && currentMode === mode && existing.length === 1 && existing[0].getHandlerFunction() === 'pollPatchDrops') {
    return false;
  }

  existing.forEach(function(t) {
    ScriptApp.deleteTrigger(t);
  });

  var minutes = mode === 'IDLE'
    ? (SP_CONFIG.IDLE_POLL_MINUTES || 30)
    : (SP_CONFIG.ACTIVE_POLL_MINUTES || 1);

  ScriptApp.newTrigger('pollPatchDrops')
    .timeBased()
    .everyMinutes(minutes)
    .create();

  props.setProperty('TPH_POLL_MODE', mode);
  var msg = 'Switched pollPatchDrops to ' + mode + ' (' + minutes + 'm)' + (reason ? ' — ' + reason : '');
  appendEventLog_('BRIDGE', msg);
  Logger.log(msg);
  return true;
}

/**
 * Polls PatchUpdates every 1 minute and queues new *.patch files to GitHub Actions via push.
 */
function pollPatchDrops() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;

  try {
    var props = PropertiesService.getScriptProperties();
    pruneStaleInflightKeys_(props, 24 * 60 * 60 * 1000);
    var ghToken = props.getProperty('GITHUB_SYNC_TOKEN');
    if (!ghToken) throw new Error('Missing GITHUB_SYNC_TOKEN in Script Properties');

    var folder = DriveApp.getFolderById(SP_CONFIG.PATCH_UPDATES_FOLDER_ID);
    var files = folder.getFiles();

    var errorIndex = readLatestErrorIndex_(folder);
    var inflightTtlMs = SP_CONFIG.INFLIGHT_TTL_MS || (60 * 60 * 1000);
    var maxDispatch = SP_CONFIG.MAX_DISPATCH_PER_POLL || 6;
    var dispatchedCount = 0;

    // Track repos that already have an active run so same-repo patches stay sequential
    // while distinct repos dispatch in parallel on the same poll.
    var allProps = props.getProperties();
    var nowMs = Date.now();
    var inFlightRepos = {};
    for (var propKey in allProps) {
      if (propKey.indexOf('TPH_INFLIGHT_REPO_') !== 0) continue;
      var repoTs = Number(allProps[propKey]);
      if (repoTs && !isNaN(repoTs) && (nowMs - repoTs) < inflightTtlMs) {
        inFlightRepos[propKey.slice('TPH_INFLIGHT_REPO_'.length)] = true;
      }
    }

    // Collect & sort pending .patch files oldest-first so stacked same-repo patches apply in order
    var candidates = [];
    while (files.hasNext()) {
      var f = files.next();
      var fname = f.getName();
      var fmime = f.getMimeType();
      if (!fname.toLowerCase().endsWith('.patch')) continue;
      if (fmime === MimeType.GOOGLE_DOCS) continue;
      if (/^(OLD_DOC_|APPLIED_|FAILED_|IGNORED_)/i.test(fname)) continue;
      candidates.push({
        file: f,
        name: fname,
        id: f.getId(),
        createdMs: f.getDateCreated ? f.getDateCreated().getTime() : 0
      });
    }
    candidates.sort(function(a, b) {
      if (a.createdMs !== b.createdMs) return a.createdMs - b.createdMs;
      return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
    });

    for (var c = 0; c < candidates.length; c++) {
      var item = candidates[c];
      var file = item.file;
      var name = item.name;
      var fileId = item.id;
      var inflightKey = 'TPH_INFLIGHT_' + fileId;
      var inflightTs = props.getProperty(inflightKey);
      if (inflightTs && (Date.now() - Number(inflightTs)) < inflightTtlMs) {
        continue;
      }

      try {
        var parsed = parsePatchFilename_(name);
        var targetRepo = resolveTargetRepo_(parsed.slug, ghToken);
        if (!targetRepo) {
          appendEventLog_('ERROR', 'No repo matched slug "' + parsed.slug + '" for ' + name);
          props.setProperty(inflightKey, String(Date.now()));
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

        // Keep multiple patches for the same repo sequential; allow other repos to proceed in parallel
        if (inFlightRepos[targetRepo]) {
          continue;
        }

        appendEventLog_('DRIVE', 'Detected ' + name + ' (' + file.getSize() + ' B)');

        // Prevent runaway re-dispatch of the same failed patch when circuit breaker is tripped
        var repoIdx = errorIndex && errorIndex.repos ? errorIndex.repos[targetRepo] : null;
        if (repoIdx && repoIdx.circuit_breaker_tripped && repoIdx.patch_name === name) {
          appendEventLog_('BLOCKED', 'Skipping ' + name + ' -> ' + targetRepo + ' (circuit breaker tripped on this patch)');
          props.setProperty(inflightKey, String(Date.now()));
          continue;
        }

        var patchText = file.getBlob().getDataAsString('UTF-8');
        var idPrefix = fileId.slice(0, 8);
        var incomingPath = 'incoming/' + idPrefix + '-' + name;
        var jobPath = 'incoming/' + idPrefix + '.json';

        commitFileToGitHub_(
          ghToken,
          SP_CONFIG.GITHUB_OWNER,
          SP_CONFIG.RUNNER_REPO,
          incomingPath,
          patchText,
          'chore(incoming): upload ' + name + ' for ' + targetRepo + ' [skip ci]'
        );

        var dispatchMode = 'push';
        var usedWorkflowDispatch = false;
        if (SP_CONFIG.USE_WORKFLOW_DISPATCH !== false) {
          var wdResult = triggerWorkflowDispatch_(
            ghToken,
            SP_CONFIG.GITHUB_OWNER,
            SP_CONFIG.RUNNER_REPO,
            SP_CONFIG.RUNNER_WORKFLOW_FILE || 'smart-patch.yml',
            'main',
            {
              target_repo: targetRepo,
              patch_path: incomingPath,
              patch_name: name,
              version: parsed.version,
              drive_file_id: fileId
            }
          );
          if (wdResult.ok) {
            usedWorkflowDispatch = true;
            dispatchMode = 'workflow_dispatch';
          } else if (wdResult.fallback) {
            appendEventLog_('WARN', 'workflow_dispatch unavailable (HTTP ' + wdResult.code + '); falling back to push trigger for ' + name);
            dispatchMode = 'push-fallback';
          } else {
            throw new Error('GitHub workflow_dispatch failed (' + wdResult.code + '): ' + wdResult.body);
          }
        }

        if (!usedWorkflowDispatch) {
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
        }

        var dispatchedTs = String(Date.now());
        props.setProperty(inflightKey, dispatchedTs);
        props.setProperty('TPH_INFLIGHT_REPO_' + targetRepo, dispatchedTs);
        inFlightRepos[targetRepo] = true;
        props.setProperty('TPH_ACTIVE_JOB', JSON.stringify({
          file_id: fileId,
          patch_name: name,
          target_repo: targetRepo,
          version: parsed.version,
          queued_at: new Date().toISOString()
        }));
        appendEventLog_('BRIDGE', 'Queued ' + name + ' -> ' + targetRepo + ' (' + dispatchMode + ')');
        Logger.log('Queued ' + name + ' -> ' + targetRepo + ' (' + dispatchMode + ')');
        dispatchedCount++;
        if (dispatchedCount >= maxDispatch) break;
      } catch (fileErr) {
        appendEventLog_('ERROR', 'Failed to queue ' + name + ': ' + (fileErr && fileErr.message ? fileErr.message : fileErr));
        Logger.log('Failed to queue ' + name + ': ' + fileErr);
      }
    }

    // Adaptive Active / Idle trigger management
    var hasActivity = dispatchedCount > 0 || candidates.length > 0 || Object.keys(inFlightRepos).length > 0;
    if (hasActivity) {
      props.setProperty('TPH_LAST_ACTIVITY_MS', String(Date.now()));
      ensurePollMode_('ACTIVE', props, 'patch activity detected', false);
    } else {
      var lastActivityMs = Number(props.getProperty('TPH_LAST_ACTIVITY_MS') || '0');
      var cooldownMs = SP_CONFIG.ACTIVE_COOLDOWN_MS || (20 * 60 * 1000);
      if (!lastActivityMs || (Date.now() - lastActivityMs) >= cooldownMs) {
        ensurePollMode_('IDLE', props, 'no pending patches for ' + Math.round(cooldownMs / 60000) + 'm', false);
      }
    }
  } finally {
    lock.releaseLock();
  }
}

/**
 * Manual trigger endpoint for Patch Handler Dashboard ("Poll Drive Now").
 */
/**
 * Legacy alias preserved so any existing 1-minute trigger keeps working until
 * installSmartPatchTrigger() is re-run to switch the trigger to pollPatchDrops.
 */
function pollTermuxDrops() {
  return pollPatchDrops();
}

function handleSmartPatchPollNow_(token) {
  var props = PropertiesService.getScriptProperties();
  var expectedToken = props.getProperty('APP_API_TOKEN');
  if (!expectedToken || token !== expectedToken) {
    return jsonResponse_({ ok: false, error: 'Unauthorized' });
  }
  props.setProperty('TPH_LAST_ACTIVITY_MS', String(Date.now()));
  ensurePollMode_('ACTIVE', props, 'manual dashboard poll', false);
  appendEventLog_('BRIDGE', 'Manual Drive poll triggered from dashboard.');
  pollPatchDrops();
  return handleSmartPatchStatus_(token);
}

/**
 * Lightweight, rate-limited wake endpoint (GET/POST action=tph_wake or wake_and_scan).
 * Accepts no external payload and exposes no private status; only nudges SmartPatchBridge
 * to switch to ACTIVE (1m) mode and scan the owner's private PatchUpdates folder now.
 */
function handleSmartPatchWake_() {
  var cache = CacheService.getScriptCache();
  var props = PropertiesService.getScriptProperties();
  if (cache.get('TPH_WAKE_COOLDOWN')) {
    return jsonResponse_({
      ok: true,
      status: 'throttled',
      poll_mode: props.getProperty('TPH_POLL_MODE') || 'ACTIVE'
    });
  }
  cache.put('TPH_WAKE_COOLDOWN', '1', SP_CONFIG.WAKE_RATE_LIMIT_SEC || 15);
  props.setProperty('TPH_LAST_ACTIVITY_MS', String(Date.now()));
  ensurePollMode_('ACTIVE', props, 'wake_and_scan ping', false);
  appendEventLog_('BRIDGE', 'Wake-and-scan ping received; scanning PatchUpdates now.');
  pollPatchDrops();
  return jsonResponse_({
    ok: true,
    status: 'woken',
    poll_mode: props.getProperty('TPH_POLL_MODE') || 'ACTIVE'
  });
}

/**
 * Live status endpoint for Patch Handler Dashboard PWA.
 * Returns real-time 0%-100% pipeline progress, GitHub Actions steps, Drive queue,
 * error index, recent history, and rolling cloud event log.
 */
function handleSmartPatchStatus_(token) {
  var props = PropertiesService.getScriptProperties();
  var expectedToken = props.getProperty('APP_API_TOKEN');
  if (!expectedToken || token !== expectedToken) {
    return jsonResponse_({ ok: false, error: 'Unauthorized' });
  }

  var ghToken = props.getProperty('GITHUB_SYNC_TOKEN') || '';
  var folder = DriveApp.getFolderById(SP_CONFIG.PATCH_UPDATES_FOLDER_ID);

  // 1. Scan Drive PatchUpdates root for pending .patch files & newest error index
  var pending = [];
  var errorIndex = readLatestErrorIndex_(folder);
  var inflightTtlMs = SP_CONFIG.INFLIGHT_TTL_MS || (60 * 60 * 1000);
  var files = folder.getFiles();
  while (files.hasNext()) {
    var f = files.next();
    var fname = f.getName();
    if (fname === 'patch-error-index.json') continue;
    if (!fname.toLowerCase().endsWith('.patch')) continue;
    if (f.getMimeType() === MimeType.GOOGLE_DOCS) continue;
    if (/^(OLD_DOC_|APPLIED_|FAILED_|IGNORED_)/i.test(fname)) continue;
    var fid = f.getId();
    var inflightTs = props.getProperty('TPH_INFLIGHT_' + fid);
    pending.push({
      id: fid,
      name: fname,
      size: f.getSize(),
      created_at: f.getDateCreated().toISOString(),
      inflight: Boolean(inflightTs && (Date.now() - Number(inflightTs)) < inflightTtlMs)
    });
  }

  // 2. Active job metadata & recent Processed / Failed items
  var activeJob = null;
  try {
    var rawActive = props.getProperty('TPH_ACTIVE_JOB');
    if (rawActive) activeJob = JSON.parse(rawActive);
  } catch (e) {}

  var recentProcessed = listRecentSubfolderFiles_(folder, 'Processed', 8);
  var recentFailed = listRecentSubfolderFiles_(folder, 'Failed', 5);

  // 3. Query GitHub Actions runner status + live job steps
  var runnerRun = null;
  var runnerSteps = [];
  var actionsScopeMissing = false;
  if (ghToken) {
    var runInfo = fetchLatestRunnerRun_(ghToken);
    actionsScopeMissing = runInfo.scopeMissing;
    runnerRun = runInfo.run;
    runnerSteps = runInfo.steps;
  }

  // Determine most relevant target repo for GitHub Pages deploy check
  var targetRepo = (activeJob && activeJob.target_repo) ? activeJob.target_repo : '';
  if (!targetRepo && errorIndex && errorIndex.repos) {
    var latestTs = '';
    for (var rName in errorIndex.repos) {
      var rEntry = errorIndex.repos[rName];
      if (rEntry && rEntry.updated_at && rEntry.updated_at > latestTs) {
        latestTs = rEntry.updated_at;
        targetRepo = rName;
      }
    }
  }

  var pagesRun = (ghToken && targetRepo) ? fetchLatestPagesRun_(ghToken, targetRepo) : null;

  // 4. Compute exact 0% -> 100% pipeline progress
  var pipeline = computePipelineProgress_({
    pending: pending,
    activeJob: activeJob,
    runnerRun: runnerRun,
    runnerSteps: runnerSteps,
    pagesRun: pagesRun,
    targetRepo: targetRepo,
    errorIndex: errorIndex,
    recentProcessed: recentProcessed
  });

  var triggerInstalled = ScriptApp.getProjectTriggers().some(function(t) {
    var fn = t.getHandlerFunction();
    return fn === 'pollPatchDrops' || fn === 'pollTermuxDrops';
  });
  var inflightList = pending.filter(function(p) { return p.inflight; });

  return jsonResponse_({
    ok: true,
    server_time: new Date().toISOString(),
    owner: SP_CONFIG.GITHUB_OWNER,
    runner_repo: SP_CONFIG.RUNNER_REPO,
    actions_scope_missing: actionsScopeMissing,
    pipeline: pipeline,
    pending: pending,
    runner_run: runnerRun,
    runner_steps: runnerSteps,
    pages_run: pagesRun,
    error_index: errorIndex,
    recent_processed: recentProcessed,
    recent_failed: recentFailed,
    events: readEventLog_(),
    poll_mode: props.getProperty('TPH_POLL_MODE') || 'ACTIVE',
    last_activity_at: props.getProperty('TPH_LAST_ACTIVITY_MS')
      ? new Date(Number(props.getProperty('TPH_LAST_ACTIVITY_MS'))).toISOString()
      : null,
    triggerInstalled: triggerInstalled,
    inflightCount: inflightList.length,
    inflight: inflightList,
    pendingPatches: pending,
    errorIndex: errorIndex
  });
}

function computePipelineProgress_(ctx) {
  var pending = ctx.pending || [];
  var activeJob = ctx.activeJob;
  var runnerRun = ctx.runnerRun;
  var steps = ctx.runnerSteps || [];
  var pagesRun = ctx.pagesRun;
  var activePatch = (pending.length > 0 && pending[0].name)
    ? pending[0].name
    : (activeJob && activeJob.patch_name ? activeJob.patch_name : '');

  var targetRepo = ctx.targetRepo || '';
  if (pending.length > 0 && pending[0].name) {
    var parsedPending = parsePatchFilename_(pending[0].name);
    if (parsedPending && parsedPending.slug) {
      var slugKey = normalizeSlug_(parsedPending.slug);
      if (SP_CONFIG.REPO_ALIASES && SP_CONFIG.REPO_ALIASES[slugKey]) {
        targetRepo = SP_CONFIG.REPO_ALIASES[slugKey];
      } else if (!targetRepo || normalizeSlug_(targetRepo) !== slugKey) {
        targetRepo = parsedPending.slug;
      }
    }
  }
  var pagesUrl = getRepoDeployUrl_(targetRepo);

  // Case A: Runner workflow is actively queued or in_progress
  if (runnerRun && (runnerRun.status === 'queued' || runnerRun.status === 'in_progress')) {
    var totalSteps = Math.max(1, steps.length);
    var completedSteps = 0;
    var currentStep = runnerRun.status === 'queued' ? 'Queued on GitHub Actions runner...' : 'Running workflow...';
    for (var i = 0; i < steps.length; i++) {
      if (steps[i].status === 'completed') completedSteps++;
      else if (steps[i].status === 'in_progress') currentStep = steps[i].name;
    }
    var pct = runnerRun.status === 'queued'
      ? 22
      : Math.min(88, 25 + Math.round((completedSteps / totalSteps) * 63));
    return {
      state: 'running',
      percent: pct,
      stage: currentStep,
      patch_name: activePatch,
      target_repo: targetRepo,
      run_url: runnerRun.html_url || '',
      pages_url: pagesUrl
    };
  }

  // Case B: Pending patch in Drive waiting for poller or runner pickup
  if (pending.length > 0) {
    var isInflight = pending[0].inflight;
    return {
      state: 'queued',
      percent: isInflight ? 20 : 10,
      stage: isInflight ? 'Queued in smart-patch-runner (waiting for runner)' : 'Detected in PatchUpdates (waiting for 1-min poller)',
      patch_name: pending[0].name,
      target_repo: targetRepo,
      run_url: runnerRun ? runnerRun.html_url : '',
      pages_url: pagesUrl
    };
  }

  // Case C: Target repo CI/deploy workflow is actively running
  if (pagesRun && (pagesRun.status === 'queued' || pagesRun.status === 'in_progress')) {
    var nonPagesMeta = SP_CONFIG.NON_PAGES_REPOS && SP_CONFIG.NON_PAGES_REPOS[targetRepo];
    var deployStage = nonPagesMeta
      ? ('Running ' + nonPagesMeta.label + ' for ' + targetRepo + '...')
      : ('Deploying ' + targetRepo + ' to GitHub Pages...');
    return {
      state: 'deploying',
      percent: pagesRun.status === 'queued' ? 92 : 96,
      stage: deployStage,
      patch_name: activePatch,
      target_repo: targetRepo,
      run_url: pagesRun.html_url || '',
      pages_url: pagesUrl
    };
  }

  // Case D: Latest runner failed
  if (runnerRun && runnerRun.conclusion === 'failure') {
    var failedStep = 'Workflow failed';
    for (var j = 0; j < steps.length; j++) {
      if (steps[j].conclusion === 'failure') {
        failedStep = 'Failed at: ' + steps[j].name;
        break;
      }
    }
    return {
      state: 'error',
      percent: 100,
      stage: failedStep,
      patch_name: activePatch,
      target_repo: targetRepo,
      run_url: runnerRun.html_url || '',
      pages_url: pagesUrl
    };
  }

  // Case E: Clean idle / latest release live (prefer newest recentProcessed if newer than errorIndex)
  var latestRepoEntry = (ctx.errorIndex && ctx.errorIndex.repos && targetRepo) ? ctx.errorIndex.repos[targetRepo] : null;
  var livePatch = (latestRepoEntry && latestRepoEntry.patch_name) ? latestRepoEntry.patch_name : activePatch;
  var liveRepo = targetRepo;
  var latestTs = (latestRepoEntry && latestRepoEntry.updated_at) ? latestRepoEntry.updated_at : '';
  var recentProc = ctx.recentProcessed || [];
  if (recentProc.length > 0 && recentProc[0].name && (!latestTs || (recentProc[0].updated_at && recentProc[0].updated_at > latestTs))) {
    livePatch = recentProc[0].name;
    var parsedProc = parsePatchFilename_(livePatch);
    if (parsedProc && parsedProc.slug) {
      liveRepo = resolveAliasOnly_(parsedProc.slug) || parsedProc.slug;
    }
  }
  var livePagesUrl = liveRepo ? getRepoDeployUrl_(liveRepo) : pagesUrl;
  return {
    state: 'idle',
    percent: livePatch ? 100 : 0,
    stage: livePatch ? ('Live: ' + liveRepo + ' (' + livePatch + ')') : 'Idle — watching PatchUpdates',
    patch_name: livePatch,
    target_repo: liveRepo,
    run_url: runnerRun ? runnerRun.html_url : '',
    pages_url: livePagesUrl
  };
}

function fetchLatestRunnerRun_(ghToken) {
  var headers = {
    Authorization: 'Bearer ' + ghToken,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'SmartPatchBridge-GAS'
  };
  var resp = UrlFetchApp.fetch(
    'https://api.github.com/repos/' + SP_CONFIG.GITHUB_OWNER + '/' + SP_CONFIG.RUNNER_REPO + '/actions/runs?per_page=5',
    { method: 'get', headers: headers, muteHttpExceptions: true }
  );
  var code = resp.getResponseCode();
  if (code === 403 || code === 404) {
    return { scopeMissing: true, run: null, steps: [] };
  }
  if (code !== 200) {
    return { scopeMissing: false, run: null, steps: [] };
  }
  var data = JSON.parse(resp.getContentText());
  var runs = data.workflow_runs || [];
  if (!runs.length) return { scopeMissing: false, run: null, steps: [] };
  var r = runs[0];
  for (var ri = 0; ri < runs.length; ri++) {
    if (runs[ri].status === 'in_progress' || runs[ri].status === 'queued') {
      r = runs[ri];
      break;
    }
  }
  var runSummary = {
    id: r.id,
    name: r.display_title || r.name,
    status: r.status,
    conclusion: r.conclusion,
    created_at: r.created_at,
    updated_at: r.updated_at,
    html_url: r.html_url
  };

  var steps = [];
  var jobsResp = UrlFetchApp.fetch(
    'https://api.github.com/repos/' + SP_CONFIG.GITHUB_OWNER + '/' + SP_CONFIG.RUNNER_REPO + '/actions/runs/' + r.id + '/jobs',
    { method: 'get', headers: headers, muteHttpExceptions: true }
  );
  if (jobsResp.getResponseCode() === 200) {
    var jobsData = JSON.parse(jobsResp.getContentText());
    var jobs = jobsData.jobs || [];
    if (jobs.length && jobs[0].steps) {
      steps = jobs[0].steps.map(function(s) {
        return {
          number: s.number,
          name: s.name,
          status: s.status,
          conclusion: s.conclusion,
          started_at: s.started_at,
          completed_at: s.completed_at
        };
      });
    }
  }
  return { scopeMissing: false, run: runSummary, steps: steps };
}

function fetchLatestPagesRun_(ghToken, repoName) {
  var resp = UrlFetchApp.fetch(
    'https://api.github.com/repos/' + SP_CONFIG.GITHUB_OWNER + '/' + encodeURIComponent(repoName) + '/actions/runs?per_page=1',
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
  if (resp.getResponseCode() !== 200) return null;
  var runs = (JSON.parse(resp.getContentText()).workflow_runs || []);
  if (!runs.length) return null;
  var r = runs[0];
  return {
    id: r.id,
    name: r.name,
    status: r.status,
    conclusion: r.conclusion,
    head_sha: r.head_sha ? r.head_sha.slice(0, 7) : '',
    updated_at: r.updated_at,
    html_url: r.html_url
  };
}

function listRecentSubfolderFiles_(rootFolder, subName, limit) {
  var iter = rootFolder.getFoldersByName(subName);
  if (!iter.hasNext()) return [];
  var sub = iter.next();
  var out = [];
  var files = sub.getFiles();
  while (files.hasNext()) {
    var f = files.next();
    out.push({
      name: f.getName(),
      size: f.getSize(),
      updated_at: f.getLastUpdated().toISOString(),
      url: f.getUrl()
    });
  }
  out.sort(function(a, b) { return a.updated_at < b.updated_at ? 1 : -1; });
  return out.slice(0, limit || 6);
}

function appendEventLog_(tag, message) {
  try {
    var props = PropertiesService.getScriptProperties();
    var list = readEventLog_();
    list.push({
      ts: new Date().toISOString(),
      tag: tag,
      msg: String(message || '').slice(0, 240)
    });
    if (list.length > 40) list = list.slice(list.length - 40);
    var maxBytes = SP_CONFIG.EVENT_LOG_MAX_BYTES || 7500;
    var serialized = JSON.stringify(list);
    while (list.length > 1 && Utilities.newBlob(serialized, 'text/plain').getBytes().length > maxBytes) {
      list.shift();
      serialized = JSON.stringify(list);
    }
    props.setProperty('TPH_EVENT_LOG', serialized);
  } catch (e) {
    Logger.log('appendEventLog_ failed: ' + e);
  }
}

function readEventLog_() {
  try {
    var raw = PropertiesService.getScriptProperties().getProperty('TPH_EVENT_LOG');
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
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

  var lock = LockService.getScriptLock();
  var locked = lock.tryLock(15000);
  try {
    var fileId = payload.drive_file_id || '';
    if (fileId) {
      props.deleteProperty('TPH_INFLIGHT_' + fileId);
    }
    if (payload.repo) {
      props.deleteProperty('TPH_INFLIGHT_REPO_' + payload.repo);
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
      appendEventLog_('WEBHOOK', 'SUCCESS: ' + payload.repo + ' (' + payload.patch_name + ') archived to Processed.');
      if (payload.error_code !== 'SKIPPED_ALREADY_APPLIED') {
        sendSuccessEmail_(payload);
      }
      if (SP_CONFIG.ENABLE_TELEGRAM) {
        sendTelegramPing_(
          'LIVE: ' + payload.repo + ' (' + payload.patch_name + ')\n' + (payload.run_url || '')
        );
      }
      return jsonResponse_({ ok: true, handled: 'SUCCESS' });
    }

    appendEventLog_('ERROR', 'FAILED: ' + (payload.repo || 'unknown') + ' (' + (payload.error_code || 'ERROR') + ')');
    recordAndNotifyFailure_(payload);
    return jsonResponse_({ ok: true, handled: 'FAILED' });
  } finally {
    if (locked) lock.releaseLock();
  }
}

/**
 * Sends a [TPH-DONE] confirmation email via MailApp when a patch deploys cleanly.
 * Wrapped in try/catch so transient mail failures never block webhook completion.
 */
function sendSuccessEmail_(payload) {
  try {
    var repo = payload.repo || 'unknown-repo';
    var patchName = payload.patch_name || 'unknown.patch';
    var version = payload.version || '';
    var runUrl = payload.run_url || '';
    var deployUrl = getRepoDeployUrl_(repo);
    var subject = '[TPH-DONE] ' + repo + ' ' + patchName + ' (RESOLVED)';
    var body = [
      'Repository: ' + SP_CONFIG.GITHUB_OWNER + '/' + repo,
      'Patch: ' + patchName,
      version ? 'Version: ' + version : '',
      'Status: RESOLVED (archived to Processed)',
      runUrl ? 'GitHub Actions Run: ' + runUrl : '',
      deployUrl ? 'Deploy / Release: ' + deployUrl : ''
    ].filter(Boolean).join('\n');

    MailApp.sendEmail(SP_CONFIG.ALERT_EMAIL, subject, body);
  } catch (mailErr) {
    appendEventLog_('ERROR', 'Could not send [TPH-DONE] email: ' + (mailErr && mailErr.message ? mailErr.message : mailErr));
  }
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

  var tripped = entry.auto_fix_retries >= SP_CONFIG.MAX_AUTO_FIX_RETRIES;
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

function pruneStaleInflightKeys_(props, maxAgeMs) {
  var all = props.getProperties();
  var now = Date.now();
  for (var key in all) {
    if (key.indexOf('TPH_INFLIGHT_') !== 0) continue;
    var ts = Number(all[key]);
    if (!ts || isNaN(ts) || (now - ts) > maxAgeMs) {
      props.deleteProperty(key);
    }
  }
}

function parsePatchFilename_(filename) {
  var base = filename.replace(/\.patch$/i, '');
  var m = base.match(/^(.+?)-(v?\d+\.\d+(?:\.\d+)?(?:-[A-Za-z0-9.-]+)?)$/i);
  if (m) {
    return { slug: m[1], version: m[2] };
  }
  return { slug: base, version: 'unversioned' };
}

function resolveTargetRepo_(slug, ghToken) {
  var normSlug = normalizeSlug_(slug);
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
    var resp = UrlFetchApp.fetch(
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

  var sha = null;
  var existing = UrlFetchApp.fetch(url, { method: 'get', headers: headers, muteHttpExceptions: true });
  if (existing.getResponseCode() === 200) {
    sha = JSON.parse(existing.getContentText()).sha;
  }

  var payload = {
    message: message,
    content: Utilities.base64Encode(Utilities.newBlob(contentText, 'text/plain', 'file').getBytes())
  };
  if (sha) payload.sha = sha;

  var putResp = UrlFetchApp.fetch(url, {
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

function triggerWorkflowDispatch_(ghToken, owner, repo, workflowFile, ref, inputs) {
  var url = 'https://api.github.com/repos/' + owner + '/' + repo + '/actions/workflows/' + encodeURIComponent(workflowFile) + '/dispatches';
  var resp = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    headers: {
      Authorization: 'Bearer ' + ghToken,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'SmartPatchBridge-GAS'
    },
    payload: JSON.stringify({
      ref: ref || 'main',
      inputs: inputs || {}
    }),
    muteHttpExceptions: true
  });
  var code = resp.getResponseCode();
  if (code === 204 || code === 200) {
    return { ok: true, code: code };
  }
  if (code === 403 || code === 404) {
    return { ok: false, fallback: true, code: code, body: resp.getContentText() };
  }
  return { ok: false, fallback: false, code: code, body: resp.getContentText() };
}

function getRepoDeployUrl_(repoName) {
  if (!repoName) return '';
  if (SP_CONFIG.NON_PAGES_REPOS && SP_CONFIG.NON_PAGES_REPOS[repoName]) {
    return SP_CONFIG.NON_PAGES_REPOS[repoName].url;
  }
  return 'https://' + SP_CONFIG.GITHUB_OWNER + '.github.io/' + repoName + '/';
}

function resolveAliasOnly_(slug) {
  var normSlug = normalizeSlug_(slug);
  for (var alias in SP_CONFIG.REPO_ALIASES) {
    if (normalizeSlug_(alias) === normSlug) {
      return SP_CONFIG.REPO_ALIASES[alias];
    }
  }
  return null;
}

function getLatestErrorIndexFile_(folder) {
  var iter = folder.getFilesByName('patch-error-index.json');
  var latest = null;
  var latestTs = 0;
  while (iter.hasNext()) {
    var f = iter.next();
    var ts = f.getLastUpdated ? f.getLastUpdated().getTime() : 0;
    if (!latest || ts >= latestTs) {
      latest = f;
      latestTs = ts;
    }
  }
  return latest;
}

function readLatestErrorIndex_(folder) {
  var indexFile = getLatestErrorIndexFile_(folder);
  if (!indexFile) return { updated_at: '', repos: {} };
  try {
    var parsed = JSON.parse(indexFile.getBlob().getDataAsString('UTF-8'));
    if (!parsed || typeof parsed !== 'object') return { updated_at: '', repos: {} };
    if (!parsed.repos) parsed.repos = {};
    return parsed;
  } catch (e) {
    return { updated_at: '', repos: {} };
  }
}

function updateErrorIndex_(repo, update) {
  var folder = DriveApp.getFolderById(SP_CONFIG.PATCH_UPDATES_FOLDER_ID);
  var indexFile = getLatestErrorIndexFile_(folder);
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
    circuit_breaker_tripped: retries >= SP_CONFIG.MAX_AUTO_FIX_RETRIES,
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
    folder.createFile('patch-error-index.json', jsonStr, 'application/json');
  }
  return entry;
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
  UrlFetchApp.fetch('https://api.telegram.org/bot' + botToken + '/sendMessage', {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ chat_id: chatId, text: text }),
    muteHttpExceptions: true
  });
}

function jsonResponse_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}
