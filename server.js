#!/usr/bin/env node
// ferry: serve big files from one folder over plain HTTP with unguessable, resumable direct links.
//   node server.js              start the server
//   node server.js link NAME    print the share URL for DIR/NAME (a file or a folder)
//   node server.js list         print every file and top-level folder with its URL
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

const esc = (t) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// FOLDER_LINK?ps1: a PowerShell script (made for `irm LINK?ps1 | iex`) that downloads the folder with
// Windows' own curl.exe into .\NAME, keeping subfolders, 6 files at a time. It works in rounds: each round
// fetches every incomplete file and resumes from what's on disk (-C -). No curl --retry: that restarts a
// broken file from byte 0. Stalled transfers (< 1 KB/s for 2 min) are dropped and resumed next round.
// Rerunning the line carries on too. No exit/Read-Host: under iex they would close the user's window.
function windowsScript(name, files, total) {
  const q = (t) => `'${t.replace(/'/g, "''")}'`;
  const rows = files.map((f) => `$files += ,@(${q(f.sub)}, ${f.size}, ${q(url(f.rel))})`).join('\n');
  return `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = Join-Path (Get-Location) ${q(name)}
$files = @()
${rows}
$curl = Join-Path $env:SystemRoot 'System32\\curl.exe'
if (-not (Test-Path -LiteralPath $curl)) { $curl = 'curl.exe' }
$par = @('--parallel', '--parallel-max', '6')
try {
  $v = [version]((& $curl --version | Select-Object -First 1) -replace '^curl (\\d+\\.\\d+).*', '$1')
  if ($v -lt [version]'7.66') { $par = @() }
} catch { $par = @() }
Write-Host "Downloading ${files.length} files (${human(total)}) into $root"
Write-Host 'Stopped or closed? Run the same line again: finished files are skipped, the rest carries on.'
$done = $false
for ($round = 1; $round -le 100; $round++) {
  $todo = @()
  $left = 0
  foreach ($f in $files) {
    $out = Join-Path $root ($f[0] -replace '/', '\\')
    $have = if (Test-Path -LiteralPath $out) { (Get-Item -LiteralPath $out).Length } else { -1 }
    if ($have -eq $f[1]) { continue }
    New-Item -ItemType Directory -Force (Split-Path $out) | Out-Null
    if ($have -gt $f[1]) { Remove-Item -Force -LiteralPath $out; $have = 0 }
    if ($f[1] -eq 0) { New-Item -ItemType File -Force $out | Out-Null; continue }
    $todo += ,@($out, $f[2])
    $left += $f[1] - [math]::Max($have, 0)
  }
  if ($todo.Count -eq 0) { $done = $true; break }
  Write-Host ''
  Write-Host "Round $($round): $($todo.Count) file(s), $([math]::Round($left / 1GB, 2)) GB to go"
  $cfg = Join-Path ([IO.Path]::GetTempPath()) ('ferry-' + [guid]::NewGuid().ToString('N') + '.curl')
  $lines = foreach ($t in $todo) { 'url = "' + $t[1] + '"'; 'output = "' + ($t[0] -replace '\\\\', '/') + '"' }
  [IO.File]::WriteAllLines($cfg, [string[]]$lines, (New-Object Text.UTF8Encoding $false))
  & $curl @par -fL -C - --speed-limit 1024 --speed-time 120 --connect-timeout 30 -K $cfg
  $code = $LASTEXITCODE
  Remove-Item -Force -LiteralPath $cfg -ErrorAction SilentlyContinue
  if ($code -ne 0) { Write-Host "(curl stopped with code $($code), trying again in 15 s)"; Start-Sleep -Seconds 15 }
}
Write-Host ''
if ($done) { Write-Host "Done! Everything is in $root" } else { Write-Host 'Not complete yet. Check your internet and run the same line again: it carries on.' }
`;
}

// A folder link opens a page listing every file below it, each with its own signed, resumable link.
// FOLDER_LINK?list returns those links as plain text (for wget -i or a download manager).
function folder(req, res, rel, dir) {
  const files = walk(dir, rel).map((r) => ({ rel: r, sub: r.slice(rel.length + 1), size: fs.statSync(path.join(DIR, r)).size }));
  const name = path.basename(dir);
  const base = { 'cache-control': 'no-store', 'x-robots-tag': 'noindex' };
  if (/[?&]list\b/.test(req.url)) {
    res.writeHead(200, { ...base, 'content-type': 'text/plain; charset=utf-8' });
    return res.end(files.map((f) => url(f.rel)).join('\n') + (files.length ? '\n' : ''));
  }
  const total = files.reduce((n, f) => n + f.size, 0);
  if (/[?&]ps1\b/.test(req.url)) {
    res.writeHead(200, { ...base, 'content-type': 'text/plain; charset=utf-8' });
    return res.end(windowsScript(name, files, total));
  }
  const listUrl = `${url(rel)}?list`;
  const psUrl = `${url(rel)}?ps1`;
  const rows = files.map((f) => {
    const i = f.sub.lastIndexOf('/');
    const where = i < 0 ? '' : `<span class="dir">${esc(f.sub.slice(0, i + 1))}</span>`;
    return `<li><a href="${esc(url(f.rel))}" download>${where}${esc(f.sub.slice(i + 1))}</a><span class="size">${human(f.size)}</span></li>`;
  }).join('\n');
  res.writeHead(200, { ...base, 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer' });
  if (req.method === 'HEAD') return res.end();
  res.end(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(name)}</title>
<style>
:root{color-scheme:dark;--bg:#111214;--panel:#191a1d;--line:#2a2c30;--fg:#e6e6e6;--dim:#8b8f96;--accent:#7cc4ff}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif}
main{max-width:760px;margin:0 auto;padding:40px 20px 60px}
h1{font-size:22px;margin:0 0 4px;word-break:break-word}.meta{color:var(--dim);margin:0 0 28px}
.all{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin-bottom:28px}
.all h2{font-size:14px;margin:0 0 8px;text-transform:uppercase;letter-spacing:.06em;color:var(--dim)}
.all p{margin:6px 0}code{display:block;background:var(--bg);border:1px solid var(--line);border-radius:6px;padding:8px 10px;
font:13px/1.4 ui-monospace,monospace;overflow-x:auto;white-space:pre;margin:6px 0 10px}
button{font:inherit;color:var(--bg);background:var(--accent);border:0;border-radius:6px;padding:6px 12px;cursor:pointer}
a{color:var(--accent)}ul{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}
li{display:flex;gap:16px;justify-content:space-between;padding:10px 2px;border-bottom:1px solid var(--line)}
li a{text-decoration:none;word-break:break-all}li a:hover{text-decoration:underline}
.dir{color:var(--dim)}.size{color:var(--dim);white-space:nowrap;font-variant-numeric:tabular-nums}
</style></head><body><main>
<h1>${esc(name)}</h1>
<p class="meta">${files.length} file${files.length === 1 ? '' : 's'} · ${human(total)}</p>
${files.length > 1 ? `<section class="all"><h2>Download everything</h2>
<p>Every file resumes if the download breaks. On Windows, open PowerShell in the folder to download into and paste
this (keeps the folder structure, run it again to resume):</p>
<code>irm "${esc(psUrl)}" | iex</code>
<p>On Linux or macOS:</p>
<code>wget -c -x -nH --cut-dirs=1 -i "${esc(listUrl)}"</code>
<p>Or paste all links into a download manager (JDownloader, Free Download Manager):
<button type="button" id="copy">Copy all links</button> <a href="${esc(listUrl)}">links.txt</a></p>
</section>` : ''}
<ul>
${rows || '<li><span class="dir">This folder is empty.</span></li>'}
</ul>
</main>
<script>
var b=document.getElementById('copy');if(b)b.onclick=function(){fetch(${JSON.stringify(listUrl)}).then(function(r){return r.text()})
.then(function(t){return navigator.clipboard.writeText(t)}).then(function(){b.textContent='Copied'},function(){location.href=${JSON.stringify(listUrl)}})};
</script></body></html>
`);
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
  if (st.isDirectory()) return folder(req, res, rel, file);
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
  const rel = args.join(' ').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!fs.existsSync(path.join(DIR, rel))) console.error(`warning: ${rel} is not in ${DIR} (yet)`);
  console.log(url(rel));
} else if (cmd === 'list') {
  fs.mkdirSync(DIR, { recursive: true });
  for (const e of fs.readdirSync(DIR, { withFileTypes: true })) {
    if (e.isDirectory() && !e.name.startsWith('.')) console.log(`   folder  ${url(e.name)}`);
  }
  for (const rel of walk(DIR)) console.log(`${human(fs.statSync(path.join(DIR, rel)).size).padStart(9)}  ${url(rel)}`);
} else if (!cmd) {
  fs.mkdirSync(DIR, { recursive: true });
  // A file that vanishes or a folder that cannot be read while a folder page is built throws: answer 500, keep serving
  // (a crash would cut every running download).
  const server = http.createServer((req, res) => {
    try { handle(req, res); } catch (e) {
      console.error(`${new Date().toISOString()} error ${e.message}`);
      if (res.headersSent) res.destroy(); else fail(res, 500, 'server error');
    }
  });
  server.requestTimeout = 0; // 200 GB downloads take hours
  server.listen(PORT, HOST, () => console.log(`ferry serving ${DIR} on http://${HOST}:${PORT} as ${BASE}`));
} else {
  console.error('usage: server.js [link NAME | list]');
  process.exit(2);
}
