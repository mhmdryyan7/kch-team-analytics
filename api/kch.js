'use strict';

process.env.TZ = 'Asia/Jakarta';

const { isDirectFirestoreConfigured } = require('./_firestore');
const { isDirectReadMethod, handleDirectRead } = require('./_direct-engine');

const ALLOWED_FUNCTIONS = new Set([
  'kchApi',
  'kchGuestLogin',
  'kchSalesLogin',
  'kchGuestLogout'
]);

const DEFAULT_GAS_EXEC_URL =
  'https://script.google.com/macros/s/AKfycbwDjS9VqNgmeOy_1PZNT_UJl6qo8yd1CyQ2ClsSBmIIYXIR4B-vyVGS2JLlXCTz0p468g/exec';

function sendJson(res, status, body, sourceTag) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (sourceTag) res.setHeader('X-Kch-Source', sourceTag);
  res.end(JSON.stringify(body));
}

async function parseRequestBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body);
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  return raw ? JSON.parse(raw) : null;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: 'Method tidak diizinkan.' });
  }

  let body;
  try {
    body = await parseRequestBody(req);
  } catch (err) {
    return sendJson(res, 400, { ok: false, error: 'Payload JSON tidak valid.' });
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(res, 400, { ok: false, error: 'Format permintaan tidak valid.' });
  }

  const fn = String(body.fn || '');
  const args = Array.isArray(body.args) ? body.args : null;
  if (!ALLOWED_FUNCTIONS.has(fn) || !args || args.length > 5) {
    return sendJson(res, 403, { ok: false, error: 'ACCESS_DENIED: Operasi tidak tersedia.' });
  }

  // Pola 1 Fast Path: direct Vercel -> Firestore read for supported kchApi read methods
  let sourceTag = 'apps-script';
  if (fn === 'kchApi' && args.length === 3 && isDirectReadMethod(String(args[1] || '')) && isDirectFirestoreConfigured()) {
    try {
      const data = await handleDirectRead(args[0], String(args[1]), args[2]);
      return sendJson(res, 200, { ok: true, data }, 'vercel-firestore');
    } catch (err) {
      const msg = err && err.message ? String(err.message) : '';
      if (/^(AUTH_REQUIRED:|ACCESS_DENIED:|AUTH_UNAVAILABLE:)/.test(msg)) {
        return sendJson(res, 200, { ok: false, error: msg }, 'vercel-firestore-auth');
      }
      // Graceful fallback to Apps Script on DIRECT_FALLBACK:* or unexpected runtime issues
      sourceTag = 'apps-script-fallback';
    }
  }

  const execUrl = (process.env.KCH_GAS_EXEC_URL || DEFAULT_GAS_EXEC_URL).trim();
  const payload = { fn, args };
  if (process.env.KCH_GAS_PROXY_SECRET) {
    payload.proxySecret = process.env.KCH_GAS_PROXY_SECRET;
  }

  try {
    const upstream = await fetch(execUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(payload),
      redirect: 'follow'
    });

    const text = await upstream.text();
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      return sendJson(res, 502, {
        ok: false,
        error: 'Server Apps Script belum mengembalikan JSON (HTTP ' + upstream.status + '). Pastikan versi terbaru sudah di-deploy.'
      }, sourceTag);
    }

    if (!parsed || typeof parsed !== 'object') {
      return sendJson(res, 502, { ok: false, error: 'Respons server tidak valid.' }, sourceTag);
    }
    return sendJson(res, 200, parsed, sourceTag);
  } catch (err) {
    return sendJson(res, 502, {
      ok: false,
      error: 'Gagal menghubungi backend KCH: ' + (err && err.message ? err.message : 'Network error')
    }, sourceTag);
  }
};
