const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile, spawn } = require('child_process');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT || 8765);
const STATS_INTERVAL = Number(process.env.STATS_INTERVAL || 1000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const ACTIONS_FILE = path.join(__dirname, 'actions.json');
const ICONS_DIR = path.join(__dirname, 'icons');
const SLOTS_COUNT = 6;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};

function readToken() {
  try {
    const cfg = JSON.parse(fs.readFileSync(ACTIONS_FILE, 'utf8'));
    if (/^\d{6}$/.test(String(cfg.token || ''))) return String(cfg.token);
  } catch {}
  return process.env.TOKEN || String(Math.floor(100000 + Math.random() * 900000));
}
const TOKEN = readToken();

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
    // pyw.exe 是 GUI 子系统的 Python 启动器，不会弹出/分配控制台窗口
    const child = spawn('pyw', ['-3.14', path.join(__dirname, 'focus_window.py'), String(pid)], {
      shell: false,
      windowsHide: true,
      creationflags: 0x08000000, // CREATE_NO_WINDOW
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } catch {}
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
        console.log('[launch error]', id, e.message);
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
  return !!TOKEN && t === TOKEN;
}

const wss = new WebSocketServer({ noServer: true });
let lastFrame = null;
let lastTab = null;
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

  if (url.pathname === '/api/status' && req.method === 'GET') {
    if (!checkToken(req, url)) {
      res.writeHead(401).end('Unauthorized');
      return;
    }
    let viewerCount = 0;
    for (const c of wss.clients) if (c.role === 'viewer' && c.readyState === 1) viewerCount++;
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
      .end(JSON.stringify({ ok: true, token: TOKEN, viewerCount, ip: lanAddresses()[0] || '127.0.0.1' }));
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
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(body);
  });
});

function isLocalAddress(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  const role = url.searchParams.get('role') === 'sender' ? 'sender' : 'viewer';
  const token = url.searchParams.get('token');
  if (role === 'viewer' && token !== TOKEN) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  if (role === 'sender' && !isLocalAddress(req.socket.remoteAddress)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.role = role;
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'hello', role: ws.role, ts: Date.now() }));
  if (ws.role === 'viewer') {
    ws.send(JSON.stringify({ type: 'slots', slots: publicSlots() }));
    if (lastFrame) ws.send(lastFrame);
    if (lastTab) ws.send(lastTab);
    ws.send(JSON.stringify({ type: 'stats', data: lastStats }));
  }

  ws.on('message', async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (ws.role === 'viewer') {
      if (msg.type === 'launch') {
        const result = await runAction(String(msg.id || ''), msg.url);
        broadcastLaunchResult(msg.id, result);
      }
      return;
    }
    if (ws.role !== 'sender') return;

    if (msg.type === 'frame') {
      if (
        typeof msg.data !== 'string' ||
        !msg.data.startsWith('data:image/jpeg;base64,') ||
        msg.data.length < 100 ||
        msg.data.length > 3_500_000
      ) {
        console.log('[frame rejected]', typeof msg.data, typeof msg.data === 'string' ? msg.data.length : 0);
        return;
      }
      console.log('[frame]', Math.round(msg.data.length / 1024) + 'KB', msg.url || '');
      lastFrame = JSON.stringify({
        type: 'frame',
        data: msg.data,
        url: msg.url || '',
        title: msg.title || '',
        w: msg.w || 0,
        h: msg.h || 0,
        ts: Date.now(),
      });
      broadcast('viewer', lastFrame);
    } else if (msg.type === 'tab') {
      lastTab = JSON.stringify({
        type: 'tab',
        url: msg.url || '',
        title: msg.title || '',
        ts: Date.now(),
      });
      broadcast('viewer', lastTab);
    } else if (msg.type === 'diag') {
      console.log('[ext diag]', msg.error || msg.state || '', msg.url || '');
    }
  });

  ws.on('close', () => {});
});

let cpuPrev = os.cpus();
function cpuUsage() {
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
  return total > 0 ? Math.round((1 - idle / total) * 1000) / 10 : 0;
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

async function collectStats() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const [gpu] = await Promise.all([readGpu()]);
  lastStats = {
    ts: Date.now(),
    cpu: { usage: cpuUsage(), cores: os.cpus().length, model: os.cpus()[0]?.model || '' },
    mem: { total: totalMem, free: freeMem, used: totalMem - freeMem, percent: Math.round((1 - freeMem / totalMem) * 1000) / 10 },
    gpu,
    sys: { host: os.hostname(), uptime: os.uptime(), platform: os.platform(), arch: os.arch() },
  };
  broadcast('viewer', JSON.stringify({ type: 'stats', data: lastStats }));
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
  await collectStats();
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
    console.log('=== iPad Second Screen ===');
    console.log('Pairing token:', TOKEN);
    console.log('Local:   http://127.0.0.1:' + PORT);
    for (const ip of ips) {
      console.log('iPad:    http://' + ip + ':' + PORT + '/?token=' + TOKEN);
    }
  });
})();
