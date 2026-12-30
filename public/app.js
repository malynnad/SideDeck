const $ = (id) => document.getElementById(id);
const historyData = [];
const MAX_POINTS = 90;
const BLOCKED_IFRAME_HOSTS = [
  'bilibili.com', 'zhihu.com', 'tieba.baidu.com', 'xiaohongshu.com',
  'douyin.com', 'weibo.com', 'mp.weixin.qq.com', 'youtube.com',
];
let ws = null;
let activeBuf = 0;
let reconnectTimer = null;
let mode = 'guide';
let lastOpenTs = 0;
let slots = [];
let toastTimer = null;

const buffers = [0, 1].map(() => {
  const img = document.createElement('img');
  img.className = 'screen';
  img.alt = '';
  $('screen-layer').appendChild(img);
  return img;
});

function getToken() {
  const p = new URLSearchParams(location.search).get('token');
  if (p) {
    localStorage.setItem('ipad_ss_token', p);
    history.replaceState(null, '', location.pathname);
  }
  return localStorage.getItem('ipad_ss_token') || '';
}

function setStatus(state, text) {
  $('status-dot').className = 'dot ' + state;
  $('status-text').textContent = text;
  renderSlots();
  $('btn-pc-open').disabled = !(!!ws && ws.readyState === WebSocket.OPEN);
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
  for (let i = 0; i < 6; i++) {
    const s = slots[i] || { id: 'slot' + (i + 1), index: i + 1, configured: false, label: '', iconUrl: '' };
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'slot' + (s.configured ? '' : ' empty');
    btn.disabled = !on;
    if (s.configured) {
      if (s.iconUrl) {
        const img = document.createElement('img');
        img.src = s.iconUrl;
        img.alt = '';
        img.onerror = () => { img.remove(); const t = document.createElement('div'); t.className = 'slot-initial'; t.textContent = (s.label || '?').slice(0, 1); btn.insertBefore(t, btn.firstChild); };
        btn.appendChild(img);
      } else {
        const t = document.createElement('div');
        t.className = 'slot-initial';
        t.textContent = (s.label || '?').slice(0, 1);
        btn.appendChild(t);
      }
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
      btn.title = '在电脑端 main.py 界面配置此槽位';
    }
    btn.onclick = () => s.configured
      ? launchAction(s.id, false)
      : showToast('该槽位尚未配置，请在电脑端 main.py 界面设置', false);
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

function setMode(next) {
  mode = next;
  $('guide-view').hidden = mode !== 'guide';
  $('screen-view').hidden = mode !== 'screen';
  $('btn-mode').textContent = mode === 'guide' ? '投屏模式' : '攻略模式';
  $('btn-mode').classList.toggle('active', mode === 'screen');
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
    location.href = url;
    return;
  }
  setMode('guide');
  $('guide-frame').src = url;
  $('guide-tip').hidden = true;
  $('frame-warn').hidden = false;
}

function showFrame(dataUrl) {
  const next = 1 - activeBuf;
  const img = buffers[next];
  const apply = () => {
    img.className = 'screen visible';
    buffers[activeBuf].className = 'screen';
    activeBuf = next;
  };
  const fail = () => {
    img.className = 'screen';
    img.removeAttribute('src');
    if (!buffers[activeBuf].src) $('placeholder').hidden = false;
    $('frame-badge').textContent = '';
  };
  img.onload = apply;
  img.onerror = fail;
  img.src = dataUrl;
  if (img.decode) img.decode().then(apply).catch(fail);
  $('placeholder').hidden = true;
  const d = new Date();
  $('frame-badge').textContent = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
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
  $('gpu-power').textContent = (g.power == null ? '--' : g.power + ' W') + ' / ' + (g.fan == null ? '--' : g.fan + ' RPM');
  const up = Math.floor((s.sys?.uptime || 0) / 3600);
  $('sys-info').textContent = (s.sys?.host || '--') + ' · ' + up + 'h';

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
  ctx.strokeStyle = '#2a2f3d';
  ctx.lineWidth = 1;
  for (let i = 1; i <= 3; i++) {
    const y = (H / 4) * i;
    ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
  }
  const line = (key, max, color) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    let started = false;
    historyData.forEach((p, i) => {
      const v = p[key];
      if (v == null) return;
      const x = (i / Math.max(1, MAX_POINTS - 1)) * W;
      const y = H - Math.min(1, v / max) * H;
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    });
    ctx.stroke();
  };
  line('temp', 100, '#ff8a4c');
  line('mem', 100, '#5aa9ff');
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
    } else if (msg.type === 'frame') {
      showFrame(msg.data);
    } else if (msg.type === 'tab') {
      $('url-input').value = msg.url || '';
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

$('btn-pc-open').onclick = () => launchAction('pc-browser', true);
$('btn-open').onclick = () => openGuide($('url-input').value);
$('url-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-open').click(); });
$('btn-newtab').onclick = () => openGuide($('url-input').value || $('guide-frame').src, true);
$('btn-warn-open').onclick = () => openGuide($('url-input').value, true);
$('btn-warn-close').onclick = () => { $('frame-warn').hidden = true; };
$('btn-mode').onclick = () => setMode(mode === 'guide' ? 'screen' : 'guide');
$('btn-monitor').onclick = () => {
  const side = $('side');
  side.hidden = !side.hidden;
  $('btn-monitor').classList.toggle('active', !side.hidden);
  drawChart();
};
$('btn-pair').onclick = () => {
  const v = $('token-input').value.trim();
  if (!/^\d{6}$/.test(v)) {
    $('pair-err').textContent = '请输入 6 位数字配对码';
    return;
  }
  localStorage.setItem('ipad_ss_token', v);
  $('pair-err').textContent = '';
  connect();
};
$('token-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btn-pair').click(); });
$('btn-fullscreen').onclick = () => {
  if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {});
};
window.addEventListener('resize', drawChart);
renderSlots();
setMode('guide');
$('btn-monitor').classList.add('active');
connect();
