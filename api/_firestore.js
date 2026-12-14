'use strict';

const crypto = require('crypto');

const PROJECT_ID = 'kch-team-analytics-production';
const BASE_DOC_PATH = 'projects/' + PROJECT_ID + '/databases/(default)/documents';
const BASE_URL = 'https://firestore.googleapis.com/v1/' + BASE_DOC_PATH;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SCOPE = 'https://www.googleapis.com/auth/datastore';

let cachedToken = null;
let cachedTokenExpMs = 0;

function base64Url(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function getServiceAccount() {
  const rawJson = (process.env.KCH_FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (rawJson) {
    let text = rawJson;
    if (!text.startsWith('{')) {
      try { text = Buffer.from(text, 'base64').toString('utf8').trim(); } catch (ignored) {}
    }
    let parsed;
    try { parsed = JSON.parse(text); } catch (err) {
      throw new Error('DIRECT_FALLBACK:invalid_service_account_json');
    }
    if (parsed.project_id && parsed.project_id !== PROJECT_ID) {
      throw new Error('DIRECT_FALLBACK:wrong_service_account_project');
    }
    if (!parsed.client_email || !parsed.private_key) {
      throw new Error('DIRECT_FALLBACK:incomplete_service_account');
    }
    return {
      clientEmail: String(parsed.client_email).trim(),
      privateKey: String(parsed.private_key).replace(/\\n/g, '\n')
    };
  }

  const clientEmail = (process.env.KCH_FIREBASE_CLIENT_EMAIL || '').trim();
  const privateKey = (process.env.KCH_FIREBASE_PRIVATE_KEY || '').trim();
  if (clientEmail && privateKey) {
    return {
      clientEmail,
      privateKey: privateKey.replace(/\\n/g, '\n')
    };
  }
  return null;
}

function isDirectFirestoreConfigured() {
  try {
    return !!getServiceAccount();
  } catch (err) {
    return false;
  }
}

async function getAccessToken(fetchImpl) {
  const nowMs = Date.now();
  if (cachedToken && nowMs < cachedTokenExpMs - 300000) {
    return cachedToken;
  }
  const sa = getServiceAccount();
  if (!sa) throw new Error('DIRECT_FALLBACK:no_service_account');

  const iat = Math.floor(nowMs / 1000);
  const exp = iat + 3600;
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64Url(JSON.stringify({
    iss: sa.clientEmail,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat,
    exp
  }));
  const unsigned = header + '.' + claim;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = base64Url(signer.sign(sa.privateKey));
  const assertion = unsigned + '.' + signature;

  const doFetch = fetchImpl || fetch;
  const resp = await doFetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + encodeURIComponent(assertion)
  });
  if (!resp.ok) {
    throw new Error('DIRECT_FALLBACK:oauth_token_http_' + resp.status);
  }
  const data = await resp.json();
  if (!data || !data.access_token) {
    throw new Error('DIRECT_FALLBACK:oauth_token_missing');
  }
  cachedToken = data.access_token;
  cachedTokenExpMs = nowMs + (Number(data.expires_in || 3600) * 1000);
  return cachedToken;
}

function decodeValue(fv) {
  if (!fv || typeof fv !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(fv, 'nullValue')) return null;
  if (Object.prototype.hasOwnProperty.call(fv, 'booleanValue')) return Boolean(fv.booleanValue);
  if (Object.prototype.hasOwnProperty.call(fv, 'integerValue')) return Number(fv.integerValue);
  if (Object.prototype.hasOwnProperty.call(fv, 'doubleValue')) return Number(fv.doubleValue);
  if (Object.prototype.hasOwnProperty.call(fv, 'stringValue')) return String(fv.stringValue);
  if (Object.prototype.hasOwnProperty.call(fv, 'timestampValue')) return String(fv.timestampValue);
  if (Object.prototype.hasOwnProperty.call(fv, 'arrayValue')) {
    const vals = fv.arrayValue && Array.isArray(fv.arrayValue.values) ? fv.arrayValue.values : [];
    return vals.map(decodeValue);
  }
  if (Object.prototype.hasOwnProperty.call(fv, 'mapValue')) {
    return decodeFields(fv.mapValue && fv.mapValue.fields ? fv.mapValue.fields : {});
  }
  return null;
}

function decodeFields(fields) {
  const out = {};
  for (const key of Object.keys(fields || {})) {
    out[key] = decodeValue(fields[key]);
  }
  return out;
}

async function batchGetDocs(relPaths, options = {}) {
  const list = Array.isArray(relPaths) ? relPaths : [];
  const result = {};
  if (!list.length) return result;

  const doFetch = options.fetchImpl || fetch;
  const token = options.accessToken || (await getAccessToken(doFetch));
  const pathToRel = {};

  for (let start = 0; start < list.length; start += 100) {
    const slice = list.slice(start, start + 100);
    const documents = [];
    for (const raw of slice) {
      const rel = String(raw || '').replace(/^\/+|\/+$/g, '');
      const full = BASE_DOC_PATH + '/' + rel;
      pathToRel[full] = rel;
      documents.push(full);
    }
    const resp = await doFetch(BASE_URL + ':batchGet', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ documents })
    });
    if (!resp.ok) {
      throw new Error('DIRECT_FALLBACK:firestore_http_' + resp.status);
    }
    const items = await resp.json();
    if (Array.isArray(items)) {
      for (const item of items) {
        if (item && item.found && item.found.name) {
          const rel = pathToRel[item.found.name];
          if (rel) result[rel] = decodeFields(item.found.fields || {});
        } else if (item && item.missing) {
          const rel = pathToRel[item.missing];
          if (rel) result[rel] = null;
        }
      }
    }
  }
  return result;
}

function decodeTableDoc(tableName, docMap) {
  const metaRel = 'kch_tables/' + tableName;
  const meta = docMap[metaRel];
  if (!meta || meta.table !== tableName || !Array.isArray(meta.headers)) return null;
  const chunkCount = Number(meta.chunk_count || 0);
  let rows = [];
  if (chunkCount === 0) {
    rows = meta.rows_json ? JSON.parse(meta.rows_json) : [];
  } else {
    for (let i = 0; i < chunkCount; i++) {
      const chunkDoc = docMap[metaRel + '__c' + i];
      if (!chunkDoc || typeof chunkDoc.rows_json !== 'string') return null;
      const part = JSON.parse(chunkDoc.rows_json);
      if (!Array.isArray(part)) return null;
      rows = rows.concat(part);
    }
  }
  if (!Array.isArray(rows) || rows.length !== Number(meta.row_count || 0)) return null;
  return {
    headers: meta.headers.slice(),
    rows,
    hash: String(meta.hash || ''),
    updatedAt: String(meta.updated_at || '')
  };
}

async function loadDirectBundle({ tableNames, sessionHash }, options = {}) {
  const uniqueTables = Array.from(new Set(tableNames || []));
  const rels = [
    '_kch_auth/roster',
    '_kch_system/dirty',
    ...uniqueTables.map(name => 'kch_tables/' + name)
  ];
  if (sessionHash) rels.push('_kch_sessions/' + sessionHash);

  const docs = await batchGetDocs(rels, options);
  const chunkRels = [];
  for (const name of uniqueTables) {
    const rel = 'kch_tables/' + name;
    const count = docs[rel] ? Number(docs[rel].chunk_count || 0) : 0;
    for (let i = 0; i < count; i++) chunkRels.push(rel + '__c' + i);
  }
  if (chunkRels.length) {
    const extra = await batchGetDocs(chunkRels, options);
    Object.assign(docs, extra);
  }

  let dirty = [];
  if (docs['_kch_system/dirty'] && docs['_kch_system/dirty'].dirty_json) {
    try { dirty = JSON.parse(docs['_kch_system/dirty'].dirty_json); } catch (ignored) {}
  }
  const dirtySet = new Set(Array.isArray(dirty) ? dirty : []);
  for (const name of uniqueTables) {
    if (dirtySet.has(name)) {
      throw new Error('DIRECT_FALLBACK:dirty_table_' + name);
    }
  }

  let roster = null;
  if (docs['_kch_auth/roster'] && docs['_kch_auth/roster'].roster_json) {
    try { roster = JSON.parse(docs['_kch_auth/roster'].roster_json); } catch (ignored) {}
  }

  const tables = {};
  for (const name of uniqueTables) {
    const decoded = decodeTableDoc(name, docs);
    if (!decoded) {
      throw new Error('DIRECT_FALLBACK:missing_table_' + name);
    }
    tables[name] = decoded;
  }

  return {
    roster,
    session: sessionHash ? docs['_kch_sessions/' + sessionHash] || null : null,
    tables
  };
}

function resetTokenCache() {
  cachedToken = null;
  cachedTokenExpMs = 0;
}

module.exports = {
  PROJECT_ID,
  getServiceAccount,
  isDirectFirestoreConfigured,
  getAccessToken,
  decodeValue,
  decodeFields,
  batchGetDocs,
  decodeTableDoc,
  loadDirectBundle,
  resetTokenCache
};
