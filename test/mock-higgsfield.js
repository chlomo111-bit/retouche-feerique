'use strict';
// Faux Higgsfield pour tester le site sans dépenser de crédits : node test/mock-higgsfield.js
const http = require('http'), crypto = require('crypto'), fs = require('fs');
const PORT = 3188, B = 'http://127.0.0.1:' + PORT, uuid = () => crypto.randomUUID();
const IMG = process.env.MOCK_IMG && fs.existsSync(process.env.MOCK_IMG) ? fs.readFileSync(process.env.MOCK_IMG) : Buffer.from('/9j/4AAQSkZJRg==', 'base64');
let polls = {}, last = [];
const sse = (res, obj) => { res.writeHead(200, { 'Content-Type': 'text/event-stream' }); res.end('event: message\ndata: ' + JSON.stringify(obj) + '\n\n'); };
const text = (id, t) => ({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: t }] } });
http.createServer((req, res) => {
  const u = new URL(req.url, B); const chunks = [];
  req.on('data', c => chunks.push(c)); req.on('end', () => {
    const body = Buffer.concat(chunks).toString();
    if (u.pathname === '/.well-known/oauth-authorization-server') { res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ issuer: B, authorization_endpoint: B + '/oauth2/authorize', token_endpoint: B + '/oauth2/token', registration_endpoint: B + '/oauth2/register', code_challenge_methods_supported: ['S256'] })); }
    if (u.pathname === '/oauth2/register') { const j = JSON.parse(body); console.log('register', j.redirect_uris, j.token_endpoint_auth_method); res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ client_id: 'cid-test' })); }
    if (u.pathname === '/oauth2/authorize') { const q = u.searchParams; if (!q.get('code_challenge')) { res.writeHead(400); return res.end('pkce'); } res.writeHead(302, { Location: q.get('redirect_uri') + '?code=abc&state=' + q.get('state') }); return res.end(); }
    if (u.pathname === '/oauth2/token') { const f = new URLSearchParams(body); console.log('token', f.get('grant_type'), !!f.get('code_verifier')); res.setHeader('Content-Type', 'application/json'); return res.end(JSON.stringify({ access_token: 'tok-' + f.get('grant_type'), refresh_token: 'ref', expires_in: 3600 })); }
    if (u.pathname.startsWith('/up/')) { console.log('PUT photo', req.method, req.headers['content-type'], req.headers['if-none-match'], body.length); res.writeHead(200); return res.end(); }
    if (u.pathname.startsWith('/img/')) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(IMG); }
    if (u.pathname === '/mcp') {
      if (!/^Bearer tok-/.test(req.headers.authorization || '')) { res.writeHead(401); return res.end(); }
      const m = JSON.parse(body);
      if (m.method === 'initialize') { res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-1' }); return res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'mock' } } })); }
      if (!m.id) { res.writeHead(202); return res.end(); }
      const { name, arguments: a } = m.params;
      if (name === 'balance') return sse(res, text(m.id, 'Credits: 270 | Plan: starter'));
      if (name === 'media_upload') { const id = uuid(); return sse(res, text(m.id, `Generated 1 upload URL. Run the curl command, then call media_confirm with the media_id.\n- ${id}: Upload the file using: curl -X PUT -H "Content-Type: image/jpeg" --data-binary @photo.jpg '${B}/up/${id}.jpg?X-Amz-Signature=abc'. After upload, call the media_confirm tool with type "image" and media_id "${id}". Read url: https://d2ol7oe51mr4n9.cloudfront.net/user/${id}.jpg`)); }
      if (name === 'media_confirm') return sse(res, text(m.id, 'Confirmed'));
      if (name === 'generate_image') { console.log('PROMPT', a.params.prompt); console.log('generate', a.params.model, a.params.aspect_ratio, a.params.count, a.params.use_unlim, a.params.medias[0].role); last = Array.from({ length: a.params.count }, uuid); return sse(res, text(m.id, `Note: adjustments applied.\n\nSubmitted ${last.length} jobs.\n${last.map(i => `- ${i}  "${a.params.prompt.slice(0, 30)}"`).join('\n')}\nIf the user requests a combined display...`)); }
      if (name === 'upscale_image') { console.log('UPSCALE', JSON.stringify(a.params)); last = [uuid()]; return sse(res, text(m.id, `Submitted 1 jobs.\n- ${last[0]}  "upscale"`)); }
      if (name === 'jobs_wait') { const k = a.jobs.map(j => j.job_id).join(); polls[k] = (polls[k] || 0) + 1; if (polls[k] < 2) return sse(res, text(m.id, `jobs[${a.jobs.length}]:\n  - index: 0\n    status: in_progress\nsummary:\n  total: ${a.jobs.length}\nall_terminal: false\ntimed_out: true`)); return sse(res, text(m.id, `jobs[${a.jobs.length}]{index,job_id,status,type,model,short_id,result_url,file_name}:\n` + a.jobs.map(j => `  ${j.index},${j.job_id},completed,image,seedream_5_5,xx,"${B}/img/${j.job_id}.png",${j.job_id}.png`).join('\n') + `\nsummary:\n  completed: ${a.jobs.length}\nall_terminal: true`)); }
      if (name === 'show_generations') return sse(res, text(m.id, JSON.stringify({ generations: [{ id: uuid(), type: 'image', status: 'completed', model: 'seedream_5_5', params: { prompt: 'vieille image Higgsfield' }, results: [{ url: B + '/img/old1.png', type: 'image' }], created_at: '2026-12-01T10:00:00Z' }], next_cursor: null })));
      return sse(res, { jsonrpc: '2.0', id: m.id, error: { message: 'unknown tool ' + name } });
    }
    res.writeHead(404); res.end();
  });
}).listen(PORT, '127.0.0.1', () => console.log('Faux Higgsfield sur ' + B));
