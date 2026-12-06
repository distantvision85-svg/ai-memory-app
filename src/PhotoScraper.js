// PhotoScraper.gs — Automated Web Photo Scraper & Drive Photo Database for AI Memory App
// Add this file to your AI Memory App Apps Script project and wire the 3 cases into Api.gs:
//   case 'scrapeModelPhotos': return scrapeModelPhotos(body);
//   case 'scrapePendingModelPhotos': return scrapePendingModelPhotos(body.appId, body.maxModels);
//   case 'getPhotoDatabase': return { ok: true, database: loadPhotoDatabase() };

function testScrapeM95M() {
  const res = scrapeModelPhotos({ modelName: 'Steyr M95M', maxSave: 4 });
  Logger.log(JSON.stringify(res));
  return res;
}

function runBatchPhotoScrape() {
  const res = scrapePendingModelPhotos('gun-smith-studio', 5);
  Logger.log(JSON.stringify(res));
  return res;
}

function getPhotoDatabaseFile(createIfMissing) {
  const refsFolder = resolveTargetFolder('processing', 'gun-smith-studio-refs', true);
  const files = refsFolder.getFilesByName('photo_database.json');
  if (files.hasNext()) return files.next();
  if (!createIfMissing) return null;
  const initDb = { schemaVersion: '1.0', updatedAt: new Date().toISOString(), models: {} };
  return refsFolder.createFile('photo_database.json', JSON.stringify(initDb, null, 2), MimeType.PLAIN_TEXT);
}

function loadPhotoDatabase() {
  try {
    const f = getPhotoDatabaseFile(true);
    return JSON.parse(f.getBlob().getDataAsString() || '{"models":{}}');
  } catch (e) {
    return { schemaVersion: '1.0', models: {} };
  }
}

function savePhotoDatabase(db) {
  if (!db || typeof db !== 'object') db = loadPhotoDatabase();
  db.updatedAt = new Date().toISOString();
  const f = getPhotoDatabaseFile(true);
  f.setContent(JSON.stringify(db, null, 2));
  return { ok: true, fileId: f.getId(), viewUrl: f.getUrl(), modelCount: Object.keys(db.models || {}).length };
}

function scrapeModelPhotos(params) {
  const modelName = String((params && (params.modelName || params.modelKey)) || '').trim();
  if (!modelName) return { ok: false, error: 'modelName is required' };
  const modelKey = modelName.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const maxSave = Math.min(Math.max(Number(params && params.maxSave) || 4, 1), 10);
  const query = modelName + ' rifle side profile';

  const candidates = [];
  const seenUrls = {};
  const addCandidate = function(url, source, title) {
    if (!url || seenUrls[url]) return;
    if (!/\.(jpe?g|png|webp)(\?|$)/i.test(url) && source !== 'tavily') return;
    seenUrls[url] = true;
    candidates.push({ url: url, source: source, title: title || modelName });
  };

  // 1. Tavily Image Search (uses existing TAVILY_API_KEY Script Property)
  try {
    const tavilyKey = PropertiesService.getScriptProperties().getProperty('TAVILY_API_KEY');
    if (tavilyKey) {
      const tResp = UrlFetchApp.fetch('https://api.tavily.com/search', {
        method: 'post',
        contentType: 'application/json',
        muteHttpExceptions: true,
        payload: JSON.stringify({
          api_key: tavilyKey,
          query: query,
          search_depth: 'basic',
          include_images: true,
          max_results: 5
        })
      });
      if (tResp.getResponseCode() === 200) {
        const tJson = JSON.parse(tResp.getContentText() || '{}');
        (tJson.images || []).forEach(function(im) {
          const u = typeof im === 'string' ? im : (im && im.url);
          addCandidate(u, 'tavily', modelName);
        });
      }
    }
  } catch (e) {}

  // 2. Wikimedia Commons Image Search API
  try {
    const wmUrl = 'https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrnamespace=6&gsrsearch=' +
      encodeURIComponent(modelName + ' rifle') + '&gsrlimit=8&prop=imageinfo&iiprop=url|mime|size&format=json';
    const wResp = UrlFetchApp.fetch(wmUrl, {
      muteHttpExceptions: true,
      headers: { 'User-Agent': 'AIMemoryPhotoBot/1.0' }
    });
    if (wResp.getResponseCode() === 200) {
      const wJson = JSON.parse(wResp.getContentText() || '{}');
      const pages = (wJson.query && wJson.query.pages) ? Object.values(wJson.query.pages) : [];
      pages.forEach(function(p) {
        const info = (p.imageinfo && p.imageinfo[0]) || null;
        if (info && info.url && /^image\/(jpeg|png|webp)$/i.test(info.mime || '') && (info.width || 0) >= 400) {
          addCandidate(info.url, 'wikimedia', p.title || modelName);
        }
      });
    }
  } catch (e) {}

  const refsRoot = resolveTargetFolder('processing', 'gun-smith-studio-refs', true);
  const subIt = refsRoot.getFoldersByName(modelKey);
  const modelDir = subIt.hasNext() ? subIt.next() : refsRoot.createFolder(modelKey);

  const savedPhotos = [];
  for (let i = 0; i < candidates.length && savedPhotos.length < maxSave; i++) {
    const c = candidates[i];
    try {
      const imgResp = UrlFetchApp.fetch(c.url, {
        muteHttpExceptions: true,
        followRedirects: true,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; AIMemoryBot/1.0)' }
      });
      if (imgResp.getResponseCode() !== 200) continue;
      const blob = imgResp.getBlob();
      const ct = String(blob.getContentType() || '');
      if (!ct.startsWith('image/')) continue;
      const ext = ct.includes('png') ? 'png' : (ct.includes('webp') ? 'webp' : 'jpg');
      const fname = modelKey + '_' + (savedPhotos.length + 1) + '.' + ext;
      blob.setName(fname);
      const existing = modelDir.getFilesByName(fname);
      while (existing.hasNext()) existing.next().setTrashed(true);
      const f = modelDir.createFile(blob);
      savedPhotos.push({
        fileId: f.getId(),
        fileName: fname,
        viewUrl: f.getUrl(),
        sourceUrl: c.url,
        source: c.source,
        scrapedAt: new Date().toISOString()
      });
    } catch (e) {}
  }

  const db = loadPhotoDatabase();
  db.models = db.models || {};
  db.models[modelKey] = {
    modelKey: modelKey,
    modelName: modelName,
    updatedAt: new Date().toISOString(),
    photos: savedPhotos
  };
  const dbSave = savePhotoDatabase(db);

  return {
    ok: true,
    modelKey: modelKey,
    modelName: modelName,
    candidatesFound: candidates.length,
    savedCount: savedPhotos.length,
    photos: savedPhotos,
    photoDbUrl: dbSave.viewUrl
  };
}

function scrapePendingModelPhotos(appId, maxModels) {
  const startMs = Date.now();
  const targetApp = appId || 'gun-smith-studio';
  const cap = Math.min(Math.max(Number(maxModels) || 3, 1), 10);
  const listRes = apiListModels('processing', targetApp);
  if (!listRes.ok || !listRes.models.length) {
    return { ok: true, processed: 0, results: [], message: 'No model files found.' };
  }
  const db = loadPhotoDatabase();
  const existing = db.models || {};
  const pending = listRes.models.filter(function(m) {
    const rec = existing[m.modelKey];
    return !rec || !Array.isArray(rec.photos) || rec.photos.length === 0;
  }).slice(0, cap);

  const results = [];
  for (let i = 0; i < pending.length; i++) {
    if (Date.now() - startMs > MAX_EXECUTION_MS) break;
    const m = pending[i];
    const r = scrapeModelPhotos({ modelKey: m.modelKey, modelName: m.modelName || m.modelKey, maxSave: 3 });
    results.push({ modelKey: m.modelKey, ok: Boolean(r.ok), savedCount: r.savedCount || 0 });
    Utilities.sleep(300);
  }
  logToChangeLog('Photo Scrape (' + targetApp + ')', results.length + ' Models', results.map(function(x) { return x.modelKey + ' (' + x.savedCount + ')'; }).join(', ') || 'None');
  return { ok: true, processed: results.length, results: results };
}