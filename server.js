'use strict';
// Retouche féerique : serveur sans dépendance (Node 18+).
// Deux façons de payer la retouche : 1) compte Higgsfield du visiteur (ses crédits), 2) clé fal.ai du serveur (mot de passe).
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = +process.env.PORT || 3100;
const KEY = process.env.FAL_KEY || '';
const PASS = process.env.APP_PASSWORD || '';
const MAX_DAY = +process.env.MAX_IMAGES_PER_DAY || 20;
const MAX_PER_ORDER = 3;
const HF_MAX_DAY = +process.env.HF_MAX_CREDITS_DAY || 45;
const DEMO = !KEY;
const HF = (process.env.HF_BASE || 'https://mcp.higgsfield.ai').replace(/\/$/, '');
const DATA = process.env.DATA_DIR || path.join(__dirname, 'data');
if (!PASS) { console.error('APP_PASSWORD manquant (voir .env.example)'); process.exit(1); }
fs.mkdirSync(DATA, { recursive: true });
const HIST = path.join(DATA, 'history'); fs.mkdirSync(HIST, { recursive: true });
const IDRE = /^[0-9a-f-]{36}$/;
const histList = () => {
  const out = [];
  for (const f of fs.readdirSync(HIST)) if (f.endsWith('.json')) { try { out.push(JSON.parse(fs.readFileSync(path.join(HIST, f), 'utf8'))); } catch {} }
  return out.sort((a, b) => b.t - a.t).slice(0, 80);
};
async function saveJob(id, job) {
  const files = [];
  for (let i = 0; i < job.urls.length; i++) {
    const u = new URL(job.urls[i]);
    if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1') throw new Error('url');
    const r = await fetch(u); if (!r.ok) throw new Error('dl ' + r.status);
    fs.writeFileSync(path.join(HIST, `${id}-${i + 1}.jpg`), Buffer.from(await r.arrayBuffer()));
    files.push(i + 1);
  }
  let thumb = false;
  if (/^data:image\/jpeg;base64,/.test(job.thumb || '')) { fs.writeFileSync(path.join(HIST, `${id}-avant.jpg`), Buffer.from(job.thumb.split(',')[1], 'base64')); thumb = true; }
  let orig = false;
  if (/^data:image\/jpeg;base64,/.test(job.orig || '')) { fs.writeFileSync(path.join(HIST, `${id}-orig.jpg`), Buffer.from(job.orig.split(',')[1], 'base64')); orig = true; }
  job.orig = '';
  const meta = { id, t: Date.now(), label: job.label || '', client: '', fav: false, settings: job.settings || null, n: files.length, thumb, orig };
  fs.writeFileSync(path.join(HIST, id + '.json'), JSON.stringify(meta));
  return meta;
}
const imgPaths = m => Array.from({ length: m.n }, (_, i) => `/api/img/${m.id}-${i + 1}.jpg`);


const ENDPOINT = 'bytedance/seedream/v5.5/edit';
const PRICE = 0.0645;           // $ par image (fal.ai, ~2K)
const HF_CREDITS = 1.5;         // crédits Higgsfield par image (Seedream 5.5, 2K)
const SIZE = { '4:5': { width: 1792, height: 2240 }, '9:16': { width: 1536, height: 2720 }, '2:3': { width: 1664, height: 2496 } };
const HF_ASPECT = { '4:5': '3:4', '9:16': '9:16', '2:3': '2:3', auto: 'auto' };

const sha = s => crypto.createHash('sha256').update(s).digest();
const b64u = b => Buffer.from(b).toString('base64url');
const okPass = p => crypto.timingSafeEqual(sha(String(p || '')), sha(PASS));
const fails = new Map();
const blocked = ip => { const f = fails.get(ip); return f && f.n >= 5 && Date.now() < f.until; };
const fail = ip => { const f = fails.get(ip) || { n: 0 }; f.n++; f.until = Date.now() + 60000; fails.set(ip, f); };

let day = '', used = 0;
const take = n => { const d = new Date().toISOString().slice(0, 10); if (d !== day) { day = d; used = 0; } if (used + n > MAX_DAY) return false; used += n; return true; };
const refund = n => { used = Math.max(0, used - n); };
let hfDay = '', hfUsed = 0;
const takeHf = c => { const d = new Date().toISOString().slice(0, 10); if (d !== hfDay) { hfDay = d; hfUsed = 0; } if (hfUsed + c > HF_MAX_DAY) return false; hfUsed += c; return true; };
const refundHf = c => { hfUsed = Math.max(0, hfUsed - c); };
const dynHosts = new Set();

/* ---------- sessions (connexion Higgsfield) ---------- */
const SF = path.join(DATA, 'sessions.json'), CF = path.join(DATA, 'hf-client.json');
let sessions = {}, clients = {};
try { sessions = JSON.parse(fs.readFileSync(SF, 'utf8')); } catch {}
try { clients = JSON.parse(fs.readFileSync(CF, 'utf8')); } catch {}
const saveS = () => { try { fs.writeFileSync(SF, JSON.stringify(sessions), { mode: 0o600 }); } catch (e) { console.error(e.message); } };
const saveC = () => { try { fs.writeFileSync(CF, JSON.stringify(clients), { mode: 0o600 }); } catch (e) { console.error(e.message); } };
const vol = {};                 // état volatil MCP par session
const pending = new Map();      // état OAuth en cours
setInterval(() => { const t = Date.now() - 600e3; for (const [k, v] of pending) if (v.t < t) pending.delete(k); }, 60e3).unref();
const cookie = (req, n) => { for (const c of (req.headers.cookie || '').split(/;\s*/)) { const i = c.indexOf('='); if (c.slice(0, i) === n) return c.slice(i + 1); } return ''; };
const baseUrl = req => (process.env.PUBLIC_URL || ((req.headers['x-forwarded-proto'] || 'http') + '://' + (req.headers['x-forwarded-host'] || req.headers.host))).replace(/\/$/, '');

let meta;
async function oauthMeta() {
  if (!meta) { const r = await fetch(HF + '/.well-known/oauth-authorization-server'); if (!r.ok) throw new Error('Higgsfield injoignable'); meta = await r.json(); }
  return meta;
}
async function clientId(redirect) {
  if (clients[redirect]) return clients[redirect];
  const m = await oauthMeta();
  const r = await fetch(m.registration_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Retouche féerique', redirect_uris: [redirect], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: 'openid email offline_access' }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.client_id) throw new Error('Higgsfield a refusé d\'enregistrer le site : ' + JSON.stringify(j).slice(0, 200));
  clients[redirect] = j.client_id; saveC(); return j.client_id;
}
async function tokenReq(form) {
  const m = await oauthMeta();
  const r = await fetch(m.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body: new URLSearchParams(form) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw Object.assign(new Error('Connexion Higgsfield refusée'), { status: 401 });
  return j;
}
async function hfToken(ctx) {
  const h = ctx.s.hf;
  if (Date.now() < h.exp - 60000) return h.access;
  if (!h.refresh) throw Object.assign(new Error('Session Higgsfield expirée, reconnecte-toi'), { status: 401 });
  const j = await tokenReq({ grant_type: 'refresh_token', refresh_token: h.refresh, client_id: h.cid });
  h.access = j.access_token; if (j.refresh_token) h.refresh = j.refresh_token; h.exp = Date.now() + (j.expires_in || 3600) * 1000; saveS();
  return h.access;
}

/* ---------- client MCP (Streamable HTTP) ---------- */
const parseMsg = t => {
  t = t.trim(); if (!t) return null; let msgs = [];
  if (t[0] === '{') msgs = [JSON.parse(t)];
  else for (const l of t.split('\n')) if (l.startsWith('data:')) { try { msgs.push(JSON.parse(l.slice(5))); } catch {} }
  return msgs.find(m => m.result || m.error) || null;
};
let rid = 1;
async function mcpRaw(ctx, body) {
  const v = vol[ctx.key] || (vol[ctx.key] = {});
  const h = { Authorization: 'Bearer ' + await hfToken(ctx), 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-06-18' };
  if (v.sid) h['Mcp-Session-Id'] = v.sid;
  const r = await fetch(HF + '/mcp', { method: 'POST', headers: h, body: JSON.stringify(body) });
  const sid = r.headers.get('mcp-session-id'); if (sid) v.sid = sid;
  const t = await r.text();
  if (r.status === 401) throw Object.assign(new Error('Session Higgsfield expirée, reconnecte-toi'), { status: 401 });
  if (!r.ok) throw new Error('Higgsfield ' + r.status + ' ' + t.slice(0, 160));
  return parseMsg(t);
}
async function mcpInit(ctx) {
  const v = vol[ctx.key] || (vol[ctx.key] = {}); v.sid = ''; v.ready = false;
  await mcpRaw(ctx, { jsonrpc: '2.0', id: rid++, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'retouche-feerique', version: '1.0' } } });
  await mcpRaw(ctx, { jsonrpc: '2.0', method: 'notifications/initialized' });
  v.ready = true;
}
async function tool(ctx, name, args) {
  const v = vol[ctx.key] || (vol[ctx.key] = {});
  if (!v.ready) await mcpInit(ctx);
  const call = () => mcpRaw(ctx, { jsonrpc: '2.0', id: rid++, method: 'tools/call', params: { name, arguments: args } });
  let m;
  try { m = await call(); } catch (e) { if (e.status === 401) throw e; await mcpInit(ctx); m = await call(); }
  if (!m) throw new Error('Réponse vide de Higgsfield');
  if (m.error) throw new Error(m.error.message || 'Erreur Higgsfield');
  const txt = (m.result.content || []).map(c => c.text || '').join('\n');
  if (m.result.isError) throw new Error(txt.slice(0, 300));
  return txt;
}
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
async function hfStart(ctx, b, count) {
  const up = await tool(ctx, 'media_upload', { filename: 'photo.jpg', content_type: 'image/jpeg' });
  const mid = (up.match(UUID) || [])[0];
  const uurl = (up.match(/'(https?:\/\/[^']+)'/) || [])[1];
  if (!mid || !uurl) throw new Error('Envoi de la photo impossible (réponse inattendue de Higgsfield)');
  const put = await fetch(uurl, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg', 'If-None-Match': '*' }, body: Buffer.from(b.image.split(',')[1], 'base64') });
  if (!put.ok) throw new Error('Higgsfield a refusé la photo (' + put.status + ')');
  await tool(ctx, 'media_confirm', { type: 'image', media_id: mid });
  const out = await tool(ctx, 'generate_image', { params: { model: 'seedream_5_5', resolution: '2k', aspect_ratio: HF_ASPECT[b.aspect] || 'auto', count, use_unlim: false, medias: [{ value: mid, role: 'image_references' }], prompt: b.prompt } });
  const ids = [...new Set((out.match(UUID) || []).filter(x => x !== mid))];
  if (!ids.length) throw new Error('Higgsfield n\'a pas lancé la retouche : ' + out.replace(/\s+/g, ' ').slice(0, 220));
  return ids;
}
async function hfPoll(ctx, job) {
  const t = await tool(ctx, 'jobs_wait', { jobs: job.ids.map((id, i) => ({ index: i, job_id: id })), timeout_seconds: 0 });
  if (!/all_terminal:\s*true/.test(t)) return;
  const urls = [...new Set(t.match(/https?:\/\/[^\s"',]+\.(?:png|jpe?g|webp)/gi) || [])];
  if (!urls.length) { job.error = /\b(failed|nsfw|ip_detected)\b/.test(t) ? 'Higgsfield a refusé ou échoué la retouche (photo bloquée par son filtre ?)' : 'Aucune image reçue de Higgsfield'; return; }
  job.urls = urls; job.done = true;
}

/* ---------- fal.ai ---------- */
const jobs = new Map();
setInterval(() => { const t = Date.now() - 2 * 3600e3; for (const [k, v] of jobs) if (v.created < t) jobs.delete(k); }, 600e3).unref();
async function fal(url, opt = {}) {
  const r = await fetch(url, { ...opt, headers: { Authorization: 'Key ' + KEY, 'Content-Type': 'application/json' } });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = {}; }
  if (!r.ok) throw new Error('fal ' + r.status + ' ' + (j.detail ? JSON.stringify(j.detail).slice(0, 200) : t.slice(0, 200)));
  return j;
}
async function poll(job, ctx) {
  if (job.done || job.error) return;
  try {
    if (job.provider === 'hf') return await hfPoll(ctx, job);
    if (DEMO) { if (Date.now() > job.readyAt) { job.urls = job.demo; job.done = true; } return; }
    const s = await fal(job.status_url);
    if (s.status === 'COMPLETED') {
      const r = await fal(job.response_url);
      job.urls = (r.images || []).map(i => i.url); job.done = true;
      if (!job.urls.length) job.error = 'Aucune image reçue (le filtre de sécurité a peut-être bloqué la photo).';
    }
  } catch (e) { if (e.status === 401) throw e; job.error = String(e.message || e); }
}

/* ---------- serveur ---------- */
const send = (res, code, obj, extra = {}) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra }); res.end(JSON.stringify(obj)); };
const redirect = (res, to, extra = {}) => { res.writeHead(302, { Location: to, 'Cache-Control': 'no-store', ...extra }); res.end(); };
const readBody = (req, max = 14e6) => new Promise((ok, ko) => {
  let n = 0; const a = [];
  req.on('data', c => { n += c.length; if (n > max) { ko(new Error('Photo trop lourde')); req.destroy(); } else a.push(c); });
  req.on('end', () => ok(Buffer.concat(a).toString())); req.on('error', ko);
});
const okHost = h => /(^|\.)(fal\.media|fal\.run|fal\.ai|cloudfront\.net)$/.test(h) || dynHosts.has(h);

const server = http.createServer(async (req, res) => {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    const sid = cookie(req, 'sid');
    const ctx = sid && sessions[sid] ? { key: sid, s: sessions[sid] } : null;
    const authedS = !!(ctx && ctx.s.authed && Date.now() - (ctx.s.at || 0) < 30 * 864e5);
    const hfOk0 = !!(ctx && ctx.s.hf);

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
    }
    if (req.method === 'GET' && url.pathname === '/api/config') return send(res, 200, { demo: DEMO, price: PRICE, hfCredits: HF_CREDITS, maxDay: MAX_DAY, maxPerOrder: MAX_PER_ORDER });

    if (req.method === 'GET' && url.pathname === '/auth/higgsfield') {
      if (!authedS) return redirect(res, '/?hf=mdp');
      const back = baseUrl(req) + '/auth/higgsfield/callback';
      const m = await oauthMeta(), cid = await clientId(back);
      const verifier = b64u(crypto.randomBytes(32)), state = b64u(crypto.randomBytes(16));
      pending.set(state, { verifier, back, cid, t: Date.now() });
      const a = new URL(m.authorization_endpoint);
      a.search = new URLSearchParams({ response_type: 'code', client_id: cid, redirect_uri: back, code_challenge: b64u(sha(verifier)), code_challenge_method: 'S256', state, scope: 'openid email offline_access', resource: HF + '/mcp' }).toString();
      return redirect(res, a.toString());
    }
    if (req.method === 'GET' && url.pathname === '/auth/higgsfield/callback') {
      const p = pending.get(url.searchParams.get('state')); pending.delete(url.searchParams.get('state'));
      if (!authedS) return redirect(res, '/?hf=mdp');
      const code = url.searchParams.get('code');
      if (!p || !code) return redirect(res, '/?hf=erreur');
      try {
        const j = await tokenReq({ grant_type: 'authorization_code', code, redirect_uri: p.back, client_id: p.cid, code_verifier: p.verifier });
        const id = sid && sessions[sid] ? sid : b64u(crypto.randomBytes(24));
        sessions[id] = { ...(sessions[id] || {}), authed: true, at: Date.now(), hf: { cid: p.cid, access: j.access_token, refresh: j.refresh_token || '', exp: Date.now() + (j.expires_in || 3600) * 1000 } };
        delete vol[id]; saveS();
        return redirect(res, '/?hf=ok', { 'Set-Cookie': `sid=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${p.back.startsWith('https') ? '; Secure' : ''}` });
      } catch { return redirect(res, '/?hf=erreur'); }
    }

    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Introuvable' });

    const hp = req.headers['x-pass'];
    if (hp && blocked(ip)) return send(res, 429, { error: 'Trop d\'essais, réessaie dans une minute.' });
    const hdrOk = hp ? okPass(hp) : false;
    if (hp && !hdrOk) fail(ip); else if (hdrOk) fails.delete(ip);
    const passOk = hdrOk || authedS;
    const hfOk = passOk && hfOk0;

    if (req.method === 'GET' && url.pathname === '/api/me') {
      let hf = null;
      if (hfOk) {
        hf = { credits: null };
        try { const m = (await tool(ctx, 'balance', {})).match(/Credits:\s*([\d.,]+)/i); if (m) hf.credits = m[1]; }
        catch (e) { if (e.status === 401) { delete ctx.s.hf; saveS(); hf = null; } }
      }
      return send(res, 200, { pass: passOk, hf, hfUsed, hfMax: HF_MAX_DAY });
    }
    if (req.method === 'POST' && url.pathname === '/api/hf/logout') { if (ctx) { delete ctx.s.hf; delete vol[ctx.key]; saveS(); } return send(res, 200, { ok: true }); }
    if (req.method === 'POST' && url.pathname === '/api/login') {
      if (!hdrOk) return send(res, 401, { error: 'Mot de passe incorrect' });
      const id = sid && sessions[sid] ? sid : b64u(crypto.randomBytes(24));
      sessions[id] = { ...(sessions[id] || {}), authed: true, at: Date.now() }; saveS();
      return send(res, 200, { ok: true }, { 'Set-Cookie': `sid=${id}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000${baseUrl(req).startsWith('https') ? '; Secure' : ''}` });
    }
    if (req.method === 'POST' && url.pathname === '/api/logout') { if (ctx) { delete ctx.s.authed; delete ctx.s.hf; delete vol[ctx.key]; saveS(); } return send(res, 200, { ok: true }); }

    if (req.method === 'POST' && url.pathname === '/api/retouche') {
      const b = JSON.parse(await readBody(req));
      const prov = b.provider === 'hf' ? 'hf' : 'fal';
      if (!passOk) return send(res, 401, { error: 'Mot de passe requis' });
      if (prov === 'hf' && !hfOk) return send(res, 401, { error: 'Connecte-toi d\'abord avec Higgsfield' });
      if (prov === 'fal' && !passOk) return send(res, 401, { error: 'Mot de passe incorrect' });
      const count = Math.max(1, Math.min(MAX_PER_ORDER, +b.count || 1));
      if (!/^data:image\/(jpeg|png);base64,/.test(b.image || '')) return send(res, 400, { error: 'Photo invalide' });
      if (typeof b.prompt !== 'string' || b.prompt.length < 20 || b.prompt.length > 3000) return send(res, 400, { error: 'Commande invalide' });
      const id = crypto.randomUUID();
      const job = { provider: prov, created: Date.now(), count, label: String(b.label || '').slice(0, 90), thumb: typeof b.thumb === 'string' && b.thumb.length < 400000 ? b.thumb : '', orig: b.image, settings: b.settings && JSON.stringify(b.settings).length < 4000 ? b.settings : null };
      if (prov === 'hf') {
        const cr = count * HF_CREDITS;
        if (!takeHf(cr)) return send(res, 429, { error: `Plafond du jour atteint (${HF_MAX_DAY} crédits Higgsfield). Il se remet à zéro demain.` });
        try { job.ids = await hfStart(ctx, b, count); job.owner = ctx.key; job.cr = cr; }
        catch (e) { refundHf(cr); return send(res, e.status === 401 ? 401 : 502, { error: e.message }); }
        jobs.set(id, job);
        return send(res, 200, { id, count, credits: +(count * HF_CREDITS).toFixed(1) });
      }
      if (!take(count)) return send(res, 429, { error: `Limite du jour atteinte (${MAX_DAY} images). Elle se remet à zéro demain.` });
      try {
        if (DEMO) { job.readyAt = Date.now() + 4000; job.demo = Array(count).fill(b.image); }
        else {
          const body = { prompt: b.prompt, image_urls: [b.image], num_images: count, output_format: 'jpeg', image_size: SIZE[b.aspect] || 'auto_2K' };
          const j = await fal('https://queue.fal.run/' + ENDPOINT, { method: 'POST', body: JSON.stringify(body) });
          job.status_url = j.status_url; job.response_url = j.response_url;
        }
      } catch (e) { refund(count); return send(res, 502, { error: 'Le moteur IA a refusé la demande : ' + e.message }); }
      jobs.set(id, job);
      return send(res, 200, { id, count, cost: +(count * PRICE).toFixed(3), usedToday: used });
    }

    const m = url.pathname.match(/^\/api\/result\/([0-9a-f-]{36})$/);
    if (req.method === 'GET' && m) {
      const job = jobs.get(m[1]); if (!job) return send(res, 404, { error: 'Commande introuvable (serveur redémarré ?)' });
      if (!passOk || (job.provider === 'hf' && !(hfOk && job.owner === ctx.key))) return send(res, 401, { error: 'Non autorisé' });
      try { await poll(job, ctx); } catch (e) { return send(res, 401, { error: e.message }); }
      if (job.error) return send(res, 200, { state: 'error', error: job.error });
      if (!job.done) return send(res, 200, { state: 'running' });
      if (!job.meta) { try { job.meta = await saveJob(m[1], job); } catch (e) { console.error('historique:', e.message); } }
      return send(res, 200, { state: 'done', images: job.meta ? imgPaths(job.meta) : job.urls, saved: !!job.meta });
    }

    if (url.pathname === '/api/history' && req.method === 'GET') {
      if (!passOk) return send(res, 401, { error: 'Non autorisé' });
      return send(res, 200, { items: histList().map(m => ({ id: m.id, t: m.t, label: m.label, client: m.client || '', fav: !!m.fav, settings: m.settings || null, thumb: m.thumb ? `/api/img/${m.id}-avant.jpg` : '', orig: m.orig ? `/api/img/${m.id}-orig.jpg` : '', images: imgPaths(m) })) });
    }
    const im = url.pathname.match(/^\/api\/img\/([0-9a-f-]{36})-(avant|orig|\d)\.jpg$/);
    if (im && req.method === 'GET') {
      if (!passOk) return send(res, 401, { error: 'Non autorisé' });
      const f = path.join(HIST, `${im[1]}-${im[2]}.jpg`);
      if (!fs.existsSync(f)) return send(res, 404, { error: 'Introuvable' });
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
      return res.end(fs.readFileSync(f));
    }
    const dm = url.pathname.match(/^\/api\/history\/([0-9a-f-]{36})$/);
    if (dm && req.method === 'POST') {
      if (!passOk) return send(res, 401, { error: 'Non autorisé' });
      const mf = path.join(HIST, dm[1] + '.json'); if (!fs.existsSync(mf)) return send(res, 404, { error: 'Introuvable' });
      const b = JSON.parse(await readBody(req, 1e5)), m = JSON.parse(fs.readFileSync(mf, 'utf8'));
      if (typeof b.client === 'string') m.client = b.client.trim().slice(0, 60);
      if (typeof b.fav === 'boolean') m.fav = b.fav;
      fs.writeFileSync(mf, JSON.stringify(m)); return send(res, 200, { ok: true });
    }
    if (dm && req.method === 'DELETE') {
      if (!passOk) return send(res, 401, { error: 'Non autorisé' });
      for (const f of fs.readdirSync(HIST)) if (f.startsWith(dm[1])) fs.unlinkSync(path.join(HIST, f));
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/hf/library') {
      if (!hfOk) return send(res, 401, { error: 'Connecte d\'abord Higgsfield' });
      const cur = url.searchParams.get('cursor');
      let txt;
      try { txt = await tool(ctx, 'show_generations', { type: 'image', size: 24, ...(cur ? { cursor: cur } : {}) }); }
      catch (e) { return send(res, e.status === 401 ? 401 : 502, { error: e.message }); }
      let j = null; try { j = JSON.parse(txt); } catch { const a = txt.indexOf('{'), z = txt.lastIndexOf('}'); if (a >= 0 && z > a) { try { j = JSON.parse(txt.slice(a, z + 1)); } catch {} } }
      const urlsOf = (o, key = '', out = []) => { if (typeof o === 'string') { if (/^(https:\/\/|http:\/\/127\.0\.0\.1[:/])/.test(o) && (/url|raw|src|image/i.test(key) || /\.(png|jpe?g|webp)(\?|$)/i.test(o))) out.push(o); } else if (Array.isArray(o)) o.forEach(x => urlsOf(x, key, out)); else if (o && typeof o === 'object') for (const k of Object.keys(o)) urlsOf(o[k], k, out); return out; };
      const list = j ? (Array.isArray(j) ? j : j.generations || j.items || j.results || j.jobs || []) : [];
      const items = [];
      for (const g of list) {
        const imgs = [...new Set(urlsOf(g.results ?? g.result ?? g))].filter(u => !/thumb|avatar/i.test(u) || true);
        for (const u of imgs) { try { dynHosts.add(new URL(u).hostname); } catch {} }
        if (imgs.length) items.push({ id: String(g.id || ''), model: g.model || '', prompt: String(g.params?.prompt || g.prompt || '').slice(0, 200), t: Date.parse(g.created_at || g.createdAt || '') || 0, images: imgs.slice(0, 4) });
      }
      return send(res, 200, { items, next: j && (j.next_cursor ?? null) });
    }

    if (req.method === 'GET' && url.pathname === '/api/dl') {
      if (!passOk) return send(res, 401, { error: 'Non autorisé' });
      const u = new URL(url.searchParams.get('u') || '');
      if ((u.protocol !== 'https:' && u.hostname !== '127.0.0.1') || !okHost(u.hostname)) return send(res, 400, { error: 'Adresse refusée' });
      const r = await fetch(u);
      if (!r.ok) return send(res, 502, { error: 'Téléchargement impossible' });
      res.writeHead(200, { 'Content-Type': r.headers.get('content-type') || 'image/jpeg', 'Cache-Control': 'no-store' });
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    return send(res, 404, { error: 'Introuvable' });
  } catch (e) { return send(res, 500, { error: String(e.message || e) }); }
});

server.listen(PORT, '127.0.0.1', () => console.log(`Retouche féerique sur http://127.0.0.1:${PORT}${DEMO ? ' (fal.ai en MODE DÉMO, pas de FAL_KEY)' : ''}`));
