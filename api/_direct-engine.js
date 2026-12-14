'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { loadDirectBundle } = require('./_firestore');

const ROOT = path.resolve(__dirname, '..');

const ALL_SYNCED_TABLES = [
  'PRODUCTS', 'SALES', 'PRICE_MASTER', 'INVENTORY', 'VISIT_PHOTOS',
  'KCH_NEWS', 'WEEKLY_MEETINGS', 'SETTINGS', 'HOLIDAYS', 'ATTENDANCE',
  'DISTRIBUTORS', 'FILES', 'SALES_TRANSACTIONS', '_KCH_OPERATIONS',
  'ACTIVITY_LOGS', 'TODAY_PLAN'
];

const DIRECT_METHOD_TABLES = {
  getAuthProfile: [],
  getAppBootstrap: ALL_SYNCED_TABLES,
  getInitialAppMetadata: [
    'PRODUCTS', 'SALES', 'PRICE_MASTER', 'INVENTORY', 'VISIT_PHOTOS',
    'KCH_NEWS', 'WEEKLY_MEETINGS', 'SETTINGS', 'HOLIDAYS', 'ATTENDANCE',
    'DISTRIBUTORS', 'FILES'
  ],
  getDashboardMetrics: [
    'SALES_TRANSACTIONS', '_KCH_OPERATIONS', 'SALES', 'ATTENDANCE',
    'ACTIVITY_LOGS', 'SETTINGS', 'HOLIDAYS'
  ],
  getAttendanceByDate: ['ATTENDANCE', 'SALES'],
  getVisitPhotosByDate: ['VISIT_PHOTOS', 'SALES'],
  getTodayPlans: ['TODAY_PLAN', 'SALES'],
  getWeeklyMeetings: ['WEEKLY_MEETINGS'],
  getKchNews: ['KCH_NEWS'],
  getTransactionsPaginated: ['SALES_TRANSACTIONS', '_KCH_OPERATIONS', 'SALES'],
  getTransactionDetail: ['SALES_TRANSACTIONS', '_KCH_OPERATIONS', 'SALES'],
  getAllTransactionsForExport: ['SALES_TRANSACTIONS', '_KCH_OPERATIONS', 'SALES']
};

const GUEST_READS = new Set([
  'getAuthProfile', 'getAppBootstrap', 'getInitialAppMetadata', 'getDashboardMetrics',
  'getAttendanceByDate', 'getVisitPhotosByDate', 'getTodayPlans', 'getWeeklyMeetings',
  'getKchNews', 'getTransactionsPaginated', 'getTransactionDetail', 'getAllTransactionsForExport'
]);

const SALES_METHODS = new Set([
  'getAuthProfile', 'getAppBootstrap', 'getInitialAppMetadata', 'getDashboardMetrics',
  'getAttendanceByDate', 'getVisitPhotosByDate', 'getTodayPlans',
  'getTransactionsPaginated', 'getTransactionDetail', 'getAllTransactionsForExport'
]);

const GS_FILES = [
  'firebase-config.gs',
  'setup.gs',
  'transactions.gs',
  'operations.gs',
  'period-masters.gs',
  'firestore-db.gs',
  'auth.gs',
  'code.gs'
];

let compiledScripts = null;
let productionFirebaseConfig = null;
const verifiedGoogleTokenCache = new Map();

function getCompiledScripts() {
  if (!compiledScripts) {
    compiledScripts = GS_FILES.map(file => ({
      file,
      script: new vm.Script(fs.readFileSync(path.join(ROOT, file), 'utf8'), { filename: file })
    }));
  }
  return compiledScripts;
}

function getProductionFirebaseConfig() {
  if (!productionFirebaseConfig) {
    const src = fs.readFileSync(path.join(ROOT, 'firebase-config.gs'), 'utf8');
    const ctx = vm.createContext({ ScriptApp: { getScriptId: () => '' }, SpreadsheetApp: { openById: () => null } });
    vm.runInContext(src, ctx);
    productionFirebaseConfig = ctx.KCH_PRODUCTION_FIREBASE_WEB_CONFIG_;
  }
  return productionFirebaseConfig;
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function formatDateInTimeZone(dateVal, timeZone, pattern) {
  const dt = dateVal instanceof Date ? dateVal : new Date(dateVal);
  if (isNaN(dt.getTime())) return '';
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: timeZone || 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const parts = {};
  for (const p of fmt.formatToParts(dt)) {
    if (p.type !== 'literal') parts[p.type] = p.value;
  }
  const hour = parts.hour === '24' ? '00' : parts.hour;
  return String(pattern || 'yyyy-MM-dd')
    .replace(/yyyy/g, parts.year)
    .replace(/MM/g, parts.month)
    .replace(/dd/g, parts.day)
    .replace(/HH/g, hour)
    .replace(/mm/g, parts.minute)
    .replace(/ss/g, parts.second);
}

function currentJakartaMonth() {
  return formatDateInTimeZone(new Date(), 'Asia/Jakarta', 'yyyy-MM');
}

function isHistoricalDashboardRequest(method, args) {
  if (method !== 'getDashboardMetrics' && method !== 'getAppBootstrap') return false;
  const filters = (args && args[0]) || {};
  if (String(filters.period || '').toUpperCase() !== 'CUSTOM') return false;
  const start = String(filters.startDate || '').slice(0, 7);
  if (/^20\d{2}-(0[1-9]|1[0-2])$/.test(start) && start < currentJakartaMonth()) {
    return true;
  }
  return false;
}

async function verifyGoogleIdToken(token, fetchImpl) {
  if (typeof token !== 'string' || token.length > 16000 || token.split('.').length !== 3) {
    throw new Error('AUTH_REQUIRED: Silakan masuk dengan Google.');
  }
  let claims;
  try {
    claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
  } catch (err) {
    throw new Error('AUTH_REQUIRED: Token tidak valid.');
  }
  const cfg = getProductionFirebaseConfig();
  const project = cfg.projectId;
  const now = Math.floor(Date.now() / 1000);
  if (
    claims.aud !== project ||
    claims.iss !== 'https://securetoken.google.com/' + project ||
    typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128 ||
    typeof claims.exp !== 'number' || claims.exp <= now ||
    typeof claims.iat !== 'number' || claims.iat > now + 60 ||
    !claims.firebase || claims.firebase.sign_in_provider !== 'google.com'
  ) {
    throw new Error('AUTH_REQUIRED: Sesi Google tidak valid atau kedaluwarsa.');
  }

  const cacheKey = sha256Hex(token);
  const cached = verifiedGoogleTokenCache.get(cacheKey);
  if (cached && cached.expiresAtMs > Date.now() && cached.identity.uid === claims.sub) {
    return cached.identity;
  }

  const doFetch = fetchImpl || fetch;
  let resp;
  try {
    resp = await doFetch(
      'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + encodeURIComponent(cfg.apiKey),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken: token })
      }
    );
  } catch (err) {
    throw new Error('AUTH_UNAVAILABLE: Verifikasi Google belum dapat dihubungi. Coba lagi.');
  }
  if (!resp.ok) {
    throw new Error('AUTH_REQUIRED: Verifikasi sesi Google gagal. Silakan masuk lagi.');
  }
  const data = await resp.json();
  const user = data && Array.isArray(data.users) && data.users.length === 1 ? data.users[0] : null;
  if (
    !user ||
    user.localId !== claims.sub ||
    user.disabled ||
    user.emailVerified !== true ||
    !user.email ||
    !Array.isArray(user.providerUserInfo) ||
    !user.providerUserInfo.some(p => p.providerId === 'google.com')
  ) {
    throw new Error('AUTH_REQUIRED: Akun Google tidak dapat diverifikasi.');
  }
  if (user.validSince && (!claims.auth_time || claims.auth_time < Number(user.validSince))) {
    throw new Error('AUTH_REQUIRED: Sesi telah dicabut. Silakan masuk lagi.');
  }

  const identity = {
    uid: user.localId,
    email: String(user.email).trim().toLowerCase(),
    name: user.displayName || user.email
  };

  if (verifiedGoogleTokenCache.size > 100) verifiedGoogleTokenCache.clear();
  const ttlSec = Math.min(45, Math.max(1, claims.exp - now));
  verifiedGoogleTokenCache.set(cacheKey, { identity, expiresAtMs: Date.now() + ttlSec * 1000 });
  return identity;
}

function resolveUserFromRoster(token, googleIdentity, bundle) {
  const roster = bundle.roster;
  if (!roster || typeof roster !== 'object') {
    throw new Error('DIRECT_FALLBACK:missing_auth_roster');
  }

  if (typeof token === 'string' && token.startsWith('KCHG_')) {
    if (!/^KCHG_[a-f0-9]{64}$/.test(token)) {
      throw new Error('AUTH_REQUIRED: Silakan masuk kembali.');
    }
    const session = bundle.session;
    if (!session) throw new Error('DIRECT_FALLBACK:guest_session_not_mirrored');
    if (!(Number(session.expires) > Date.now())) {
      throw new Error('AUTH_REQUIRED: Sesi Tamu berakhir. Silakan masuk kembali.');
    }
    const guest = roster.guest;
    if (!guest || !guest.ready || guest.status !== 'ACTIVE' || session.revision !== guest.revision || session.username !== guest.username) {
      throw new Error('AUTH_REQUIRED: Akses Tamu berubah. Silakan masuk kembali.');
    }
    return {
      email: 'guest:' + guest.username,
      username: guest.username,
      uid: 'guest:' + guest.username,
      role: 'GUEST',
      salesId: '',
      teamName: '',
      fullName: 'Tamu KCH',
      shortName: 'Tamu'
    };
  }

  if (typeof token === 'string' && token.startsWith('KCHS_')) {
    if (!/^KCHS_[a-f0-9]{64}$/.test(token)) {
      throw new Error('AUTH_REQUIRED: Silakan masuk kembali.');
    }
    const session = bundle.session;
    if (!session) throw new Error('DIRECT_FALLBACK:sales_session_not_mirrored');
    if (!(Number(session.expires) > Date.now())) {
      throw new Error('AUTH_REQUIRED: Sesi Sales berakhir. Silakan masuk kembali.');
    }
    const salesAccounts = Array.isArray(roster.sales) ? roster.sales : [];
    const norm = v => String(v || '').trim().toUpperCase();
    const matches = salesAccounts.filter(s => norm(s.sales_id) === norm(session.salesId));
    if (matches.length !== 1) throw new Error('AUTH_REQUIRED: Akses Sales berubah. Silakan masuk kembali.');
    const acc = matches[0];
    if (!acc.ready || acc.status !== 'ACTIVE' || acc.revision !== session.revision) {
      throw new Error('AUTH_REQUIRED: Akses Sales berubah. Silakan masuk kembali.');
    }
    const salesTable = bundle.tables && bundle.tables.SALES;
    if (!salesTable) throw new Error('DIRECT_FALLBACK:missing_sales_table');
    const profileMatches = (salesTable.rows || []).filter(r => norm(r.sales_id) === norm(acc.sales_id));
    if (profileMatches.length !== 1 || norm(profileMatches[0].status || 'ACTIVE') === 'INACTIVE') {
      throw new Error('AUTH_REQUIRED: Profil Sales tidak aktif. Hubungi Admin utama.');
    }
    const profile = profileMatches[0];
    const id = String(profile.sales_id);
    const actor = 'sales:' + norm(id).toLowerCase();
    const name = String(profile.full_name || id);
    return {
      uid: actor,
      email: actor,
      username: acc.username,
      role: 'SALES',
      salesId: id,
      teamName: String(profile.team_name || ''),
      fullName: name,
      shortName: name.split(/\s+/)[0]
    };
  }

  // Admin Google identity
  const admins = Array.isArray(roster.admins) ? roster.admins : [];
  const matches = admins.filter(a => String(a.email || '').trim().toLowerCase() === googleIdentity.email);
  if (matches.length > 1) {
    throw new Error('AUTH_REQUIRED: ACCESS_DENIED: Email terdaftar ganda. Hubungi admin.');
  }
  if (!matches.length) {
    throw new Error('AUTH_REQUIRED: ACCESS_DENIED: Login Google hanya tersedia untuk akun Admin yang ditentukan.');
  }
  const entry = matches[0];
  if (String(entry.status || '').toUpperCase() !== 'ACTIVE') {
    throw new Error('AUTH_REQUIRED: ACCESS_DENIED: Akses akun tidak aktif. Hubungi admin.');
  }
  if (String(entry.role || '').toUpperCase() !== 'ADMIN') {
    throw new Error('AUTH_REQUIRED: ACCESS_DENIED: Role akun tidak valid. Hubungi admin.');
  }
  if (!entry.uid) {
    throw new Error('DIRECT_FALLBACK:admin_uid_binding_needed');
  }
  if (entry.uid !== googleIdentity.uid) {
    throw new Error('AUTH_REQUIRED: ACCESS_DENIED: Identitas akun berubah. Hubungi admin.');
  }
  const fullName = (entry.display_name && String(entry.display_name).trim()) || googleIdentity.name || googleIdentity.email;
  return {
    email: googleIdentity.email,
    username: googleIdentity.email,
    uid: googleIdentity.uid,
    role: 'ADMIN',
    canManageAccounts: !!entry.can_manage_accounts,
    salesId: String(entry.sales_id || '').trim(),
    teamName: '',
    fullName,
    shortName: String(fullName).split(/\s+/)[0]
  };
}

function executeInVm(user, method, args, tables) {
  const ctx = vm.createContext({
    console: { log() {}, warn() {}, error() {} },
    Utilities: {
      formatDate: formatDateInTimeZone,
      computeDigest: (_alg, text) => {
        const buf = crypto.createHash('sha256').update(String(text || ''), 'utf8').digest();
        return Array.from(buf, b => (b > 127 ? b - 256 : b));
      },
      DigestAlgorithm: { SHA_256: 'SHA_256' },
      Charset: { UTF_8: 'UTF_8' },
      newBlob: str => ({ getBytes: () => Buffer.from(String(str || ''), 'utf8'), getDataAsString: () => String(str || '') }),
      base64DecodeWebSafe: s => Buffer.from(String(s || ''), 'base64url')
    },
    ScriptApp: {
      getScriptId: () => '1uVrRq4sfvzLIjCIMAg6Qo5TlPG0XJxCnDTuYINSCrsf0WrOF2mvbk-5X',
      getOAuthToken: () => { throw new Error('DIRECT_FALLBACK:unexpected_oauth_call'); }
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: k => (k === 'KCH_FIRESTORE_READ_ENABLED' ? '1' : null),
        setProperty() {},
        deleteProperty() {}
      })
    },
    SpreadsheetApp: {
      openById: () => { throw new Error('DIRECT_FALLBACK:unexpected_sheet_open'); },
      flush() {}
    },
    UrlFetchApp: {
      fetch: () => { throw new Error('DIRECT_FALLBACK:unexpected_urlfetch'); }
    }
  });

  for (const { script } of getCompiledScripts()) {
    script.runInContext(ctx);
  }

  ctx.KCH_REQUEST_USER_ = user;
  ctx.KCH_FS_REQ_CACHE_ = Object.assign(Object.create(null), tables);
  ctx.KCH_PERIOD_CACHE_ = null;
  ctx.KCH_OPERATION_CACHE_ = null;
  ctx.fsReadEnabled_ = () => true;
  ctx.fsGetDirtyTables_ = () => ({});
  ctx.fsPreloadTables_ = () => {};

  const handlers = {
    getAuthProfile: () => ({ success: true, user: ctx.getCurrentUserInfo_() }),
    getAppBootstrap: filters => ctx.getAppBootstrap_(filters),
    getInitialAppMetadata: () => ctx.getInitialAppMetadata_(),
    getDashboardMetrics: filters => ctx.getDashboardMetrics_(filters),
    getAttendanceByDate: dateStr => ctx.getAttendanceByDate_(dateStr),
    getVisitPhotosByDate: dateStr => ctx.getVisitPhotosByDate_(dateStr),
    getTodayPlans: dateStr => ctx.getTodayPlans_(dateStr),
    getWeeklyMeetings: () => ctx.getWeeklyMeetingsResponse_(),
    getKchNews: () => ctx.getKchNews_(),
    getTransactionsPaginated: (page, pageSize, filters) => ctx.getTransactionsPaginated_(page, pageSize, filters),
    getTransactionDetail: txId => ctx.getTransactionDetail_(txId),
    getAllTransactionsForExport: filters => ctx.getAllTransactionsForExport_(filters)
  };

  const result = handlers[method].apply(null, Array.isArray(args) ? args : []);
  return JSON.parse(JSON.stringify(user.role === 'GUEST' ? ctx.kchGuestView_(result) : result));
}

function isDirectReadMethod(method) {
  return Object.prototype.hasOwnProperty.call(DIRECT_METHOD_TABLES, method);
}

async function handleDirectRead(token, method, args, options = {}) {
  if (!isDirectReadMethod(method)) {
    throw new Error('DIRECT_FALLBACK:method_not_direct');
  }
  if (!Array.isArray(args) || args.length > 10) {
    throw new Error('ACCESS_DENIED: Operasi tidak tersedia.');
  }
  if (isHistoricalDashboardRequest(method, args)) {
    throw new Error('DIRECT_FALLBACK:historical_period_snapshot');
  }

  const isPasswordSession = typeof token === 'string' && (token.startsWith('KCHG_') || token.startsWith('KCHS_'));
  const sessionHash = isPasswordSession ? sha256Hex(token) : '';
  const neededTables = DIRECT_METHOD_TABLES[method].slice();
  if (typeof token === 'string' && token.startsWith('KCHS_') && !neededTables.includes('SALES')) {
    neededTables.push('SALES');
  }

  // Run Google token lookup and Firestore bundle fetch in parallel for minimum latency!
  const [googleIdentity, bundle] = await Promise.all([
    isPasswordSession ? Promise.resolve(null) : verifyGoogleIdToken(token, options.fetchImpl),
    loadDirectBundle({ tableNames: neededTables, sessionHash }, options)
  ]);

  const user = resolveUserFromRoster(token, googleIdentity, bundle);

  if (user.role === 'GUEST' && !GUEST_READS.has(method)) {
    throw new Error('ACCESS_DENIED: Akun Tamu hanya boleh melihat data.');
  }
  if (user.role === 'SALES' && !SALES_METHODS.has(method)) {
    throw new Error('ACCESS_DENIED: Operasi tidak tersedia untuk Sales.');
  }

  return executeInVm(user, method, args, bundle.tables);
}

function clearGoogleTokenCache() {
  verifiedGoogleTokenCache.clear();
}

module.exports = {
  isDirectReadMethod,
  handleDirectRead,
  formatDateInTimeZone,
  clearGoogleTokenCache
};
