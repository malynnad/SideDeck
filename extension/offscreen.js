const WS_URL = 'ws://127.0.0.1:8765/ws?role=sender';
const DEFAULT_CFG = { enabled: true, interval: 1000, quality: 62, maxWidth: 1280 };
let cfg = { ...DEFAULT_CFG };
let socket = null;
let timer = null;
let lastState = '';

async function loadCfg() {
  const saved = await chrome.storage.local.get(null);
  cfg = { ...DEFAULT_CFG, ...saved };
  setupTimer();
}

function reportState(state) {
  if (state === lastState) return;
  lastState = state;
  chrome.storage.local.set({ wsState: state });
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: 'diag', state }));
  }
}

function ensureSocket() {
  if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return;
  try {
    socket = new WebSocket(WS_URL);
    socket.onopen = () => { reportState('connected'); chrome.storage.local.set({ lastError: '' }); };
    socket.onclose = (e) => {
      socket = null;
      reportState('disconnected');
      chrome.storage.local.set({ lastError: 'WebSocket 关闭 code=' + e.code + ' reason=' + (e.reason || '') });
    };
    socket.onerror = () => {
      chrome.storage.local.set({ lastError: 'WebSocket 连接失败：无法连到 ' + WS_URL });
      socket?.close();
      reportState('disconnected');
    };
  } catch (e) {
    chrome.storage.local.set({ lastError: 'WebSocket 异常：' + String(e?.message || e) });
    reportState('disconnected');
  }
}

async function resizeFrame(dataUrl, maxWidth, quality) {
  try {
    const blob = await (await fetch(dataUrl)).blob();
    const bmp = await createImageBitmap(blob);
    if (bmp.width <= maxWidth) {
      bmp.close();
      return { data: dataUrl, w: 0, h: 0 };
    }
    const scale = maxWidth / bmp.width;
    const w = Math.round(bmp.width * scale);
    const h = Math.round(bmp.height * scale);
    const canvas = new OffscreenCanvas(w, h);
    canvas.getContext('2d').drawImage(bmp, 0, 0, w, h);
    bmp.close();
    const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: quality / 100 });
    const bytes = new Uint8Array(await out.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    }
    return { data: 'data:image/jpeg;base64,' + btoa(bin), w, h };
  } catch {
    return { data: dataUrl, w: 0, h: 0 };
  }
}

async function capture(preferredWindowId) {
  ensureSocket();
  if (!socket || socket.readyState !== WebSocket.OPEN || !cfg.enabled) return;
  try {
    let tab;
    if (preferredWindowId) [tab] = await chrome.tabs.query({ active: true, windowId: preferredWindowId });
    if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) {
      const win = await chrome.windows.getLastFocused({ populate: true });
      tab = win.tabs?.find((t) => t.active);
    }
    if (!tab || !/^https?:|^file:/.test(tab.url || '')) {
      const err = '当前标签页不可捕获：' + (tab?.url || '无标签页');
      await chrome.storage.local.set({ lastError: err });
      socket.send(JSON.stringify({ type: 'diag', error: err }));
      return;
    }
    const raw = await chrome.tabs.captureVisibleTab(tab.windowId, {
      format: 'jpeg',
      quality: cfg.quality,
    });
    const frame = await resizeFrame(raw, cfg.maxWidth, cfg.quality);
    socket.send(JSON.stringify({
      type: 'frame',
      data: frame.data,
      w: frame.w,
      h: frame.h,
      url: tab.url,
      title: tab.title,
    }));
    const st = await chrome.storage.local.get('frameCount');
    await chrome.storage.local.set({
      lastError: '',
      lastFrameAt: Date.now(),
      frameCount: (st.frameCount || 0) + 1,
    });
  } catch (e) {
    const err = String(e?.message || e);
    await chrome.storage.local.set({ lastError: err }).catch(() => {});
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'diag', error: err }));
    }
  }
}

function setupTimer() {
  clearInterval(timer);
  if (cfg.enabled) {
    ensureSocket();
    timer = setInterval(() => capture(), cfg.interval);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.action === 'testCapture') {
    ensureSocket();
    capture(msg.windowId || sender.tab?.windowId).then(() =>
      chrome.storage.local.get(['lastError', 'lastFrameAt', 'frameCount'], reply)
    );
    return true;
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.enabled || changes.interval || changes.quality || changes.maxWidth) loadCfg();
});

loadCfg();
