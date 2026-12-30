const OFFSCREEN_URL = 'offscreen.html';
let creating = null;
let retries = 0;

async function ensureOffscreen() {
  if (creating) return creating;
  creating = (async () => {
    try {
      const has = await chrome.offscreen.hasDocument();
      if (has) {
        retries = 0;
        return;
      }
      await chrome.offscreen.createDocument({
        url: OFFSCREEN_URL,
        reasons: ['BLOBS'],
        justification: '维持局域网 WebSocket 并定时截取可见标签页推送到 iPad',
      });
      await new Promise((r) => setTimeout(r, 250));
      retries = 0;
    } catch (e) {
      const msg = 'offscreen 创建失败：' + String(e?.message || e);
      chrome.storage.local.set({ lastError: msg });
      if (retries < 5) {
        retries += 1;
        setTimeout(() => { creating = null; ensureOffscreen(); }, 1200);
      }
    } finally {
      creating = null;
    }
  })();
  return creating;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.set({ wsState: 'disconnected', frameCount: 0, lastError: '' });
  ensureOffscreen();
});

chrome.runtime.onStartup.addListener(ensureOffscreen);

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.action === 'testCapture') {
    ensureOffscreen().then(() => {
      chrome.runtime.sendMessage({ action: 'testCapture', windowId: sender.tab?.windowId }, (st) => {
        if (chrome.runtime.lastError) {
          reply({ lastError: 'offscreen 未就绪：' + chrome.runtime.lastError.message });
        } else {
          reply(st);
        }
      });
    });
    return true;
  }
});

ensureOffscreen();
