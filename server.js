#!/usr/bin/env node
// ferry: serve big files from one folder over plain HTTP with unguessable, resumable direct links.
//   node server.js              start the server
//   node server.js link NAME    print the share URL for DIR/NAME
//   node server.js list         print every file with its URL
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

loadEnv(path.join(__dirname, '.env'));
const DIR = path.resolve(process.env.FERRY_DIR || path.join(__dirname, 'files'));
const PORT = Number(process.env.FERRY_PORT || 8160);
const HOST = process.env.FERRY_HOST || '127.0.0.1';
const BASE = (process.env.FERRY_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');
const SECRET = secret();

function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

function secret() {
  if (process.env.FERRY_SECRET) return process.env.FERRY_SECRET;
  const file = path.join(__dirname, '.secret');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(file, 'utf8').trim();
}

// Link token = HMAC of the relative path, so links need no database. Rotate .secret to kill every link.
const token = (rel) => crypto.createHmac('sha256', SECRET).update(rel).digest('base64url').slice(0, 22);
const url = (rel) => `${BASE}/${token(rel)}/${rel.split('/').map(encodeURIComponent).join('/')}`;

function walk(dir, prefix = '') {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) out = out.concat(walk(path.join(dir, e.name), rel));
    else if (e.isFile()) out.push(rel);
  }
  return out;
}

function human(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0)} ${u[i]}`;
}

function fail(res, code, msg) {
  res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(msg + '\n');
}

function handle(req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'method not allowed');
  const parts = req.url.split('?')[0].split('/').filter(Boolean);
  if (parts.length < 2) return fail(res, 404, 'not found');
  let rel;
  try { rel = parts.slice(1).map(decodeURIComponent).join('/'); } catch { return fail(res, 400, 'bad url'); }
  const good = Buffer.from(token(rel)), given = Buffer.from(parts[0]);
  if (good.length !== given.length || !crypto.timingSafeEqual(good, given)) return fail(res, 404, 'not found');
  const file = path.resolve(DIR, rel);
  if (!file.startsWith(DIR + path.sep)) return fail(res, 404, 'not found');
  let st;
  try { st = fs.statSync(file); } catch { return fail(res, 404, 'not found'); }
  if (!st.isFile()) return fail(res, 404, 'not found');

  const name = path.basename(file);
  const headers = {
    'content-type': 'application/octet-stream',
    'content-disposition': `attachment; filename="${name.replace(/[^\x20-\x7e]|"/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'accept-ranges': 'bytes',
    'last-modified': st.mtime.toUTCString(),
    'etag': `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`,
    'cache-control': 'private, no-transform',
  };
  let start = 0, end = st.size - 1, code = 200;
  const range = req.headers.range;
  const ifRange = req.headers['if-range'];
  if (range && (!ifRange || ifRange === headers.etag)) {
    const m = range.match(/^bytes=(\d*)-(\d*)$/);
    if (!m || (!m[1] && !m[2])) return fail(res, 416, 'bad range');
    if (m[1]) { start = Number(m[1]); if (m[2]) end = Math.min(Number(m[2]), end); }
    else { start = Math.max(0, st.size - Number(m[2])); }
    if (start > end || start >= st.size) {
      res.writeHead(416, { 'content-range': `bytes */${st.size}` });
      return res.end();
    }
    code = 206;
    headers['content-range'] = `bytes ${start}-${end}/${st.size}`;
  }
  headers['content-length'] = String(end - start + 1);
  res.writeHead(code, headers);
  if (req.method === 'HEAD' || st.size === 0) return res.end();
  const stream = fs.createReadStream(file, { start, end, highWaterMark: 1 << 20 });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
  const who = req.headers['cf-connecting-ip'] || req.socket.remoteAddress;
  console.log(`${new Date().toISOString()} ${who} ${code} ${rel} ${human(start)}-${human(end + 1)}`);
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'link') {
  if (!args.length) { console.error('usage: server.js link NAME'); process.exit(2); }
  const rel = args.join(' ').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!fs.existsSync(path.join(DIR, rel))) console.error(`warning: ${rel} is not in ${DIR} (yet)`);
  console.log(url(rel));
} else if (cmd === 'list') {
  fs.mkdirSync(DIR, { recursive: true });
  for (const rel of walk(DIR)) console.log(`${human(fs.statSync(path.join(DIR, rel)).size).padStart(9)}  ${url(rel)}`);
} else if (!cmd) {
  fs.mkdirSync(DIR, { recursive: true });
  const server = http.createServer(handle);
  server.requestTimeout = 0; // 200 GB downloads take hours
  server.listen(PORT, HOST, () => console.log(`ferry serving ${DIR} on http://${HOST}:${PORT} as ${BASE}`));
} else {
  console.error('usage: server.js [link NAME | list]');
  process.exit(2);
}
