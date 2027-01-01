'use strict';
/**
 * 内置网页净化代理（HTTP/HTTPS 中间人），配合 DNS 过滤隐藏残留的广告框/关闭按钮
 *
 * iPad 端设置：
 *   1) Wi-Fi 手动代理 → 服务器填电脑 IP，端口默认 8888
 *   2) 用 Safari 打开 http://电脑IP:8765/adblock-ca.crt 安装证书，
 *      并在 设置 → 通用 → 关于本机 → 证书信任设置 里开启完全信任
 *
 * 功能：
 *   - 命中 DNS 黑名单的请求直接 204/403，避免 iPad 空等
 *   - HTML 页面注入一段 CSS + 兼容旧 Safari 的 ES5 脚本，隐藏空白广告容器、带“广告/关闭”的浮层
 *   - 其余资源原样流式转发，不缓冲
 *
 * 配置在 proxy.json（首次自动生成），修改后约 2 秒内自动生效。
 */
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const forge = require('node-forge');
const iconv = require('iconv-lite');

let dnsFilter = null;
try { dnsFilter = require('./dns_filter'); } catch (e) { /* 可选 */ }

const CONFIG_FILE = path.join(__dirname, 'proxy.json');
const CA_KEY_FILE = path.join(__dirname, 'adblock-ca.key');
const CA_CRT_FILE = path.join(__dirname, 'adblock-ca.crt');
const CA_DER_FILE = path.join(__dirname, 'adblock-ca.cer');

const DEFAULTS = {
  enabled: true,
  port: 8888,
  inject: true,
  extraCss: '',
  hideTexts: ['广告', '赞助', '推广'],
};
const MAX_HTML_BYTES = 4 * 1024 * 1024;

/* ---------------- 默认要隐藏的元素选择器 ---------------- */
const SELECTORS = [
  'ins.adsbygoogle',
  '.adsbygoogle',
  'iframe[src*="doubleclick.net"]',
  'iframe[src*="googlesyndication.com"]',
  'iframe[src*="adservice"]',
  'iframe[src*="amazon-adsystem"]',
  'iframe[src*="pos.baidu.com"]',
  'iframe[src*="cpro.baidu.com"]',
  'iframe[src*="eclick.baidu.com"]',
  'iframe[id^="google_ads"]',
  'iframe[id^="aswift"]',
  'iframe[name^="google_ads"]',
  'div[id^="google_ads"]',
  'div[id^="ad_"]',
  'div[id^="ad-"]',
  'div[id^="ads_"]',
  'div[id^="ads-"]',
  'div[id^="advert"]',
  'div[id^="banner_ad"]',
  '[id^="ad_"]',
  '[id^="ad-"]',
  '[id^="ads_"]',
  '[id^="ads-"]',
  '[id^="advert"]',
  '[class^="ad-"]',
  '[class^="ad_"]',
  '[class^="ads-"]',
  '[class^="ads_"]',
  '[class^="advert"]',
  '[class^="advertisement"]',
  '[class*=" ad-"]',
  '[class*=" ads-"]',
  '[class*=" ad_"]',
  '[class*=" ads_"]',
  '[class*=" ad-banner"]',
  '[class*=" ad-container"]',
  '[class*=" ad-wrapper"]',
  '[class*=" ad-slot"]',
  '[class*=" ad-box"]',
  '[class*=" adbox"]',
  '[class*=" ad-unit"]',
  '[class*=" ad-unit"]',
  '.ad',
  '.ads',
  '.adv',
  '.advert',
  '.advertisement',
  '.advertising',
  '.ad-banner',
  '.ad-container',
  '.ad-wrapper',
  '.ad-slot',
  '.ad-box',
  '.guanggao',
  '.gg_ad',
  '.gg-ad',
  '[data-ad]',
  '[data-ad-slot]',
  '[data-ad-client]',
  '[data-ad-unit]',
  'a[href*="doubleclick.net"]',
  'a[href*="googleadservices.com"]',
  'a[href*="e.cn.miaozhen.com"]',
];
const SELECTOR_TEXT = SELECTORS.join(',');

/* ---------------- 注入到页面的 ES5 脚本（兼容旧 Safari） ---------------- */
const INJECT_JS = `(function(){
if(window.__ipcAdClean)return;window.__ipcAdClean=1;
var SEL=${JSON.stringify(SELECTOR_TEXT)};
var TEXTS=${JSON.stringify(DEFAULTS.hideTexts)};
function textKey(t){return String(t||'').replace(/\\s+/g,'');}
function isTextAd(t){var k=textKey(t);for(var i=0;i<TEXTS.length;i++){if(k===TEXTS[i])return true;}return k==='AD'||k==='广告推广'||k==='赞助商'||k==='广告位';}
function hide(el){if(!el||el.nodeType!==1)return;if(el.getAttribute&&el.getAttribute('data-ipc-hide')==='1')return;try{el.style.setProperty('display','none','important');}catch(e){el.style.display='none';}try{el.setAttribute('data-ipc-hide','1');}catch(e){}}
function classText(el){var c=el.className;if(c&&typeof c==='object'&&c.baseVal!==undefined)c=c.baseVal;return ((el.id||'')+' '+(c||'')).toLowerCase();}
function adish(el){return /(^|[\\s_-])(ad|ads|adv|advert|advertisement|gg|guanggao|sponsor|tuiguang)([\\s_-]|$)/.test(classText(el));}
function closeLike(el){
  if(!el.querySelectorAll)return false;
  var ns=el.querySelectorAll('a,span,button,div,i,em,b');
  for(var i=0;i<ns.length&&i<80;i++){
    var n=ns[i],t=textKey(n.textContent);
    if(t==='×'||t==='✕'||t==='✖'||t==='X'||t==='x'||t==='关闭')return true;
    var c=classText(n);
    if(/close|关闭|delete|dismiss/.test(c)&&t.length<=2)return true;
  }
  return false;
}
function cleanLabels(root){
  if(!root.querySelectorAll)return;
  var els=root.querySelectorAll('div,span,a,p,em,i,label,b,strong');
  for(var i=0;i<els.length;i++){
    var el=els[i];
    if(el.children&&el.children.length)continue;
    if(!isTextAd(el.textContent))continue;
    var p=el,hit=null;
    for(var d=0;d<6&&p&&p.nodeType===1&&p!==document.body;d++,p=p.parentNode){
      if(p.tagName==='ASIDE'||p.tagName==='INS'||adish(p)){hit=p;break;}
      if(closeLike(p)){hit=p;break;}
    }
    if(hit)hide(hit);
  }
}
function scan(root){
  try{
    var all=(root&&root.querySelectorAll?root:document).querySelectorAll(SEL);
    for(var i=0;i<all.length;i++)hide(all[i]);
  }catch(e){}
  cleanLabels(root||document);
}
var timer=0;
function schedule(){
  if(timer)return;
  timer=setTimeout(function(){timer=0;scan(document);},250);
}
function start(){
  scan(document);
  if(window.MutationObserver){
    try{
      var mo=new MutationObserver(function(){schedule();});
      mo.observe(document.documentElement||document,{childList:true,subtree:true});
    }catch(e){}
  }
  setTimeout(schedule,1200);
  setTimeout(schedule,3000);
}
if(document.readyState==='loading'){document.addEventListener('DOMContentLoaded',start,false);}else{start();}
})();`;

const INJECT_CSS = SELECTOR_TEXT.split(',').map((s) => s.trim()).filter(Boolean).join(',') + '{display:none !important;}';

function buildSnippet(cfg) {
  let css = INJECT_CSS;
  if (cfg && cfg.extraCss) css += '\n' + String(cfg.extraCss);
  let js = INJECT_JS;
  if (cfg && Array.isArray(cfg.hideTexts) && cfg.hideTexts.length) {
    const txt = cfg.hideTexts.map((x) => String(x));
    js = `var __IPC_TEXTS=${JSON.stringify(txt)};` + js.replace(/var TEXTS=[^;]+;/, 'var TEXTS=__IPC_TEXTS;');
  }
  return '<style id="__ipc_css">' + css + '</style><script id="__ipc_js">' + js + '</script>';
}

/* ---------------- 状态与配置 ---------------- */
const state = {
  cfg: Object.assign({}, DEFAULTS),
  sig: '',
  server: null,
  httpsMitm: null,
  listening: false,
  error: '',
  blocked: 0,
  injected: 0,
  requests: 0,
  ca: null,
  leafKeyPem: null,
  leafPrivateKey: null,
  contexts: new Map(),
  log: () => {},
  timer: null,
};

function log(msg) {
  try { state.log('[proxy] ' + msg); } catch (e) { /* ignore */ }
}
function randomHex(bytes) {
  return require('crypto').randomBytes(bytes).toString('hex');
}
function normalizeHost(h) {
  return String(h || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

function ensureConfigFile() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) {
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(DEFAULTS, null, 2) + '\n', 'utf8');
      log('已生成默认配置 proxy.json');
    }
  } catch (e) {
    log('写默认配置失败: ' + e.message);
  }
}

function readConfig() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return null;
    const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const cfg = Object.assign({}, DEFAULTS, raw);
    cfg.enabled = !!cfg.enabled;
    cfg.inject = cfg.inject !== false;
    const p = Number(cfg.port);
    cfg.port = Number.isInteger(p) && p > 0 && p < 65536 ? p : DEFAULTS.port;
    cfg.extraCss = typeof cfg.extraCss === 'string' ? cfg.extraCss : '';
    cfg.hideTexts = Array.isArray(cfg.hideTexts) ? cfg.hideTexts.map((x) => String(x).trim()).filter(Boolean) : DEFAULTS.hideTexts.slice();
    return cfg;
  } catch (e) {
    log('读取 proxy.json 失败: ' + e.message);
    return null;
  }
}

function configSignature(c) {
  return JSON.stringify([c.enabled, c.port, c.inject, c.extraCss, c.hideTexts]);
}

/* ---------------- 证书 ---------------- */
function ensureCA() {
  try {
    if (fs.existsSync(CA_KEY_FILE) && fs.existsSync(CA_CRT_FILE)) {
      const key = forge.pki.privateKeyFromPem(fs.readFileSync(CA_KEY_FILE, 'utf8'));
      const cert = forge.pki.certificateFromPem(fs.readFileSync(CA_CRT_FILE, 'utf8'));
      if (!fs.existsSync(CA_DER_FILE)) {
        const der = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(), 'binary');
        fs.writeFileSync(CA_DER_FILE, der);
      }
      return { key, cert };
    }
    log('首次运行：生成过滤根证书（约 1 秒）…');
    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01' + randomHex(16);
    cert.validity.notBefore = new Date(Date.now() - 24 * 3600 * 1000);
    cert.validity.notAfter = new Date(Date.now() + 3650 * 24 * 3600 * 1000);
    const attrs = [
      { name: 'commonName', value: 'iPadConsole AdFilter CA' },
      { name: 'organizationName', value: 'iPadConsole' },
    ];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([
      { name: 'basicConstraints', cA: true, critical: true },
      { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true, critical: true },
      { name: 'subjectKeyIdentifier' },
    ]);
    cert.sign(keys.privateKey, forge.md.sha256.create());
    fs.writeFileSync(CA_KEY_FILE, forge.pki.privateKeyToPem(keys.privateKey), { mode: 0o600 });
    fs.writeFileSync(CA_CRT_FILE, forge.pki.certificateToPem(cert));
    const der = Buffer.from(forge.asn1.toDer(forge.pki.certificateToAsn1(cert)).getBytes(), 'binary');
    fs.writeFileSync(CA_DER_FILE, der);
    log('根证书已生成 adblock-ca.crt');
    return { key: keys.privateKey, cert };
  } catch (e) {
    log('生成根证书失败: ' + e.message);
    return null;
  }
}

function ensureLeafKey() {
  if (state.leafPrivateKey) return;
  const kp = forge.pki.rsa.generateKeyPair(2048);
  state.leafPrivateKey = kp.privateKey;
  state.leafKeyPem = forge.pki.privateKeyToPem(kp.privateKey);
}

function getContext(hostname) {
  hostname = normalizeHost(hostname) || 'localhost';
  let ctx = state.contexts.get(hostname);
  if (ctx) return ctx;
  if (!state.ca) throw new Error('CA 未就绪');
  ensureLeafKey();
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.setRsaPublicKey(state.leafPrivateKey.n, state.leafPrivateKey.e);
  cert.serialNumber = '02' + randomHex(16);
  cert.validity.notBefore = new Date(Date.now() - 24 * 3600 * 1000);
  cert.validity.notAfter = new Date(Date.now() + 365 * 24 * 3600 * 1000);
  cert.setSubject([{ name: 'commonName', value: hostname }]);
  cert.setIssuer(state.ca.cert.subject.attributes);
  const altNames = net.isIP(hostname)
    ? [{ type: 7, ip: hostname }]
    : [{ type: 2, value: hostname }];
  cert.setExtensions([
    { name: 'basicConstraints', cA: false },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(state.ca.key, forge.md.sha256.create());
  ctx = tls.createSecureContext({
    key: state.leafKeyPem,
    cert: forge.pki.certificateToPem(cert),
  });
  if (state.contexts.size > 400) state.contexts.clear();
  state.contexts.set(hostname, ctx);
  return ctx;
}

/* ---------------- 请求过滤 ---------------- */
function isBlockedHost(hostname) {
  try {
    if (dnsFilter && typeof dnsFilter.isBlocked === 'function') {
      return dnsFilter.isBlocked(hostname);
    }
  } catch (e) { /* ignore */ }
  return false;
}

function decodeBody(buf, encoding) {
  const e = String(encoding || '').toLowerCase().trim();
  try {
    if (e === 'gzip' || e === 'x-gzip') return zlib.gunzipSync(buf);
    if (e === 'deflate') {
      try { return zlib.inflateSync(buf); } catch (err) { return zlib.inflateRawSync(buf); }
    }
    if (e === 'br' && zlib.brotliDecompressSync) return zlib.brotliDecompressSync(buf);
  } catch (err) {
    return null;
  }
  return buf;
}

function detectCharset(buf, contentType) {
  const m = /charset\s*=\s*["']?([a-z0-9_\-]+)/i.exec(contentType || '');
  let cs = m ? m[1].toLowerCase() : '';
  if (!cs) {
    const head = buf.slice(0, 4096).toString('latin1');
    const mm = /<meta[^>]+charset\s*=\s*["']?\s*([a-z0-9_\-]+)/i.exec(head);
    if (mm) cs = mm[1].toLowerCase();
  }
  if (!cs || cs === 'utf8') cs = 'utf-8';
  if (cs === 'gb2312' || cs === 'gbk') cs = 'gb18030';
  if (cs === 'iso-8859-1' || cs === 'latin1') cs = 'utf-8';
  return cs;
}

function injectIntoHtml(html, cfg) {
  const snippet = buildSnippet(cfg);
  if (/<\/head\s*>/i.test(html)) return html.replace(/<\/head\s*>/i, snippet + '</head>');
  if (/<body[^>]*>/i.test(html)) return html.replace(/<body[^>]*>/i, (m) => m + snippet);
  if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => m + snippet);
  return snippet + html;
}

function baseHeaders(rawHeaders) {
  const out = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const k = rawHeaders[i];
    const lk = k.toLowerCase();
    if (lk === 'content-security-policy' || lk === 'content-security-policy-report-only' ||
        lk === 'x-frame-options' || lk === 'content-length' || lk === 'content-encoding' ||
        lk === 'transfer-encoding' || lk === 'connection' || lk === 'content-md5' ||
        lk === 'etag' || lk === 'last-modified') continue;
    out.push(k, rawHeaders[i + 1]);
  }
  return out;
}

function forwardRequest(req, res, target, isHttps) {
  const hostname = target.hostname;
  state.requests++;
  if (isBlockedHost(hostname)) {
    state.blocked++;
    const wantsHtml = String(req.headers.accept || '').indexOf('text/html') >= 0;
    if (wantsHtml) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Blocked by iPadConsole ad filter');
    } else {
      res.writeHead(204);
      res.end();
    }
    return;
  }

  const headers = Object.assign({}, req.headers);
  delete headers['proxy-connection'];
  delete headers['proxy-authorization'];
  headers.host = target.host;
  headers.connection = 'close';

  const mod = target.protocol === 'https:' ? https : http;
  const opts = {
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (target.protocol === 'https:' ? 443 : 80),
    method: req.method,
    path: target.pathname + target.search,
    headers,
  };
  if (target.protocol === 'https:') {
    opts.servername = target.hostname;
    opts.rejectUnauthorized = true;
  }

  const upReq = mod.request(opts, (upRes) => {
    const status = upRes.statusCode || 502;
    const ctype = String(upRes.headers['content-type'] || '');
    const isHtml = /text\/html/i.test(ctype) || /application\/xhtml\+xml/i.test(ctype);
    const cfg = state.cfg;
    const canInject = cfg.inject && isHtml && req.method === 'GET' && status === 200 &&
      !upRes.headers['content-range'];
    const len = Number(upRes.headers['content-length'] || 0);

    if (!canInject || (len && len > MAX_HTML_BYTES)) {
      res.writeHead(status, upRes.statusMessage, upRes.headers);
      upRes.pipe(res);
      return;
    }

    // 只缓冲 HTML 文档；超限则退回原样流式输出
    const chunks = [];
    let size = 0;
    let overflow = false;
    upRes.on('data', (c) => {
      if (overflow) return;
      size += c.length;
      if (size > MAX_HTML_BYTES) {
        overflow = true;
        const h = Object.assign({}, upRes.headers);
        res.writeHead(status, upRes.statusMessage, h);
        for (const b of chunks) res.write(b);
        res.write(c);
        upRes.pipe(res);
        return;
      }
      chunks.push(c);
    });
    upRes.on('end', () => {
      if (overflow) return;
      let raw = Buffer.concat(chunks);
      const decoded = decodeBody(raw, upRes.headers['content-encoding']);
      if (!decoded) {
        res.writeHead(status, upRes.statusMessage, upRes.headers);
        res.end(raw);
        return;
      }
      let html;
      try {
        const cs = detectCharset(decoded, ctype);
        html = iconv.decode(decoded, cs);
        html = injectIntoHtml(html, cfg);
        raw = iconv.encode(html, cs);
      } catch (e) {
        res.writeHead(status, upRes.statusMessage, upRes.headers);
        res.end(decoded);
        return;
      }
      const hdrs = baseHeaders(upRes.rawHeaders || []);
      hdrs.push('Content-Length', String(raw.length));
      hdrs.push('Cache-Control', 'no-cache');
      state.injected++;
      res.writeHead(status, upRes.statusMessage, hdrs);
      res.end(raw);
    });
    upRes.on('error', () => { try { res.destroy(); } catch (e) { /* ignore */ } });
  });

  upReq.on('error', (e) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Proxy upstream error: ' + e.message);
    } else {
      try { res.destroy(); } catch (err) { /* ignore */ }
    }
  });
  req.on('error', () => { try { upReq.destroy(); } catch (e) { /* ignore */ } });
  req.pipe(upReq);
}

function handleRequest(req, res, isHttps) {
  let target;
  try {
    if (isHttps) {
      const host = req.headers.host || '';
      if (!host) throw new Error('missing host');
      target = new URL(req.url, 'https://' + host);
    } else if (/^https?:\/\//i.test(req.url || '')) {
      target = new URL(req.url);
    } else {
      // 直接访问代理端口：给出说明页
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<meta charset="utf-8"><body style="font-family:sans-serif;padding:24px;line-height:1.7">' +
        '<h3>iPadConsole 网页净化代理</h3><p>这是代理端口，不能直接当网页访问。<br>' +
        '请在 iPad 的 Wi-Fi 设置里把 HTTP 代理指向本机，并在 Safari 打开 ' +
        '<code>http://电脑IP:' + (state.cfg.port) + '/adblock-ca.crt</code> 安装证书。</p></body>');
      return;
    }
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad proxy request');
    return;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Unsupported protocol');
    return;
  }
  forwardRequest(req, res, target, isHttps);
}

function rawTunnel(host, port, clientSocket, head) {
  const upstream = net.connect(port, host, () => {
    if (head && head.length) upstream.write(head);
    upstream.pipe(clientSocket);
    clientSocket.pipe(upstream);
  });
  upstream.on('error', () => { try { clientSocket.destroy(); } catch (e) { /* ignore */ } });
  clientSocket.on('error', () => { try { upstream.destroy(); } catch (e) { /* ignore */ } });
}

/* 处理 WebSocket 等 Upgrade 请求（普通 HTTP 代理与 HTTPS 中间人共用） */
function handleUpgrade(req, clientSocket, head, isHttps) {
  let target;
  try {
    if (isHttps) {
      const host = req.headers.host || '';
      target = new URL(req.url, 'https://' + host);
      target.protocol = 'https:';
    } else if (/^(https?|wss?):\/\//i.test(req.url || '')) {
      target = new URL(req.url.replace(/^ws/i, 'http'));
    } else {
      const host = req.headers.host || '';
      const proto = /:443$/.test(host) ? 'https://' : 'http://';
      target = new URL(proto + host + (req.url || '/'));
    }
  } catch (e) {
    try { clientSocket.destroy(); } catch (err) { /* ignore */ }
    return;
  }
  const port = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
  const host = target.hostname;
  if (isBlockedHost(host)) {
    try { clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); } catch (e) { /* ignore */ }
    try { clientSocket.destroy(); } catch (e) { /* ignore */ }
    return;
  }
  let lines = req.method + ' ' + (target.pathname + target.search) + ' HTTP/' + req.httpVersion + '\r\n';
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const k = req.rawHeaders[i];
    const v = req.rawHeaders[i + 1];
    if (/^proxy-/i.test(k)) continue;
    lines += k + ': ' + v + '\r\n';
  }
  lines += '\r\n';

  const onConnect = () => {
    try {
      upstream.write(lines);
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    } catch (e) {
      try { clientSocket.destroy(); upstream.destroy(); } catch (err) { /* ignore */ }
    }
  };
  let upstream;
  if (target.protocol === 'https:') {
    upstream = tls.connect({ host, port, servername: net.isIP(host) ? undefined : host });
    upstream.on('secureConnect', onConnect);
  } else {
    upstream = net.connect(port, host, onConnect);
  }
  upstream.on('error', () => { try { clientSocket.destroy(); } catch (e) { /* ignore */ } });
  clientSocket.on('error', () => { try { upstream.destroy(); } catch (e) { /* ignore */ } });
  clientSocket.on('close', () => { try { upstream.destroy(); } catch (e) { /* ignore */ } });
}

/* ---------------- 代理服务启停 ---------------- */
function startServer() {
  if (state.server) return;
  try {
    if (state.ca) {
      state.httpsMitm = https.createServer({
        SNICallback: (servername, cb) => {
          try { cb(null, getContext(servername)); } catch (e) { cb(e); }
        },
        minVersion: 'TLSv1.2',
      }, (req, res) => handleRequest(req, res, true));
      state.httpsMitm.on('tlsClientError', () => {});
      state.httpsMitm.on('clientError', () => {});
      state.httpsMitm.on('upgrade', (req, socket, head) => handleUpgrade(req, socket, head, true));
    }

    const proxy = http.createServer((req, res) => handleRequest(req, res, false));
    proxy.on('connect', (req, clientSocket, head) => {
      clientSocket.on('error', () => {});
      const m = /^(.+):(\d+)$/.exec(req.url || '');
      if (!m) { try { clientSocket.destroy(); } catch (e) { /* ignore */ } return; }
      const host = m[1].replace(/^\[|\]$/g, '');
      const port = Number(m[2]) || 443;
      if (port !== 443 || !state.httpsMitm) {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        rawTunnel(host, port, clientSocket, head);
        return;
      }
      if (isBlockedHost(host)) {
        state.blocked++;
        try { clientSocket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); } catch (e) { /* ignore */ }
        try { clientSocket.destroy(); } catch (e) { /* ignore */ }
        return;
      }
      try {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) clientSocket.unshift(head);
        state.httpsMitm.emit('connection', clientSocket);
      } catch (e) {
        try { clientSocket.destroy(); } catch (err) { /* ignore */ }
      }
    });
    proxy.on('upgrade', (req, socket, head) => handleUpgrade(req, socket, head, false));
    proxy.on('clientError', (err, socket) => { try { socket.destroy(); } catch (e) { /* ignore */ } });

    proxy.on('error', (e) => {
      state.error = e.code === 'EADDRINUSE' ? ('端口 ' + state.cfg.port + ' 已被占用') : e.message;
      state.listening = false;
      log('代理启动失败: ' + state.error);
      try { proxy.close(); } catch (err) { /* ignore */ }
      state.server = null;
    });
    proxy.listen(state.cfg.port, '0.0.0.0', () => {
      state.listening = true;
      state.error = '';
      log('网页净化代理已启动，端口 ' + state.cfg.port + '（iPad Wi-Fi 代理填本机 IP:' + state.cfg.port + '）');
    });
    state.server = proxy;
  } catch (e) {
    state.error = e.message;
    log('代理启动异常: ' + e.message);
  }
}

function stopServer() {
  if (state.server) {
    try { state.server.close(); } catch (e) { /* ignore */ }
    state.server = null;
  }
  if (state.httpsMitm) {
    try { state.httpsMitm.close(); } catch (e) { /* ignore */ }
    state.httpsMitm = null;
  }
  state.listening = false;
}

function applyConfig(cfg, initial) {
  const prev = state.cfg;
  state.cfg = cfg;
  state.sig = configSignature(cfg);
  if (cfg.enabled) {
    if (initial || !prev.enabled || prev.port !== cfg.port || !state.server) {
      if (!initial) log('配置变更：启动/重启网页净化代理');
      stopServer();
      state.error = '';
      startServer();
    }
  } else if (prev.enabled || state.server) {
    log('配置变更：已关闭网页净化代理');
    stopServer();
    state.error = '';
  }
}

function checkConfigChange() {
  const cfg = readConfig();
  if (!cfg) return;
  if (configSignature(cfg) !== state.sig) {
    log('检测到 proxy.json 变更，重新应用');
    applyConfig(cfg, false);
  }
}

function init(opts) {
  if (opts && typeof opts.log === 'function') state.log = opts.log;
  ensureConfigFile();
  state.ca = ensureCA();
  const cfg = readConfig() || Object.assign({}, DEFAULTS);
  applyConfig(cfg, true);
  setInterval(checkConfigChange, 2000);
}

function status() {
  const cfg = state.cfg;
  return {
    enabled: !!cfg.enabled,
    listening: !!state.listening,
    port: cfg.port,
    inject: !!cfg.inject,
    blocked: state.blocked,
    injected: state.injected,
    requests: state.requests,
    hasCa: !!(state.ca && fs.existsSync(CA_DER_FILE)),
    error: state.error || '',
  };
}

function caDer() {
  try {
    return fs.readFileSync(CA_DER_FILE);
  } catch (e) {
    return null;
  }
}

module.exports = { init, status, caDer };
