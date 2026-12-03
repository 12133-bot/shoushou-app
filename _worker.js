// 收售利润表 · 临时收件箱 Worker（Pages 高级模式）
// 当前 Cloudflare token 没有 KV/R2 权限，队列用 GitHub 私有仓库做持久化：
// OCR 先 AES-GCM 加密再提交，Git 历史里只有密文，没有原始地址/手机号。
// 生成时由 部署.py 注入密钥，不要把带密钥的版本提交到仓库。
let INBOX_KEY = '';
let ENC_KEY = '';
let GH_TOKEN = '';
let GH_REPO = '';
let GH_BRANCH = 'main';
const PREFIX = 'inbox/';
const MAX_ITEMS = 20;
const MAX_AGE_MS = 3 * 24 * 3600 * 1000;
const DEDUPE_MS = 10 * 60 * 1000;

function bindEnv(env) {
  if (!env) return;
  if (env.INBOX_KEY) INBOX_KEY = String(env.INBOX_KEY).trim();
  if (env.INBOX_ENC_KEY) ENC_KEY = String(env.INBOX_ENC_KEY).trim();
  if (env.GITHUB_TOKEN) GH_TOKEN = String(env.GITHUB_TOKEN).trim();
  if (env.GITHUB_REPO) GH_REPO = String(env.GITHUB_REPO).trim();
  if (env.GITHUB_BRANCH) GH_BRANCH = String(env.GITHUB_BRANCH).trim() || 'main';
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'content-type,x-inbox-key',
  'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS'
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store', ...CORS }
  });
}
function b64(buf) {
  let s = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}
function unb64(s) {
  const raw = atob(String(s || '').replace(/[\r\n\s]/g, ''));
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
let _key = null;
async function encKey() {
  if (_key) return _key;
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ENC_KEY));
  _key = await crypto.subtle.importKey('raw', h, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  return _key;
}
async function encryptText(text) {
  const key = await encKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text));
  return JSON.stringify({ v: 1, iv: b64(iv), ct: b64(ct) });
}
async function decryptText(raw) {
  const obj = JSON.parse(raw);
  if (!obj || obj.v !== 1 || !obj.iv || !obj.ct) return '';
  const key = await encKey();
  const buf = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(obj.iv) }, key, unb64(obj.ct));
  return new TextDecoder().decode(buf);
}
function ghHeaders() {
  return {
    'Authorization': 'Bearer ' + GH_TOKEN,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'shoushou-inbox-worker'
  };
}
async function gh(path, init = {}) {
  return fetch('https://api.github.com/repos/' + GH_REPO + path, {
    ...init,
    headers: { ...ghHeaders(), ...(init.headers || {}) }
  });
}
async function listFiles() {
  const r = await gh('/contents/' + PREFIX + '?ref=' + encodeURIComponent(GH_BRANCH) + '&_=' + Date.now());
  if (r.status === 404) return [];
  if (!r.ok) throw new Error('github list ' + r.status);
  const arr = await r.json();
  return Array.isArray(arr) ? arr.filter(x => x && x.type === 'file' && /\.json$/i.test(x.name)) : [];
}
async function getFile(name) {
  const r = await gh('/contents/' + PREFIX + encodeURIComponent(name) + '?ref=' + encodeURIComponent(GH_BRANCH) + '&_=' + Date.now());
  if (!r.ok) return { __error: true, __status: r.status, __body: (await r.text()).slice(0, 160) };
  return r.json();
}
async function putFile(name, text) {
  const body = JSON.stringify({
    message: 'inbox item ' + name,
    content: b64(new TextEncoder().encode(text))
  });
  const r = await gh('/contents/' + PREFIX + encodeURIComponent(name), {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body
  });
  if (!r.ok) throw new Error('github put ' + r.status);
  return r.json();
}
async function deleteFile(name, sha) {
  const r = await gh('/contents/' + PREFIX + encodeURIComponent(name), {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'inbox consumed', sha })
  });
  return r.ok;
}
function itemTime(name) {
  const m = /^q(\d{10,})/.exec(String(name || ''));
  return m ? Number(m[1]) : 0;
}
async function textHash(text) {
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(h)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}
async function cleanupFiles(files) {
  const now = Date.now();
  let removed = 0;
  const sorted = files.slice().sort((a, b) => itemTime(a.name) - itemTime(b.name));
  for (const f of sorted) {
    const t = itemTime(f.name);
    const tooOld = t && now - t > MAX_AGE_MS;
    const tooMany = sorted.length - removed > MAX_ITEMS;
    if (!tooOld && !tooMany) continue;
    try {
      const j = await getFile(f.name);
      if (j && j.sha) await deleteFile(f.name, j.sha);
      removed++;
      if (removed >= 5) break;
    } catch (e) {}
  }
  return removed;
}

async function handleInbox(request) {
  if (request.headers.get('X-Inbox-Key') !== INBOX_KEY) return json({ error: 'unauthorized' }, 401);
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

  if (request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
    const text = String((body && body.text) || '').trim();
    if (!text || text.length > 40000) return json({ error: 'empty or too long' }, 400);
    const files = await listFiles();
    await cleanupFiles(files);
    const hash = await textHash(text);
    const now = Date.now();
    for (const f of files) {
      if (!f.name || f.name.indexOf('-' + hash + '.json') < 0) continue;
      const t = itemTime(f.name);
      if (t && now - t < DEDUPE_MS) {
        return json({ ok: true, id: f.name.replace(/\.json$/i, ''), duplicate: true });
      }
    }
    const name = 'q' + now + '-' + hash + '.json';
    const encrypted = await encryptText(text);
    await putFile(name, encrypted);
    return json({ ok: true, id: name.replace(/\.json$/i, '') });
  }

  if (request.method === 'GET') {
    const files = await listFiles();
    await cleanupFiles(files);
    files.sort((a, b) => (String(a.name) < String(b.name) ? -1 : 1));
    const picked = files.slice(-MAX_ITEMS);
    const items = [];
    const dbg = [];
    for (const f of picked) {
      try {
        const j = await getFile(f.name);
        if (!j || j.__error) { dbg.push({ id: f.name, step: 'fetch-error', status: j && j.__status, body: j && j.__body }); continue; }
        if (!j.content) { dbg.push({ id: f.name, step: 'no-content', keys: Object.keys(j).slice(0, 8) }); continue; }
        const plain = await decryptText(new TextDecoder().decode(unb64(j.content)));
        if (plain) items.push({ id: f.name.replace(/\.json$/i, ''), text: plain });
        else dbg.push({ id: f.name, step: 'empty-plain' });
      } catch (e) {
        dbg.push({ id: f.name, step: 'error', error: String(e && e.message || e) });
      }
    }
    return json({ ok: true, items, count: items.length, dbg: dbg.slice(0, 5) });
  }

  if (request.method === 'DELETE') {
    const id = decodeURIComponent(url.pathname.split('/').pop() || '');
    if (!/^[A-Za-z0-9._-]+$/.test(id)) return json({ error: 'bad id' }, 400);
    const name = id.endsWith('.json') ? id : (id + '.json');
    const f = await getFile(name);
    if (!f || !f.sha) return json({ ok: true, missing: true });
    const ok = await deleteFile(name, f.sha);
    return json({ ok });
  }
  return json({ error: 'method' }, 405);
}

export default {
  async fetch(request, env) {
    bindEnv(env);
    const url = new URL(request.url);
    if (url.pathname === '/api/inbox' || url.pathname.startsWith('/api/inbox/')) {
      try { return await handleInbox(request); }
      catch (e) { return json({ error: String(e && e.message || e) }, 500); }
    }
    return env.ASSETS.fetch(request);
  }
};
