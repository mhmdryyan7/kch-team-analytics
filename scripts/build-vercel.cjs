'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'public');

function loadProductionFirebaseConfig() {
  const src = fs.readFileSync(path.join(ROOT, 'firebase-config.gs'), 'utf8');
  const ctx = vm.createContext({
    ScriptApp: { getScriptId: () => '' },
    SpreadsheetApp: { openById: () => null },
    txHash_: s => crypto.createHash('sha256').update(String(s)).digest('hex')
  });
  vm.runInContext(src, ctx);
  const config = ctx.KCH_PRODUCTION_FIREBASE_WEB_CONFIG_;
  const scriptId = ctx.KCH_PRODUCTION_SCRIPT_ID_;
  if (!config || config.projectId !== 'kch-team-analytics-production' || !scriptId) {
    throw new Error('Konfigurasi Firebase Production di firebase-config.gs tidak ditemukan.');
  }
  const envKey = 'production-' + crypto.createHash('sha256').update(String(scriptId)).digest('hex').slice(0, 16);
  return { config, envKey };
}

function createVercelRunnerSnippet() {
  return `<script>
(function() {
  if (window.google && window.google.script && window.google.script.run) return;
  function makeRunner(onSuccess, onFailure) {
    var allowed = ['kchApi', 'kchGuestLogin', 'kchSalesLogin', 'kchGuestLogout'];
    var runner = {
      withSuccessHandler: function(fn) { return makeRunner(fn, onFailure); },
      withFailureHandler: function(fn) { return makeRunner(onSuccess, fn); }
    };
    allowed.forEach(function(name) {
      runner[name] = function() {
        var args = Array.prototype.slice.call(arguments);
        fetch('/api/kch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'same-origin',
          body: JSON.stringify({ fn: name, args: args })
        })
          .then(function(resp) {
            return resp.text().then(function(text) {
              var parsed;
              try { parsed = JSON.parse(text); } catch (e) {
                throw new Error('Respons server tidak valid (HTTP ' + resp.status + ').');
              }
              if (!parsed || parsed.ok !== true) {
                throw new Error(parsed && parsed.error ? parsed.error : 'Permintaan gagal.');
              }
              return parsed.data;
            });
          })
          .then(function(data) {
            if (typeof onSuccess === 'function') onSuccess(data);
          })
          .catch(function(err) {
            if (typeof onFailure === 'function') onFailure(err instanceof Error ? err : new Error(String(err || 'Permintaan gagal.')));
          });
      };
    });
    return runner;
  }
  window.google = window.google || {};
  window.google.script = {
    get run() { return makeRunner(null, null); }
  };
  window.KCH_RUNTIME_HOST = 'vercel';
})();
</script>`;
}

function buildVercel() {
  const { config, envKey } = loadProductionFirebaseConfig();
  let html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

  // Remove empty server-side sidebarLogoUrl placeholder block (logo is hydrated from metadata)
  html = html.replace(/<\?\s*var sidebarLogoUrl\s*=\s*'';\s*\?>\r?\n?/g, '');
  html = html.replace(/<\?\s*if\s*\(sidebarLogoUrl\)\s*\{\s*\?>[\s\S]*?<\?\s*\}\s*\?>\r?\n?/g, '');

  // Expand Apps Script runtime config expressions
  html = html.replace(
    /<\?!=\s*JSON\.stringify\(getKchEnvironmentKey_\(\)\);\s*\?>/g,
    JSON.stringify(envKey)
  );
  html = html.replace(
    /<\?!=\s*JSON\.stringify\(getFirebaseWebConfig_\(\)\);\s*\?>/g,
    JSON.stringify(config)
  );

  // Expand all <?!= include_('...'); ?> partials from root
  html = html.replace(/<\?!=\s*include_\('([A-Za-z0-9_-]+)'\);\s*\?>/g, (_match, name) => {
    const filePath = path.join(ROOT, name + '.html');
    if (!fs.existsSync(filePath)) {
      throw new Error('Partial HTML tidak ditemukan: ' + name + '.html');
    }
    return fs.readFileSync(filePath, 'utf8');
  });

  // Fail closed if any unexpanded Apps Script template tags remain
  if (/<\?/.test(html)) {
    const sample = html.match(/<\?[\s\S]{0,60}/);
    throw new Error('Masih ada tag template Apps Script yang belum diproses: ' + (sample ? sample[0] : ''));
  }

  // Inject PWA metadata + google.script.run Vercel bridge in <head>
  const headInjection = [
    '  <meta name="theme-color" content="#0f766e">',
    '  <link rel="manifest" href="/manifest.json">',
    '  <link rel="icon" type="image/svg+xml" href="/favicon.svg">',
    createVercelRunnerSnippet()
  ].join('\n');
  html = html.replace('</head>', headInjection + '\n</head>');

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'index.html'), html, 'utf8');

  const manifest = {
    name: 'KCH Team Analytics — Cabang Lhokseumawe',
    short_name: 'KCH Analytics',
    start_url: '/',
    display: 'standalone',
    background_color: '#f8fafc',
    theme_color: '#0f766e',
    icons: [
      {
        src: '/favicon.svg',
        sizes: 'any',
        type: 'image/svg+xml',
        purpose: 'any maskable'
      }
    ]
  };
  fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  const svgIcon = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="14" fill="#0f766e"/>
  <path d="M16 42L26 28L34 35L48 19" fill="none" stroke="#ffffff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
  <circle cx="48" cy="19" r="4" fill="#a7f3d0"/>
</svg>\n`;
  fs.writeFileSync(path.join(OUT_DIR, 'favicon.svg'), svgIcon, 'utf8');

  return {
    outputFile: path.join(OUT_DIR, 'index.html'),
    bytes: Buffer.byteLength(html, 'utf8'),
    projectId: config.projectId,
    envKey
  };
}

if (require.main === module) {
  const result = buildVercel();
  console.log(JSON.stringify({ ok: true, ...result }));
}

module.exports = { buildVercel, loadProductionFirebaseConfig };
