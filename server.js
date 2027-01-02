const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');
const { WebSocketServer } = require('ws');
const dnsFilter = require('./dns_filter');
const proxyFilter = require('./proxy_filter');
const deviceBattery = require('./device_battery');

const STATS_INTERVAL = Number(process.env.STATS_INTERVAL || 1000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const ACTIONS_FILE = path.join(__dirname, 'actions.json');
const ICONS_DIR = path.join(__dirname, 'icons');
const SLOTS_COUNT = 8;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

const FALLBACK_TOKEN = process.env.TOKEN || String(Math.floor(100000 + Math.random() * 900000));

function readConfig() {
  try { return JSON.parse(fs.readFileSync(ACTIONS_FILE, 'utf8')); } catch { return {}; }
}

function getToken() {
  const cfg = readConfig();
  if (/^\d{6}$/.test(String(cfg.token || ''))) return String(cfg.token);
  return FALLBACK_TOKEN;
}

function getPort() {
  const envPort = Number(process.env.PORT);
  if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) return envPort;
  const cfg = readConfig();
  const p = Number(cfg.port);
  if (Number.isInteger(p) && p >= 1 && p <= 65535) return p;
  return 8765;
}

let PORT = getPort();

let actionsCache = { sig: '', slots: [] };

function configSignature() {
  let sig = '';
  try { sig += fs.statSync(ACTIONS_FILE).mtimeMs; } catch {}
  try {
    for (const name of fs.readdirSync(ICONS_DIR).sort()) {
      const st = fs.statSync(path.join(ICONS_DIR, name));
      if (st.isFile()) sig += '|' + name + ':' + st.mtimeMs;
    }
  } catch {}
  return sig;
}

function loadSlots() {
  const sig = configSignature();
  if (sig === actionsCache.sig) return actionsCache.slots;
  let parsed = {};
  try { parsed = JSON.parse(fs.readFileSync(ACTIONS_FILE, 'utf8')); } catch (e) {
    console.log('[actions] load failed', e.message);
  }
  const raw = Array.isArray(parsed.slots) ? parsed.slots : [];
  const slots = Array.from({ length: SLOTS_COUNT }, (_, i) => {
    const s = raw[i] || {};
    const icon = typeof s.icon === 'string' &&
      /^[A-Za-z0-9_.-]+\.(png|jpg|jpeg|gif|webp|svg|ico)$/i.test(s.icon) ? s.icon : '';
    const iconPath = icon ? path.resolve(ICONS_DIR, icon) : '';
    const hasIcon = iconPath && iconPath.startsWith(ICONS_DIR + path.sep) && fs.existsSync(iconPath);
    return {
      id: 'slot' + (i + 1),
      index: i + 1,
      label: String(s.label || '').trim(),
      command: String(s.command || '').trim(),
      args: Array.isArray(s.args) ? s.args.map(String).slice(0, 8) : [],
      icon: hasIcon ? icon : '',
      iconUrl: hasIcon ? '/icon/slot' + (i + 1) + '?v=' + Math.round(fs.statSync(iconPath).mtimeMs) : '',
    };
  });
  actionsCache = { sig, slots };
  console.log('[actions] loaded', slots.filter((s) => s.command).length, 'configured slots');
  return slots;
}

function publicSlots() {
  return loadSlots().map((s) => ({
    id: s.id,
    index: s.index,
    label: s.label,
    configured: !!s.command,
    iconUrl: s.iconUrl,
  }));
}

function expandEnv(s) {
  return String(s).replace(/%([^%]+)%/g, (_, k) => process.env[k] || '');
}

function validUrl(u) {
  return typeof u === 'string' && /^https?:\/\/[^\s<>"']{1,2000}$/i.test(u.trim());
}

function focusPid(pid) {
  if (!pid) return;
  try {
    // 发布版 SideDeck.exe 在根目录；开发版在 wpf/bin/Release
    const candidates = [
      path.join(__dirname, 'SideDeck.exe'),
      path.join(__dirname, 'wpf', 'bin', 'Release', 'SideDeck.exe'),
    ];
    const exe = candidates.find((p) => fs.existsSync(p));
    if (!exe) return;
    const child = spawn(exe, ['--focus', String(pid)], {
      shell: false,
      windowsHide: true,
      creationflags: 0x08000000, // CREATE_NO_WINDOW
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {}
}

// 以管理员权限启动（针对 requireAdministrator 清单的程序，如迅游加速器）：经 PowerShell Start-Process -Verb RunAs 弹出 UAC
function runElevated(command, args, cwd, label, id) {
  return new Promise((resolve) => {
    const argStr = args
      .map((a) => (/\s/.test(a) ? '"' + String(a).replace(/"/g, '\\"') + '"' : String(a)))
      .join(' ');
    const script = [
      "$ErrorActionPreference = 'Stop';",
      'try {',
      "  if ([string]::IsNullOrEmpty($env:SD_ARGS)) { Start-Process -FilePath $env:SD_CMD -WorkingDirectory $env:SD_CWD -Verb RunAs }",
      '  else { Start-Process -FilePath $env:SD_CMD -ArgumentList $env:SD_ARGS -WorkingDirectory $env:SD_CWD -Verb RunAs }',
      '  exit 0',
      '} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }',
    ].join(' ');
    let out = '';
    try {
      console.log('[launch elevated]', id, command, argStr.slice(0, 160));
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: Object.assign({}, process.env, { SD_CMD: command, SD_ARGS: argStr, SD_CWD: cwd }),
      });
      const timer = setTimeout(() => {
        try { p.kill(); } catch {}
        resolve({ ok: false, message: '等待管理员权限确认超时：' + label });
      }, 120000);
      p.stdout.on('data', (d) => { out += d.toString(); });
      p.stderr.on('data', (d) => { out += d.toString(); });
      p.on('error', (e) => {
        clearTimeout(timer);
        resolve({ ok: false, message: '启动失败：' + e.message });
      });
      p.on('exit', (code) => {
        clearTimeout(timer);
        const detail = out.trim().split(/\r?\n/)[0] || '';
        if (code === 0) {
          console.log('[launch elevated ok]', id);
          resolve({ ok: true, message: '已以管理员权限启动：' + label });
        } else {
          console.log('[launch elevated fail]', id, code, detail);
          const canceled = /canceled|cancelled|取消/i.test(detail);
          resolve({
            ok: false,
            message: canceled
              ? '已取消管理员权限确认：' + label
              : '启动失败（需要管理员权限）：' + label + (detail ? ' — ' + detail : ''),
          });
        }
      });
    } catch (e) {
      resolve({ ok: false, message: '启动失败：' + e.message });
    }
  });
}

function runAction(id, url) {
  let command = '';
  let args = [];
  let label = '';
  let needsUrl = false;

  if (id === 'pc-browser') {
    command = 'rundll32.exe';
    args = ['url.dll,FileProtocolHandler', '{url}'];
    label = '在电脑浏览器打开此网址';
    needsUrl = true;
  } else {
    const slot = loadSlots().find((s) => s.id === id);
    if (!slot || !slot.command) return Promise.resolve({ ok: false, message: '该槽位尚未配置程序' });
    command = slot.command;
    args = slot.args.slice();
    label = slot.label || slot.id;
    needsUrl = args.includes('{url}');
  }

  if (needsUrl) {
    if (!validUrl(url)) return Promise.resolve({ ok: false, message: '需要有效的 http/https 网址' });
    args = args.map((a) => (a === '{url}' ? url.trim() : a));
  }
  command = expandEnv(command);
  args = args.map(expandEnv);
  if (/\.lnk$/i.test(command)) {
    args = [command, ...args];
    command = 'explorer.exe';
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; resolve(r); } };
    try {
      const cwd = path.isAbsolute(command) && fs.existsSync(command)
        ? path.dirname(command)
        : __dirname;
      const child = spawn(command, args, {
        shell: false,
        windowsHide: false,
        detached: true,
        stdio: 'ignore',
        cwd,
      });
      let exitCode = null;
      const finish = () => {
        const expectedExit = /(?:^|\\)explorer\.exe$/i.test(command) && exitCode === 1;
        if (exitCode !== null && exitCode !== 0 && !expectedExit) {
          done({ ok: false, message: '启动失败（退出码 ' + exitCode + '）：' + label });
        } else {
          done({ ok: true, message: '已执行：' + label });
        }
      };
      child.on('error', (e) => {
        console.log('[launch error]', id, e.code || '', e.message);
        // 目标程序清单要求管理员权限（如迅游加速器 requireAdministrator）时，普通权限 spawn 会报 EACCES/UNKNOWN，
        // 此时改走 ShellExecute runas（电脑上会弹 UAC，确认后即可启动）
        const needsAdmin = (e.code === 'EACCES' || e.code === 'EPERM' || e.code === 'UNKNOWN')
          && path.isAbsolute(command) && fs.existsSync(command);
        if (needsAdmin) {
          broadcastLaunchResult(id, { ok: true, message: '正在请求管理员权限，请在电脑上点「是」：' + label });
          runElevated(command, args, cwd, label, id).then(done);
          return;
        }
        done({ ok: false, message: '启动失败：' + e.message });
      });
      child.on('spawn', () => {
        console.log('[launch]', id, command, args.join(' ').slice(0, 160), 'cwd=' + cwd);
        setTimeout(() => focusPid(child.pid), 450);
        setTimeout(finish, 350);
      });
      child.on('exit', (code, signal) => {
        exitCode = code;
        console.log('[launch exit]', id, 'code=' + code, 'signal=' + signal);
        finish();
      });
      setTimeout(finish, 900);
      child.unref();
    } catch (e) {
      console.log('[launch error]', id, e.message);
      done({ ok: false, message: '启动失败：' + e.message });
    }
  });
}

function checkToken(req, url, data) {
  const t = url.searchParams.get('token') || req.headers['x-token'] || (data && data.token);
  const token = getToken();
  return !!token && t === token;
}

const wss = new WebSocketServer({ noServer: true });
let lastStats = null;
let lastOpen = null;

function broadcast(role, text) {
  for (const client of wss.clients) {
    if (client.readyState === 1 && (role === 'all' || client.role === role)) {
      client.send(text);
    }
  }
}

function broadcastSlots() {
  broadcast('viewer', JSON.stringify({ type: 'slots', slots: publicSlots() }));
}

function broadcastLaunchResult(id, result) {
  broadcast('viewer', JSON.stringify({
    type: 'launch-result',
    id,
    ok: result.ok,
    message: result.message,
    ts: Date.now(),
  }));
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname.startsWith('/icon/') && req.method === 'GET') {
    const slotId = url.pathname.slice('/icon/'.length);
    const slot = loadSlots().find((s) => s.id === slotId);
    if (!slot || !slot.icon) {
      res.writeHead(404).end('Not found');
      return;
    }
    const p = path.resolve(ICONS_DIR, slot.icon);
    if (!p.startsWith(ICONS_DIR + path.sep) || !fs.existsSync(p)) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(p).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(p).pipe(res);
    return;
  }

  if ((url.pathname === '/adblock-ca.crt' || url.pathname === '/adblock-ca.cer') && req.method === 'GET') {
    const der = proxyFilter.caDer();
    if (!der) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('CA not ready');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/x-x509-ca-cert',
      'Content-Disposition': 'attachment; filename="SideDeck-AdFilter-CA.crt"',
      'Cache-Control': 'no-store',
    });
    res.end(der);
    return;
  }

  if (url.pathname === '/api/status' && req.method === 'GET') {
    if (!checkToken(req, url)) {
      res.writeHead(401).end('Unauthorized');
      return;
    }
    let viewerCount = 0;
    for (const c of wss.clients) if (c.role === 'viewer' && c.readyState === 1) viewerCount++;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      .end(JSON.stringify({ ok: true, token: getToken(), port: PORT, viewerCount, ip: lanAddresses()[0] || '127.0.0.1', dns: dnsFilter.status(), proxy: proxyFilter.status(), batteryDevices: deviceBattery.catalog(), stats: lastStats }));
    return;
  }

  if (url.pathname === '/api/mobile-url' && req.method === 'GET') {
    if (!checkToken(req, url)) {
      res.writeHead(401).end('Unauthorized');
      return;
    }
    const target = String(url.searchParams.get('url') || '');
    if (!/^https?:\/\//i.test(target)) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' }).end('{"mobileUrl":""}');
      return;
    }
    resolveMobileUrl(target).then((mobileUrl) => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        .end(JSON.stringify({ url: target, mobileUrl }));
    }).catch(() => {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end('{"mobileUrl":""}');
    });
    return;
  }

  if (url.pathname === '/api/actions' && req.method === 'GET') {
    if (!checkToken(req, url)) {
      res.writeHead(401).end('Unauthorized');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      .end(JSON.stringify({ slots: publicSlots(), actions: publicSlots() }));
    return;
  }

  if (url.pathname === '/api/launch' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 4096) req.destroy();
    });
    req.on('end', async () => {
      let data;
      try { data = JSON.parse(body); } catch { res.writeHead(400).end('Bad JSON'); return; }
      if (!checkToken(req, url, data)) {
        res.writeHead(401).end('Unauthorized');
        return;
      }
      const result = await runAction(String(data.id || ''), data.url);
      broadcastLaunchResult(data.id, result);
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8' })
        .end(JSON.stringify(result));
    });
    return;
  }

  // 罗技 HID++ 鼠标 DPI 切换：{ key: 外设目录里的 key, dpi: 目标值 }
  if (url.pathname === '/api/mouse/dpi' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 4096) req.destroy();
    });
    req.on('end', async () => {
      let data;
      try { data = JSON.parse(body); } catch { res.writeHead(400).end('Bad JSON'); return; }
      if (!checkToken(req, url, data)) {
        res.writeHead(401).end('Unauthorized');
        return;
      }
      const result = await deviceBattery.setDpi(String(data.key || ''), Number(data.dpi));
      res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
        .end(JSON.stringify(result));
    });
    return;
  }

  if (url.pathname === '/api/open' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 4096) req.destroy();
    });
    req.on('end', () => {
      let data;
      try { data = JSON.parse(body); } catch { res.writeHead(400).end('Bad JSON'); return; }
      const target = String(data.url || '').trim();
      if (!/^https?:\/\/[^\s]+$/i.test(target)) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Invalid URL');
        return;
      }
      lastOpen = JSON.stringify({
        type: 'open',
        url: target,
        title: data.title || '',
        mode: data.mode === 'embed' || data.mode === 'full' ? data.mode : 'auto',
        ts: Date.now(),
      });
      broadcast('viewer', lastOpen);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end('{"ok":true}');
    });
    return;
  }

  if (url.pathname === '/api/shutdown' && req.method === 'POST') {
    if (!checkToken(req, url)) {
      res.writeHead(401).end('Unauthorized');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end('{"ok":true}');
    console.log('[shutdown] requested by console');
    for (const c of wss.clients) c.close(1001, 'server shutdown');
    setTimeout(() => { server.close(() => process.exit(0)); process.exit(0); }, 200);
    return;
  }

  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.resolve(PUBLIC_DIR, '.' + rel);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  fs.readFile(filePath, (err, body) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  });
});

const MOBILE_ALT_CACHE = new Map();

function decodeHtmlEntities(s) {
  return String(s || '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function findMobileAltUrl(html, baseUrl) {
  const candidates = [];
  const metas = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of metas) {
    if (!/mobile-agent/i.test(tag)) continue;
    const um = /url\s*=\s*["']?([^;"'\s>]+)/i.exec(tag);
    if (um) candidates.push(um[1]);
  }
  const uaRedirect = /uaredirect\s*\(\s*["']([^"']+)["']/i.exec(html);
  if (uaRedirect) candidates.push(uaRedirect[1]);
  const links = html.match(/<link\b[^>]*>/gi) || [];
  for (const tag of links) {
    if (!/rel\s*=\s*["']?alternate/i.test(tag)) continue;
    const media = (/media\s*=\s*["']([^"']*)["']/i.exec(tag) || [])[1] || '';
    if (!/max-width|handheld|mobile/i.test(media)) continue;
    const href = (/href\s*=\s*["']([^"']+)["']/i.exec(tag) || [])[1];
    if (href) candidates.push(href);
  }
  for (let raw of candidates) {
    raw = decodeHtmlEntities(raw).trim();
    if (!raw) continue;
    try {
      const abs = new URL(raw, baseUrl);
      if (!/^https?:$/.test(abs.protocol)) continue;
      if (abs.href === baseUrl) continue;
      return abs.href;
    } catch { /* ignore */ }
  }
  return '';
}

async function resolveMobileUrl(target) {
  let u;
  try { u = new URL(target); } catch { return ''; }
  if (!/^https?:$/.test(u.protocol)) return '';
  const key = u.href;
  const hit = MOBILE_ALT_CACHE.get(key);
  if (hit && Date.now() - hit.ts < 6 * 3600 * 1000) return hit.value;
  let value = '';
  try {
    const resp = await fetch(key, {
      redirect: 'follow',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
      signal: AbortSignal.timeout(9000),
    });
    if (resp.ok) {
      let html = '';
      const reader = resp.body.getReader();
      const chunks = [];
      let total = 0;
      while (true) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(chunk));
        total += chunk.length;
        if (total > 512 * 1024) { try { await reader.cancel(); } catch { /* ignore */ } break; }
      }
      html = Buffer.concat(chunks).toString('utf8');
      value = findMobileAltUrl(html, resp.url || key);
    }
  } catch (e) {
    console.log('[mobile-url] lookup failed for ' + key + ': ' + e.message);
  }
  MOBILE_ALT_CACHE.set(key, { value, ts: Date.now() });
  if (MOBILE_ALT_CACHE.size > 300) MOBILE_ALT_CACHE.clear();
  return value;
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  const token = url.searchParams.get('token');
  if (token !== getToken()) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.role = 'viewer';
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'hello', role: ws.role, ts: Date.now() }));
  ws.send(JSON.stringify({ type: 'slots', slots: publicSlots() }));
  ws.send(JSON.stringify({ type: 'stats', data: lastStats }));

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === 'launch') {
      const result = await runAction(String(msg.id || ''), msg.url);
      broadcastLaunchResult(msg.id, result);
    }
  });

  ws.on('close', () => {});
});

const CPU_CORES = os.cpus().length;
const CPU_MODEL = os.cpus()[0]?.model || '';
let cpuPrev = os.cpus();
// 返回两次采样区间的 CPU 使用率；间隔太短拿不到有效差值时返回 null（保留上一次有效值）
function cpuDelta() {
  const cur = os.cpus();
  let idle = 0, total = 0;
  for (let i = 0; i < cur.length; i++) {
    const a = cpuPrev[i];
    if (!a) continue;
    for (const k of Object.keys(cur[i].times)) {
      const d = cur[i].times[k] - a.times[k];
      total += d;
      if (k === 'idle') idle += d;
    }
  }
  cpuPrev = cur;
  if (!(total > 0)) return null;
  return Math.round((1 - idle / total) * 1000) / 10;
}
let cpuUsagePct = 0;
function sampleCpu() {
  const u = cpuDelta();
  if (u != null) cpuUsagePct = u;
}

function readGpu() {
  return new Promise((resolve) => {
    execFile('nvidia-smi', [
      '--query-gpu=name,temperature.gpu,utilization.gpu,memory.used,memory.total,power.draw,fan.speed',
      '--format=csv,noheader,nounits',
    ], { timeout: 3000, windowsHide: true }, (err, stdout) => {
      if (err) return resolve(null);
      const line = stdout.split(/\r?\n/).find((s) => s.trim());
      if (!line) return resolve(null);
      const p = line.split(',').map((s) => s.trim());
      const num = (v) => (v === '[N/A]' || v === '' ? null : Number(v));
      resolve({
        name: p[0] || 'NVIDIA GPU',
        temp: num(p[1]),
        util: num(p[2]),
        memUsed: num(p[3]),
        memTotal: num(p[4]),
        power: num(p[5]),
        fan: num(p[6]),
      });
    });
  });
}

let collecting = false;
async function collectStats() {
  // nvidia-smi 偶尔超过 1 秒，防止两次采集重叠导致 CPU 采样间隔被打乱
  if (collecting) return;
  collecting = true;
  try {
    const totalMem = os.totalmem();
    const freeMem = os.freemem();
    const [gpu] = await Promise.all([readGpu()]);
    lastStats = {
      ts: Date.now(),
      cpu: { usage: cpuUsagePct, cores: CPU_CORES, model: CPU_MODEL },
      mem: { total: totalMem, free: freeMem, used: totalMem - freeMem, percent: Math.round((1 - freeMem / totalMem) * 1000) / 10 },
      gpu,
      battery: deviceBattery.list(),
      sys: { host: os.hostname(), uptime: os.uptime(), platform: os.platform(), arch: os.arch() },
    };
    broadcast('viewer', JSON.stringify({ type: 'stats', data: lastStats }));
  } finally {
    collecting = false;
  }
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list || []) {
      if (iface.family === 'IPv4' && !iface.internal) out.push(iface.address);
    }
  }
  return out;
}

(async () => {
  loadSlots();
  dnsFilter.init({ log: (m) => console.log(m) });
  proxyFilter.init({ log: (m) => console.log(m) });
  deviceBattery.start({ log: (m) => console.log(m) });
  process.on('exit', () => deviceBattery.stop());
  await new Promise((r) => setTimeout(r, 400));
  sampleCpu(); // 先取一次基线后的有效值，避免首个 stats 的 CPU 是 0
  await collectStats();
  setInterval(sampleCpu, 1000);
  setInterval(collectStats, STATS_INTERVAL);
  setInterval(() => {
    const before = actionsCache.sig;
    loadSlots();
    if (actionsCache.sig !== before) {
      console.log('[slots] reloaded and broadcast');
      broadcastSlots();
    }
  }, 1000);
  server.listen(PORT, '0.0.0.0', () => {
    const ips = lanAddresses();
    console.log('=== SideDeck ===');
    console.log('Pairing token:', getToken());
    console.log('Local:   http://127.0.0.1:' + PORT);
    for (const ip of ips) {
      console.log('Device:  http://' + ip + ':' + PORT + '/?token=' + getToken());
    }
  });
})();
