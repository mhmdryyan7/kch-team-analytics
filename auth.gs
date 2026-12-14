// Application RPC uses kchApi. The editor diagnostic also checks the active
// Google account; all implementation helpers end in _.
var KCH_REQUEST_USER_ = null;
var KCH_ACCESS_HEADERS_ = ['email', 'firebase_uid', 'sales_id', 'role', 'status', 'created_at', 'updated_at'];

function checkKchGoogleConnection() {
  var email = String(Session.getActiveUser().getEmail() || '').trim().toLowerCase();
  if (email !== KCH_BOOTSTRAP_ADMIN_EMAIL_) {
    throw new Error('ACCESS_DENIED: Jalankan pemeriksaan dari editor memakai Gmail admin.');
  }
  return checkKchGoogleConnection_();
}

// Run manually in the Apps Script editor. Uses a deliberately invalid token;
// never reads a user's token, spreadsheet data, or changes access permissions.
function checkKchGoogleConnection_() {
  var apiKey = getFirebaseWebConfig_().apiKey;
  var report;
  try {
    var response = UrlFetchApp.fetch(
      'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(apiKey),
      { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        payload: JSON.stringify({ idToken: 'KCH_DIAGNOSTIC_INVALID_TOKEN' }) }
    );
    var status = response.getResponseCode();
    var body;
    try { body = JSON.parse(response.getContentText()); } catch (err) { body = {}; }
    var message = String(body.error && body.error.message || 'Tidak ada rincian error.');
    message = message.split(apiKey).join('[REDACTED]').slice(0, 1000);
    var reachable = status === 400 && /^INVALID_ID_TOKEN(?:\s|:|$)/.test(message);
    report = { connectionOk: reachable, httpStatus: status, message: reachable
      ? 'Koneksi verifikasi Google berhasil. INVALID_ID_TOKEN memang diharapkan untuk tes ini; login pengguna belum diuji.'
      : message };
  } catch (err) {
    report = { connectionOk: false, stage: 'FETCH',
      message: String(err && err.message || 'Permintaan HTTPS gagal.').split(apiKey).join('[REDACTED]').slice(0, 1000) };
  }
  console.log(JSON.stringify(report));
  return report;
}

function kchAuthCache_() {
  if (typeof CacheService === 'undefined' || !CacheService || typeof CacheService.getScriptCache !== 'function') return null;
  if (typeof fsReadEnabled_ !== 'function' || !fsReadEnabled_()) return null;
  try { return CacheService.getScriptCache(); } catch (err) { return null; }
}
function kchAuthCacheEvictEmail_(email) {
  var cache = kchAuthCache_();
  if (!cache || !email) return;
  try { cache.remove('KCH_ACC_' + txHash_(String(email).trim().toLowerCase()).slice(0, 24)); } catch (ignored) {}
}

function verifyFirebaseIdentity_(token) {
  if (typeof token !== 'string' || token.length > 16000 || token.split('.').length !== 3) {
    throw new Error('AUTH_REQUIRED: Silakan masuk dengan Google.');
  }
  var claims;
  try {
    claims = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(token.split('.')[1])).getDataAsString());
  } catch (err) { throw new Error('AUTH_REQUIRED: Token tidak valid.'); }
  var project = getFirebaseWebConfig_().projectId;
  var now = Math.floor(Date.now() / 1000);
  if (claims.aud !== project || claims.iss !== 'https://securetoken.google.com/' + project ||
      typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128 ||
      typeof claims.exp !== 'number' || claims.exp <= now ||
      typeof claims.iat !== 'number' || claims.iat > now + 60 ||
      !claims.firebase || claims.firebase.sign_in_provider !== 'google.com') {
    throw new Error('AUTH_REQUIRED: Sesi Google tidak valid atau kedaluwarsa.');
  }
  var authCache = kchAuthCache_();
  var tokenCacheKey = authCache ? 'KCH_ID_' + txHash_(token).slice(0, 32) : '';
  if (authCache && tokenCacheKey) {
    try {
      var cachedIdentity = authCache.get(tokenCacheKey);
      if (cachedIdentity) {
        var parsedId = JSON.parse(cachedIdentity);
        if (parsedId && parsedId.uid === claims.sub && parsedId.email) return parsedId;
      }
    } catch (ignored) {}
  }
  // Decoding claims is NOT signature verification. Google's authenticated lookup
  // validates the token; only its authoritative user identity is trusted below.
  var response;
  try {
    response = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' +
      encodeURIComponent(getFirebaseWebConfig_().apiKey), {
        method: 'post', contentType: 'application/json',
        payload: JSON.stringify({ idToken: token }), muteHttpExceptions: true
      });
  } catch (err) { throw new Error('AUTH_UNAVAILABLE: Verifikasi Google belum dapat dihubungi. Coba lagi.'); }
  if (response.getResponseCode() !== 200) throw new Error('AUTH_REQUIRED: Verifikasi sesi Google gagal. Silakan masuk lagi.');
  var data;
  try { data = JSON.parse(response.getContentText()); }
  catch (err) { throw new Error('AUTH_UNAVAILABLE: Respons verifikasi Google tidak valid.'); }
  var user = data.users && data.users.length === 1 ? data.users[0] : null;
  if (!user || user.localId !== claims.sub || user.disabled || user.emailVerified !== true ||
      !user.email || !Array.isArray(user.providerUserInfo) ||
      !user.providerUserInfo.some(function(provider) { return provider.providerId === 'google.com'; })) {
    throw new Error('AUTH_REQUIRED: Akun Google tidak dapat diverifikasi.');
  }
  // Firebase refresh tokens revoked after this login must not keep app access.
  if (user.validSince && (!claims.auth_time || claims.auth_time < Number(user.validSince))) {
    throw new Error('AUTH_REQUIRED: Sesi telah dicabut. Silakan masuk lagi.');
  }
  var verified = { uid: user.localId, email: String(user.email).trim().toLowerCase(), name: user.displayName || user.email };
  if (authCache && tokenCacheKey) {
    var ttl = Math.min(45, Math.max(1, claims.exp - now));
    try { authCache.put(tokenCacheKey, JSON.stringify(verified), ttl); } catch (ignored) {}
  }
  return verified;
}

function getAccessSheet_(create) {
  var ss = getKchSpreadsheet_();
  if (!ss) throw new Error('Spreadsheet terikat tidak ditemukan.');
  var sheet = ss.getSheetByName('ACCESS_USERS');
  if (!sheet && create) {
    sheet = ss.insertSheet('ACCESS_USERS');
    sheet.appendRow(KCH_ACCESS_HEADERS_);
    sheet.setFrozenRows(1);
  }
  if (sheet) {
    var headers = sheet.getRange(1, 1, 1, KCH_ACCESS_HEADERS_.length).getDisplayValues()[0];
    if (!KCH_ACCESS_HEADERS_.every(function(h, i) { return headers[i] === h; })) {
      throw new Error('Header ACCESS_USERS tidak sesuai; data tidak diubah.');
    }
  }
  return sheet;
}

function accessRows_(sheet) {
  if (!sheet || sheet.getLastRow() < 2) return [];
  return sheet.getRange(2, 1, sheet.getLastRow() - 1, KCH_ACCESS_HEADERS_.length).getDisplayValues();
}

function accessDisplayNameColumn_(sheet, create) {
  var lastColumn = sheet.getLastColumn();
  var headers = sheet.getRange(1, 1, 1, lastColumn).getDisplayValues()[0];
  var columns = [];
  headers.forEach(function(header, i) {
    if (String(header).trim().toLowerCase() === 'display_name') columns.push(i + 1);
  });
  if (columns.length > 1) throw new Error('Kolom display_name terdaftar ganda. Periksa ACCESS_USERS.');
  if (columns.length) return columns[0];
  if (!create) return 0;
  var column = Math.max(lastColumn, KCH_ACCESS_HEADERS_.length) + 1;
  sheet.getRange(1, column).setValue('display_name');
  return column;
}

function saveMyProfile_(payload) {
  var user = getCurrentUserInfo_();
  if (user.role !== 'ADMIN') throw new Error('ACCESS_DENIED: Akun Tamu hanya boleh melihat data.');
  var name = payload && typeof payload.displayName === 'string' ? payload.displayName.trim() : '';
  if (name.length < 2 || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name) || /^[=+@-]/.test(name)) {
    throw new Error('Nama tampilan tidak valid. Gunakan 2–80 karakter dalam satu baris.');
  }
  var lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    var sheet = getAccessSheet_(false);
    var rows = accessRows_(sheet);
    var matches = [];
    rows.forEach(function(row, i) {
      if (String(row[0]).trim().toLowerCase() === user.email) matches.push({ row: row, number: i + 2 });
    });
    if (matches.length !== 1 || matches[0].row[1] !== user.uid || normalizeKey_(matches[0].row[4]) !== 'ACTIVE' ||
        normalizeKey_(matches[0].row[3]) !== 'ADMIN') {
      throw new Error('ACCESS_DENIED: Akses akun berubah. Silakan masuk kembali.');
    }
    var entry = matches[0];
    var column = accessDisplayNameColumn_(sheet, true);
    sheet.getRange(entry.number, column).setNumberFormat('@').setValue(name);
    sheet.getRange(entry.number, 7).setValue(new Date());
    SpreadsheetApp.flush();
    kchAuthCacheEvictEmail_(user.email);
    if (typeof fsSyncAuthRosterSafe_ === 'function') fsSyncAuthRosterSafe_();
    user.fullName = name;
    user.shortName = name.split(/\s+/)[0];
    logActivity_(user.email, 'UPDATE_PROFILE', user.email, 'Nama tampilan diperbarui.');
    return { success: true, user: user, message: 'Nama tampilan berhasil disimpan.' };
  } finally { lock.releaseLock(); }
}

// Inspect current sheet permissions on every RPC, without writing or caching access.
function readAdminAccess_(sheet,identity) {
  var rows=accessRows_(sheet),matches=[];
  rows.forEach(function(row,i){if(String(row[0]).trim().toLowerCase()===identity.email)matches.push({row:row,number:i+2});});
  if(matches.length>1)throw new Error('ACCESS_DENIED: Email terdaftar ganda. Hubungi admin.');
  if(!matches.length)return null;
  var entry=matches[0],role=normalizeKey_(entry.row[3]);
  var primary=identity.email===KCH_BOOTSTRAP_ADMIN_EMAIL_;
  if (!primary && (!isBranchAdminRow_(sheet,entry.number,entry.row) || identity.email===KCH_GUEST_EMAIL_)) return null;
  if(normalizeKey_(entry.row[4])!=='ACTIVE')throw new Error('ACCESS_DENIED: Akses akun tidak aktif. Hubungi admin.');
  if(role!=='ADMIN')throw new Error('ACCESS_DENIED: Role akun tidak valid. Hubungi admin.');
  if(entry.row[1] && entry.row[1]!==identity.uid)throw new Error('ACCESS_DENIED: Identitas akun berubah. Hubungi admin.');
  var column=accessDisplayNameColumn_(sheet,false);
  var name=column?String(sheet.getRange(entry.number,column).getDisplayValues()[0][0] || '').trim():'';
  name=name || identity.name || identity.email;
  return {entry:entry,user:{email:identity.email,username:identity.email,uid:identity.uid,role:role,
    canManageAccounts:primary,salesId:String(entry.row[2] || '').trim(),teamName:'',fullName:name,shortName:String(name).split(/\s+/)[0]}};
}
function resolveAccessUser_(identity) {
  var email=String(identity.email || '').trim().toLowerCase();
  var primary=email===KCH_BOOTSTRAP_ADMIN_EMAIL_;
  identity.email=email;
  var accCache = kchAuthCache_();
  var accCacheKey = accCache ? 'KCH_ACC_' + txHash_(email).slice(0, 24) : '';
  if (accCache && accCacheKey) {
    try {
      var cachedAcc = accCache.get(accCacheKey);
      if (cachedAcc) {
        var parsedAcc = JSON.parse(cachedAcc);
        if (parsedAcc && parsedAcc.email === email && parsedAcc.uid === identity.uid && parsedAcc.role === 'ADMIN') {
          return parsedAcc;
        }
      }
    } catch (ignored) {}
  }
  var sheet=getAccessSheet_(false),access=readAdminAccess_(sheet,identity);
  if (!primary && !access) throw new Error('ACCESS_DENIED: Login Google hanya tersedia untuk akun Admin yang ditentukan.');
  // Established Admin sessions only read ACCESS_USERS. They do not acquire the
  // shared stock/write lock or flush a spreadsheet with no pending writes.
  if(access && access.entry.row[1]) {
    if (accCache && accCacheKey) { try { accCache.put(accCacheKey, JSON.stringify(access.user), 45); } catch (ignored) {} }
    return access.user;
  }
  var lock=LockService.getScriptLock();
  try{lock.waitLock(10000);}catch(err){throw new Error('AUTH_UNAVAILABLE: Penyiapan akun sedang menunggu proses lain. Coba muat ulang sebentar lagi.');}
  try {
    // Bootstrap/UID binding is a mutation. Reread under lock so a concurrent
    // first login cannot duplicate, re-enable, or overwrite another binding.
    sheet=getAccessSheet_(primary);access=readAdminAccess_(sheet,identity);
    if (!primary && !access) throw new Error('ACCESS_DENIED: Akun Admin cabang tidak tersedia.');
    if(!access){
      var now=new Date();sheet.appendRow([identity.email,identity.uid,'','ADMIN','ACTIVE',now,now]);
      SpreadsheetApp.flush();
    }else if(!access.entry.row[1]){
      sheet.getRange(access.entry.number,2).setValue(identity.uid);
      sheet.getRange(access.entry.number,7).setValue(new Date());
      SpreadsheetApp.flush();
    }
    access=readAdminAccess_(sheet,identity);
    if(!access || access.entry.row[1]!==identity.uid)throw new Error('AUTH_UNAVAILABLE: Identitas akun belum terkonfirmasi tersimpan. Coba masuk kembali.');
    return access.user;
  }finally{lock.releaseLock();}
}

// Server-side response minimization: hidden buttons are not an access boundary.
function kchGuestPrivateField_(name) {
  var key=String(name||'').replace(/[^a-z0-9]/gi,'').toLowerCase();
  if (key==='canopensnapshot') return false;
  return String(name).charAt(0)==='_' || /password|credential|secret|token|salt|hash|snapshot|backup/.test(key) ||
    ['email','emailaddress','phone','phonenumber','telephone','telepon','telpon','telp','notelp','nohp','nomorhp','nomortelepon','whatsapp','contactphone','contactemail','mobile','mobilenumber','mobilephone','tel','telephonenumber','nomortelp','notelpon','nomortelpon','nomorwhatsapp','wa','driveurl','linkfile','actor','actoremail','actoruid','actorrole','createdby','updatedby','revision','previousid','requestkey','requestid','planjson','resultjson'].indexOf(key)>=0;
}
function kchGuestView_(value) {
  if(value===null || typeof value!=='object')return value;
  if(Array.isArray(value))return value.map(kchGuestView_);
  var safe={};
  Object.keys(value).forEach(function(key){
    if(kchGuestPrivateField_(key))return;
    safe[key]=['recentActivities','files'].indexOf(key)>=0?[]:kchGuestView_(value[key]);
  });
  return safe;
}

function filterAuthorizedRows_(sheetName, rows) {
  var user = KCH_REQUEST_USER_;
  if (!user || user.role === 'ADMIN') return rows;
  if (['USERS', 'ACCESS_USERS', 'SKOR_EVENTS', 'PEMBARUAN_SHEET'].indexOf(sheetName) >= 0 || sheetName.indexOf('_KCH_') === 0) return [];
  if (user.role === 'GUEST') return ['ACTIVITY_LOGS','FILES'].indexOf(sheetName)>=0 ? [] : rows;
  if (['FILES','WEEKLY_MEETINGS','KCH_NEWS'].indexOf(sheetName)>=0) return [];
  if (sheetName === 'PRICE_MASTER') return rows.filter(function(row) { return txTeamKey_(row.team_name) === txTeamKey_(user.teamName); });
  if (['SALES', 'SALES_TRANSACTIONS', 'ATTENDANCE', 'VISIT_PHOTOS', 'TODAY_PLAN', 'SALES_STOCK', 'STOCK_PICKUPS', 'SALES_CASH_DEPOSITS'].indexOf(sheetName) >= 0) {
    return rows.filter(function(row) { return normalizeKey_(row.sales_id) === normalizeKey_(user.salesId); });
  }
  if (sheetName === 'ACTIVITY_LOGS') return rows.filter(function(row) { return String(row.username).toLowerCase() === user.email; });
  return rows;
}

function assertOwnSales_(salesId) {
  var user = getCurrentUserInfo_();
  if (['ADMIN', 'GUEST'].indexOf(user.role) < 0 && normalizeKey_(salesId) !== normalizeKey_(user.salesId)) {
    throw new Error('ACCESS_DENIED: Sales hanya boleh mengelola data sendiri.');
  }
}

function listAccessUsers_() {
  requirePrimaryAdmin_();
  var sheet = getAccessSheet_(false), rows = accessRows_(sheet);
  var guests = rows.filter(function(r) { return String(r[0]).trim().toLowerCase() === KCH_GUEST_EMAIL_; });
  if (guests.length > 1) throw new Error('Email terdaftar ganda. Periksa ACCESS_USERS.');
  var credential = guestCredential_();
  var users = [
    { email: KCH_BOOTSTRAP_ADMIN_EMAIL_, salesId: '', role: 'ADMIN', status: 'ACTIVE' },
    { email: KCH_GUEST_EMAIL_, username: credential ? credential.username : '', configured: !!(credential && credential.password_hash), passwordRecorded: !!(credential && credential.passwordRecorded), salesId: '', role: 'GUEST', status: guests.length ? normalizeKey_(guests[0][4]) : 'INACTIVE' }
  ];
  rows.forEach(function(row, index) {
    if (isBranchAdminRow_(sheet,index+2,row)) users.push({email:row[0],role:'BRANCH_ADMIN',status:normalizeKey_(row[4])});
  });
  salesCredentials_(sheet).forEach(function(c) {
    users.push({role:'SALES',salesId:c.salesId,username:c.username,status:c.status,configured:!!c.password_hash});
  });
  var sales = getActiveSheetData_('SALES').rows.filter(txActive_).map(function(row) {
    return {salesId:String(row.sales_id),name:String(row.full_name || row.sales_id)};
  });
  return {success:true,users:users,sales:sales};
}

function requirePrimaryAdmin_() {
  var user = getCurrentUserInfo_();
  if (user.role !== 'ADMIN' || user.email !== KCH_BOOTSTRAP_ADMIN_EMAIL_) throw new Error('ACCESS_DENIED: Pengelolaan akun khusus Admin utama.');
}

function isBranchAdminRow_(sheet,number,row) {
  if (normalizeKey_(row[3]) !== 'ADMIN') return false;
  var email = String(row[0]).trim().toLowerCase();
  if (!email || email === KCH_BOOTSTRAP_ADMIN_EMAIL_ || email === KCH_GUEST_EMAIL_) return false;
  var col = guestAccessColumns_(sheet,false).auth_type;
  return col && sheet.getRange(number,col).getDisplayValues()[0][0] === 'GOOGLE_BRANCH';
}

function saveBranchAdmin_(payload) {
  requirePrimaryAdmin_();
  payload = payload || {};
  var email = String(payload.email || '').trim().toLowerCase(), status = normalizeKey_(payload.status);
  if (!/^[a-z0-9][a-z0-9._%+\-]*@[a-z0-9.-]+\.[a-z]{2,}$/.test(email) || email.length > 254 || email === KCH_BOOTSTRAP_ADMIN_EMAIL_ || email === KCH_GUEST_EMAIL_) throw new Error('Isi email Google Admin cabang yang valid dan berbeda dari akun tetap.');
  if (['ACTIVE','INACTIVE'].indexOf(status) < 0) throw new Error('Status tidak valid.');
  var lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    var sheet = getAccessSheet_(true), matches = [];
    accessRows_(sheet).forEach(function(row,i) { if (String(row[0]).trim().toLowerCase() === email) matches.push({row:row,number:i+2}); });
    if (matches.length > 1 || (matches.length && !isBranchAdminRow_(sheet,matches[0].number,matches[0].row))) throw new Error('Email sudah digunakan dalam ACCESS_USERS. Hubungi Admin utama.');
    var now = new Date();
    if (matches.length) {
      sheet.getRange(matches[0].number,7).setValue(now);
      sheet.getRange(matches[0].number,5).setValue(status);
    } else {
      var col = guestAccessColumns_(sheet,true).auth_type;
      var row = new Array(sheet.getLastColumn()).fill('');
      [email,'','','ADMIN',status,now,now].forEach(function(value,i) { row[i]=value; });
      row[col-1]='GOOGLE_BRANCH';
      sheet.appendRow(row);
    }
    SpreadsheetApp.flush();
    kchAuthCacheEvictEmail_(email);
    if (typeof fsSyncAuthRosterSafe_ === 'function') fsSyncAuthRosterSafe_();
    return {success:true,message:'Akun Admin cabang berhasil disimpan.'};
  } finally { lock.releaseLock(); }
}

function saveAccessUser_(payload) {
  var user = getCurrentUserInfo_();
  requirePrimaryAdmin_();
  payload = payload || {};
  if (String(payload.email || '').trim().toLowerCase() !== KCH_GUEST_EMAIL_) throw new Error('Hanya status akun Tamu yang ditentukan dapat diubah. Akun lain tidak dapat ditambahkan.');
  var status = normalizeKey_(payload.status);
  if (['ACTIVE', 'INACTIVE'].indexOf(status) < 0) throw new Error('Status tidak valid.');
  var lock = LockService.getScriptLock(); lock.waitLock(10000);
  try {
    var sheet = getAccessSheet_(true), rows = accessRows_(sheet), matches = [];
    rows.forEach(function(r, i) { if (String(r[0]).trim().toLowerCase() === KCH_GUEST_EMAIL_) matches.push(i); });
    if (matches.length > 1) throw new Error('Email terdaftar ganda. Periksa ACCESS_USERS.');
    var index = matches.length ? matches[0] : -1, now = new Date();
    var row = [KCH_GUEST_EMAIL_, index < 0 ? '' : rows[index][1], '', 'GUEST', status, index < 0 ? now : sheet.getRange(index + 2, 6).getValue(), now];
    if (index < 0) sheet.appendRow(row); else sheet.getRange(index + 2, 1, 1, row.length).setValues([row]);
    var guestColumns = guestAccessColumns_(sheet, false);
    if (guestColumns.session_version) sheet.getRange(index < 0 ? sheet.getLastRow() : index + 2, guestColumns.session_version).setValue(Utilities.getUuid().replace(/-/g, ''));
    SpreadsheetApp.flush();
    kchAuthCacheEvictEmail_(KCH_GUEST_EMAIL_);
    if (typeof fsSyncAuthRosterSafe_ === 'function') fsSyncAuthRosterSafe_();
    logActivity_(user.email, 'UPDATE_GUEST_ACCESS', KCH_GUEST_EMAIL_, JSON.stringify({ status: status }));
    return { success: true, message: 'Status akun Tamu berhasil disimpan.' };
  } finally { lock.releaseLock(); }
}

function kchApi(token, method, args) {
  var handlers = {
    getMonthlyArchives:function(){return getMonthlyArchives_();}, getMonthlyArchiveTable:function(month,name,page){return getMonthlyArchiveTable_(month,name,page);},
    getIncentiveSetup: function(month) { return getIncentiveSetup_(month); },
    getIncentiveReport: function(month, salesId) { return getIncentiveReport_(month, salesId); },
    getScoreTeamSummary: function(month) { return getScoreTeamSummary_(month); },
    getScoreSetup: function(month) { return getScoreSetup_(month); },
    getScoreReport: function(month, salesId) { return getScoreReport_(month, salesId); },
    saveScoreBranding: function(input) { return saveScoreBranding_(input); },
    saveScoreRmApproval: function(input) { return saveScoreRmApproval_(input); },
    saveScoreAA: function(input) { return saveScoreAA_(input); },
    saveSalesCashDeposit: saveSalesCashDeposit_, getSalesCashDepositEvidence: getSalesCashDepositEvidence_, getSalesPhotoEvidence: getSalesPhotoEvidence_,
    getStockPickupData: getStockPickupData_, saveStockPickup: saveStockPickup_, getStockPickupEvidence: getStockPickupEvidence_,
    getSalesPhotoEvidenceBatch:function(requests){return getSalesPhotoEvidenceBatch_(requests);},
    inspectOperationalRequest:function(id){return inspectOperationalRequest_(id);},
    getOperationalHealth:function(){return getOperationalHealth_();},getSyncStatus:function(){return getSyncStatus_();},
    createOperationalBackup:function(id){return createOperationalBackup_(id);},prepareBackupRestore:function(id,requestId){return prepareBackupRestore_(id,requestId);},saveBackupRestore:function(payload){return saveBackupRestore_(payload);},createRecoveryCopy:function(id){return createRecoveryCopy_(id);},recoverAbandonedReservation:function(id,reason){return recoverAbandonedReservation_(id,reason);},
    getHistoricalMasterSources:function(month){return getHistoricalMasterSources_(month);},savePeriodVerification:function(payload){return savePeriodVerification_(payload);},
    getMasterEditor:function(){return getMasterEditor_();},saveMasterRecord:function(payload){return saveMasterRecord_(payload);},
    getStockCountPreview:function(payload){return getStockCountPreview_(payload);},
    getOperationsSetup:function(page,keyword){return getOperationsSetup_(page,keyword);}, getOperationsReference:function(kind,id){return getOperationsReference_(kind,id);}, saveOperationalChange:function(payload){return saveOperationalChange_(payload);},
    getAuthProfile: function() { return { success: true, user: getCurrentUserInfo_() }; },
    getAppBootstrap: getAppBootstrap_,
    saveMyProfile: saveMyProfile_,
    listAccessUsers: listAccessUsers_, saveAccessUser: saveAccessUser_,
    saveGuestCredentials: saveGuestCredentials_, saveSalesCredentials: saveSalesCredentials_, saveBranchAdmin: saveBranchAdmin_,
    getInitialAppMetadata: getInitialAppMetadata_, getDashboardMetrics: getDashboardMetrics_,
    getAttendanceByDate: getAttendanceByDate_, getVisitPhotosByDate: getVisitPhotosByDate_,
    getTodayPlans: getTodayPlans_, saveTodayPlan: saveTodayPlan_, archiveTodayPlan: archiveTodayPlan_,
    getWeeklyMeetings: getWeeklyMeetingsResponse_, saveWeeklyMeeting: saveWeeklyMeeting_, archiveWeeklyMeeting: archiveWeeklyMeeting_,
    getKchNews: getKchNews_, saveKchNewsArticle: saveKchNewsArticle_, archiveKchNewsArticle: archiveKchNewsArticle_,
    saveSalesPhotoUpload: saveSalesPhotoUpload_, saveSalesTransaction: saveSalesTransaction_,
    getSalesTransactionRequestStatus: getSalesTransactionRequestStatus_,
    getSalesTransactionForEdit: getSalesTransactionForEdit_, editSalesTransaction: editSalesTransaction_,
    getTransactionsPaginated: getTransactionsPaginated_, getTransactionDetail: getTransactionDetail_,
    exportOfficeReport: function(input) { return exportOfficeReport_(input); },
    getAllTransactionsForExport: getAllTransactionsForExport_, getMonthlyTeamReport: getMonthlyTeamReport_,
    logClientActivity: logClientActivity_
  };
  if (!Object.prototype.hasOwnProperty.call(handlers, method) || !Array.isArray(args) || args.length > 10) {
    throw new Error('ACCESS_DENIED: Operasi tidak tersedia.');
  }
  try {
    if(typeof KCH_PERIOD_CACHE_!=='undefined')KCH_PERIOD_CACHE_=null;
    if(typeof KCH_OPERATION_CACHE_!=='undefined')KCH_OPERATION_CACHE_=null;
    if(typeof KCH_FS_REQ_CACHE_!=='undefined')KCH_FS_REQ_CACHE_=null;
    if (typeof token === 'string' && token.indexOf('KCHS_') === 0) KCH_REQUEST_USER_ = resolveSalesSession_(token);
    else if (typeof token === 'string' && token.indexOf('KCHG_') === 0) KCH_REQUEST_USER_ = resolveGuestSession_(token);
    else {
      var identity = verifyFirebaseIdentity_(token);
      try { KCH_REQUEST_USER_ = resolveAccessUser_(identity); }
      catch (err) {
        if (/^ACCESS_DENIED:/.test(err.message)) throw new Error('AUTH_REQUIRED: ' + err.message);
        throw err;
      }
    }
    var user = getCurrentUserInfo_();
    var guestReads = ['getSyncStatus','getSalesPhotoEvidenceBatch','getOperationsSetup','getSalesPhotoEvidence','getMonthlyArchives','getMonthlyArchiveTable','getSalesCashDepositEvidence', 'getStockPickupData', 'getStockPickupEvidence', 'getAuthProfile', 'getAppBootstrap', 'getInitialAppMetadata', 'getDashboardMetrics',
      'getAttendanceByDate', 'getVisitPhotosByDate', 'getTodayPlans', 'getWeeklyMeetings', 'getKchNews',
      'getTransactionsPaginated', 'getTransactionDetail', 'getAllTransactionsForExport', 'getMonthlyTeamReport',
      'getScoreSetup', 'getScoreReport', 'getScoreTeamSummary', 'getIncentiveSetup', 'getIncentiveReport'];
    if (user.role === 'GUEST' && guestReads.indexOf(method) < 0) throw new Error('ACCESS_DENIED: Akun Tamu hanya boleh melihat data.');
    var salesMethods = ['getAuthProfile','getAppBootstrap','getSyncStatus','getInitialAppMetadata','getDashboardMetrics','getAttendanceByDate','getVisitPhotosByDate',
      'getTodayPlans','getSalesPhotoEvidence','getSalesPhotoEvidenceBatch','getStockPickupData','getStockPickupEvidence','getSalesCashDepositEvidence',
      'getTransactionsPaginated','getTransactionDetail','getAllTransactionsForExport','exportOfficeReport','getMonthlyTeamReport','getScoreSetup','getScoreReport',
      'getMonthlyArchives','getMonthlyArchiveTable','saveTodayPlan','archiveTodayPlan','getIncentiveSetup','getIncentiveReport','saveSalesPhotoUpload','saveSalesTransaction','getSalesTransactionRequestStatus',
      'getSalesTransactionForEdit','editSalesTransaction'];
    var accountMethods = ['listAccessUsers','saveAccessUser','saveGuestCredentials','saveSalesCredentials','saveBranchAdmin'];
    if (accountMethods.indexOf(method) >= 0) requirePrimaryAdmin_();
    var adminOnly = ['getStockCountPreview','inspectOperationalRequest','getOperationalHealth','createOperationalBackup','prepareBackupRestore','saveBackupRestore','createRecoveryCopy','recoverAbandonedReservation','getHistoricalMasterSources','savePeriodVerification','getMasterEditor','saveMasterRecord','saveOperationalChange','getOperationsReference','saveSalesCashDeposit', 'saveStockPickup', 'saveScoreBranding', 'saveScoreRmApproval', 'saveMyProfile', 'saveScoreAA', 'listAccessUsers', 'saveAccessUser', 'saveGuestCredentials',
      'saveWeeklyMeeting', 'archiveWeeklyMeeting', 'saveKchNewsArticle', 'archiveKchNewsArticle'];
    if (adminOnly.indexOf(method) >= 0 && user.role !== 'ADMIN') throw new Error('ACCESS_DENIED: Hanya admin yang boleh melakukan operasi ini.');
    if (user.role === 'SALES' && salesMethods.indexOf(method) < 0) throw new Error('ACCESS_DENIED: Operasi tidak tersedia untuk Sales.');
    if (['saveSalesTransaction', 'saveSalesPhotoUpload'].indexOf(method) >= 0) {
      if (!args[0] || typeof args[0] !== 'object' || Array.isArray(args[0])) throw new Error('Payload tidak valid.');
      assertOwnSales_(args[0].salesId);
      args[0].username = user.email;
      var sales = getSheetData_('SALES').rows.filter(function(s) { return normalizeKey_(s.sales_id) === normalizeKey_(args[0].salesId); })[0];
      if (!sales || normalizeKey_(sales.status || 'ACTIVE') !== 'ACTIVE') throw new Error('Profil sales tidak aktif atau tidak ditemukan.');
      args[0].teamName = sales.team_name;
    }
    if (method === 'getMonthlyTeamReport') assertOwnSales_(args[1]);
    if (method === 'logClientActivity') {
      args[0] = 'CLIENT_' + String(args[0] || '').slice(0, 100);
      args[3] = user.email;
    }
    if (/^(save|edit|archive)/.test(method) && accountMethods.indexOf(method)<0 && method !== 'saveMyProfile' && typeof productionRequireReady_==='function') productionRequireReady_();
    if (/^(save|edit|archive)/.test(method) && accountMethods.indexOf(method)<0 && typeof archivePendingGuard_ === 'function') archivePendingGuard_();
    var result = handlers[method].apply(null, args);
    if (method === 'saveSalesPhotoUpload' && result.success && result.operation !== 'PHOTO') {
      logActivity_(user.email, 'UPLOAD_' + String(args[1]).toUpperCase(), args[0].salesId,
        JSON.stringify({ salesId: args[0].salesId, date: args[0].date, actorRole: user.role, assisted: user.role === 'ADMIN' }));
    }
    if (typeof fsSyncAfterApiWrite_ === 'function') fsSyncAfterApiWrite_(method, result);
    return user.role === 'GUEST' ? kchGuestView_(result) : result;
  } finally { KCH_REQUEST_USER_ = null; if(typeof KCH_PERIOD_CACHE_!=='undefined')KCH_PERIOD_CACHE_=null;if(typeof KCH_OPERATION_CACHE_!=='undefined')KCH_OPERATION_CACHE_=null;if(typeof KCH_FS_REQ_CACHE_!=='undefined')KCH_FS_REQ_CACHE_=null; }
}
