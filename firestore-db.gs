// Clean Firestore REST API database layer for KCH Team Analytics (Fase 1).
// All internal helpers end with '_' so browser google.script.run cannot invoke them.

var KCH_FIRESTORE_PROJECT_ID_ = 'kch-team-analytics-production';
var KCH_FIRESTORE_PROP_READ_ENABLED_ = 'KCH_FIRESTORE_READ_ENABLED';
var KCH_FIRESTORE_PROP_DIRTY_ = 'KCH_FIRESTORE_DIRTY_TABLES';
var KCH_FIRESTORE_SYSTEM_DOC_ = '_kch_system/connection_check';
var KCH_FIRESTORE_DIRTY_DOC_ = '_kch_system/dirty';
var KCH_FIRESTORE_AUTH_ROSTER_DOC_ = '_kch_auth/roster';
var KCH_FIRESTORE_SESSION_COL_ = '_kch_sessions';
var KCH_FIRESTORE_MANIFEST_DOC_ = 'kch_meta/manifest';
var KCH_FIRESTORE_TABLE_COL_ = 'kch_tables';
var KCH_FIRESTORE_CHUNK_BYTES_ = 350000;
var KCH_FS_REQ_CACHE_ = null;

var KCH_FS_SYNC_TABLES_ = [
  'PRODUCTS',
  'PRICE_MASTER',
  'DISTRIBUTORS',
  'SALES',
  'INVENTORY',
  'SETTINGS',
  'HOLIDAYS',
  'FILES',
  'KCH_NEWS',
  'WEEKLY_MEETINGS',
  'TODAY_PLAN',
  'VISIT_PHOTOS',
  'ATTENDANCE',
  'SALES_TRANSACTIONS',
  'ACTIVITY_LOGS',
  '_KCH_OPERATIONS'
];

var KCH_FS_API_WRITE_MAP_ = {
  saveSalesTransaction: ['SALES_TRANSACTIONS', 'INVENTORY', 'ACTIVITY_LOGS'],
  editSalesTransaction: ['SALES_TRANSACTIONS', 'INVENTORY', 'ACTIVITY_LOGS'],
  saveSalesPhotoUpload: ['ATTENDANCE', 'VISIT_PHOTOS', 'ACTIVITY_LOGS'],
  saveStockPickup: ['INVENTORY', 'ACTIVITY_LOGS'],
  saveSalesCashDeposit: ['ACTIVITY_LOGS'],
  saveTodayPlan: ['TODAY_PLAN', 'ACTIVITY_LOGS'],
  archiveTodayPlan: ['TODAY_PLAN', 'ACTIVITY_LOGS'],
  saveWeeklyMeeting: ['WEEKLY_MEETINGS', 'ACTIVITY_LOGS'],
  archiveWeeklyMeeting: ['WEEKLY_MEETINGS', 'ACTIVITY_LOGS'],
  saveKchNewsArticle: ['KCH_NEWS', 'ACTIVITY_LOGS'],
  archiveKchNewsArticle: ['KCH_NEWS', 'ACTIVITY_LOGS'],
  saveMasterRecord: ['SALES', 'PRODUCTS', 'PRICE_MASTER', 'DISTRIBUTORS', 'HOLIDAYS', 'FILES', 'SETTINGS', 'INVENTORY', 'ACTIVITY_LOGS'],
  saveOperationalChange: ['_KCH_OPERATIONS', 'SALES_TRANSACTIONS', 'INVENTORY', 'ACTIVITY_LOGS'],
  saveBackupRestore: KCH_FS_SYNC_TABLES_,
  logClientActivity: ['ACTIVITY_LOGS']
};

function fsProjectId_() {
  if (typeof isKchProduction_ !== 'function' || !isKchProduction_()) {
    throw new Error('ACCESS_DENIED: Firestore hanya diaktifkan pada proyek Apps Script Production.');
  }
  var cfg = typeof getFirebaseWebConfig_ === 'function' ? getFirebaseWebConfig_() : null;
  var projectId = cfg && cfg.projectId ? String(cfg.projectId).trim() : '';
  if (projectId !== KCH_FIRESTORE_PROJECT_ID_) {
    throw new Error('Project Firebase Production belum terkonfirmasi.');
  }
  return projectId;
}

function fsRequireAdminProduction_() {
  var active = Session.getActiveUser().getEmail();
  var effective = Session.getEffectiveUser().getEmail();
  if (typeof isKchProduction_ !== 'function' || !isKchProduction_() ||
      normalizeKey_(active) !== normalizeKey_(KCH_BOOTSTRAP_ADMIN_EMAIL_) ||
      normalizeKey_(effective) !== normalizeKey_(KCH_BOOTSTRAP_ADMIN_EMAIL_)) {
    throw new Error('ACCESS_DENIED: Jalankan dari editor Apps Script Production dengan akun Admin utama.');
  }
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss || ss.getId() !== getKchSpreadsheetId_()) {
    throw new Error('Spreadsheet Production yang terikat belum terkonfirmasi.');
  }
  fsProjectId_();
  return ss;
}

function fsBaseUrl_() {
  return 'https://firestore.googleapis.com/v1/projects/' + fsProjectId_() + '/databases/(default)/documents';
}

function fsDocPath_(relPath) {
  var clean = String(relPath || '').replace(/^\/+|\/+$/g, '');
  if (!clean || clean.indexOf('..') >= 0) {
    throw new Error('Path dokumen Firestore tidak valid.');
  }
  return 'projects/' + fsProjectId_() + '/databases/(default)/documents/' + clean;
}

function fsEncodeValue_(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { nullValue: null };
    if (Math.floor(value) === value && Math.abs(value) <= 9007199254740991) {
      return { integerValue: String(value) };
    }
    return { doubleValue: value };
  }
  if (typeof value === 'string') return { stringValue: value };
  if (Object.prototype.toString.call(value) === '[object Date]') {
    return { stringValue: Utilities.formatDate(value, TIMEZONE, 'yyyy-MM-dd HH:mm:ss') };
  }
  if (Array.isArray(value)) {
    return { arrayValue: { values: value.map(fsEncodeValue_) } };
  }
  if (typeof value === 'object') {
    return { mapValue: { fields: fsEncodeFields_(value) } };
  }
  return { stringValue: String(value) };
}

function fsEncodeFields_(obj) {
  var fields = {};
  var keys = Object.keys(obj || {});
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    if (obj[key] !== undefined) fields[key] = fsEncodeValue_(obj[key]);
  }
  return fields;
}

function fsDecodeValue_(fv) {
  if (!fv || typeof fv !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(fv, 'nullValue')) return null;
  if (Object.prototype.hasOwnProperty.call(fv, 'booleanValue')) return Boolean(fv.booleanValue);
  if (Object.prototype.hasOwnProperty.call(fv, 'integerValue')) return Number(fv.integerValue);
  if (Object.prototype.hasOwnProperty.call(fv, 'doubleValue')) return Number(fv.doubleValue);
  if (Object.prototype.hasOwnProperty.call(fv, 'stringValue')) return String(fv.stringValue);
  if (Object.prototype.hasOwnProperty.call(fv, 'timestampValue')) return String(fv.timestampValue);
  if (Object.prototype.hasOwnProperty.call(fv, 'arrayValue')) {
    var arr = fv.arrayValue && Array.isArray(fv.arrayValue.values) ? fv.arrayValue.values : [];
    return arr.map(fsDecodeValue_);
  }
  if (Object.prototype.hasOwnProperty.call(fv, 'mapValue')) {
    return fsDecodeFields_(fv.mapValue && fv.mapValue.fields ? fv.mapValue.fields : {});
  }
  return null;
}

function fsDecodeFields_(fields) {
  var out = {};
  var keys = Object.keys(fields || {});
  for (var i = 0; i < keys.length; i++) {
    out[keys[i]] = fsDecodeValue_(fields[keys[i]]);
  }
  return out;
}

function fsFormatError_(status, bodyText) {
  var reason = '';
  var errStatus = '';
  try {
    var parsed = JSON.parse(bodyText || '{}');
    var err = parsed && parsed.error ? parsed.error : {};
    errStatus = err.status ? String(err.status) : '';
    var details = Array.isArray(err.details) ? err.details : [];
    for (var i = 0; i < details.length; i++) {
      if (details[i] && details[i]['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' && details[i].reason) {
        reason = String(details[i].reason);
        break;
      }
    }
  } catch (ignored) {}

  var codeTag = reason && /^[A-Z0-9_]+$/.test(reason) ? reason : (/^[A-Z0-9_]+$/.test(errStatus) ? errStatus : '');
  if (codeTag === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT') {
    return 'Firestore HTTP ' + status + ' (ACCESS_TOKEN_SCOPE_INSUFFICIENT): Izin OAuth Datastore belum aktif. Pastikan appsscript.json sudah berisi scope datastore, Simpan, lalu jalankan ulang untuk menyetujui izin.';
  }
  if (codeTag === 'SERVICE_DISABLED') {
    return 'Firestore HTTP ' + status + ' (SERVICE_DISABLED): Cloud Firestore API belum aktif di project ' + KCH_FIRESTORE_PROJECT_ID_ + ' atau Apps Script belum ditautkan ke project GCP yang benar.';
  }
  if (status === 403) {
    return 'Firestore HTTP 403' + (codeTag ? ' (' + codeTag + ')' : '') + ': Akun Admin belum memiliki izin akses Firestore atau project GCP Apps Script belum ditautkan ke ' + KCH_FIRESTORE_PROJECT_ID_ + '.';
  }
  if (status === 404) {
    return 'Firestore HTTP 404' + (codeTag ? ' (' + codeTag + ')' : '') + ': Database (default) Firestore belum dibuat di Firebase Console project ' + KCH_FIRESTORE_PROJECT_ID_ + '.';
  }
  return 'Firestore HTTP ' + status + (codeTag ? ' (' + codeTag + ')' : '');
}

function fsFetch_(url, method, payload, allow404) {
  var token = ScriptApp.getOAuthToken();
  var opts = {
    method: method || 'get',
    headers: { Authorization: 'Bearer ' + token },
    muteHttpExceptions: true,
    followRedirects: false
  };
  if (payload !== undefined && payload !== null) {
    opts.contentType = 'application/json';
    opts.payload = JSON.stringify(payload);
  }
  var res = UrlFetchApp.fetch(url, opts);
  var status = res.getResponseCode();
  var text = res.getContentText();
  if (allow404 && status === 404) return null;
  if (status < 200 || status >= 300) {
    throw new Error(fsFormatError_(status, text));
  }
  return text ? JSON.parse(text) : {};
}

function fsGetDoc_(relPath) {
  var clean = String(relPath || '').replace(/^\/+|\/+$/g, '');
  var doc = fsFetch_(fsBaseUrl_() + '/' + clean, 'get', null, true);
  if (!doc) return null;
  return fsDecodeFields_(doc.fields || {});
}

function fsSetDoc_(relPath, data) {
  var clean = String(relPath || '').replace(/^\/+|\/+$/g, '');
  var body = { fields: fsEncodeFields_(data || {}) };
  var doc = fsFetch_(fsBaseUrl_() + '/' + clean, 'patch', body, false);
  return fsDecodeFields_(doc && doc.fields ? doc.fields : {});
}

function fsDeleteDoc_(relPath) {
  var clean = String(relPath || '').replace(/^\/+|\/+$/g, '');
  fsFetch_(fsBaseUrl_() + '/' + clean, 'delete', null, true);
}

function fsBatchGetDocs_(relPaths) {
  var list = Array.isArray(relPaths) ? relPaths : [];
  var result = {};
  if (!list.length) return result;
  var pathToRel = {};
  var chunkSize = 100;
  for (var start = 0; start < list.length; start += chunkSize) {
    var slice = list.slice(start, start + chunkSize);
    var docNames = [];
    for (var i = 0; i < slice.length; i++) {
      var rel = String(slice[i] || '').replace(/^\/+|\/+$/g, '');
      var full = fsDocPath_(rel);
      pathToRel[full] = rel;
      docNames.push(full);
    }
    var items = fsFetch_(fsBaseUrl_() + ':batchGet', 'post', { documents: docNames }, false);
    if (Array.isArray(items)) {
      for (var j = 0; j < items.length; j++) {
        var item = items[j];
        if (item && item.found && item.found.name) {
          var foundRel = pathToRel[item.found.name];
          if (foundRel) result[foundRel] = fsDecodeFields_(item.found.fields || {});
        } else if (item && item.missing) {
          var missingRel = pathToRel[item.missing];
          if (missingRel) result[missingRel] = null;
        }
      }
    }
  }
  return result;
}

function fsCommitWrites_(writes) {
  var list = Array.isArray(writes) ? writes : [];
  if (!list.length) return 0;
  var chunkSize = 400;
  var total = 0;
  for (var start = 0; start < list.length; start += chunkSize) {
    var slice = list.slice(start, start + chunkSize);
    fsFetch_(fsBaseUrl_() + ':commit', 'post', { writes: slice }, false);
    total += slice.length;
  }
  return total;
}

function fsReadEnabled_() {
  if (typeof isKchProduction_ !== 'function' || !isKchProduction_()) return false;
  var props = PropertiesService.getScriptProperties();
  return !!(props && props.getProperty(KCH_FIRESTORE_PROP_READ_ENABLED_) === '1');
}

function fsByteLength_(text) {
  var str = String(text || '');
  if (typeof Utilities !== 'undefined' && Utilities && typeof Utilities.newBlob === 'function') {
    return Utilities.newBlob(str, 'text/plain', 'size.txt').getBytes().length;
  }
  return str.length * 2;
}

function fsStripInternalRow_(row, headers) {
  var clean = {};
  var keys = headers && headers.length ? headers : Object.keys(row || {});
  for (var i = 0; i < keys.length; i++) {
    var k = keys[i];
    if (!k || k.charAt(0) === '_') continue;
    clean[k] = row && row[k] !== undefined ? row[k] : '';
  }
  return clean;
}

function fsTableHash_(headers, rows) {
  return txHash_(JSON.stringify({ headers: headers || [], rows: rows || [] }));
}

function fsChunkRows_(rows, maxBytes) {
  var limit = maxBytes || KCH_FIRESTORE_CHUNK_BYTES_;
  var list = Array.isArray(rows) ? rows : [];
  var fullJson = JSON.stringify(list);
  if (fsByteLength_(fullJson) <= limit) {
    return { inline: fullJson, chunks: [] };
  }
  var chunks = [];
  var current = [];
  var currentBytes = 2; // "[]"
  for (var i = 0; i < list.length; i++) {
    var itemJson = JSON.stringify(list[i]);
    var itemBytes = fsByteLength_(itemJson) + (current.length ? 1 : 0);
    if (current.length && currentBytes + itemBytes > limit) {
      chunks.push(JSON.stringify(current));
      current = [list[i]];
      currentBytes = 2 + fsByteLength_(itemJson);
    } else {
      current.push(list[i]);
      currentBytes += itemBytes;
    }
  }
  if (current.length) chunks.push(JSON.stringify(current));
  return { inline: '', chunks: chunks };
}

function fsGetDirtyTables_() {
  var props = PropertiesService.getScriptProperties();
  var raw = props ? props.getProperty(KCH_FIRESTORE_PROP_DIRTY_) : '';
  if (!raw) return {};
  try {
    var parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      var map = {};
      for (var i = 0; i < parsed.length; i++) map[parsed[i]] = true;
      return map;
    }
  } catch (ignored) {}
  return {};
}

function fsSaveDirtyMap_(map) {
  var props = PropertiesService.getScriptProperties();
  if (!props) return;
  var keys = Object.keys(map || {}).filter(function(k) { return !!map[k]; }).sort();
  if (!keys.length) props.deleteProperty(KCH_FIRESTORE_PROP_DIRTY_);
  else props.setProperty(KCH_FIRESTORE_PROP_DIRTY_, JSON.stringify(keys));
  if (typeof isKchProduction_ === 'function' && isKchProduction_()) {
    try {
      fsSetDoc_(KCH_FIRESTORE_DIRTY_DOC_, {
        dirty_json: JSON.stringify(keys),
        updated_at: Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss')
      });
    } catch (ignored) {}
  }
}

function fsBuildAuthRoster_() {
  var sheet = typeof getAccessSheet_ === 'function' ? getAccessSheet_(false) : null;
  var admins = [];
  var guest = null;
  var sales = [];
  if (sheet && sheet.getLastRow() >= 2) {
    var rows = accessRows_(sheet);
    var dispCol = typeof accessDisplayNameColumn_ === 'function' ? accessDisplayNameColumn_(sheet, false) : 0;
    var dispValues = dispCol ? sheet.getRange(2, dispCol, rows.length, 1).getDisplayValues() : null;
    rows.forEach(function(row, idx) {
      var email = String(row[0] || '').trim().toLowerCase();
      var uid = String(row[1] || '').trim();
      var role = normalizeKey_(row[3]);
      var status = normalizeKey_(row[4]);
      if (role !== 'ADMIN' || !email) return;
      var primary = email === KCH_BOOTSTRAP_ADMIN_EMAIL_;
      var branch = !primary && typeof isBranchAdminRow_ === 'function' && isBranchAdminRow_(sheet, idx + 2, row) && email !== KCH_GUEST_EMAIL_;
      if (!primary && !branch) return;
      var disp = dispValues && dispValues[idx] ? String(dispValues[idx][0] || '').trim() : '';
      admins.push({
        email: email,
        uid: uid,
        role: 'ADMIN',
        status: status,
        display_name: disp,
        sales_id: String(row[2] || '').trim(),
        can_manage_accounts: primary
      });
    });
    if (typeof guestCredential_ === 'function' && typeof guestRevision_ === 'function') {
      var g = guestCredential_();
      if (g) {
        guest = {
          status: g.status,
          username: g.username || '',
          ready: typeof guestCredentialReady_ === 'function' ? !!guestCredentialReady_(g) : false,
          revision: guestRevision_(g)
        };
      }
    }
    if (typeof salesCredentials_ === 'function' && typeof salesCredentialRevision_ === 'function') {
      salesCredentials_(sheet).forEach(function(c) {
        sales.push({
          sales_id: String(c.salesId || '').trim(),
          status: c.status,
          username: c.username || '',
          ready: typeof salesCredentialReady_ === 'function' ? !!salesCredentialReady_(c) : false,
          revision: salesCredentialRevision_(c)
        });
      });
    }
  }
  return {
    version: 1,
    updated_at: Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss'),
    roster_json: JSON.stringify({ admins: admins, guest: guest, sales: sales })
  };
}

function fsSyncAuthRosterSafe_() {
  if (typeof isKchProduction_ !== 'function' || !isKchProduction_()) return;
  try {
    fsSetDoc_(KCH_FIRESTORE_AUTH_ROSTER_DOC_, fsBuildAuthRoster_());
  } catch (ignored) {}
}

function fsMirrorSessionSafe_(tokenHash, sessionData) {
  if (typeof isKchProduction_ !== 'function' || !isKchProduction_()) return;
  if (!tokenHash || !/^[a-f0-9]{64}$/.test(tokenHash)) return;
  try {
    fsSetDoc_(KCH_FIRESTORE_SESSION_COL_ + '/' + tokenHash, sessionData || {});
  } catch (ignored) {}
}

function fsDeleteSessionSafe_(tokenHash) {
  if (typeof isKchProduction_ !== 'function' || !isKchProduction_()) return;
  if (!tokenHash || !/^[a-f0-9]{64}$/.test(tokenHash)) return;
  try {
    fsDeleteDoc_(KCH_FIRESTORE_SESSION_COL_ + '/' + tokenHash);
  } catch (ignored) {}
}

function fsMarkDirtyTables_(tableNames) {
  var map = fsGetDirtyTables_();
  (tableNames || []).forEach(function(name) {
    if (KCH_FS_SYNC_TABLES_.indexOf(name) >= 0) map[name] = true;
  });
  fsSaveDirtyMap_(map);
}

function fsClearDirtyTables_(tableNames) {
  var map = fsGetDirtyTables_();
  (tableNames || []).forEach(function(name) { delete map[name]; });
  fsSaveDirtyMap_(map);
}

function fsReadRawTableFromSheets_(tableName, sharedCtx, sharedMeta) {
  if (tableName === '_KCH_OPERATIONS') {
    var ctx = sharedCtx || { id: getKchSpreadsheet_().getId(), token: ScriptApp.getOAuthToken() };
    var meta = sharedMeta || txMetadata_(ctx);
    if (!meta[KCH_OPERATIONS_]) return { headers: KCH_OPERATION_HEADERS_.slice(), rows: [] };
    var rawOps = txRead_(ctx, [KCH_OPERATIONS_])[KCH_OPERATIONS_];
    var parsedOps = txTable_(KCH_OPERATIONS_, rawOps, KCH_OPERATION_HEADERS_, true);
    return {
      headers: parsedOps.headers,
      rows: parsedOps.rows.map(function(r) { return fsStripInternalRow_(r, parsedOps.headers); })
    };
  }

  if (['SALES_TRANSACTIONS', 'ATTENDANCE'].indexOf(tableName) >= 0 &&
      typeof archiveEnabled_ === 'function' && archiveEnabled_()) {
    var hCtx = sharedCtx || { id: getKchSpreadsheet_().getId(), token: ScriptApp.getOAuthToken() };
    var hMeta = sharedMeta || txMetadata_(hCtx);
    if (tableName === 'SALES_TRANSACTIONS' && !hMeta[tableName]) {
      throw new Error('Sumber SALES_TRANSACTIONS tidak ditemukan; sinkronisasi ditahan.');
    }
    var readNames = [tableName, KCH_ARCHIVE_ROWS_].filter(function(n) { return !!hMeta[n]; });
    var rawHist = readNames.length ? txRead_(hCtx, readNames) : {};
    var merged = archiveMergeTable_(
      tableName,
      rawHist[tableName] || [],
      rawHist[KCH_ARCHIVE_ROWS_] || [KCH_ARCHIVE_SCHEMAS_[KCH_ARCHIVE_ROWS_]]
    );
    var tbl = txTable_(tableName, merged, [], false);
    return {
      headers: tbl.headers,
      rows: tbl.rows.map(function(r) { return fsStripInternalRow_(r, tbl.headers); })
    };
  }

  if (tableName === 'HOLIDAYS') {
    var ss = getKchSpreadsheet_();
    var candidates = ['HOLIDAYS', 'HARI_LIBUR', 'LIBUR'];
    var chosen = 'HOLIDAYS';
    for (var i = 0; i < candidates.length; i++) {
      var sh = ss.getSheetByName(candidates[i]);
      if (sh && sh.getLastRow() > 1) {
        chosen = candidates[i];
        break;
      }
    }
    return readRawActiveSheetData_(chosen);
  }

  return readRawActiveSheetData_(tableName);
}

function fsBuildTableWrites_(tableName, tableData, nowWib) {
  var headers = Array.isArray(tableData && tableData.headers) ? tableData.headers : [];
  var rows = Array.isArray(tableData && tableData.rows) ? tableData.rows : [];
  var hash = fsTableHash_(headers, rows);
  var chunked = fsChunkRows_(rows, KCH_FIRESTORE_CHUNK_BYTES_);
  var metaDoc = {
    table: tableName,
    headers: headers,
    row_count: rows.length,
    chunk_count: chunked.chunks.length,
    rows_json: chunked.inline,
    hash: hash,
    updated_at: nowWib,
    schema_version: 1
  };
  var writes = [{
    update: {
      name: fsDocPath_(KCH_FIRESTORE_TABLE_COL_ + '/' + tableName),
      fields: fsEncodeFields_(metaDoc)
    }
  }];
  for (var i = 0; i < chunked.chunks.length; i++) {
    writes.push({
      update: {
        name: fsDocPath_(KCH_FIRESTORE_TABLE_COL_ + '/' + tableName + '__c' + i),
        fields: fsEncodeFields_({
          table: tableName,
          chunk_index: i,
          rows_json: chunked.chunks[i],
          updated_at: nowWib
        })
      }
    });
  }
  return {
    writes: writes,
    summary: {
      rows: rows.length,
      chunks: chunked.chunks.length,
      hash: hash,
      updated_at: nowWib
    }
  };
}

function fsDecodeTableFromDocs_(tableName, docMap) {
  var metaRel = KCH_FIRESTORE_TABLE_COL_ + '/' + tableName;
  var meta = docMap[metaRel];
  if (!meta || meta.table !== tableName || !Array.isArray(meta.headers)) return null;
  var chunkCount = Number(meta.chunk_count || 0);
  var rows = [];
  if (chunkCount === 0) {
    rows = meta.rows_json ? JSON.parse(meta.rows_json) : [];
  } else {
    for (var i = 0; i < chunkCount; i++) {
      var chunkDoc = docMap[metaRel + '__c' + i];
      if (!chunkDoc || typeof chunkDoc.rows_json !== 'string') return null;
      var part = JSON.parse(chunkDoc.rows_json);
      if (!Array.isArray(part)) return null;
      rows = rows.concat(part);
    }
  }
  if (!Array.isArray(rows) || rows.length !== Number(meta.row_count || 0)) return null;
  return {
    headers: meta.headers.slice(),
    rows: rows,
    hash: String(meta.hash || ''),
    updatedAt: String(meta.updated_at || '')
  };
}

function fsPreloadTables_(tableNames) {
  if (!fsReadEnabled_()) return;
  if (!KCH_FS_REQ_CACHE_) KCH_FS_REQ_CACHE_ = Object.create(null);
  var dirty = fsGetDirtyTables_();
  var needed = [];
  var seen = Object.create(null);
  (tableNames || []).forEach(function(name) {
    if (KCH_FS_SYNC_TABLES_.indexOf(name) < 0) return;
    if (dirty[name] || seen[name] || Object.prototype.hasOwnProperty.call(KCH_FS_REQ_CACHE_, name)) return;
    seen[name] = true;
    needed.push(name);
  });
  if (!needed.length) return;
  try {
    var rels = needed.map(function(name) { return KCH_FIRESTORE_TABLE_COL_ + '/' + name; });
    var docs = fsBatchGetDocs_(rels);
    var chunkRels = [];
    needed.forEach(function(name) {
      var metaRel = KCH_FIRESTORE_TABLE_COL_ + '/' + name;
      var meta = docs[metaRel];
      var count = meta ? Number(meta.chunk_count || 0) : 0;
      for (var i = 0; i < count; i++) chunkRels.push(metaRel + '__c' + i);
    });
    if (chunkRels.length) {
      var chunkDocs = fsBatchGetDocs_(chunkRels);
      Object.keys(chunkDocs).forEach(function(k) { docs[k] = chunkDocs[k]; });
    }
    needed.forEach(function(name) {
      var decoded = fsDecodeTableFromDocs_(name, docs);
      KCH_FS_REQ_CACHE_[name] = decoded; // null means fallback to Sheets
    });
  } catch (err) {
    // Graceful fallback: leave uncached so callers fall back to Google Sheets seamlessly.
  }
}

function fsCloneRows_(rows) {
  return (rows || []).map(function(r) {
    var copy = {};
    var keys = Object.keys(r || {});
    for (var i = 0; i < keys.length; i++) copy[keys[i]] = r[keys[i]];
    return copy;
  });
}

function fsReadTableForApp_(tableName, applyAuth) {
  if (!fsReadEnabled_()) return null;
  if (KCH_FS_SYNC_TABLES_.indexOf(tableName) < 0) return null;
  if (fsGetDirtyTables_()[tableName]) return null;
  if (!KCH_FS_REQ_CACHE_ || !Object.prototype.hasOwnProperty.call(KCH_FS_REQ_CACHE_, tableName)) {
    fsPreloadTables_([tableName]);
  }
  var entry = KCH_FS_REQ_CACHE_ ? KCH_FS_REQ_CACHE_[tableName] : null;
  if (!entry) return null;
  var clonedRows = fsCloneRows_(entry.rows);
  return {
    headers: entry.headers.slice(),
    rows: applyAuth === false ? clonedRows : filterAuthorizedRows_(tableName, clonedRows)
  };
}

function fsSyncTablesSafe_(tableNames) {
  if (typeof isKchProduction_ !== 'function' || !isKchProduction_()) return;
  var dirty = fsGetDirtyTables_();
  var combined = [];
  var seen = Object.create(null);
  (tableNames || []).concat(Object.keys(dirty)).forEach(function(name) {
    if (KCH_FS_SYNC_TABLES_.indexOf(name) < 0 || seen[name]) return;
    seen[name] = true;
    combined.push(name);
  });
  if (!combined.length) return;

  var nowWib = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
  var sharedCtx = null;
  var sharedMeta = null;
  try {
    sharedCtx = { id: getKchSpreadsheet_().getId(), token: ScriptApp.getOAuthToken() };
    sharedMeta = txMetadata_(sharedCtx);
  } catch (ignored) {}

  var synced = [];
  var failed = [];
  combined.forEach(function(name) {
    try {
      var rawTable = fsReadRawTableFromSheets_(name, sharedCtx, sharedMeta);
      var built = fsBuildTableWrites_(name, rawTable, nowWib);
      fsCommitWrites_(built.writes);
      synced.push(name);
      if (KCH_FS_REQ_CACHE_) {
        KCH_FS_REQ_CACHE_[name] = {
          headers: rawTable.headers.slice(),
          rows: rawTable.rows,
          hash: built.summary.hash,
          updatedAt: nowWib
        };
      }
    } catch (err) {
      failed.push(name);
    }
  });
  if (synced.length) fsClearDirtyTables_(synced);
  if (failed.length) fsMarkDirtyTables_(failed);
}

function fsSyncAfterApiWrite_(method, result) {
  var targets = KCH_FS_API_WRITE_MAP_[method];
  if (!targets || !targets.length) return;
  if (result && result.success === false) return;
  fsSyncTablesSafe_(targets);
}

// 1. Verify read + write connectivity from Apps Script Production to Firestore.
function cekKoneksiFirestore() {
  fsRequireAdminProduction_();
  var nowWib = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
  var probe = {
    status: 'OK',
    checked_at: nowWib,
    source: 'apps_script_production',
    schema_version: 1
  };
  fsSetDoc_(KCH_FIRESTORE_SYSTEM_DOC_, probe);
  var readBack = fsGetDoc_(KCH_FIRESTORE_SYSTEM_DOC_);
  if (!readBack || readBack.status !== 'OK' || readBack.checked_at !== nowWib) {
    throw new Error('Dokumen uji Firestore tidak terbaca kembali dengan benar.');
  }
  var result = {
    ok: true,
    status: 'FIRESTORE_CONNECTED',
    project: KCH_FIRESTORE_PROJECT_ID_,
    document: KCH_FIRESTORE_SYSTEM_DOC_,
    checkedAt: nowWib
  };
  console.log(JSON.stringify(result));
  return result;
}

// 2. One-click full sync from Production Google Sheets to Firestore (safe & idempotent).
function sinkronkanSheetsKeFirestore() {
  var ss = fsRequireAdminProduction_();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    throw new Error('Sistem sedang memproses transaksi lain. Tunggu beberapa detik lalu jalankan ulang.');
  }
  try {
    var startMs = Date.now();
    var ctx = { id: ss.getId(), token: ScriptApp.getOAuthToken() };
    var meta = txMetadata_(ctx);
    if (meta[KCH_TX_REQUEST_SHEET_] && txHasPending_(txReceipts_(ctx, meta))) {
      throw new Error('Ada jurnal transaksi PENDING. Selesaikan atau periksa Monitor Admin sebelum sinkronisasi penuh.');
    }
    var nowWib = Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
    var manifestTables = {};
    var counts = {};
    var totalRows = 0;

    KCH_FS_SYNC_TABLES_.forEach(function(name) {
      var rawTable = fsReadRawTableFromSheets_(name, ctx, meta);
      var built = fsBuildTableWrites_(name, rawTable, nowWib);
      fsCommitWrites_(built.writes);
      manifestTables[name] = built.summary;
      counts[name] = built.summary.rows;
      totalRows += built.summary.rows;
    });

    fsSetDoc_(KCH_FIRESTORE_MANIFEST_DOC_, {
      version: 1,
      project: KCH_FIRESTORE_PROJECT_ID_,
      table_count: KCH_FS_SYNC_TABLES_.length,
      total_rows: totalRows,
      updated_at: nowWib,
      tables_json: JSON.stringify(manifestTables)
    });
    fsSyncAuthRosterSafe_();
    fsClearDirtyTables_(KCH_FS_SYNC_TABLES_);

    var result = {
      ok: true,
      status: 'FIRESTORE_SYNC_OK',
      project: KCH_FIRESTORE_PROJECT_ID_,
      tableCount: KCH_FS_SYNC_TABLES_.length,
      totalRows: totalRows,
      durationMs: Date.now() - startMs,
      syncedAt: nowWib,
      counts: counts
    };
    console.log(JSON.stringify(result));
    return result;
  } finally {
    lock.releaseLock();
  }
}

// 3. Compare every synced table (row count + exact SHA-256 hash) between Sheets and Firestore.
function bandingkanSheetsDanFirestore() {
  var ss = fsRequireAdminProduction_();
  var ctx = { id: ss.getId(), token: ScriptApp.getOAuthToken() };
  var meta = txMetadata_(ctx);
  var rels = KCH_FS_SYNC_TABLES_.map(function(name) { return KCH_FIRESTORE_TABLE_COL_ + '/' + name; });
  var fsDocs = fsBatchGetDocs_(rels);
  var chunkRels = [];
  KCH_FS_SYNC_TABLES_.forEach(function(name) {
    var rel = KCH_FIRESTORE_TABLE_COL_ + '/' + name;
    var count = fsDocs[rel] ? Number(fsDocs[rel].chunk_count || 0) : 0;
    for (var i = 0; i < count; i++) chunkRels.push(rel + '__c' + i);
  });
  if (chunkRels.length) {
    var extra = fsBatchGetDocs_(chunkRels);
    Object.keys(extra).forEach(function(k) { fsDocs[k] = extra[k]; });
  }

  var dirty = fsGetDirtyTables_();
  var mismatches = [];
  var summary = {};
  KCH_FS_SYNC_TABLES_.forEach(function(name) {
    var sheetData = fsReadRawTableFromSheets_(name, ctx, meta);
    var sheetHash = fsTableHash_(sheetData.headers, sheetData.rows);
    var fsTable = fsDecodeTableFromDocs_(name, fsDocs);
    var fsHash = fsTable ? fsTableHash_(fsTable.headers, fsTable.rows) : '';
    var match = !!(fsTable && !dirty[name] && fsTable.rows.length === sheetData.rows.length && fsHash === sheetHash);
    summary[name] = {
      sheetRows: sheetData.rows.length,
      firestoreRows: fsTable ? fsTable.rows.length : -1,
      match: match,
      dirty: !!dirty[name]
    };
    if (!match) mismatches.push(name);
  });

  var result = {
    ok: mismatches.length === 0,
    status: mismatches.length === 0 ? 'PARITY_100_PERCENT_MATCH' : 'PARITY_MISMATCH',
    readEnabled: fsReadEnabled_(),
    mismatchCount: mismatches.length,
    mismatches: mismatches,
    tables: summary
  };
  console.log(JSON.stringify(result));
  return result;
}

// 4. Turn ON fast Firestore reads ONLY after verifying 100% parity with Sheets.
function aktifkanBacaFirestore() {
  fsRequireAdminProduction_();
  var parity = bandingkanSheetsDanFirestore();
  if (!parity.ok) {
    throw new Error('Aktivasi ditahan: data belum cocok 100% pada tabel ' + parity.mismatches.join(', ') + '. Jalankan sinkronkanSheetsKeFirestore terlebih dahulu.');
  }
  PropertiesService.getScriptProperties().setProperty(KCH_FIRESTORE_PROP_READ_ENABLED_, '1');
  var result = {
    ok: true,
    status: 'FIRESTORE_READ_ENABLED',
    project: KCH_FIRESTORE_PROJECT_ID_,
    verifiedTables: KCH_FS_SYNC_TABLES_.length
  };
  console.log(JSON.stringify(result));
  return result;
}

// 5. Instant 1-second rollback back to Google Sheets reads.
function nonaktifkanBacaFirestore() {
  fsRequireAdminProduction_();
  PropertiesService.getScriptProperties().setProperty(KCH_FIRESTORE_PROP_READ_ENABLED_, '0');
  var result = {
    ok: true,
    status: 'FIRESTORE_READ_DISABLED_FALLBACK_SHEETS',
    project: KCH_FIRESTORE_PROJECT_ID_
  };
  console.log(JSON.stringify(result));
  return result;
}
