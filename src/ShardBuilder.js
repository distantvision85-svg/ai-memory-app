// ShardBuilder — Automated Category Shard Builder for Drive Catalogs/

const SHARD_CONFIG = {
  APPS_FOLDER_ID: (typeof CONFIG !== 'undefined' && CONFIG.APPS_FOLDER_ID)
    ? CONFIG.APPS_FOLDER_ID
    : '15YFTPMRsVYZfMTxgAp7X4P9KtGGVOTQH',
  DB_FILENAME: (typeof CONFIG !== 'undefined' && CONFIG.DB_FILENAME)
    ? CONFIG.DB_FILENAME
    : 'gun_gunstock_database.json',
  CATALOGS_SUBFOLDER_NAME: 'Catalogs',
  MANIFEST_NAME: 'shards_manifest.json'
};

function shardSlugify_(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'custom';
}

function rebuildCategoryShards() {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    const appsFolder = DriveApp.getFolderById(SHARD_CONFIG.APPS_FOLDER_ID);
    const dbFile = getNewestFileByName_(appsFolder, SHARD_CONFIG.DB_FILENAME);
    if (!dbFile) return { status: 'skipped', reason: 'missing_db' };

    const db = JSON.parse(dbFile.getBlob().getDataAsString('UTF-8'));
    const entries = Array.isArray(db.encyclopedia_entries) ? db.encyclopedia_entries : [];
    const catalogsFolder = getOrCreateSubfolder_(SHARD_CONFIG.APPS_FOLDER_ID, SHARD_CONFIG.CATALOGS_SUBFOLDER_NAME);
    const nowIso = new Date().toISOString();

    const buckets = {};
    entries.forEach(function(item) {
      const cat = String(item.category || 'Custom').trim();
      const slug = shardSlugify_(cat);
      if (!buckets[slug]) {
        buckets[slug] = { category: cat, slug: slug, entries: [] };
      }
      buckets[slug].entries.push(item);
    });

    const manifestShards = [];
    Object.keys(buckets).sort().forEach(function(slug) {
      const bucket = buckets[slug];
      bucket.entries.sort(function(a, b) {
        return String(a.model || a.id).localeCompare(String(b.model || b.id));
      });
      const filename = 'catalog_' + slug + '.json';
      writeJsonToFolder_(catalogsFolder, filename, {
        version: '5.4',
        category: bucket.category,
        slug: slug,
        updatedAt: nowIso,
        count: bucket.entries.length,
        entries: bucket.entries
      });
      manifestShards.push({
        slug: slug,
        category: bucket.category,
        filename: filename,
        count: bucket.entries.length
      });
    });

    writeJsonToFolder_(catalogsFolder, SHARD_CONFIG.MANIFEST_NAME, {
      version: '5.4',
      updatedAt: nowIso,
      totalModels: entries.length,
      shardCount: manifestShards.length,
      shards: manifestShards
    });

    let githubSync = { status: 'skipped' };
    try {
      githubSync = syncCatalogToGitHub_();
    } catch (ghErr) {
      githubSync = { status: 'error', error: ghErr.message };
    }

    return {
      status: 'rebuilt',
      totalModels: entries.length,
      shardCount: manifestShards.length,
      githubSync: githubSync
    };
  } finally {
    lock.releaseLock();
  }
}

function syncCatalogShardsIfStale_() {
  const appsFolder = DriveApp.getFolderById(SHARD_CONFIG.APPS_FOLDER_ID);
  const dbFile = getNewestFileByName_(appsFolder, SHARD_CONFIG.DB_FILENAME);
  if (!dbFile) return { status: 'skipped', reason: 'missing_db' };
  const dbUpdated = dbFile.getLastUpdated().getTime();

  const catalogsFolder = getOrCreateSubfolder_(SHARD_CONFIG.APPS_FOLDER_ID, SHARD_CONFIG.CATALOGS_SUBFOLDER_NAME);
  const manifestFile = getNewestFileByName_(catalogsFolder, SHARD_CONFIG.MANIFEST_NAME);
  const manifestUpdated = manifestFile ? manifestFile.getLastUpdated().getTime() : 0;

  if (dbUpdated > manifestUpdated) {
    return rebuildCategoryShards();
  }
  return { status: 'up_to_date' };
}

function getOrCreateSubfolder_(parentId, name) {
  const parent = DriveApp.getFolderById(parentId);
  const iter = parent.getFoldersByName(name);
  return iter.hasNext() ? iter['next']() : parent.createFolder(name);
}

function getNewestFileByName_(folder, filename) {
  const iter = folder.getFilesByName(filename);
  let newest = null;
  let newestMs = -1;
  while (iter.hasNext()) {
    const f = iter['next']();
    const ms = f.getLastUpdated().getTime();
    if (ms > newestMs) {
      newest = f;
      newestMs = ms;
    }
  }
  return newest;
}

function writeJsonToFolder_(folder, filename, obj) {
  const content = JSON.stringify(obj, null, 2);
  const existing = getNewestFileByName_(folder, filename);
  if (existing) {
    existing.setContent(content);
  } else {
    folder.createFile(filename, content, 'application/json');
  }
}

function gitBlobSha1_(utf8Text) {
  const bytes = Utilities.newBlob(utf8Text, 'application/json').getBytes();
  const header = Utilities.newBlob('blob ' + bytes.length + '\0').getBytes();
  const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_1, header.concat(bytes));
  return digest.map(function(b) {
    return ('0' + ((b + 256) % 256).toString(16)).slice(-2);
  }).join('');
}

function ghRequest_(url, token, method, payloadObj) {
  const opts = {
    method: method || 'get',
    muteHttpExceptions: true,
    headers: {
      'Authorization': 'Bearer ' + token,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ai-memory-app-apps-script'
    }
  };
  if (payloadObj !== undefined) {
    opts.contentType = 'application/json';
    opts.payload = JSON.stringify(payloadObj);
  }
  const res = UrlFetchApp.fetch(url, opts);
  const code = res.getResponseCode();
  const text = res.getContentText() || '{}';
  if (code < 200 || code >= 300) {
    throw new Error('GitHub API ' + code + ' on ' + url + ': ' + text.slice(0, 240));
  }
  return JSON.parse(text);
}

function syncCatalogToGitHub_(forceLegacy) {
  if (!forceLegacy) return { status: "delegated_to_github_actions", workflow: "build-catalog.yml" };
  const props = PropertiesService.getScriptProperties();
  const token = String(props.getProperty('GITHUB_SYNC_TOKEN') || '').trim();
  if (!token) {
    return { status: 'skipped', reason: 'missing_GITHUB_SYNC_TOKEN' };
  }

  const repo = String(props.getProperty('GITHUB_SYNC_REPO') || 'distantvision85-svg/gun-smith-studio').trim();
  const branch = String(props.getProperty('GITHUB_SYNC_BRANCH') || 'main').trim();
  const apiBase = 'https://api.github.com/repos/' + repo;

  const appsFolder = DriveApp.getFolderById(SHARD_CONFIG.APPS_FOLDER_ID);
  const syncMap = [
    { driveName: SHARD_CONFIG.DB_FILENAME, repoPath: 'data/gun_gunstock_database.json' },
    { driveName: 'index.json', repoPath: 'data/index.json' },
    { driveName: 'tag_index.json', repoPath: 'data/tag_index.json' }
  ];

  const refData = ghRequest_(apiBase + '/git/ref/heads/' + branch, token, 'get');
  const headSha = refData.object.sha;
  const commitData = ghRequest_(apiBase + '/git/commits/' + headSha, token, 'get');
  const baseTreeSha = commitData.tree.sha;
  const treeData = ghRequest_(apiBase + '/git/trees/' + baseTreeSha + '?recursive=1', token, 'get');

  const existingShas = {};
  (treeData.tree || []).forEach(function(item) {
    if (item.type === 'blob') existingShas[item.path] = item.sha;
  });

  const treeUpdates = [];
  const changedPaths = [];
  syncMap.forEach(function(entry) {
    const file = getNewestFileByName_(appsFolder, entry.driveName);
    if (!file) return;
    const content = file.getBlob().getDataAsString('UTF-8');
    const localSha = gitBlobSha1_(content);
    if (existingShas[entry.repoPath] === localSha) return;

    const blobRes = ghRequest_(apiBase + '/git/blobs', token, 'post', {
      content: content,
      encoding: 'utf-8'
    });
    treeUpdates.push({
      path: entry.repoPath,
      mode: '100644',
      type: 'blob',
      sha: blobRes.sha
    });
    changedPaths.push(entry.repoPath);
  });

  if (treeUpdates.length === 0) {
    return { status: 'up_to_date', changedFiles: 0 };
  }

  const newTree = ghRequest_(apiBase + '/git/trees', token, 'post', {
    base_tree: baseTreeSha,
    tree: treeUpdates
  });
  const newCommit = ghRequest_(apiBase + '/git/commits', token, 'post', {
    message: 'Auto-sync catalog from Drive (' + changedPaths.length + ' files)',
    tree: newTree.sha,
    parents: [headSha]
  });
  ghRequest_(apiBase + '/git/refs/heads/' + branch, token, 'patch', {
    sha: newCommit.sha,
    force: false
  });

  return {
    status: 'synced',
    commitSha: newCommit.sha.slice(0, 7),
    changedFiles: changedPaths
  };
}

function syncCatalogToGitHubNow() {
  return syncCatalogToGitHub_();
}
