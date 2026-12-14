const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { buildVercel } = require('../scripts/build-vercel.cjs');
const kchHandler = require('../api/kch.js');

function loadDoPost(options = {}) {
  const props = Object.assign({}, options.props || {});
  const calls = [];
  const c = vm.createContext({
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: k => (Object.prototype.hasOwnProperty.call(props, k) ? props[k] : null)
      })
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: text => ({
        _text: text,
        setMimeType(mime) {
          this._mime = mime;
          return this;
        },
        getContent() {
          return this._text;
        }
      })
    },
    kchApi: (token, method, args) => {
      calls.push({ fn: 'kchApi', token, method, args });
      if (options.throwApi) throw new Error(options.throwApi);
      return { success: true, method };
    },
    kchGuestLogin: (u, p) => {
      calls.push({ fn: 'kchGuestLogin', u, p });
      return { success: true, token: 'KCHG_1' };
    },
    kchSalesLogin: (u, p) => {
      calls.push({ fn: 'kchSalesLogin', u, p });
      return { success: true, token: 'KCHS_1' };
    },
    kchGuestLogout: t => {
      calls.push({ fn: 'kchGuestLogout', t });
      return { success: true };
    }
  });
  const codeSrc = fs.readFileSync(path.join(ROOT, 'code.gs'), 'utf8');
  const match = codeSrc.match(/function kchVerifyProxySecret_[\s\S]*?\nfunction include_/);
  assert.ok(match, 'doPost block found in code.gs');
  vm.runInContext(match[0].replace(/\nfunction include_$/, ''), c);
  return { c, calls };
}

test('doPost forwards only the 4 allowed web RPC functions and rejects admin/private functions', () => {
  const { c, calls } = loadDoPost();
  const okRes = JSON.parse(
    c.doPost({ postData: { contents: JSON.stringify({ fn: 'kchApi', args: ['tok', 'getAppBootstrap', [{}]] }) } }).getContent()
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.data.method, 'getAppBootstrap');
  assert.equal(calls.length, 1);

  for (const blocked of ['sinkronkanSheetsKeFirestore', 'repairAndOptimizeSpreadsheet', 'getSheetData_', 'constructor']) {
    const res = JSON.parse(
      c.doPost({ postData: { contents: JSON.stringify({ fn: blocked, args: [] }) } }).getContent()
    );
    assert.equal(res.ok, false);
    assert.match(res.error, /ACCESS_DENIED/);
  }
});

test('doPost enforces KCH_VERCEL_PROXY_SECRET when configured and propagates kchApi errors', () => {
  const { c } = loadDoPost({ props: { KCH_VERCEL_PROXY_SECRET: 'top-secret-123' }, throwApi: 'AUTH_REQUIRED: Expired' });
  const denied = JSON.parse(
    c.doPost({ postData: { contents: JSON.stringify({ fn: 'kchApi', args: ['t', 'getAuthProfile', []], proxySecret: 'wrong' }) } }).getContent()
  );
  assert.equal(denied.ok, false);
  assert.match(denied.error, /ACCESS_DENIED/);

  const errRes = JSON.parse(
    c.doPost({ postData: { contents: JSON.stringify({ fn: 'kchApi', args: ['t', 'getAuthProfile', []], proxySecret: 'top-secret-123' }) } }).getContent()
  );
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error, 'AUTH_REQUIRED: Expired');
});

test('api/kch.js rejects non-POST and disallowed functions before calling upstream', async () => {
  const makeRes = () => ({
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(k, v) { this.headers[k] = v; },
    end(b) { this.body = b; }
  });

  const r1 = makeRes();
  await kchHandler({ method: 'GET' }, r1);
  assert.equal(r1.statusCode, 405);

  const r2 = makeRes();
  await kchHandler({ method: 'POST', body: { fn: 'sinkronkanSheetsKeFirestore', args: [] } }, r2);
  assert.equal(r2.statusCode, 403);
  assert.match(JSON.parse(r2.body).error, /ACCESS_DENIED/);
});

test('build-vercel.cjs compiles public/index.html cleanly with zero leftover template tags', () => {
  const result = buildVercel();
  assert.equal(result.projectId, 'kch-team-analytics-production');
  const html = fs.readFileSync(result.outputFile, 'utf8');
  assert.doesNotMatch(html, /<\?/);
  assert.match(html, /kch-team-analytics-production/);
  assert.match(html, /\/api\/kch/);
  assert.ok(fs.existsSync(path.join(ROOT, 'public', 'manifest.json')));
});
