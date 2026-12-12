'use strict';
// Retouche féerique : serveur sans dépendance (Node 18+). Garde la clé fal.ai secrète.
const http = require('http'), fs = require('fs'), path = require('path'), crypto = require('crypto');
const PORT = +process.env.PORT || 3100;
const KEY = process.env.FAL_KEY || '';
const PASS = process.env.APP_PASSWORD || '';
const MAX_DAY = +process.env.MAX_IMAGES_PER_DAY || 20;
const MAX_PER_ORDER = 3;
const DEMO = !KEY;
if (!PASS) { console.error('APP_PASSWORD manquant (voir .env.example)'); process.exit(1); }

const ENDPOINT = 'bytedance/seedream/v5.5/edit';
const PRICE = 0.0645; // $ par image à ~2K, 1 photo en entrée
const SIZE = { '4:5': { width: 1792, height: 2240 }, '9:16': { width: 1536, height: 2720 }, '2:3': { width: 1664, height: 2496 } };

const sha = s => crypto.createHash('sha256').update(s).digest();
const okPass = p => crypto.timingSafeEqual(sha(String(p || '')), sha(PASS));
const fails = new Map();
const blocked = ip => { const f = fails.get(ip); return f && f.n >= 5 && Date.now() < f.until; };
const fail = ip => { const f = fails.get(ip) || { n: 0 }; f.n++; f.until = Date.now() + 60000; fails.set(ip, f); };

let day = '', used = 0;
const take = n => { const d = new Date().toISOString().slice(0, 10); if (d !== day) { day = d; used = 0; } if (used + n > MAX_DAY) return false; used += n; return true; };
const refund = n => { used = Math.max(0, used - n); };

const jobs = new Map();
setInterval(() => { const t = Date.now() - 2 * 3600e3; for (const [k, v] of jobs) if (v.created < t) jobs.delete(k); }, 600e3).unref();

async function fal(url, opt = {}) {
  const r = await fetch(url, { ...opt, headers: { Authorization: 'Key ' + KEY, 'Content-Type': 'application/json' } });
  const t = await r.text(); let j; try { j = JSON.parse(t); } catch { j = {}; }
  if (!r.ok) throw new Error('fal ' + r.status + ' ' + (j.detail ? JSON.stringify(j.detail).slice(0, 200) : t.slice(0, 200)));
  return j;
}

async function poll(job) {
  if (job.done || job.error) return;
  try {
    if (DEMO) { if (Date.now() > job.readyAt) { job.urls = job.demo; job.done = true; } return; }
    const s = await fal(job.status_url);
    if (s.status === 'COMPLETED') {
      const r = await fal(job.response_url);
      job.urls = (r.images || []).map(i => i.url);
      job.done = true;
      if (!job.urls.length) job.error = "Aucune image reçue (le filtre de sécurité a peut-être bloqué la photo).";
    }
  } catch (e) { job.error = String(e.message || e); }
}

const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
const readBody = (req, max = 14e6) => new Promise((ok, ko) => {
  let n = 0; const a = [];
  req.on('data', c => { n += c.length; if (n > max) { ko(new Error('Photo trop lourde')); req.destroy(); } else a.push(c); });
  req.on('end', () => ok(Buffer.concat(a).toString())); req.on('error', ko);
});
const falHost = h => /(^|\.)(fal\.media|fal\.run|fal\.ai)$/.test(h);

const server = http.createServer(async (req, res) => {
  const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress;
  const url = new URL(req.url, 'http://x');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', 'index.html')));
    }
    if (req.method === 'GET' && url.pathname === '/api/config') return send(res, 200, { demo: DEMO, price: PRICE, maxDay: MAX_DAY, maxPerOrder: MAX_PER_ORDER });
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Introuvable' });

    if (blocked(ip)) return send(res, 429, { error: 'Trop d\'essais, réessaie dans une minute.' });
    if (!okPass(req.headers['x-pass'])) { fail(ip); return send(res, 401, { error: 'Mot de passe incorrect' }); }
    fails.delete(ip);

    if (req.method === 'POST' && url.pathname === '/api/login') return send(res, 200, { ok: true });

    if (req.method === 'POST' && url.pathname === '/api/retouche') {
      const b = JSON.parse(await readBody(req));
      const count = Math.max(1, Math.min(MAX_PER_ORDER, +b.count || 1));
      if (!/^data:image\/(jpeg|png);base64,/.test(b.image || '')) return send(res, 400, { error: 'Photo invalide' });
      if (typeof b.prompt !== 'string' || b.prompt.length < 20 || b.prompt.length > 3000) return send(res, 400, { error: 'Commande invalide' });
      if (!take(count)) return send(res, 429, { error: `Limite du jour atteinte (${MAX_DAY} images). Elle se remet à zéro demain.` });
      const id = crypto.randomUUID();
      const job = { created: Date.now(), count };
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
      await poll(job);
      if (job.error) return send(res, 200, { state: 'error', error: job.error });
      return send(res, 200, job.done ? { state: 'done', images: job.urls } : { state: 'running' });
    }

    if (req.method === 'GET' && url.pathname === '/api/dl') {
      const u = new URL(url.searchParams.get('u') || '');
      if (u.protocol !== 'https:' || !falHost(u.hostname)) return send(res, 400, { error: 'Adresse refusée' });
      const r = await fetch(u);
      if (!r.ok) return send(res, 502, { error: 'Téléchargement impossible' });
      res.writeHead(200, { 'Content-Type': r.headers.get('content-type') || 'image/jpeg', 'Cache-Control': 'no-store' });
      return res.end(Buffer.from(await r.arrayBuffer()));
    }
    return send(res, 404, { error: 'Introuvable' });
  } catch (e) { return send(res, 500, { error: String(e.message || e) }); }
});

server.listen(PORT, '127.0.0.1', () => console.log(`Retouche féerique sur http://127.0.0.1:${PORT}${DEMO ? ' (MODE DÉMO, pas de clé FAL_KEY)' : ''}`));
