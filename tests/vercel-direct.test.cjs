const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { handleDirectRead, clearGoogleTokenCache } = require('../api/_direct-engine');
const { loadDirectBundle } = require('../api/_firestore');

const DOC_PREFIX = 'projects/kch-team-analytics-production/databases/(default)/documents/';

function fsStr(v) { return { stringValue: String(v) }; }
function fsInt(v) { return { integerValue: String(v) }; }
function fsArr(list) { return { arrayValue: { values: list.map(fsStr) } }; }

function makeTableDoc(table, headers, rows) {
  return {
    name: DOC_PREFIX + 'kch_tables/' + table,
    fields: {
      table: fsStr(table),
      headers: fsArr(headers),
      row_count: fsInt(rows.length),
      chunk_count: fsInt(0),
      rows_json: fsStr(JSON.stringify(rows)),
      hash: fsStr('mockhash'),
      updated_at: fsStr('2026-12-15 01:00:00')
    }
  };
}

function makeGoogleJwt(overrides = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(Object.assign({
    aud: 'kch-team-analytics-production',
    iss: 'https://securetoken.google.com/kch-team-analytics-production',
    sub: 'admin-uid-1',
    exp: now + 300,
    iat: now - 10,
    auth_time: now - 10,
    firebase: { sign_in_provider: 'google.com' }
  }, overrides))).toString('base64url');
  return header + '.' + payload + '.sig';
}

function makeMockStore(extra = {}) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
  const docs = new Map();
  const baseTables = {
    PRODUCTS: [['product_id', 'product_name', 'category', 'unit', 'brand', 'min_stock', 'status'], [{ product_id: 'P1', product_name: 'Hydro Coco', category: 'Drink', unit: 'Box', brand: 'Kalbe', min_stock: 5, status: 'ACTIVE' }]],
    PRICE_MASTER: [['product_id', 'product_name', 'unit', 'team_name', 'cost_price', 'selling_price', 'shj', 'status'], [{ product_id: 'P1', product_name: 'Hydro Coco', unit: 'Box', team_name: 'Motoris', cost_price: 50000, selling_price: 60000, shj: 10000, status: 'ACTIVE' }]],
    DISTRIBUTORS: [['distributor_id', 'distributor_name', 'distributor_type', 'status'], [{ distributor_id: 'D1', distributor_name: 'PT. Global Mitra Prima', distributor_type: 'Subdist', status: 'ACTIVE' }]],
    SALES: [['sales_id', 'full_name', 'team_name', 'area', 'target_monthly', 'phone', 'email', 'photo_url', 'status'], [
      { sales_id: 'S1', full_name: 'Budi Motoris', team_name: 'Motoris', area: 'Lhokseumawe', target_monthly: 50000000, phone: '08123456789', email: 'budi@private.test', photo_url: '', status: 'ACTIVE' },
      { sales_id: 'S2', full_name: 'Andi Canvasser', team_name: 'Canvasser', area: 'Bireuen', target_monthly: 60000000, phone: '08987654321', email: 'andi@private.test', photo_url: '', status: 'ACTIVE' }
    ]],
    INVENTORY: [['product_id', 'product_name', 'PT. Global Mitra Prima'], [{ product_id: 'P1', product_name: 'Hydro Coco', 'PT. Global Mitra Prima': 100 }]],
    SETTINGS: [['setting_key', 'setting_value'], []],
    HOLIDAYS: [['date', 'holiday_name'], []],
    FILES: [['file_name', 'category', 'drive_url', 'update_date', 'status'], [{ file_name: 'Rahasia Internal', category: 'SOP', drive_url: 'https://drive.google.com/file/d/secret', update_date: today, status: 'ACTIVE' }]],
    KCH_NEWS: [['news_id', 'publish_date', 'title', 'summary', 'banner_text', 'image_url', 'news_url', 'status', 'article_content', 'banner_kicker', 'banner_subtitle'], []],
    WEEKLY_MEETINGS: [['meeting_id', 'meeting_date', 'title', 'summary', 'decisions', 'follow_up', 'status', 'created_by', 'created_at', 'updated_at'], []],
    TODAY_PLAN: [['plan_id', 'plan_date', 'sales_id', 'sales_name', 'team_name', 'area', 'destination', 'planned_time', 'notes', 'status'], []],
    VISIT_PHOTOS: [['visit_id', 'visit_date', 'visit_time', 'sales_id', 'sales_name', 'team_name', 'area', 'photo_url', 'notes', 'status'], []],
    ATTENDANCE: [['sales_id', 'sales_name', 'team_name', 'date', 'time', 'photo_url', 'status', 'location', 'notes'], [
      { sales_id: 'S1', sales_name: 'Budi Motoris', team_name: 'Motoris', date: today, time: '08:00', photo_url: '', status: 'Hadir Tepat Waktu', location: 'Lhokseumawe', notes: '' }
    ]],
    SALES_TRANSACTIONS: [['transaction_id', 'transaction_date', 'sales_id', 'sales_name', 'team_name', 'distributor', 'product_id', 'product_name', 'quantity', 'cost_price', 'selling_price', 'shj', 'subtotal_sales', 'subtotal_cost', 'subtotal_shj', 'notes', 'created_by', 'created_at'], [
      { transaction_id: 'TX-1', transaction_date: today, sales_id: 'S1', sales_name: 'Budi Motoris', team_name: 'Motoris', distributor: 'PT. Global Mitra Prima', product_id: 'P1', product_name: 'Hydro Coco', quantity: 2, cost_price: 50000, selling_price: 60000, shj: 10000, subtotal_sales: 120000, subtotal_cost: 100000, subtotal_shj: 20000, notes: '', created_by: 'mhmdryyan7@gmail.com', created_at: today + ' 09:00:00' },
      { transaction_id: 'TX-2', transaction_date: today, sales_id: 'S2', sales_name: 'Andi Canvasser', team_name: 'Canvasser', distributor: 'PT. Global Mitra Prima', product_id: 'P1', product_name: 'Hydro Coco', quantity: 3, cost_price: 50000, selling_price: 60000, shj: 10000, subtotal_sales: 180000, subtotal_cost: 150000, subtotal_shj: 30000, notes: '', created_by: 'mhmdryyan7@gmail.com', created_at: today + ' 10:00:00' }
    ]],
    ACTIVITY_LOGS: [['log_id', 'timestamp', 'username', 'action', 'target_ref', 'details'], []],
    _KCH_OPERATIONS: [['operation_id', 'operation_date', 'kind', 'reference_id', 'sales_id', 'reason', 'lines_json', 'amount', 'actor_email', 'created_at'], []]
  };
  for (const [name, [headers, rows]] of Object.entries(baseTables)) {
    const doc = makeTableDoc(name, headers, rows);
    docs.set(doc.name, doc);
  }

  const roster = extra.roster || {
    admins: [{ email: 'mhmdryyan7@gmail.com', uid: 'admin-uid-1', role: 'ADMIN', status: 'ACTIVE', display_name: 'Muhammad Ryan', sales_id: '', can_manage_accounts: true }],
    guest: { status: 'ACTIVE', username: 'tamukch', ready: true, revision: 'guest-rev-1' },
    sales: [{ sales_id: 'S1', status: 'ACTIVE', username: 'budi.sales', ready: true, revision: 'sales-rev-1' }]
  };
  docs.set(DOC_PREFIX + '_kch_auth/roster', {
    name: DOC_PREFIX + '_kch_auth/roster',
    fields: { roster_json: fsStr(JSON.stringify(roster)) }
  });
  docs.set(DOC_PREFIX + '_kch_system/dirty', {
    name: DOC_PREFIX + '_kch_system/dirty',
    fields: { dirty_json: fsStr(JSON.stringify(extra.dirty || [])) }
  });

  if (extra.sessions) {
    for (const [token, sess] of Object.entries(extra.sessions)) {
      const hash = crypto.createHash('sha256').update(token).digest('hex');
      const fields = {};
      for (const [k, v] of Object.entries(sess)) {
        fields[k] = typeof v === 'number' ? fsInt(v) : fsStr(v);
      }
      docs.set(DOC_PREFIX + '_kch_sessions/' + hash, { name: DOC_PREFIX + '_kch_sessions/' + hash, fields });
    }
  }

  const fetchImpl = async (url, opts) => {
    if (url.includes('identitytoolkit.googleapis.com')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          users: [{
            localId: 'admin-uid-1',
            email: 'mhmdryyan7@gmail.com',
            emailVerified: true,
            displayName: 'Muhammad Ryan',
            providerUserInfo: [{ providerId: 'google.com' }]
          }]
        })
      };
    }
    if (url.endsWith(':batchGet')) {
      const req = JSON.parse(opts.body);
      const out = (req.documents || []).map(name => (docs.has(name) ? { found: docs.get(name) } : { missing: name }));
      return { ok: true, status: 200, json: async () => out };
    }
    throw new Error('Unexpected fetch URL: ' + url);
  };

  return { docs, fetchImpl };
}

test('Pola 1 direct read serves Admin getAppBootstrap with full KPIs and files directly from Firestore', async () => {
  clearGoogleTokenCache();
  const { fetchImpl } = makeMockStore();
  const res = await handleDirectRead(makeGoogleJwt(), 'getAppBootstrap', [{ period: 'TODAY' }], {
    fetchImpl,
    accessToken: 'mock-fs-token'
  });
  assert.equal(res.success, true);
  assert.equal(res.user.role, 'ADMIN');
  assert.equal(res.user.fullName, 'Muhammad Ryan');
  assert.equal(res.metadata.files.length, 1);
  assert.equal(res.dashboard.kpi.totalSales, 300000);
});

test('Pola 1 direct read scopes Sales session strictly to own transactions and profile', async () => {
  const salesToken = 'KCHS_' + 'a'.repeat(64);
  const { fetchImpl } = makeMockStore({
    sessions: {
      [salesToken]: { role: 'SALES', salesId: 'S1', username: 'budi.sales', revision: 'sales-rev-1', expires: Date.now() + 60000 }
    }
  });
  const res = await handleDirectRead(salesToken, 'getAppBootstrap', [{ period: 'TODAY' }], {
    fetchImpl,
    accessToken: 'mock-fs-token'
  });
  assert.equal(res.user.role, 'SALES');
  assert.equal(res.user.salesId, 'S1');
  assert.equal(res.dashboard.kpi.totalSales, 120000);
  assert.equal(res.metadata.sales.length, 1);
  assert.equal(res.metadata.sales[0].sales_id, 'S1');
});

test('Pola 1 direct read redacts Guest contacts and internal files identically to Apps Script', async () => {
  const guestToken = 'KCHG_' + 'b'.repeat(64);
  const { fetchImpl } = makeMockStore({
    sessions: {
      [guestToken]: { role: 'GUEST', username: 'tamukch', revision: 'guest-rev-1', expires: Date.now() + 60000 }
    }
  });
  const res = await handleDirectRead(guestToken, 'getAppBootstrap', [{ period: 'TODAY' }], {
    fetchImpl,
    accessToken: 'mock-fs-token'
  });
  assert.equal(res.user.role, 'GUEST');
  assert.deepEqual(res.metadata.files, []);
  const serialized = JSON.stringify(res);
  assert.doesNotMatch(serialized, /08123456789|budi@private\.test|drive\.google\.com\/file\/d\/secret/);
  assert.equal(res.dashboard.kpi.totalSales, 300000);
});

test('Pola 1 direct read rejects revoked sessions and falls back cleanly on dirty tables', async () => {
  const guestToken = 'KCHG_' + 'c'.repeat(64);
  const revokedEnv = makeMockStore({
    sessions: {
      [guestToken]: { role: 'GUEST', username: 'tamukch', revision: 'old-rev', expires: Date.now() + 60000 }
    }
  });
  await assert.rejects(
    () => handleDirectRead(guestToken, 'getAuthProfile', [], { fetchImpl: revokedEnv.fetchImpl, accessToken: 'mock-fs-token' }),
    /AUTH_REQUIRED:/
  );

  const dirtyEnv = makeMockStore({ dirty: ['SALES_TRANSACTIONS'] });
  await assert.rejects(
    () => handleDirectRead(makeGoogleJwt(), 'getDashboardMetrics', [{ period: 'TODAY' }], { fetchImpl: dirtyEnv.fetchImpl, accessToken: 'mock-fs-token' }),
    /DIRECT_FALLBACK:dirty_table_SALES_TRANSACTIONS/
  );
});

test('loadDirectBundle reassembles chunked Firestore tables across two batchGet calls', async () => {
  const docs = new Map();
  docs.set(DOC_PREFIX + '_kch_auth/roster', { name: DOC_PREFIX + '_kch_auth/roster', fields: { roster_json: fsStr('{}') } });
  docs.set(DOC_PREFIX + '_kch_system/dirty', { name: DOC_PREFIX + '_kch_system/dirty', fields: { dirty_json: fsStr('[]') } });
  docs.set(DOC_PREFIX + 'kch_tables/PRODUCTS', {
    name: DOC_PREFIX + 'kch_tables/PRODUCTS',
    fields: { table: fsStr('PRODUCTS'), headers: fsArr(['product_id']), row_count: fsInt(2), chunk_count: fsInt(2), rows_json: fsStr('') }
  });
  docs.set(DOC_PREFIX + 'kch_tables/PRODUCTS__c0', {
    name: DOC_PREFIX + 'kch_tables/PRODUCTS__c0',
    fields: { rows_json: fsStr(JSON.stringify([{ product_id: 'P1' }])) }
  });
  docs.set(DOC_PREFIX + 'kch_tables/PRODUCTS__c1', {
    name: DOC_PREFIX + 'kch_tables/PRODUCTS__c1',
    fields: { rows_json: fsStr(JSON.stringify([{ product_id: 'P2' }])) }
  });

  let batchCalls = 0;
  const bundle = await loadDirectBundle({ tableNames: ['PRODUCTS'] }, {
    accessToken: 'mock-token',
    fetchImpl: async (_url, opts) => {
      batchCalls++;
      const req = JSON.parse(opts.body);
      return {
        ok: true,
        status: 200,
        json: async () => req.documents.map(name => (docs.has(name) ? { found: docs.get(name) } : { missing: name }))
      };
    }
  });
  assert.equal(batchCalls, 2);
  assert.deepEqual(bundle.tables.PRODUCTS.rows, [{ product_id: 'P1' }, { product_id: 'P2' }]);
});
