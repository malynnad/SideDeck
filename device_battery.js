// 读取 Windows 外设电量（蓝牙耳机 / 蓝牙鼠标 / 罗技无线鼠标 / GameSir 手柄等）。
//
// 1) 蓝牙设备（与 Windows「设置 > 蓝牙和其他设备」一致）：
//    Windows 通过 HFP（经典蓝牙音频）或 GATT Battery Service（BLE）读到电量后会写进
//    设备节点的 PnP 属性 DEVPKEY_Bluetooth_Battery {104EA319-...} pid 2。
//    这里用 koffi 直接调 SetupAPI 枚举 BTHENUM / BTHLE / BTHLEDEVICE 节点读取。
// 2) 罗技 LIGHTSPEED / Unifying 接收器：node-hid 走 HID++ 2.0（0x1004 / 0x1000 / 0x1001）。
// 3) GameSir 2.4G 接收器（VID 3537）：node-hid 往 vendor 集合发 GetDeviceInfo 帧读电量。
//
// 所有设备都会记入常驻目录（battery-state.json）：鼠标休眠 / 手柄关机后仍保留上一次读数，
// 显示为「未连接 · 上次 xx%」，不会从设备端忽隐忽现。
// 用户可在 SideDeck 的「监控设备」页勾选要显示的外设（写入 battery.json 的 disabled 列表）。
const koffi = require('koffi');
const fs = require('fs');
const path = require('path');

const POLL_MS = 10000;
const STATE_FILE = path.join(__dirname, 'battery-state.json');
const CONFIG_FILE = path.join(__dirname, 'battery.json');
const DIGCF_PRESENT = 0x02;
const DIGCF_ALLCLASSES = 0x04;
// x64 下 SP_DEVINFO_DATA 为 32 字节（x86 为 28 字节）
const SP_DEVINFO_DATA_SIZE = process.arch === 'x64' || process.arch === 'arm64' ? 32 : 28;

function propKey(d1, d2, d3, d4, pid) {
  const b = Buffer.alloc(20);
  b.writeUInt32LE(d1 >>> 0, 0);
  b.writeUInt16LE(d2, 4);
  b.writeUInt16LE(d3, 6);
  Buffer.from(d4).copy(b, 8);
  b.writeUInt32LE(pid, 16);
  return b;
}

const KEYS = {
  // DEVPKEY_Bluetooth_Battery
  battery: propKey(0x104ea319, 0x6ee2, 0x4701, [0xbd, 0x47, 0x8d, 0xdb, 0xf4, 0x25, 0xbb, 0xe5], 2),
  // DEVPKEY_Device_IsConnected
  connected: propKey(0x83da6326, 0x97a6, 0x4088, [0x94, 0x53, 0xa1, 0x92, 0x3f, 0x57, 0x3b, 0x29], 15),
  // DEVPKEY_Bluetooth_ClassOfDevice
  cod: propKey(0x2bd67d8b, 0x8beb, 0x48d5, [0x87, 0xe0, 0x6c, 0xda, 0x34, 0x28, 0x04, 0x0a], 10),
  // DEVPKEY_Device_FriendlyName
  name: propKey(0xa45c254e, 0xdf1c, 0x4efd, [0x80, 0x20, 0x67, 0xd1, 0x46, 0xa8, 0x50, 0xe0], 14),
};

let api = null;
let failed = false;
let timer = null;
let log = () => {};
let busy = false;
let swidCounter = 0;

// key -> { key, name, mac, percent, charging, connected, kind, source, lastSeen }
const catalog = new Map();
let lastSavedState = '';
let disabledKeys = new Set();
let cfgSig = null;

let nodeHid = null;
try { nodeHid = require('node-hid'); } catch (e) { /* 没有 node-hid 时只支持蓝牙 */ }
// HID 路径 -> 上次成功读取时的目录 key（断电/休眠读不到时仍能定位到同一台设备）
const pathKeys = new Map();
// hidpp key -> { idx }：轮询时记下鼠标应答的接收器通道，写 DPI 时直接复用
const dpiChannels = new Map();
// HID 设备同一时刻只给一个操作持有（轮询读电量与手动设 DPI 不能同时开关同一只鼠标）
let hidLock = Promise.resolve();
function withHidLock(fn) {
  const run = hidLock.then(fn, fn);
  hidLock = run.then(() => {}, () => {});
  return run;
}

function initApi() {
  if (api) return api;
  const lib = koffi.load('setupapi.dll');
  api = {
    getClass: lib.func('intptr_t __stdcall SetupDiGetClassDevsW(void *ClassGuid, str16 Enumerator, void *hwndParent, uint32_t Flags)'),
    enumInfo: lib.func('int32_t __stdcall SetupDiEnumDeviceInfo(intptr_t set, uint32_t idx, void *info)'),
    getIid: lib.func('int32_t __stdcall SetupDiGetDeviceInstanceIdW(intptr_t set, void *info, void *buf, uint32_t size, void *req)'),
    getProp: lib.func('int32_t __stdcall SetupDiGetDevicePropertyW(intptr_t set, void *info, void *key, void *type, void *buf, uint32_t size, void *req, uint32_t flags)'),
    destroy: lib.func('int32_t __stdcall SetupDiDestroyDeviceInfoList(intptr_t set)'),
  };
  return api;
}

function readProp(h, info, key) {
  const type = Buffer.alloc(4);
  const buf = Buffer.alloc(1024);
  const req = Buffer.alloc(4);
  const ok = api.getProp(h, info, key, type, buf, buf.length, req, 0);
  if (!ok) return null;
  return { type: type.readUInt32LE(0), buf };
}

function decodeStr(buf) {
  return buf.toString('utf16le').split('\u0000')[0];
}

function cleanName(n) {
  if (!n) return '';
  let s = n;
  for (const suf of [' Hands-Free AG', ' Hands-Free', ' Avrcp 传输', ' Avrcp Transport', ' Stereo', ' Audio Gateway']) {
    if (s.endsWith(suf)) s = s.slice(0, -suf.length);
  }
  return s.trim();
}

function isGenericServiceName(s) {
  return /^(蓝牙|BTNOTIFYR|Airoha|FIIL_SPP|SPP$)/i.test(s);
}

function kindOf(cod, name) {
  if (cod != null) {
    const major = (cod >>> 8) & 0x1f;
    const minor = (cod >>> 2) & 0x3f;
    if (major === 0x02) return 'phone';
    if (major === 0x04) return 'headset';
    if (major === 0x05) {
      const m = minor & 0x0f;
      if (m === 1 || m === 2) return 'gamepad';
      const k = (minor >>> 4) & 0x0f;
      if (k === 1) return 'keyboard';
      if (k === 2) return 'mouse';
    }
  }
  if (/gamepad|controller|手柄|xbox|dualshock|dualsense|gamesir/i.test(name)) return 'gamepad';
  if (/mouse|鼠标/i.test(name)) return 'mouse';
  if (/keyboard|键盘/i.test(name)) return 'keyboard';
  if (/buds|earphone|headphone|headset|speaker|耳机|音箱|airpods|freebuds/i.test(name)) return 'headset';
  return 'other';
}

function macOf(instanceId) {
  const m = instanceId.match(/DEV_([0-9A-Fa-f]{12})/) || instanceId.match(/([0-9A-Fa-f]{12})(?:_C\d+)?$/);
  return m ? m[1].toUpperCase() : null;
}

function readEnumerator(enumerator, acc) {
  const h = api.getClass(null, enumerator, null, DIGCF_PRESENT | DIGCF_ALLCLASSES);
  if (h === -1 || h === 0) return;
  try {
    for (let i = 0; i < 4000; i++) {
      const info = Buffer.alloc(64);
      info.writeUInt32LE(SP_DEVINFO_DATA_SIZE, 0);
      if (!api.enumInfo(h, i, info)) break;

      const sbuf = Buffer.alloc(1024);
      if (!api.getIid(h, info, sbuf, 512, null)) continue;
      const id = decodeStr(sbuf);
      if (!id) continue;
      const mac = macOf(id);
      if (!mac) continue;

      let e = acc.get(mac);
      if (!e) {
        e = { mac, rootName: '', serviceName: '', percent: null, batteryConn: false, connected: false, cod: null };
        acc.set(mac, e);
      }

      const conn = readProp(h, info, KEYS.connected);
      const isConn = !!(conn && conn.buf[0] !== 0);
      if (isConn) e.connected = true;

      const nm = readProp(h, info, KEYS.name);
      const friendly = nm ? cleanName(decodeStr(nm.buf)) : '';

      if (/^(BTHENUM|BTHLE)\\DEV_/i.test(id)) {
        if (friendly && !e.rootName) e.rootName = friendly;
        const cod = readProp(h, info, KEYS.cod);
        if (cod && e.cod == null) e.cod = cod.buf.readUInt32LE(0);
      } else if (friendly && !e.serviceName && !isGenericServiceName(friendly)) {
        e.serviceName = friendly;
      }

      const bat = readProp(h, info, KEYS.battery);
      if (bat && bat.type === 3) {
        const v = bat.buf[0];
        if (v <= 100 && (e.percent == null || (isConn && !e.batteryConn))) {
          e.percent = v;
          e.batteryConn = isConn;
        }
      }
    }
  } finally {
    try { api.destroy(h); } catch (e) { /* ignore */ }
  }
}

function pollBluetoothLive(live) {
  initApi();
  const acc = new Map();
  for (const en of ['BTHENUM', 'BTHLE', 'BTHLEDEVICE']) readEnumerator(en, acc);
  for (const e of acc.values()) {
    if (e.percent == null && !e.connected) continue;
    const name = e.rootName || e.serviceName;
    if (!name) continue;
    live.set('bt:' + e.mac, {
      name,
      mac: e.mac,
      percent: e.percent == null ? -1 : e.percent,
      connected: !!e.connected,
      charging: false,
      kind: kindOf(e.cod, name),
      source: e.percent == null ? 'none' : 'windows',
    });
  }
}

/* ---------- 罗技 LIGHTSPEED / Unifying / 蓝牙鼠标：HID++ 2.0 电量 ---------- */
const LI_V = [4186, 4067, 3989, 3922, 3859, 3811, 3778, 3751, 3717, 3671, 3646, 3579, 3500];
const LI_P = [100, 90, 80, 70, 60, 50, 40, 30, 20, 10, 5, 2, 0];

function liIonPercent(mv) {
  if (mv >= LI_V[0]) return 100;
  if (mv <= LI_V[LI_V.length - 1]) return 0;
  for (let i = 1; i < LI_V.length; i++) {
    if (mv >= LI_V[i]) {
      const t = (mv - LI_V[i]) / (LI_V[i - 1] - LI_V[i]);
      return Math.round(LI_P[i] + t * (LI_P[i - 1] - LI_P[i]));
    }
  }
  return 0;
}

// 鼠标空闲进入省电模式时，LIGHTSPEED 接收器对第一条 HID++ 请求要等 ~750ms 才回复
// （唤醒后后续请求只需 ~10ms）。超时设得太短（之前 300ms）会把空闲鼠标误判成离线。
const HIDPP_TIMEOUT = 1500;

function hidRequest(dev, idx, feature, func, params, timeout) {
  return new Promise((resolve) => {
    swidCounter = (swidCounter % 15) + 1;
    const swid = swidCounter;
    const expected = ((func & 0x0f) << 4) | swid;
    const msg = Buffer.alloc(20);
    msg[0] = 0x11;
    msg[1] = idx;
    msg[2] = feature;
    msg[3] = expected;
    for (let i = 0; i < params.length && 4 + i < 20; i++) msg[4 + i] = params[i];
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      dev.removeListener('data', onData);
      resolve(v);
    };
    const onData = (buf) => {
      const r = Buffer.from(buf);
      if (r.length < 7 || r[0] !== 0x11 || r[1] !== idx) return;
      if (r[2] === feature && r[3] === expected) finish(r.slice(4));
      else if (r[2] === 0xff && r[3] === feature && r[4] === expected) finish(null);
    };
    const t = setTimeout(() => finish(null), timeout || HIDPP_TIMEOUT);
    dev.on('data', onData);
    try {
      dev.write(Array.from(msg));
    } catch (e) {
      finish(null);
    }
  });
}

async function featureIndex(dev, idx, feat) {
  const p = await hidRequest(dev, idx, 0x00, 0x00, [feat >> 8, feat & 0xff]);
  if (!p) return -1;      // 该索引无设备应答
  return p.length ? p[0] : 0;
}

/* ---------- 罗技 HID++ 2.0 DPI：0x2201 adjustableDpi / 0x2202 extendedAdjustableDpi ---------- */
// 与读电量走同一条 HID++ 通道（0x11 报文）：
//   0x2201：fn0 getSensorCount / fn1 getSensorDpiList / fn2 getSensorDpi / fn3 setSensorDpi
//   0x2202（高 DPI 新型号）：fn1 capabilities / fn2 dpiRanges / fn5 dpiParameters / fn6 setDpiParameters
// DPI 值一律大端 16 位；档位表里高 3 位为 111 的词是「区间步长」（低 13 位），夹在起止两个值中间。
const DPI_LADDER = [400, 800, 1600, 3200, 6400, 12000, 25600];

function decodeDpiWords(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === 0) break;
    if ((w & 0xe000) === 0xe000) {
      const step = w & 0x1fff;
      const start = words[i - 1];
      const end = words[i + 1];
      const okStart = start !== undefined && (start & 0xe000) !== 0xe000;
      const okEnd = end !== undefined && (end & 0xe000) !== 0xe000;
      if (step > 0 && okStart && okEnd && end >= start) {
        for (let v = start + step; v <= end; v += step) out.push(v);
      }
    } else {
      out.push(w);
    }
  }
  return Array.from(new Set(out)).sort((a, b) => a - b);
}

// 档位表是 100~25600 这种密集区间时只挑常用档做按钮，零散档位表则全部列出
function dpiOptions(values) {
  if (!Array.isArray(values) || !values.length) return [];
  if (values.length <= 12) return values.slice();
  const set = new Set(values);
  return DPI_LADDER.filter((v) => set.has(v));
}

// 读取通道上的 DPI 能力与当前值；不支持返回 null（纯电量设备 / 休眠无应答）
async function readDpiAt(dev, idx) {
  // 0x2201 adjustableDpi（PRO WIRELESS 等主流游戏鼠标）
  let fi = await featureIndex(dev, idx, 0x2201);
  if (fi > 0) {
    const cnt = await hidRequest(dev, idx, fi, 0, []);
    if (!cnt || !cnt[0]) return null;
    const r = await hidRequest(dev, idx, fi, 2, [0]);
    if (!r || r.length < 3) return null;
    const current = (r[1] << 8) | r[2];
    const def = r.length >= 5 ? ((r[3] << 8) | r[4]) : 0;
    if (!(current > 0)) return null;
    let values = [];
    const list = await hidRequest(dev, idx, fi, 1, [0]);
    if (list && list.length >= 4 && list[0] === 0) {
      const words = [];
      for (let i = 1; i + 1 < Math.min(list.length, 15); i += 2) words.push((list[i] << 8) | list[i + 1]);
      values = decodeDpiWords(words);
    }
    return { idx, kind: 0x2201, featureIdx: fi, current, default: def || null, values, options: dpiOptions(values) };
  }
  // 0x2202 extendedAdjustableDpi（高 DPI 新型号，按 X 轴范围列表走）
  fi = await featureIndex(dev, idx, 0x2202);
  if (fi > 0) {
    const cnt = await hidRequest(dev, idx, fi, 0, []);
    if (!cnt || !cnt[0]) return null;
    const p = await hidRequest(dev, idx, fi, 5, [0]);
    if (!p || p.length < 10) return null;
    const current = (p[1] << 8) | p[2];
    const def = (p[3] << 8) | p[4];
    if (!(current > 0)) return null;
    // fn2 get_sensor_dpi_ranges：每页 13 字节流（可能跨页），0x0000 结束
    const stream = [];
    for (let page = 0; page < 16; page++) {
      const rep = await hidRequest(dev, idx, fi, 2, [0, 0, page]);
      if (!rep || rep.length < 16 || rep[0] !== 0 || rep[1] !== 0 || rep[2] !== page) break;
      for (let i = 3; i < 16; i++) stream.push(rep[i]);
      let ended = false;
      for (let i = 0; i + 1 < stream.length; i += 2) {
        if (((stream[i] << 8) | stream[i + 1]) === 0) { ended = true; break; }
      }
      if (ended) break;
    }
    const words = [];
    for (let i = 0; i + 1 < stream.length; i += 2) words.push((stream[i] << 8) | stream[i + 1]);
    const values = decodeDpiWords(words);
    return { idx, kind: 0x2202, featureIdx: fi, current, default: def || null, values, options: dpiOptions(values) };
  }
  return null;
}

// 写入 DPI；返回设备是否应答（是否真正生效由调用方读回确认）
async function writeDpiAt(dev, d, dpi) {
  const hi = (dpi >> 8) & 0xff, lo = dpi & 0xff;
  if (d.kind === 0x2201) {
    const p = await hidRequest(dev, d.idx, d.featureIdx, 3, [0, hi, lo]);
    return !!p;
  }
  // 0x2202：保留原有 Y 轴与 LOD 能力，只改 X 轴
  const cap = await hidRequest(dev, d.idx, d.featureIdx, 1, [0]);
  const cur = await hidRequest(dev, d.idx, d.featureIdx, 5, [0]);
  if (!cap || cap.length < 3 || !cur || cur.length < 10) return false;
  const caps = cap[2];
  const hasY = (caps & 1) !== 0, hasLod = (caps & 2) !== 0;
  const p = await hidRequest(dev, d.idx, d.featureIdx, 6, [0, hi, lo, hasY ? hi : 0, hasY ? lo : 0, hasLod ? cur[9] : 0]);
  return !!p;
}

function hidppDevices() {
  if (!nodeHid) return [];
  try {
    return nodeHid.devices().filter((d) => d.vendorId === 0x046d && d.usagePage === 0xff00 && d.usage === 2);
  } catch (e) {
    return [];
  }
}

function hidKeyOfPath(p) {
  return 'hidpp:' + (String(p).split('#')[1] || String(p));
}

async function readLogitechHid(info) {
  let dev;
  try {
    dev = new nodeHid.HID(info.path);
  } catch (e) {
    return null;
  }
  try {
    const isBt = /00001812-|00001124-|bth/i.test(info.path);
    const indices = isBt ? [0xff] : [1, 2, 3];
    for (const idx of indices) {
      let battery = null;
      // 0x1004 Unified Battery
      let fi = await featureIndex(dev, idx, 0x1004);
      if (fi === -1) continue; // 该通道没有设备应答
      if (fi > 0) {
        const p = await hidRequest(dev, idx, fi, 1, []);
        if (p && p.length >= 3) {
          let pct = p[0];
          if (!(pct > 0 && pct <= 100)) {
            const level = p[1];
            pct = (level & 8) ? 100 : (level & 4) ? 60 : (level & 2) ? 20 : level ? 5 : -1;
          }
          if (pct >= 0) battery = { percent: pct, charging: p[2] >= 1 && p[2] <= 3 };
        }
      }
      // 0x1000 Battery Status
      if (!battery) {
        fi = await featureIndex(dev, idx, 0x1000);
        if (fi > 0) {
          const p = await hidRequest(dev, idx, fi, 0, []);
          if (p && p.length >= 3) {
            const pct = p[0] <= 100 ? (p[0] === 0 && p[2] === 3 ? 100 : p[0]) : -1;
            if (pct >= 0) battery = { percent: pct, charging: p[2] >= 1 && p[2] <= 4 };
          }
        }
      }
      // 0x1001 Battery Voltage
      if (!battery) {
        fi = await featureIndex(dev, idx, 0x1001);
        if (fi > 0) {
          const p = await hidRequest(dev, idx, fi, 0, []);
          if (p && p.length >= 3) {
            const mv = (p[0] << 8) | p[1];
            if (mv >= 2500 && mv <= 4500) battery = { percent: liIonPercent(mv), charging: (p[2] & 0x80) !== 0 };
          }
        }
      }
      // 同一通道顺带读 DPI 能力；电量或 DPI 任一有效即认为设备在线
      const dpi = await readDpiAt(dev, idx);
      if (battery || dpi) return { battery, dpi, idx };
    }
  } finally {
    try { dev.close(); } catch (e) { /* ignore */ }
  }
  return null;
}

// 用 USB 节点友好名替换通用的「Logitech 无线鼠标」，例如接收器识别为 PRO WIRELESS
const usbNameCache = new Map();
function usbProductName(vid, pid) {
  const key = vid + '&' + pid;
  if (usbNameCache.has(key)) return usbNameCache.get(key);
  let name = '';
  try {
    initApi();
    const prefix = ('USB\\VID_' + vid + '&PID_' + pid).toUpperCase();
    const h = api.getClass(null, 'USB', null, DIGCF_PRESENT | DIGCF_ALLCLASSES);
    if (h !== -1 && h !== 0) {
      try {
        for (let i = 0; i < 2000; i++) {
          const info = Buffer.alloc(64);
          info.writeUInt32LE(SP_DEVINFO_DATA_SIZE, 0);
          if (!api.enumInfo(h, i, info)) break;
          const sbuf = Buffer.alloc(1024);
          if (!api.getIid(h, info, sbuf, 512, null)) continue;
          const id = decodeStr(sbuf).toUpperCase();
          if (!id.startsWith(prefix) || /&MI_|&COL/i.test(id)) continue;
          const nm = readProp(h, info, KEYS.name);
          if (nm) {
            const s = decodeStr(nm.buf).trim();
            if (s) { name = s; break; }
          }
        }
      } finally {
        try { api.destroy(h); } catch (e) { /* ignore */ }
      }
    }
  } catch (e) { /* ignore */ }
  if (name) usbNameCache.set(key, name);
  return name;
}

async function pollLogitechLive(live) {
  if (!nodeHid) return;
  let devs = [];
  try {
    devs = nodeHid.devices().filter((d) => d.vendorId === 0x046d && d.usagePage === 0xff00 && d.usage === 2);
  } catch (e) {
    return;
  }
  const seen = new Set();
  for (const d of devs) {
    if (seen.has(d.path)) continue;
    seen.add(d.path);
    const serial = String(d.path).split('#')[1] || String(d.path);
    let devName = 'Logitech 无线鼠标';
    const vm = /VID_([0-9A-Fa-f]{4})&PID_([0-9A-Fa-f]{4})/i.exec(String(d.path));
    if (vm) {
      const n = usbProductName(vm[1].toUpperCase(), vm[2].toUpperCase());
      if (n) devName = n;
    }
    const r = await readLogitechHid(d);
    const key = 'hidpp:' + serial;
    if (r && r.dpi) dpiChannels.set(key, { idx: r.idx });
    else dpiChannels.delete(key);
    // 接收器本身一直插在 USB 上：查询失败只说明鼠标休眠/省电没应答，设备仍是配对在线状态，
    // 标记 sleeping（保留上次电量），而不是当作未连接从列表里消失。
    live.set(key, {
      name: devName,
      mac: '',
      percent: r && r.battery ? r.battery.percent : -1,
      connected: true,
      sleeping: !r,
      charging: r && r.battery ? !!r.battery.charging : false,
      kind: 'mouse',
      source: 'hidpp',
      dpi: r && r.dpi ? r.dpi : null,
    });
  }
}

/* ---------- GameSir 手柄（2.4G 接收器，VID 0x3537） ---------- */
// SAPJoy 协议（usagePage 0xFFA0）：写 32 字节 output report [07 03 0a 01 ...]，
// 回包 [06 0e 0a 01 ...] 的 byte 13 是电量（0~100，0xFF = 充电中/未知）。
// Nova 2 Lite 新协议（0xFF7A）：写 65 字节 [00 01 01 ...]，回包 00 01 ... 的 byte 19 是电量。
function bufferSomeNonZero(b) {
  for (const x of b) if (x !== 0 && x !== 0xff) return true;
  return false;
}

function readGameSirDevice(info) {
  return new Promise((resolve) => {
    let dev;
    try {
      dev = new nodeHid.HID(info.path);
    } catch (e) {
      resolve(null);
      return;
    }
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      try { dev.removeAllListeners('data'); } catch (e) { /* ignore */ }
      try { dev.close(); } catch (e) { /* ignore */ }
      resolve(v);
    };
    const t = setTimeout(() => finish(null), 800);
    const isSapjoy = info.usagePage === 0xffa0;
    dev.on('data', (raw) => {
      const b = Buffer.from(raw);
      if (isSapjoy) {
        if (b.length >= 14 && b[0] === 0x06 && b[2] === 0x0a && b[3] === 0x01) {
          const bat = b[13];
          const macBytes = b.slice(7, 13);
          const mac = bufferSomeNonZero(macBytes) ? macBytes.toString('hex').toUpperCase() : '';
          let percent = -1;
          let charging = false;
          if (bat === 0xff) charging = true;
          else if (bat <= 100) percent = bat;
          finish({ percent, charging, mac });
        }
      } else if (b.length >= 20 && b[0] === 0x00 && b[1] === 0x01) {
        const bat = b[19];
        let percent = -1;
        let charging = false;
        if (bat === 0xff) charging = true;
        else if (bat <= 100) percent = bat;
        finish({ percent, charging, mac: '' });
      }
    });
    dev.on('error', () => finish(null));
    try {
      if (isSapjoy) {
        const buf = Buffer.alloc(32);
        buf[0] = 0x07;
        buf[1] = 0x03;
        buf[2] = 0x0a;
        buf[3] = 0x01;
        dev.write(Array.from(buf));
      } else {
        const buf = Buffer.alloc(65);
        buf[0] = 0x00;
        buf[1] = 0x01;
        buf[2] = 0x01;
        dev.write(Array.from(buf));
      }
    } catch (e) {
      finish(null);
    }
  });
}

function gameSirName(info) {
  const prod = String(info.product || '').trim();
  const cleaned = prod.replace(/[-_ ]?(dongle|receiver|接收器)/ig, '').trim();
  if (cleaned) return cleaned + ' 手柄';
  return 'GameSir 手柄';
}

async function pollGameSirLive(live) {
  if (!nodeHid) return;
  let devs = [];
  try {
    devs = nodeHid.devices().filter((d) =>
      d.vendorId === 0x3537 && ((d.usagePage === 0xffa0 && d.usage === 1) || d.usagePage === 0xff7a));
  } catch (e) {
    return;
  }
  const seen = new Set();
  for (const d of devs) {
    if (seen.has(d.path)) continue;
    seen.add(d.path);
    const r = await readGameSirDevice(d);
    if (r) {
      const key = 'gamesir:' + (r.mac || String(d.productId || '').toUpperCase());
      pathKeys.set(d.path, key);
      live.set(key, {
        name: gameSirName(d),
        mac: r.mac || '',
        percent: r.percent,
        connected: true,
        sleeping: false,
        charging: r.charging,
        kind: 'gamepad',
        source: 'gamesir',
      });
    } else {
      // 接收器仍在但手柄没应答（关机/休眠）：保留在线并标休眠，别显示成断开
      const key = pathKeys.get(d.path);
      if (key) {
        live.set(key, {
          name: gameSirName(d),
          mac: '',
          percent: -1,
          connected: true,
          sleeping: true,
          charging: false,
          kind: 'gamepad',
          source: 'gamesir',
        });
      }
    }
  }
}

/* ---------- 设备目录（常驻缓存 + 配置过滤） ---------- */

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    const arr = raw && Array.isArray(raw.devices) ? raw.devices : [];
    for (const d of arr) {
      if (!d || !d.key) continue;
      catalog.set(String(d.key), {
        key: String(d.key),
        name: String(d.name || '未知设备'),
        mac: String(d.mac || ''),
        percent: typeof d.percent === 'number' ? d.percent : -1,
        charging: false,
        connected: false,
        sleeping: false,
        kind: String(d.kind || 'other'),
        source: String(d.source || 'none'),
        lastSeen: Number(d.lastSeen) || 0,
      });
    }
  } catch (e) { /* 首次运行没有缓存文件 */ }
}

function saveState() {
  try {
    const devices = Array.from(catalog.values()).map((e) => ({
      key: e.key, name: e.name, mac: e.mac, percent: e.percent, kind: e.kind, source: e.source, lastSeen: e.lastSeen,
    }));
    const json = JSON.stringify({ devices });
    if (json === lastSavedState) return;
    lastSavedState = json;
    fs.writeFileSync(STATE_FILE, json, 'utf8');
  } catch (e) { /* ignore */ }
}

function applyLive(live, now) {
  for (const [key, rec] of live) {
    let e = catalog.get(key);
    if (!e) {
      e = {
        key,
        name: rec.name || '未知设备',
        mac: rec.mac || '',
        percent: -1,
        charging: false,
        connected: false,
        sleeping: false,
        kind: rec.kind || 'other',
        source: rec.source || 'none',
        dpi: null,
        lastSeen: now,
      };
      catalog.set(key, e);
    }
    if (rec.name) e.name = rec.name;
    if (rec.mac) e.mac = rec.mac;
    if (rec.kind) e.kind = rec.kind;
    if (rec.source) e.source = rec.source;
    if (rec.dpi) e.dpi = rec.dpi;
    if (typeof rec.percent === 'number' && rec.percent >= 0) e.percent = rec.percent;
    e.connected = !!rec.connected;
    e.sleeping = !!rec.sleeping;
    e.charging = !!rec.charging;
    e.lastSeen = now;
  }
  // 本轮没出现的设备：保留在目录里，只标记为未连接（上次电量继续显示）
  for (const e of catalog.values()) {
    if (!live.has(e.key)) {
      e.connected = false;
      e.sleeping = false;
      e.charging = false;
    }
  }
  // 目录过大时清理最久没出现且当前未连接的设备
  if (catalog.size > 60) {
    const old = Array.from(catalog.values())
      .filter((e) => !e.connected)
      .sort((a, b) => a.lastSeen - b.lastSeen);
    for (let i = 0; i < old.length && catalog.size > 60; i++) catalog.delete(old[i].key);
  }
}

function loadDisabled() {
  let sig = '';
  try {
    const st = fs.statSync(CONFIG_FILE);
    sig = st.mtimeMs + ':' + st.size;
  } catch (e) {
    sig = '';
  }
  if (sig === cfgSig) return disabledKeys;
  cfgSig = sig;
  const next = new Set();
  try {
    const d = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (Array.isArray(d.disabled)) for (const k of d.disabled) next.add(String(k));
  } catch (e) { /* 没有配置文件 = 全部显示 */ }
  disabledKeys = next;
  return disabledKeys;
}

function toPublic(e) {
  const d = e.dpi;
  return {
    key: e.key,
    name: e.name || '未知设备',
    mac: e.mac || '',
    percent: typeof e.percent === 'number' && e.percent >= 0 && e.percent <= 100 ? e.percent : -1,
    connected: !!e.connected,
    sleeping: !!e.sleeping,
    charging: !!e.charging,
    kind: e.kind || 'other',
    source: e.source || 'none',
    // DPI 只在鼠标在线且清醒时提供（休眠时鼠标不应答，也写不进去）
    dpi: d && e.connected && !e.sleeping
      ? { current: d.current, default: d.default || null, options: Array.isArray(d.options) ? d.options : [] }
      : null,
  };
}

function sortDevices(arr) {
  return arr.sort((a, b) => Number(b.connected) - Number(a.connected) || String(a.name).localeCompare(String(b.name)));
}

async function poll() {
  if (busy) return;
  busy = true;
  try {
    const live = new Map();
    try {
      pollBluetoothLive(live);
    } catch (e) {
      if (!failed) {
        failed = true;
        log('[battery] 蓝牙电量读取失败: ' + e.message);
      }
    }
    await Promise.all([withHidLock(() => pollLogitechLive(live)), pollGameSirLive(live)]);
    applyLive(live, Date.now());
    saveState();
  } catch (e) {
    // 忽略：单次读取失败不打断设备目录
  } finally {
    busy = false;
  }
}

function start(opts = {}) {
  if (process.platform !== 'win32') return;
  log = opts.log || (() => {});
  loadState();
  if (timer) return;
  poll();
  timer = setInterval(poll, POLL_MS);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

// 只返回用户勾选要显示的外设
function list() {
  const disabled = loadDisabled();
  return sortDevices(Array.from(catalog.values()).filter((e) => !disabled.has(e.key))).map(toPublic);
}

// 全部已知外设（含未勾选、离线），供 SideDeck 的「监控设备」页展示
function catalogList() {
  const disabled = loadDisabled();
  return sortDevices(Array.from(catalog.values())).map((e) => ({ ...toPublic(e), enabled: !disabled.has(e.key) }));
}

// 设置罗技鼠标 DPI（HID++ 2.0）：key 为设备目录里的 hidpp key，dpi 为目标值（须在设备支持的档位内）
async function setDpi(key, value) {
  const dpi = Number(value);
  if (!key) return { ok: false, message: '缺少设备标识' };
  if (!Number.isInteger(dpi) || dpi < 1 || dpi > 65535) return { ok: false, message: '无效的 DPI 数值' };
  if (!nodeHid) return { ok: false, message: '未加载 node-hid，无法控制 DPI' };
  return withHidLock(async () => {
    const info = hidppDevices().find((d) => hidKeyOfPath(d.path) === key);
    if (!info) return { ok: false, message: '没有找到这只鼠标的接收器（未插入）' };
    const meta = dpiChannels.get(key);
    const isBt = /00001812-|00001124-|bth/i.test(info.path);
    const fallback = isBt ? [0xff] : [1, 2, 3];
    // 优先用轮询时记住的通道，失败再退到全部通道（接收器换过配对鼠标时仍能工作）
    const indices = meta && fallback.includes(meta.idx) ? [meta.idx, ...fallback.filter((i) => i !== meta.idx)] : fallback;
    let dev;
    try {
      dev = new nodeHid.HID(info.path);
    } catch (e) {
      return { ok: false, message: '无法打开鼠标 HID 接口' };
    }
    try {
      let seen = null;
      for (const idx of indices) {
        seen = await readDpiAt(dev, idx);
        if (seen) break;
      }
      if (!seen) return { ok: false, message: '鼠标没有应答（可能在休眠），动一下鼠标再试' };
      if (seen.values.length && !seen.values.includes(dpi)) {
        return { ok: false, message: '该鼠标不支持 ' + dpi + ' DPI' };
      }
      let wrote = await writeDpiAt(dev, seen, dpi);
      if (!wrote) return { ok: false, message: '写入 DPI 无应答，请重试' };
      let back = await readDpiAt(dev, seen.idx);
      if (!back || back.current !== dpi) {
        // 读回不一致或无响应时按规范重试一次
        await writeDpiAt(dev, back || seen, dpi);
        back = await readDpiAt(dev, seen.idx);
      }
      const applied = !!back && back.current === dpi;
      const finalDpi = back || seen;
      const e = catalog.get(key);
      if (e) {
        e.dpi = finalDpi;
        if (applied) { e.connected = true; e.sleeping = false; }
      }
      dpiChannels.set(key, { idx: finalDpi.idx });
      return applied
        ? { ok: true, dpi: finalDpi.current }
        : { ok: false, message: '鼠标未应用该 DPI 值（当前 ' + (finalDpi.current || '未知') + '）' };
    } finally {
      try { dev.close(); } catch (e) { /* ignore */ }
    }
  });
}

module.exports = { start, stop, list, catalog: catalogList, poll, setDpi };
