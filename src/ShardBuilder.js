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

    return {
      status: 'rebuilt',
      totalModels: entries.length,
      shardCount: manifestShards.length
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
