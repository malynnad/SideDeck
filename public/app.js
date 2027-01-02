const $ = (id) => document.getElementById(id);
const historyData = [];
const MAX_POINTS = 90;
const BLOCKED_IFRAME_HOSTS = [
  'bilibili.com', 'zhihu.com', 'tieba.baidu.com', 'xiaohongshu.com',
  'douyin.com', 'weibo.com', 'mp.weixin.qq.com', 'youtube.com',
];
let ws = null;
let reconnectTimer = null;
let lastOpenTs = 0;
let slots = [];
let toastTimer = null;
let warnTimer = null;
let currentPage = 0;

// 是否从主屏幕图标启动（独立窗口，无 Safari 地址栏/工具栏）
const standalone = window.navigator.standalone === true
  || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
if (standalone) document.documentElement.classList.add('standalone');

const TOKEN_KEY = 'sidedeck_token';
const LEGACY_TOKEN_KEY = 'ipad_ss_token'; // 旧版本存过的键，读取时兼容，避免已配对设备重新扫码
function getToken() {
  const p = new URLSearchParams(location.search).get('token');
  if (p) {
    localStorage.setItem(TOKEN_KEY, p);
    try { localStorage.removeItem(LEGACY_TOKEN_KEY); } catch (e) { /* 忽略 */ }
    history.replaceState(null, '', location.pathname);
  }
  return localStorage.getItem(TOKEN_KEY) || localStorage.getItem(LEGACY_TOKEN_KEY) || '';
}

function setStatus(state, text) {
  $('status-dot').className = 'dot ' + state;
  $('status-text').textContent = text;
  renderSlots();
}

function showToast(text, ok = true) {
  const el = $('toast');
  el.textContent = text;
  el.className = 'toast' + (ok ? '' : ' err');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2600);
}

function renderSlots() {
  const box = $('slot-grid');
  box.innerHTML = '';
  const on = !!ws && ws.readyState === WebSocket.OPEN;
  for (let i = 0; i < 8; i++) {
    const s = slots[i] || { id: 'slot' + (i + 1), index: i + 1, configured: false, label: '', iconUrl: '' };
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'slot' + (s.configured ? '' : ' empty');
    btn.disabled = !on;
    const idxEl = document.createElement('span');
    idxEl.className = 's-idx';
    idxEl.textContent = String(i + 1).padStart(2, '0');
    btn.appendChild(idxEl);
    if (s.configured) {
      const ico = document.createElement('div');
      ico.className = 's-ico';
      if (s.iconUrl) {
        const img = document.createElement('img');
        img.src = s.iconUrl;
        img.alt = '';
        img.onerror = () => { ico.textContent = (s.label || '?').slice(0, 1); ico.classList.add('s-initial'); };
        ico.appendChild(img);
      } else {
        ico.textContent = (s.label || '?').slice(0, 1);
        ico.classList.add('s-initial');
      }
      btn.appendChild(ico);
      const name = document.createElement('span');
      name.className = 'slot-name';
      name.textContent = s.label || s.id;
      btn.appendChild(name);
      btn.title = '在电脑打开：' + (s.label || s.id);
    } else {
      const plus = document.createElement('span');
      plus.className = 'slot-plus';
      plus.textContent = '+';
      const name = document.createElement('span');
      name.className = 'slot-name';
      name.textContent = '未配置 ' + (i + 1);
      btn.appendChild(plus);
      btn.appendChild(name);
      btn.title = '在电脑端 SideDeck 配置此槽位';
    }
    btn.onclick = () => s.configured
      ? launchAction(s.id, false)
      : showToast('该槽位尚未配置，请在电脑端 SideDeck 设置', false);
    box.appendChild(btn);
  }
}

function launchAction(id, needsUrl) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    showToast('尚未连接电脑，无法执行操作', false);
    return;
  }
  let url = '';
  if (needsUrl) {
    url = normalizeUrl($('url-input').value);
    if (!url) {
      showToast('请先在上方输入网址', false);
      $('url-input').focus();
      return;
    }
  }
  ws.send(JSON.stringify({ type: 'launch', id, url }));
  showToast('正在电脑执行：' + (slots.find((s) => s.id === id)?.label || (id === 'pc-browser' ? '在电脑浏览器打开' : id)));
}

/* ---------- 手机版排版：竖屏时把 iframe 逻辑宽度压到手机宽度再放大铺满 ---------- */
const MOBILE_FRAME_WIDTH = 430; // 常见手机逻辑宽度，能触发大多数站点的移动端断点
let mobileFrameOverride = null; // null=跟随横竖屏自动；true/false=用户手动指定
let mobileFrameOn = false;
let guideUrl = '';            // 推送/输入的原始网址（桌面版）
let guideShownUrl = '';       // 当前真正加载到 iframe 的网址（可能是手机站）
const mobileAlt = {};         // 原始网址 -> 手机站地址（'' 表示没有）
const mobilePending = {};

function requestMobileAlt(url) {
  if (!url || mobileAlt[url] !== undefined || mobilePending[url]) return;
  mobilePending[url] = true;
  const token = getToken();
  fetch('/api/mobile-url?token=' + encodeURIComponent(token) + '&url=' + encodeURIComponent(url))
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      mobilePending[url] = false;
      mobileAlt[url] = (data && data.mobileUrl) || '';
      if (guideUrl === url && mobileFrameOn) syncGuideForMode();
    })
    .catch(() => { mobilePending[url] = false; mobileAlt[url] = ''; });
}

function loadShownUrl(url) {
  if (!url || guideShownUrl === url) return;
  guideShownUrl = url;
  $('guide-frame').src = url;
}

function syncGuideForMode() {
  if (!guideUrl) return;
  if (!mobileFrameOn) {
    loadShownUrl(guideUrl);
    return;
  }
  const alt = mobileAlt[guideUrl];
  if (alt === undefined) {
    loadShownUrl(guideUrl);
    requestMobileAlt(guideUrl);
    return;
  }
  loadShownUrl(alt || guideUrl);
}

function applyGuideFrame() {
  const wrap = $('workarea');
  const frame = $('guide-frame');
  if (!wrap || !frame) return;
  const W = wrap.clientWidth, H = wrap.clientHeight;
  if (!W || !H) return;
  const portrait = window.innerHeight > window.innerWidth;
  const want = mobileFrameOverride === null ? portrait : mobileFrameOverride;
  const use = want && W >= 560;
  mobileFrameOn = use;
  $('btn-mobile').classList.toggle('active', use);
  if (use) {
    const s = W / MOBILE_FRAME_WIDTH;
    frame.style.width = MOBILE_FRAME_WIDTH + 'px';
    frame.style.height = Math.ceil(H / s) + 'px';
    frame.style.transform = 'scale(' + s + ')';
    frame.classList.add('scaled');
  } else {
    frame.style.width = '';
    frame.style.height = '';
    frame.style.transform = '';
    frame.classList.remove('scaled');
  }
  syncGuideForMode();
}

/* ---------- 三页横向滑动：攻略 / 快捷 / 监控 ---------- */
const pager = $('pager');
const track = $('track');
const tabs = Array.from(document.querySelectorAll('.tab'));
const PAGE_CRUMBS = [['攻略', 'GUIDE'], ['快捷程序', 'QUICK'], ['监控信息', 'TELEMETRY']];

function setPage(i) {
  i = Math.max(0, Math.min(tabs.length - 1, i));
  currentPage = i;
  tabs.forEach((t, idx) => t.classList.toggle('active', idx === i));
  const crumb = PAGE_CRUMBS[i] || ['', ''];
  $('page-crumb').innerHTML = '<span class="crumb-cn">' + crumb[0] + '</span><span class="crumb-en">' + crumb[1] + '</span>';
  if (i === 2) requestAnimationFrame(drawChart);
}

// 轨道位移完全由当前页计算：-100% * 页序（百分比相对轨道自身宽度），再叠加拖动偏移
function setTrack(dx) {
  track.style.transform = 'translate3d(calc(' + (-currentPage * 100) + '% + ' + (dx || 0) + 'px), 0, 0)';
}

function goPage(i) {
  i = Math.max(0, Math.min(tabs.length - 1, i));
  setPage(i);
  track.classList.remove('dragging');
  setTrack(0);
}

function normalizeUrl(raw) {
  let u = String(raw || '').trim();
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u;
}

function openGuide(raw, forceFullPage, forceEmbed) {
  const url = normalizeUrl(raw);
  if (!url) return;
  lastOpenTs = Date.now();
  $('url-input').value = url;
  let host = '';
  try { host = new URL(url).hostname; } catch { return; }
  const blocked = BLOCKED_IFRAME_HOSTS.some((h) => host === h || host.endsWith('.' + h));
  if (forceFullPage || (blocked && !forceEmbed)) {
    // 独立 App 模式下整页跳转会顶掉整个界面且无返回键，改为交给 Safari 打开
    if (standalone) {
      if (window.open(url, '_blank')) return;
    }
    location.href = url;
    return;
  }
  guideUrl = url;
  guideShownUrl = '';
  if (currentPage !== 0) goPage(0);
  $('guide-tip').hidden = true;
  showFrameWarn();
  syncGuideForMode();
}

function showFrameWarn() {
  const el = $('frame-warn');
  el.hidden = false;
  clearTimeout(warnTimer);
  warnTimer = setTimeout(() => { el.hidden = true; }, 5000);
}

function hideFrameWarn() {
  clearTimeout(warnTimer);
  $('frame-warn').hidden = true;
}

const BATTERY_KIND = { mouse: '鼠标', headset: '耳机', keyboard: '键盘', gamepad: '手柄', phone: '手机', speaker: '音箱', other: '蓝牙' };
let batterySig = '';
let dpiPending = false;

// 罗技 HID++ 鼠标：下发目标 DPI，结果由下一次统计刷新显示
async function setMouseDpi(key, dpi, name) {
  if (dpiPending) return;
  dpiPending = true;
  try {
    const res = await fetch('/api/mouse/dpi', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, dpi, token: getToken() }),
    });
    const r = await res.json().catch(() => ({}));
    if (r.ok) {
      showToast((name || '鼠标') + ' DPI 已切换为 ' + r.dpi);
    } else {
      showToast(r.message || '设置 DPI 失败', false);
    }
  } catch (e) {
    showToast('设置 DPI 失败：连接异常', false);
  } finally {
    dpiPending = false;
  }
}

function renderBattery(list) {
  list = Array.isArray(list) ? list : [];
  const sig = JSON.stringify(list);
  if (sig === batterySig) return;
  batterySig = sig;
  const box = $('battery-list');
  box.textContent = '';
  if (!list.length) {
    const empty = document.createElement('div');
    empty.className = 'battery-empty';
    empty.textContent = '未启用外设（在电脑端 SideDeck 的「监控设备」页勾选要显示的外设）';
    box.appendChild(empty);
    return;
  }
  const ordered = list.slice().sort((a, b) => Number(!!b.connected) - Number(!!a.connected));
  ordered.forEach((d) => {
    const pct = typeof d.percent === 'number' && d.percent >= 0 && d.percent <= 100 ? d.percent : null;
    const row = document.createElement('div');
    row.className = 'battery-row' + (d.connected ? (d.sleeping ? ' sleep' : '') : ' off');

    const info = document.createElement('div');
    info.className = 'battery-info';
    const kind = document.createElement('span');
    kind.className = 'battery-kind';
    kind.textContent = BATTERY_KIND[d.kind] || '蓝牙';
    const name = document.createElement('span');
    name.className = 'battery-name';
    name.textContent = d.name || '未知设备';
    info.appendChild(kind);
    info.appendChild(name);
    if (!d.connected) {
      const st = document.createElement('span');
      st.className = 'battery-status';
      st.textContent = '未连接 · 上次';
      info.appendChild(st);
    } else if (d.sleeping) {
      const st = document.createElement('span');
      st.className = 'battery-status';
      st.textContent = '休眠 · 上次';
      info.appendChild(st);
    }

    const right = document.createElement('div');
    right.className = 'battery-right';
    if (d.charging) {
      // 充电期间读数不更新：不画电量条、不显示百分比，用「闪电 + 充电中」占位
      const tag = document.createElement('span');
      tag.className = 'battery-charging';
      tag.innerHTML = '<svg viewBox="0 0 1024 1024" aria-hidden="true"><path d="M771.3 465.8L256 1024l150.1-450.3c1.7-5.2-2.1-10.5-7.6-10.5H253c-46.5 0-77.5-48.1-58.3-90.5L392.5 37.5C402.9 14.7 425.7 0 450.8 0h419.6L672.5 346.4c-3 5.3 0.8 12 6.9 12h44.8c55.8 0 84.9 66.4 47.1 107.4z"/></svg>充电中';
      right.appendChild(tag);
    } else {
      const bar = document.createElement('div');
      bar.className = 'battery-bar';
      const fill = document.createElement('i');
      if (pct != null) fill.className = pct <= 20 ? 'low' : pct <= 40 ? 'mid' : '';
      fill.style.width = (pct == null ? 0 : pct) + '%';
      bar.appendChild(fill);
      const val = document.createElement('b');
      val.className = 'battery-pct';
      val.textContent = pct == null ? '--' : pct + '%';
      right.appendChild(bar);
      right.appendChild(val);
    }

    row.appendChild(info);
    row.appendChild(right);

    const item = document.createElement('div');
    item.className = 'battery-item';
    item.appendChild(row);
    // HID++ 鼠标额外提供 DPI 档位切换（仅在线清醒时由服务端下发）
    if (d.dpi && Array.isArray(d.dpi.options) && d.dpi.options.length) {
      const dr = document.createElement('div');
      dr.className = 'dpi-row';
      const cur = document.createElement('span');
      cur.className = 'dpi-cur';
      const lab = document.createElement('span');
      lab.className = 'dpi-lab';
      lab.textContent = 'DPI';
      const val = document.createElement('b');
      val.textContent = d.dpi.current || '--';
      cur.appendChild(lab);
      cur.appendChild(val);
      if (d.dpi.default) cur.title = '默认 ' + d.dpi.default + ' DPI';
      const chips = document.createElement('div');
      chips.className = 'dpi-chips';
      d.dpi.options.forEach((v) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'dpi-chip' + (v === d.dpi.current ? ' on' : '');
        b.textContent = String(v);
        b.title = '切换到 ' + v + ' DPI';
        b.onclick = () => setMouseDpi(d.key, v, d.name);
        chips.appendChild(b);
      });
      dr.appendChild(cur);
      dr.appendChild(chips);
      item.appendChild(dr);
    }
    box.appendChild(item);
  });
}

function renderStats(s) {
  if (!s) return;
  const g = s.gpu || {};
  const temp = g.temp == null ? '--' : Math.round(g.temp);
  $('gpu-temp').textContent = temp;
  $('gpu-name').textContent = g.name || 'NVIDIA GPU';
  const hero = document.querySelector('.hero-value');
  hero.className = 'hero-value' + (g.temp >= 85 ? ' critical' : g.temp >= 75 ? ' hot' : '');
  $('gpu-util').textContent = g.util == null ? '--' : Math.round(g.util);
  $('bar-gpu').style.width = (g.util || 0) + '%';
  $('gpu-mem').textContent = g.memUsed == null ? '--' : Math.round(g.memUsed);
  $('gpu-mem-total').textContent = ' / ' + (g.memTotal ? Math.round(g.memTotal) : '--') + ' MB';
  $('bar-vram').style.width = (g.memUsed && g.memTotal ? (g.memUsed / g.memTotal) * 100 : 0) + '%';
  $('cpu-usage').textContent = s.cpu ? s.cpu.usage : '--';
  $('bar-cpu').style.width = (s.cpu ? s.cpu.usage : 0) + '%';
  $('mem-percent').textContent = s.mem ? s.mem.percent : '--';
  $('bar-mem').style.width = (s.mem ? s.mem.percent : 0) + '%';
  $('mem-detail').textContent = s.mem ? (s.mem.used / 1073741824).toFixed(1) + ' / ' + (s.mem.total / 1073741824).toFixed(1) + ' GB' : '--';
  $('gpu-power').textContent = (g.power == null ? '--' : g.power + ' W') + ' / ' + (g.fan == null ? '--' : g.fan + ' %');
  const up = Math.floor((s.sys?.uptime || 0) / 3600);
  $('sys-info').textContent = (s.sys?.host || '--') + ' · ' + up + 'h';

  renderBattery(s.battery);

  historyData.push({ temp: g.temp, mem: s.mem?.percent });
  if (historyData.length > MAX_POINTS) historyData.shift();
  drawChart();
}

function drawChart() {
  const c = $('chart');
  const rect = c.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;
  const dpr = window.devicePixelRatio || 1;
  c.width = rect.width * dpr;
  c.height = rect.height * dpr;
  const ctx = c.getContext('2d');
  ctx.scale(dpr, dpr);
  const W = rect.width, H = rect.height;
  ctx.clearRect(0, 0, W, H);
  // 横向标定线
  ctx.strokeStyle = 'rgba(237, 239, 230, .10)';
  ctx.lineWidth = 1;
  for (let i = 1; i <= 3; i++) {
    const y = Math.round((H / 4) * i) + .5;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  }
  // 纵向标定线
  ctx.strokeStyle = 'rgba(237, 239, 230, .06)';
  for (let i = 1; i <= 5; i++) {
    const x = Math.round((W / 6) * i) + .5;
    ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
  }
  const span = Math.max(1, historyData.length - 1);
  const line = (key, max, color) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.7;
    ctx.beginPath();
    let started = false;
    let last = null;
    historyData.forEach((p, i) => {
      const v = p[key];
      if (v == null) return;
      const x = (i / span) * W;
      const y = H - Math.min(1, v / max) * H;
      last = { x, y };
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    });
    ctx.stroke();
    if (last) {
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(last.x, last.y, 2.2, 0, Math.PI * 2);
      ctx.fill();
    }
  };
  line('temp', 100, '#e4f24b');
  line('mem', 100, '#c9cfc6');
}

function connect() {
  clearTimeout(reconnectTimer);
  const token = getToken();
  if (!token) {
    $('pair-modal').classList.remove('hidden');
    setStatus('', '等待配对');
    return;
  }
  $('pair-modal').classList.add('hidden');
  setStatus('', '连接中…');
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(proto + '//' + location.host + '/ws?role=viewer&token=' + encodeURIComponent(token));
  ws.onopen = () => setStatus('on', '已连接');
  ws.onmessage = (e) => {
    let msg;
    try { msg = JSON.parse(e.data); } catch { return; }
    if (msg.type === 'slots') {
      slots = Array.isArray(msg.slots) ? msg.slots : [];
      renderSlots();
    } else if (msg.type === 'launch-result') {
      showToast(msg.message || (msg.ok ? '已执行' : '执行失败'), msg.ok);
    } else if (msg.type === 'open') {
      if (msg.ts && msg.ts <= lastOpenTs) return;
      lastOpenTs = msg.ts || Date.now();
      openGuide(msg.url, msg.mode === 'full', msg.mode === 'embed');
    } else if (msg.type === 'stats') {
      renderStats(msg.data);
    }
  };
  ws.onclose = () => {
    setStatus('off', '已断开 · 重连中');
    reconnectTimer = setTimeout(connect, 2000);
  };
  ws.onerror = () => ws.close();
}

$('btn-open').onclick = () => openGuide($('url-input').value);
$('url-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-open').click(); });
$('btn-newtab').onclick = () => openGuide($('url-input').value || $('guide-frame').src, true);
$('btn-warn-open').onclick = () => openGuide($('url-input').value, true);
$('btn-warn-close').onclick = hideFrameWarn;
$('btn-mobile').onclick = () => {
  mobileFrameOverride = !mobileFrameOn;
  applyGuideFrame();
};
$('btn-pair').onclick = () => {
  const v = $('token-input').value.trim();
  if (!/^\d{6}$/.test(v)) {
    $('pair-err').textContent = '请输入 6 位数字配对码';
    return;
  }
  localStorage.setItem(TOKEN_KEY, v);
  $('pair-err').textContent = '';
  connect();
};
$('token-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-pair').click(); });
tabs.forEach((t, i) => { t.onclick = () => goPage(i); });

// 拖动翻页：竖向留给页面自身滚动，横向由这里接管（transform 跟手，松手按距离/速度归位）
let drag = null;
pager.addEventListener('touchstart', (e) => {
  if (e.touches.length !== 1) { drag = null; return; }
  const t = e.touches[0];
  drag = { x: t.clientX, y: t.clientY, t: performance.now(), decided: false, horizontal: false, active: false };
}, { passive: true });

pager.addEventListener('touchmove', (e) => {
  if (!drag) return;
  const t = e.touches[0];
  const dx = t.clientX - drag.x, dy = t.clientY - drag.y;
  if (!drag.decided) {
    if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
    drag.decided = true;
    drag.horizontal = Math.abs(dx) > Math.abs(dy) * 1.2;
    if (!drag.horizontal) { drag = null; return; }
    track.classList.add('dragging');
    drag.active = true;
  }
  let off = dx;
  if ((currentPage === 0 && dx > 0) || (currentPage === tabs.length - 1 && dx < 0)) off = dx * 0.28;
  setTrack(off);
}, { passive: true });

function endDrag(e, cancelled) {
  if (!drag) return;
  const d = drag;
  drag = null;
  if (!d.active) return;
  track.classList.remove('dragging');
  if (cancelled) { setTrack(0); return; }
  const t = (e.changedTouches && e.changedTouches[0]) || null;
  const dx = t ? t.clientX - d.x : 0;
  const dt = Math.max(1, performance.now() - d.t);
  const w = pager.clientWidth || 1;
  const fast = Math.abs(dx) / dt > 0.35;
  let target = currentPage;
  if (dx < -w * 0.18 || (fast && dx < -24)) target = currentPage + 1;
  else if (dx > w * 0.18 || (fast && dx > 24)) target = currentPage - 1;
  target = Math.max(0, Math.min(tabs.length - 1, target));
  setPage(target);
  setTrack(0);
}
pager.addEventListener('touchend', (e) => endDrag(e, false), { passive: true });
pager.addEventListener('touchcancel', (e) => endDrag(e, true), { passive: true });

// iframe 会吞掉横向手势：左右边缘各留一条窄区做滑动翻页
document.querySelectorAll('.edge-zone').forEach((el) => {
  let sx = 0, sy = 0, tracking = false;
  el.addEventListener('touchstart', (e) => {
    e.stopPropagation();
    const t = e.touches[0];
    sx = t.clientX; sy = t.clientY; tracking = true;
  }, { passive: true });
  el.addEventListener('touchmove', (e) => {
    e.stopPropagation();
    if (!tracking) return;
    const t = e.touches[0];
    const dx = t.clientX - sx, dy = t.clientY - sy;
    if (Math.abs(dx) > 34 && Math.abs(dx) > Math.abs(dy) * 1.4) {
      tracking = false;
      goPage(currentPage + (dx < 0 ? 1 : -1));
    }
  }, { passive: true });
  const stop = (e) => { e.stopPropagation(); tracking = false; };
  el.addEventListener('touchend', stop, { passive: true });
  el.addEventListener('touchcancel', stop, { passive: true });
});

window.addEventListener('resize', () => {
  track.classList.add('dragging');
  setTrack(0);
  requestAnimationFrame(() => track.classList.remove('dragging'));
  applyGuideFrame();
  if (currentPage === 2) drawChart();
});
window.addEventListener('orientationchange', () => {
  mobileFrameOverride = null; // 横竖屏切换后恢复自动（竖屏=手机版，横屏=铺满）
  setTimeout(applyGuideFrame, 250);
});
renderSlots();
applyGuideFrame();
function pageFromHash() {
  const n = parseInt((location.hash || '').replace('#', ''), 10);
  return n >= 0 && n <= 2 ? n : null;
}
const initialPage = pageFromHash();
track.classList.add('dragging');
setPage(initialPage === null ? 0 : initialPage);
setTrack(0);
requestAnimationFrame(() => requestAnimationFrame(() => track.classList.remove('dragging')));
window.addEventListener('hashchange', () => {
  const n = pageFromHash();
  if (n !== null) goPage(n);
});
connect();
