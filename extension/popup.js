const $ = (id) => document.getElementById(id);

function renderDiag(st) {
  $('frames').textContent = String(st.frameCount || 0);
  $('diag').textContent = st.lastError || '';
  const last = st.lastFrameAt ? new Date(st.lastFrameAt).toLocaleTimeString() : '从未';
  $('detail').textContent = '开关: ' + (st.enabled === false ? '关' : '开') + ' | 间隔: ' + (st.interval || 1000) + 'ms\n最近抓帧: ' + last;
}

chrome.storage.local.get(null, (cfg) => {
  $('enabled').checked = cfg.enabled !== false;
  $('interval').value = String(cfg.interval || 1000);
  $('quality').value = String(cfg.quality || 62);
  renderState(cfg.wsState);
  renderDiag(cfg);
});

function renderState(s) {
  const el = $('state');
  el.className = 'state ' + (s === 'connected' ? 'ok' : s === 'disconnected' ? 'err' : '');
  el.textContent = s === 'connected' ? '已连接' : s === 'disconnected' ? '服务未启动' : '检查中…';
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.wsState) renderState(changes.wsState.newValue);
  chrome.storage.local.get(null, renderDiag);
});

$('enabled').onchange = (e) => chrome.storage.local.set({ enabled: e.target.checked });
$('interval').onchange = (e) => chrome.storage.local.set({ interval: Number(e.target.value) });
$('quality').onchange = (e) => chrome.storage.local.set({ quality: Number(e.target.value) });
$('btn-test').onclick = () => {
  chrome.runtime.sendMessage({ action: 'testCapture' }, (st) => {
    if (st) renderDiag(st);
  });
};
