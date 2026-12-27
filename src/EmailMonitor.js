var EMAIL_MONITOR_PROP_SEEN = 'EMAIL_MONITOR_SEEN_IDS';
var EMAIL_MONITOR_TAB = 'Email Activity';
var EMAIL_MONITOR_MAX_PER_RUN = 6;
var EMAIL_MONITOR_SEEN_LIMIT = 150;
var EMAIL_MONITOR_SEEN_MAX_BYTES = 7500; // Safety margin under Apps Script's 9 KB per-property limit

function setupEmailMonitorTrigger() {
  var removed = 0;
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === 'pollNewEmails') { ScriptApp.deleteTrigger(t); removed++; }
  });
  ScriptApp.newTrigger('pollNewEmails').timeBased().everyMinutes(5).create();
  if (typeof logToChangeLog === 'function') logToChangeLog('Email Monitor', 'Active', '5-min pollNewEmails trigger installed (replaced ' + removed + ').');
  return { ok: true, intervalMinutes: 5, replaced: removed };
}

function saveSeenEmailIds_(props, seenList) {
  var deduped = [];
  var seen = {};
  for (var i = 0; i < seenList.length; i++) {
    var id = String(seenList[i] || '').trim();
    if (!id || seen[id]) continue;
    seen[id] = true;
    deduped.push(id);
  }
  if (deduped.length > EMAIL_MONITOR_SEEN_LIMIT) {
    deduped = deduped.slice(-EMAIL_MONITOR_SEEN_LIMIT);
  }
  var serialized = JSON.stringify(deduped);
  while (deduped.length > 0 && Utilities.newBlob(serialized, 'text/plain').getBytes().length > EMAIL_MONITOR_SEEN_MAX_BYTES) {
    var dropCount = Math.max(1, Math.floor(deduped.length * 0.1));
    deduped = deduped.slice(dropCount);
    serialized = JSON.stringify(deduped);
  }
  props.setProperty(EMAIL_MONITOR_PROP_SEEN, serialized);
  return { count: deduped.length, bytes: Utilities.newBlob(serialized, 'text/plain').getBytes().length };
}

function pollNewEmails(maxCount) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    return { ok: true, skipped: true, reason: 'lock_busy' };
  }
  try {
    var limit = Math.min(Math.max(Number(maxCount) || EMAIL_MONITOR_MAX_PER_RUN, 1), 15);
    var props = PropertiesService.getScriptProperties();
    var seenList = [];
    try { seenList = JSON.parse(props.getProperty(EMAIL_MONITOR_PROP_SEEN) || '[]'); } catch (e) {}
    if (!Array.isArray(seenList)) seenList = [];
    var seenMap = {};
    seenList.forEach(function(id) { seenMap[id] = true; });

    var threads = GmailApp.search('in:inbox newer_than:2d -category:promotions -category:social -from:notifications@github.com -subject:"[TPH-ERROR]" -subject:"[TPH-BLOCKED]"', 0, 20);
    var processed = [], notified = 0;

    for (var t = 0; t < threads.length && processed.length < limit; t++) {
      var msgs = threads[t].getMessages();
      if (!msgs || !msgs.length) continue;
      var msg = msgs[msgs.length - 1], msgId = msg.getId();
      if (seenMap[msgId]) continue;

      var rec = {
        messageId: msgId,
        threadId: threads[t].getId(),
        threadUrl: 'https://mail.google.com/mail/u/0/#inbox/' + threads[t].getId(),
        dateIso: msg.getDate().toISOString(),
        from: msg.getFrom() || '',
        subject: msg.getSubject() || '(No Subject)',
        bodyExcerpt: String(msg.getPlainBody() || '').replace(/\s+/g, ' ').trim().slice(0, 2500)
      };
      var info = analyzeEmailWithGemini_(rec);
      storeEmailActivityRow_(rec, info);
      if (info.importance === 'critical' || info.importance === 'high') {
        saveEmailUpdateReport_(rec, info);
        if (sendEmailUpdatePush_(rec, info)) notified++;
      }
      seenList.push(msgId);
      seenMap[msgId] = true;
      processed.push({ subject: rec.subject, from: rec.from, importance: info.importance, category: info.category });
    }
    var seenStats = saveSeenEmailIds_(props, seenList);
    return {
      ok: true,
      checkedThreads: threads.length,
      processedCount: processed.length,
      notifiedCount: notified,
      seenStoredCount: seenStats.count,
      seenStoredBytes: seenStats.bytes,
      items: processed
    };
  } finally {
    lock.releaseLock();
  }
}

function analyzeEmailWithGemini_(rec) {
  var fb = { importance: 'normal', category: 'other', matchingTopic: '', summary: rec.subject, actionItems: [] };
  if (typeof callGeminiGenerate !== 'function') return fb;
  var prompt = 'Analyze this email and return ONLY JSON: {"importance":"critical|high|normal|low","category":"finance|legal|work|dev|orders|personal|other","matchingTopic":"project/case or empty","summary":"1-2 concise sentences","actionItems":["next step"]}.\nMark bank overdrafts, security alerts, legal/tribunal notices, or broken deploys high/critical; newsletters/social low.\nFrom: ' + rec.from + '\nDate: ' + rec.dateIso + '\nSubject: ' + rec.subject + '\nBody: ' + rec.bodyExcerpt;
  var gen = callGeminiGenerate(prompt, { maxOutputTokens: 450, responseMimeType: 'application/json' });
  if (!gen || !gen.ok || !gen.text) return fb;
  try {
    var p = JSON.parse(gen.text);
    return {
      importance: String(p.importance || 'normal').toLowerCase(),
      category: String(p.category || 'other').toLowerCase(),
      matchingTopic: String(p.matchingTopic || '').trim(),
      summary: String(p.summary || rec.subject).trim(),
      actionItems: Array.isArray(p.actionItems) ? p.actionItems : []
    };
  } catch (e) { return fb; }
}

function storeEmailActivityRow_(rec, info) {
  var cfg = getConfig();
  if (!cfg || !cfg.sheetId) return;
  var ss = SpreadsheetApp.openById(cfg.sheetId);
  var sh = ss.getSheetByName(EMAIL_MONITOR_TAB) || ss.insertSheet(EMAIL_MONITOR_TAB);
  if (sh.getLastRow() === 0) {
    sh.appendRow(['Timestamp', 'Message ID', 'From', 'Subject', 'Category', 'Importance', 'Topic', 'Summary', 'Action Items', 'Thread URL']);
    sh.setFrozenRows(1);
  }
  sh.appendRow([rec.dateIso, rec.messageId, rec.from, rec.subject, info.category, info.importance, info.matchingTopic, info.summary, (info.actionItems || []).join(' | '), rec.threadUrl]);
}

function saveEmailUpdateReport_(rec, info) {
  try {
    if (typeof apiSaveFile === 'function') {
      var slug = (typeof slugifyTopicKey === 'function') ? slugifyTopicKey(rec.subject).slice(0, 40) : 'email_update';
      var md = ['# Email Update Report: ' + rec.subject, '- **Received:** ' + rec.dateIso, '- **From:** ' + rec.from, '- **Importance:** ' + info.importance.toUpperCase() + ' (' + info.category + ')', '- **Topic:** ' + (info.matchingTopic || 'General'), '- **Thread:** ' + rec.threadUrl, '', '## Summary', info.summary, '', '## Action Items', (info.actionItems && info.actionItems.length) ? info.actionItems.map(function(a) { return '- ' + a; }).join('\n') : '- None'].join('\n');
      apiSaveFile(rec.dateIso.slice(0, 10) + '_' + slug + '.md', md, 'processing', 'email-reports', false, 'text/markdown');
    }
    if (typeof logToChangeLog === 'function') logToChangeLog('Email Alert (' + info.importance + ')', info.category, rec.subject + ' — ' + info.summary);
  } catch (e) { Logger.log('saveEmailUpdateReport_ error: ' + e.message); }
}

function sendEmailUpdatePush_(rec, info) {
  var title = '[' + info.importance.toUpperCase() + '] ' + rec.subject.slice(0, 80);
  var body = 'From: ' + rec.from + '\n' + info.summary + ((info.actionItems && info.actionItems.length) ? '\nNext: ' + info.actionItems.join('; ') : '');
  if (typeof sendPhonePushNotification_ === 'function') {
    var r = sendPhonePushNotification_(title, body, info.importance === 'critical' ? 'urgent' : 'high', rec.threadUrl);
    if (r && r.ok) return true;
  }
  var props = PropertiesService.getScriptProperties();
  var topic = (props.getProperty('NTFY_TOPIC') || '').trim();
  var token = (props.getProperty('NTFY_TOKEN') || '').trim();
  if (props.getProperty('NTFY_ENABLED') === 'false' || !topic) return false;
  try {
    var resp = UrlFetchApp.fetch('https://ntfy.sh/' + encodeURIComponent(topic), {
      method: 'post',
      payload: body,
      headers: {
        'Title': title,
        'Priority': info.importance === 'critical' ? 'urgent' : 'high',
        'Tags': info.category === 'finance' ? 'bank' : (info.category === 'dev' ? 'warning' : 'envelope'),
        'Click': rec.threadUrl,
        ...(token ? { 'Authorization': 'Bearer ' + token } : {})
      },
      muteHttpExceptions: true
    });
    var code = resp.getResponseCode();
    if (code >= 200 && code < 300) return true;
    Logger.log('ntfy push returned HTTP ' + code + ': ' + resp.getContentText().slice(0, 200));
    return false;
  } catch (e) { Logger.log('ntfy push failed: ' + e.message); return false; }
}
