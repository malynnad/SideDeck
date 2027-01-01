'use strict';
/**
 * 内置 DNS 广告过滤（供旧 iPad 等无法装 Safari 拦截扩展的设备使用）
 * iPad 的 Wi-Fi DNS 指向本机 IP 后：
 *   - 命中黑名单的域名返回 0.0.0.0（A）/ ::（AAAA）
 *   - 其余查询原样转发给上游 DNS（默认阿里 223.5.5.5、腾讯 119.29.29.29）
 * 配置在 dns.json（首次运行自动生成），改完约 2 秒内自动生效，无需重启服务。
 */
const dgram = require('dgram');
const net = require('net');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const CONFIG_FILE = path.join(__dirname, 'dns.json');
const CACHE_FILE = path.join(__dirname, 'dns-blocklist.cache');

const DEFAULTS = {
  enabled: true,
  port: 53,
  upstreams: ['223.5.5.5', '119.29.29.29'],
  blocklistUrls: [
    'https://gcore.jsdelivr.net/gh/StevenBlack/hosts@master/hosts',
    'https://anti-ad.net/adguard.txt',
    'https://anti-ad.net/domains.txt',
  ],
  refreshHours: 24,
  block: [],
  allow: [],
};

const DOMAIN_RE = /^[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9_-]{0,61}[a-z0-9])?)+$/;
const SKIP_DOMAINS = new Set([
  'localhost', 'localhost.localdomain', 'local', 'broadcasthost', 'localhost6',
  'ip6-localhost', 'ip6-loopback', 'ip6-localnet', 'ip6-mcastprefix', 'ip6-allnodes',
  'ip6-allrouters', 'ip6-allhosts', '0.0.0.0',
]);

const state = {
  cfg: Object.assign({}, DEFAULTS),
  sig: '',
  udp: null,
  tcp: null,
  listening: false,
  error: '',
  listSet: new Set(),   // 来自订阅黑名单
  blockSet: new Set(),  // 订阅 + dns.json.block
  allowSet: new Set(),  // dns.json.allow
  blocked: 0,
  total: 0,
  updatedAt: 0,
  cache: new Map(),
  refreshing: false,
  log: () => {},
};

function log(msg) {
  try { state.log('[dns] ' + msg); } catch (e) { /* ignore */ }
}

/* ---------------- 配置 ---------------- */

function ensureConfigFile() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) {
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(DEFAULTS, null, 2) + '\n', 'utf8');
      log('已生成默认配置 dns.json');
    }
  } catch (e) {
    log('写默认配置失败: ' + e.message);
  }
}

function strList(v) {
  return Array.isArray(v) ? v.map((s) => String(s).trim().toLowerCase()).filter(Boolean) : [];
}

function readConfig() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (e) {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const envPort = Number(process.env.DNS_PORT);
  return {
    enabled: raw.enabled !== false && process.env.DNS_DISABLE !== '1',
    port: envPort > 0 ? envPort : (Number(raw.port) > 0 ? Math.floor(Number(raw.port)) : 53),
    upstreams: Array.isArray(raw.upstreams) && raw.upstreams.length ? raw.upstreams.map((s) => String(s).trim()).filter(Boolean) : DEFAULTS.upstreams.slice(),
    blocklistUrls: Array.isArray(raw.blocklistUrls) ? raw.blocklistUrls.map((s) => String(s).trim()).filter(Boolean) : DEFAULTS.blocklistUrls.slice(),
    refreshHours: Number(raw.refreshHours) > 0 ? Number(raw.refreshHours) : 24,
    block: strList(raw.block),
    allow: strList(raw.allow),
  };
}

function rebuildBlockSet() {
  const s = new Set(state.listSet);
  for (const d of state.cfg.block) {
    if (DOMAIN_RE.test(d)) s.add(d);
  }
  state.blockSet = s;
  state.allowSet = new Set(state.cfg.allow.filter((d) => DOMAIN_RE.test(d)));
}

/* ---------------- 黑名单解析 / 缓存 ---------------- */

function parseRules(text, into) {
  let added = 0;
  for (let line of text.split(/\r?\n/)) {
    line = line.trim();
    if (!line || line[0] === '#' || line[0] === '!') continue;
    let dom = null;
    if (line[0] === '|' && line[1] === '|') {
      // AdGuard / AdBlock 语法：||example.com^ 或 ||example.com^$third-party
      const m = /^\|\|([^\^\/$\s*]+)/.exec(line);
      if (m && !/[*]/.test(m[1])) dom = m[1];
    } else {
      // hosts 语法：0.0.0.0 example.com / 127.0.0.1 example.com / :: example.com
      const m = /^(?:0\.0\.0\.0|127\.0\.0\.1|::1?|::)\s+([^\s#]+)/i.exec(line);
      if (m) {
        dom = m[1];
      } else if (!/\s/.test(line.replace(/#.*$/, '').trim())) {
        // 纯域名一行
        dom = line.replace(/#.*$/, '').trim();
      }
    }
    if (!dom) continue;
    dom = dom.toLowerCase().replace(/\.$/, '').replace(/^\.+/, '');
    if (!dom || SKIP_DOMAINS.has(dom) || !DOMAIN_RE.test(dom)) continue;
    if (!into.has(dom)) { into.add(dom); added++; }
  }
  return added;
}

function loadCache() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return false;
    const text = fs.readFileSync(CACHE_FILE, 'utf8');
    const lines = text.split(/\r?\n/);
    let ts = 0;
    let start = 0;
    if (lines[0] && lines[0].startsWith('# updatedAt ')) {
      ts = Number(lines[0].slice('# updatedAt '.length)) || 0;
      start = 1;
    }
    const set = new Set();
    for (let i = start; i < lines.length; i++) {
      const d = lines[i].trim();
      if (d && DOMAIN_RE.test(d)) set.add(d);
    }
    if (set.size > 0) {
      state.listSet = set;
      state.updatedAt = ts || Date.now();
      rebuildBlockSet();
      log('已加载本地缓存黑名单 ' + set.size + ' 条');
      return true;
    }
  } catch (e) {
    log('读取缓存失败: ' + e.message);
  }
  return false;
}

function saveCache() {
  try {
    fs.writeFileSync(CACHE_FILE, '# updatedAt ' + state.updatedAt + '\n' + Array.from(state.listSet).join('\n') + '\n', 'utf8');
  } catch (e) {
    log('写缓存失败: ' + e.message);
  }
}

function fetchText(urlStr, redirects) {
  const left = redirects == null ? 5 : redirects;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(urlStr); } catch (e) { reject(e); return; }
    const lib = u.protocol === 'http:' ? http : https;
    const req = lib.get(u, {
      headers: { 'User-Agent': 'iPadConsole-DNSFilter/1.0', 'Accept': '*/*' },
      timeout: 25000,
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && left > 0) {
        res.resume();
        const next = new URL(res.headers.location, u).toString();
        fetchText(next, left - 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error('HTTP ' + res.statusCode));
        return;
      }
      let size = 0;
      const chunks = [];
      res.on('data', (c) => {
        size += c.length;
        if (size > 16 * 1024 * 1024) { req.destroy(new Error('too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

async function refreshBlocklist() {
  if (state.refreshing) return;
  state.refreshing = true;
  try {
    const urls = state.cfg.blocklistUrls || [];
    // 每个源成功后立刻合并生效，慢源/挂掉的源不拖累已拿到的规则
    const merged = new Set(state.listSet);
    let okCount = 0;
    for (const u of urls) {
      try {
        const text = await fetchText(u);
        const one = new Set();
        parseRules(text, one);
        let added = 0;
        for (const d of one) {
          if (!merged.has(d)) { merged.add(d); added++; }
        }
        okCount++;
        state.listSet = merged;
        state.updatedAt = Date.now();
        rebuildBlockSet();
        saveCache();
        log('规则源 ' + u + ' 获取成功，新增 ' + added + ' 条，当前共 ' + state.blockSet.size + ' 条');
      } catch (e) {
        log('拉取失败 ' + u + ' : ' + e.message);
      }
    }
    if (okCount === 0) {
      if (state.listSet.size > 0) log('本次更新失败，继续使用已有规则 ' + state.blockSet.size + ' 条');
      else log('黑名单为空：仅按 dns.json 的 block 手动列表过滤');
    }
  } finally {
    state.refreshing = false;
  }
}

/* ---------------- DNS 报文处理 ---------------- */

function parseQuestion(msg) {
  if (!msg || msg.length < 12) return null;
  if (msg.readUInt16BE(4) < 1) return null;
  let off = 12;
  const labels = [];
  while (off < msg.length) {
    const len = msg[off];
    if (len === 0) { off++; break; }
    if (len & 0xC0) return null; // 问题区不应出现压缩指针
    if (off + 1 + len > msg.length) return null;
    labels.push(msg.toString('ascii', off + 1, off + 1 + len));
    off += 1 + len;
    if (labels.length > 127) return null;
  }
  if (off + 4 > msg.length || labels.length === 0) return null;
  return {
    name: labels.join('.').toLowerCase(),
    qtype: msg.readUInt16BE(off),
    qclass: msg.readUInt16BE(off + 2),
    end: off + 4,
  };
}

function isBlocked(name) {
  if (!name) return false;
  let d = name;
  while (d) {
    if (state.allowSet.has(d)) return false;
    if (state.blockSet.has(d)) return true;
    const i = d.indexOf('.');
    if (i < 0) break;
    d = d.slice(i + 1);
  }
  return false;
}

function buildReply(msg, q, rdata, type, ttl) {
  const question = msg.slice(12, q.end);
  const header = Buffer.alloc(12);
  msg.copy(header, 0, 0, 2);       // 原样返回事务 ID
  header.writeUInt16BE(0x8180, 2); // QR=1 RD=1 RA=1 NOERROR
  header.writeUInt16BE(1, 4);      // QDCOUNT
  header.writeUInt16BE(rdata ? 1 : 0, 6); // ANCOUNT
  header.writeUInt16BE(0, 8);
  header.writeUInt16BE(0, 10);
  if (!rdata) return Buffer.concat([header, question]);
  const ans = Buffer.alloc(12 + rdata.length);
  ans.writeUInt16BE(0xC00C, 0);    // 指向问题域名
  ans.writeUInt16BE(type, 2);
  ans.writeUInt16BE(1, 4);         // IN
  ans.writeUInt32BE(ttl || 60, 6);
  ans.writeUInt16BE(rdata.length, 10);
  rdata.copy(ans, 12);
  return Buffer.concat([header, question, ans]);
}

function buildBlocked(msg, q) {
  if (q.qtype === 1) return buildReply(msg, q, Buffer.from([0, 0, 0, 0]), 1, 60);      // A 0.0.0.0
  if (q.qtype === 28) return buildReply(msg, q, Buffer.alloc(16, 0), 28, 60);           // AAAA ::
  // 其他类型（HTTPS/SVCB 等）按 NODATA 处理，避免客户端等待
  return buildReply(msg, q, null, q.qtype, 0);
}

function buildServfail(msg, q) {
  const question = msg.slice(12, q.end);
  const header = Buffer.alloc(12);
  msg.copy(header, 0, 0, 2);
  header.writeUInt16BE(0x8182, 2); // SERVFAIL
  header.writeUInt16BE(1, 4);
  return Buffer.concat([header, question]);
}

function forwardUdp(query, upstream, timeout) {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    let done = false;
    const finish = (err, buf) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { sock.close(); } catch (e) { /* ignore */ }
      if (err) reject(err); else resolve(buf);
    };
    const timer = setTimeout(() => finish(new Error('timeout')), timeout);
    sock.on('error', (e) => finish(e));
    sock.on('message', (m) => finish(null, m));
    sock.send(query, 53, upstream, (e) => { if (e) finish(e); });
  });
}

function forwardTcp(query, upstream, timeout) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(53, upstream);
    let done = false;
    let chunks = [];
    const finish = (err, buf) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err); else resolve(buf);
    };
    const timer = setTimeout(() => finish(new Error('timeout')), timeout);
    sock.on('error', (e) => finish(e));
    sock.on('connect', () => {
      const l = Buffer.alloc(2);
      l.writeUInt16BE(query.length, 0);
      sock.write(Buffer.concat([l, query]));
    });
    sock.on('data', (d) => {
      chunks.push(d);
      const buf = Buffer.concat(chunks);
      if (buf.length >= 2) {
        const total = buf.readUInt16BE(0);
        if (buf.length >= 2 + total) finish(null, buf.slice(2, 2 + total));
      }
    });
    sock.on('end', () => finish(new Error('closed')));
    sock.on('close', () => finish(new Error('closed')));
  });
}

function cacheGet(key) {
  const hit = state.cache.get(key);
  if (!hit) return null;
  if (hit.exp < Date.now()) { state.cache.delete(key); return null; }
  return hit.buf;
}

function cacheSet(key, buf) {
  if (state.cache.size >= 800) {
    state.cache.delete(state.cache.keys().next().value);
  }
  state.cache.set(key, { buf, exp: Date.now() + 60 * 1000 });
}

async function handleQuery(msg, viaTcp) {
  const q = parseQuestion(msg);
  if (!q) return null;
  state.total++;
  if (isBlocked(q.name)) {
    state.blocked++;
    return buildBlocked(msg, q);
  }
  const key = q.name + '|' + q.qtype;
  const cached = cacheGet(key);
  if (cached) return cached;
  const upstreams = state.cfg.upstreams.length ? state.cfg.upstreams : DEFAULTS.upstreams;
  for (const up of upstreams) {
    try {
      const resp = viaTcp ? await forwardTcp(msg, up, 2500) : await forwardUdp(msg, up, 2500);
      if (resp && resp.length > 12) {
        cacheSet(key, resp);
        return resp;
      }
    } catch (e) { /* 换下一个上游 */ }
  }
  return buildServfail(msg, q);
}

/* ---------------- 监听 ---------------- */

function setBindError(err, port) {
  state.error = err && err.code === 'EADDRINUSE'
    ? '端口 ' + port + ' 被占用（可能被 Internet 连接共享 / 其他 DNS 程序占用）'
    : (err ? err.message : '启动失败');
  log('DNS 启动失败: ' + state.error);
}

function startListeners() {
  stopListeners();
  const port = state.cfg.port || 53;
  state.error = '';
  let boundCount = 0;
  const onListening = () => {
    boundCount++;
    if (boundCount === 1) {
      state.listening = true;
      state.error = '';
      log('已监听 0.0.0.0:' + port + '，上游 ' + (state.cfg.upstreams || []).join(', ') + '，规则 ' + state.blockSet.size + ' 条');
    }
  };

  const udp = dgram.createSocket('udp4');
  state.udp = udp;
  udp.on('error', (err) => {
    setBindError(err, port);
    state.listening = false;
    stopListeners();
  });
  udp.on('message', (msg, rinfo) => {
    const sock = state.udp;
    if (!sock) return;
    handleQuery(msg, false).then((resp) => {
      if (resp && state.udp) state.udp.send(resp, rinfo.port, rinfo.address, () => {});
    }).catch(() => {});
  });
  udp.bind(port, '0.0.0.0', onListening);

  const tcp = net.createServer((sock) => handleTcpClient(sock));
  state.tcp = tcp;
  tcp.on('error', (err) => {
    if (err && err.code === 'EADDRINUSE') {
      // UDP 已占用时报过错了，这里不覆盖更具体的提示
      if (!state.error) setBindError(err, port);
    }
  });
  tcp.listen(port, '0.0.0.0', onListening);
}

function stopListeners() {
  if (state.udp) {
    try { state.udp.removeAllListeners('message'); state.udp.close(); } catch (e) { /* ignore */ }
    state.udp = null;
  }
  if (state.tcp) {
    try { state.tcp.close(); } catch (e) { /* ignore */ }
    state.tcp = null;
  }
  state.listening = false;
}

function handleTcpClient(sock) {
  let buf = Buffer.alloc(0);
  sock.on('error', () => {});
  sock.setTimeout(15000, () => sock.destroy());
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 2) {
      const len = buf.readUInt16BE(0);
      if (len === 0 || len > 4096) { sock.destroy(); return; }
      if (buf.length < 2 + len) break;
      const query = buf.slice(2, 2 + len);
      buf = buf.slice(2 + len);
      handleQuery(query, true).then((resp) => {
        if (!resp) return;
        const l = Buffer.alloc(2);
        l.writeUInt16BE(resp.length, 0);
        try { sock.write(Buffer.concat([l, resp])); } catch (e) { /* ignore */ }
      }).catch(() => {});
    }
  });
}

/* ---------------- 生命周期 ---------------- */

function configSignature(cfg) {
  return JSON.stringify([cfg.enabled, cfg.port, cfg.upstreams, cfg.block, cfg.allow]);
}

function applyConfig(cfg, first) {
  const prev = state.cfg;
  state.cfg = cfg;
  state.sig = configSignature(cfg);
  rebuildBlockSet();

  if (first) {
    if (cfg.enabled) startListeners();
    return;
  }
  const listenChanged = prev.enabled !== cfg.enabled || prev.port !== cfg.port;
  if (listenChanged) {
    if (cfg.enabled) {
      log('配置变更：启动/重启 DNS 监听');
      startListeners();
    } else {
      log('配置变更：已关闭 DNS 过滤');
      stopListeners();
      state.error = '';
    }
  } else if (cfg.enabled && JSON.stringify(prev.upstreams) !== JSON.stringify(cfg.upstreams)) {
    log('上游 DNS 已更新为 ' + cfg.upstreams.join(', '));
  }
}

function checkConfigChange() {
  const cfg = readConfig();
  if (!cfg) return;
  if (configSignature(cfg) !== state.sig) {
    log('检测到 dns.json 变更，重新应用');
    applyConfig(cfg, false);
  }
}

function init(opts) {
  if (opts && typeof opts.log === 'function') state.log = opts.log;
  ensureConfigFile();
  const cfg = readConfig() || Object.assign({}, DEFAULTS);
  loadCache();
  applyConfig(cfg, true);

  setInterval(checkConfigChange, 2000);
  const staleMs = (state.cfg.refreshHours || 24) * 3600 * 1000;
  const maybeRefresh = () => {
    if (!state.cfg.enabled) return;
    if (!state.updatedAt || Date.now() - state.updatedAt > staleMs) refreshBlocklist();
  };
  setTimeout(maybeRefresh, 2500);
  setInterval(maybeRefresh, 30 * 60 * 1000);
}

function status() {
  const cfg = state.cfg;
  return {
    enabled: !!cfg.enabled,
    listening: !!state.listening,
    port: cfg.port,
    upstreams: cfg.upstreams,
    rules: state.blockSet.size,
    blocked: state.blocked,
    total: state.total,
    updatedAt: state.updatedAt || 0,
    error: state.error || '',
  };
}

module.exports = { init, status, refreshBlocklist, isBlocked };
