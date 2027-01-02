# Changelog

## [0.7.0] - 2027-01-02

全新暗色工业终端主题覆盖 PWA 与 Windows 控制台；新增罗技鼠标 DPI 读取与切换；监控面板重做为无边框悬浮窗。

### 新增
- **鼠标 DPI 切换**（罗技 HID++ 2.0）
  - `device_battery.js` 支持 `0x2201 Adjustable DPI` 与 `0x2202 Extended Adjustable DPI`：读取当前 DPI、可选档位与范围，写入后读回确认；轮询电量时顺带读取 DPI，`toPublic` 增加 `dpi: { current, options }`（仅在线清醒时）
  - `server.js` 新增 `POST /api/mouse/dpi`（`{ key, dpi }`，token 校验、档位校验、写后读回校验）
  - PWA 外设区显示 `DPI 1600` 与档位按钮（当前档黄底高亮）；WPF 托盘右键外设子菜单与监控面板均可切换
- **暗色工业终端主题（PWA）**：`public/style.css` 重写，墨底 `#141617` / 面板 `#1A1E1F` / 纸白 `#EDEFE6` / 警戒黄 `#E4F24B` 单强调色；顶栏、01–03 页签、槽位棋盘纹图标框、监控图表、空态扫描线等同步改版；`manifest.json` 主题色同步
- **暗色主题（Windows WPF）**：新增 `wpf/Theme.cs` 色板，`MainWindow.xaml(.cs)` 全部换暗色资源与配色
- **监控面板置顶**：标头新增图钉按钮，黄=置顶（不自动收起）、灰=未置顶（点空白处收起）
- **监控面板直接在面板内调 DPI**：鼠标行 `DPI ‹ 1600 ›` 按档位步进切换

### 变更
- **监控面板无边框化**（`MonitorPanelWindow.cs`）：透明圆角阴影悬浮窗，标头可拖动，Esc 收起；托盘左键单击开关面板，失焦自动收起（置顶时除外）
- **外设电量固定三行**：鼠标 / 手柄 / 耳机固定占位，使用矢量 SVG 图标（在线黄、未连接灰）；同一类多设备自动挑选信息最完整的一台
- **电量条百分比渐变**：20% 及以下纯红，随电量升高经橙、黄绿、青过渡到 100% 蓝；百分比数字同色
- **充电中占位提示**：充电期间读数不更新（手柄仅回 `0xFF`、鼠标电压被充电抬高），隐藏电量条与百分比，改为「⚡ 充电中」并呼吸闪烁（1 ↔ 0.25 透明度）
- **控制台无边框**：`WindowChrome` 接管非客户区并适配系统暗色边框，顶部品牌条可拖动、右上角自定义关闭按钮，页签改为 01/02/03 方块（悬停四角折线动效，选中黄底黑字）
- 显卡风扇单位修正：`nvidia-smi fan.speed` 为百分比，标签改为「功耗 / 显卡风扇」

### 修复
- 无边框窗口顶部残留白色系统边框（改由 `WindowChrome` + DWM 暗色属性处理）
- 页签文字右侧被裁剪、悬停时右边框线缺失

## [0.6.0] - 2027-01-02

新增 Windows 发布版打包，下载解压即可使用，不再要求本机安装 Node.js。

### 新增
- **发布打包脚本** `scripts/build-release.js`：生成 `dist/SideDeck-<版本>-win-x64/` 解压即用目录与同名 zip（约 36MB），内含 `SideDeck.exe`、内置 `node.exe`、服务端脚本、`public/`、`icons/`、默认 `actions.json` 与生产 `node_modules`
- **GitHub Actions** `.github/workflows/release.yml`：推送 `v*` 标签后自动编译 WPF、打包 zip 并创建 GitHub Release
- **README**：补充「下载发布版」与「打包发布」说明

### 变更
- `wpf/MainWindow.xaml.cs` `FindNode()` 改为优先使用随包附带的 `node.exe`（根目录 / 程序目录 / `node` / `runtime`），其次系统 PATH，最后才回退到 WorkBuddy 内置 Node
- `server.js` `focusPid()` 同时支持根目录的 `SideDeck.exe`（发布版）与 `wpf/bin/Release/SideDeck.exe`（源码版）
- `.gitignore` 增加 `dist/`

## [0.5.1] - 2027-01-01

修复无法启动需要管理员权限的程序（如迅游加速器）。

### 修复
- **管理员程序启动失败**：迅游加速器（`xunyou.exe` / `XYlauncher.exe`）的程序清单声明了 `requireAdministrator`，普通权限下直接创建进程会被系统拒绝（`EACCES`）。`server.js` 新增提权回退：检测到 `EACCES` / `EPERM` / `UNKNOWN` 且目标为存在的可执行文件时，改用「以管理员身份运行」启动（电脑上弹出 UAC 确认框），并在设备端先提示「正在请求管理员权限，请在电脑上点「是」」
- 提权成功后提示「已以管理员权限启动：xxx」；取消 UAC 提示「已取消管理员权限确认：xxx」

### 已知
- 每次点击此类程序都需在电脑上确认一次 UAC；若希望完全免确认，可让 `SideDeck.exe` 以管理员身份运行（其子进程将继承管理员权限）

## [0.5.0] - 2027-01-01

快捷槽位从 6 个扩展到 8 个，图标改为从本机已安装程序提取的真实应用图标，并调整了默认槽位顺序。

### 新增
- **8 个快捷槽位**：`server.js`、前端快捷页、WPF「程序与图标」页与默认配置统一扩展到 8 槽；设备端快捷页改为 4×2 网格（窄屏自动缩小间距与图标）
- **新的默认槽位**：Steam、迅游加速器、Edge 浏览器、微信、记事本、计算器、下载文件夹、锁定电脑
- **真实应用图标**：`icons/slot1..8.png` 全部更新为 256×256，其中 Steam / 迅游 / Edge / 微信 / 记事本 / 计算器 / 下载文件夹从本机程序与系统图标资源提取，锁定电脑为绘制的同风格图标
- WPF 默认槽位与「程序与图标（8 槽位）」标题、提示文字同步更新

### 变更
- `actions.json` 默认槽位按上述顺序重排并补全 8 项

---

## [0.4.0] - 2027-01-01

清理仓库与历史遗留代码，只保留当前 WPF 控制台 + 本地服务方案。

### 移除
- 已废弃的浏览器扩展 `extension/`（早期 Edge offscreen 推屏方案）
- 被 WPF 控制台取代的旧 Python 工具：`main.py`、`push_ui.py`、`send_url.py`、`push_screen.py`、`focus_window.py`；`server.js` 的窗口置前回退逻辑改为仅调用 `SideDeck.exe --focus`
- 服务端与前端残留的旧推屏协议代码：WebSocket `sender` 角色、`frame` / `tab` / `diag` 消息处理、`/ws` 的本机地址判断
- 本机临时文件：`__pycache__`、旧 `server.log`、生成的代理证书 `adblock-ca.*`、`wpf/app.miora`

### 新增
- `README.md`：项目介绍、功能说明、环境要求、使用步骤与目录结构
- `package-lock.json` 名称与版本同步为 `sidedeck` 0.4.0

---

## [0.3.0] - 2027-01-01

项目更名为 **SideDeck**，界面文案不再限定 iPad，适配手机、Android 平板与 iPad 等任意带浏览器的设备。

### 变更
- **更名 SideDeck**：WPF 程序改为 `SideDeck.exe`（`wpf/SideDeck.csproj`，命名空间 `SideDeck`），窗口标题、托盘提示、实时监控面板、服务启动日志（`=== SideDeck ===`）、PWA 名称（`manifest.json`、页面标题与品牌）统一为新名称
- **设备无关文案**：「等待设备连接」「已连接 N 台设备」「访问地址」「推送到设备」「已推送到设备」「同步到设备」「设备 Wi-Fi 的 DNS / 代理填…」等，替换原先写死的 iPad 提示
- **本地存储键迁移**：前端 token 改为 `sidedeck_token`，同时兼容读取旧键 `ipad_ss_token`，已配对设备刷新后无需重新扫码
- **其他标识**：DNS 过滤 User-Agent（`SideDeck-DNSFilter/1.0`）、代理 CA 名称（`SideDeck AdFilter CA`）与下载文件名、`package.json` 的 `name` 改为 `sidedeck` 并补充描述与关键字
- 历史提交与 CHANGELOG 旧版本段落保留原名；`extension/` 为已废弃的浏览器扩展，未随更名调整

---

## [0.2.0] - 2027-01-01

本机托盘加入实时监控，并修复托盘/监控面板不刷新与服务启动失败后无法自愈的问题。

### 新增
- **托盘实时监控**
  - 悬停提示显示一行摘要：`GPU 33°C · CPU 9% · 内存 60% · PRO WIRELESS 54%`（只追加在线外设，限 63 字内）
  - 右键菜单动态显示：GPU 温度/占用/功耗、CPU/内存、每个外设的电量与状态（在线 / 休眠 / 充电中 / 未连接），点击任一行打开监控面板
  - 新增置顶「实时监控面板」小窗（`wpf/MonitorPanelWindow.cs`）：GPU 大卡（温度/占用/显存/功耗/风扇，高温变橙变红）、CPU 与内存小卡、外设电量卡；默认停靠屏幕右下角、可拖动、不占任务栏，窗口随数据刷新（每 1.5 秒）
- **`/api/status` 增加 `stats`**：返回服务端实时采集的 GPU / CPU / 内存 / 外设电量，供控制台本机显示

### 修复
- **托盘与监控面板不刷新**：主窗口点 × 收进托盘时会无条件停掉轮询定时器，导致服务仍在运行但托盘信息与监控面板冻结；改为仅真正退出时停止定时器，重新打开主窗口时若定时器未启用会重启并立即刷新
- **启动服务失败后一直显示「服务未启动」**：服务启动改到后台执行，失败后每约 6 秒自动重试，不再只尝试一次；「监控设备」页与托盘状态随之恢复
- **`StartDetached` 加固**：日志句柄打开失败时不再把无效句柄传给 `CreateProcess`，避免直接启动失败；失败原因与错误码写入 `server-launch.log`（已加入 `.gitignore`）

---

## [0.1.0] - 2027-01-01

控制台改用 WPF 重写为 `iPadConsole.exe`，iPad 端升级为可安装到主屏幕的 PWA 三页界面，新增外设电量监控与手机站识别。

### 新增
- **WPF 控制台 `iPadConsole`**（`wpf/`，.NET Framework 4.8）：托盘图标、关闭最小化、右键「停止服务并退出」、端口/配对码可改、紧凑布局、空槽位默认配置；`wpf\build.cmd` 一键编译
- **WPF 设置与设备页签**：可开关内置 DNS 过滤与广告隐藏代理并查看状态；「监控设备」页签列出所有已发现外设，勾选后立即同步到 iPad（写入 `battery.json` 的 `disabled`）
- **外设电量监控 `device_battery.js`**：在监控页显示蓝牙耳机、蓝牙鼠标、罗技无线鼠标、GameSir 手柄的电量
  - 蓝牙设备经 koffi 直接调用 SetupAPI 读取 Windows 缓存的 `DEVPKEY_Bluetooth_Battery`，与系统「蓝牙和其他设备」一致
  - 罗技 LIGHTSPEED / Unifying 接收器走 HID++ 2.0（`0x1004` / `0x1000` / `0x1001` 电压换算），名称取 USB 节点友好名（如 PRO WIRELESS）
  - GameSir 2.4G 接收器（VID `3537`）读取厂商 HID 报告电量，兼容 SAPJoy 与 Nova 2 Lite 协议
  - 设备目录持久化到 `battery-state.json`：设备休眠/关机保留上次电量；接收器仍在但设备不应答时标记「休眠」，鼠标一动自动恢复在线；只有真正断开才显示「未连接」
  - 修复空闲鼠标误报离线：省电模式下第一条 HID++ 请求约 745ms 才回复，超时由 300ms 放宽到 1500ms
- **PWA 支持**：`manifest.json` 与 `icon-180/192/512/1024.png`，iPad 添加到主屏幕后全屏无地址栏，适配 safe-area
- **三页滑动界面**：攻略 / 快捷 / 监控三页 + 底部标签栏，改用 JS `transform` 轨道翻页并支持跟手拖拽，修复 scroll-snap 切页错位
- **网址栏独立卡片**：只保留 网址栏 / 打开 / 手机版 / 整页；下方提示卡片 5 秒自动关闭，切换页面时顶栏不再跳动
- **竖屏手机版模式**：竖屏自动以 430px 逻辑宽放大显示；新增 `/api/mobile-url` 自动识别手机站（如 `gl.ali213.net` → `3g.ali213.net`，同时规避同域广告）
- **硬件监控增强**：CPU 使用率独立 1 秒差值采样修复长期为 0%；GPU 大卡 + 统计卡 + 趋势图 + 外设电量并排布局
- **可选内置 DNS 过滤 `dns_filter.js`**：UDP/TCP 53 本地递归代理，黑名单约 19.8 万条（广告/A 记录返回 `0.0.0.0`），`dns.json` 热重载，上游 223.5.5.5 / 119.29.29.29
- **可选广告隐藏代理 `proxy_filter.js`**：HTTP/HTTPS MITM（自签 CA + node-forge），注入 CSS/ES5 隐藏广告元素，处理 GBK 页面与 WebSocket 转发；`/adblock-ca.crt` 下载根证书
- **`server.js` 新接口**：`/api/mobile-url`、`/api/status` 返回 `dns` / `proxy` 状态、`/icon/<slot>` 与 `/adblock-ca.crt`

### 变更
- 控制台入口从 `main.py` 改为 `iPadConsole.exe`（由桌面上下文拉起服务，修复受限上下文启动 `server.js` 退出码 5）；`main.py` 等 Python 工具保留兼容
- 移除 iPad 端「投屏模式」与已废弃的浏览器扩展推屏入口；`extension/` 仅作历史保留
- 推送与页面资源统一 `Cache-Control: no-store`，避免旧页面缓存
- 新增依赖：`node-forge`、`iconv-lite`、`koffi`、`node-hid`

### 修复
- 修复 `wpf` 编译报错（缺 `System.Xaml`、`PixelFormat` 歧义、`Thickness` 参数）与关闭后服务仍在运行、无托盘的问题
- 修复 iPad 点击程序图标只闪窗口 / 仅 Edge 生效：`spawn` 改为 `windowsHide: false`、带 `cwd` 并置前，`.lnk` 交 `explorer.exe` 且退出码 1 视为正常
- 修复控制台「监控设备」读不到设备：`JavaScriptSerializer` 将 JSON 数组反序列化为 `ArrayList`，新增 `AsObjectList` 统一转换（同时兼容 `slots` / `args`）
- 修复竖屏切换时顶部卡片跳动、点底部标签未对齐、CPU 恒为 0% 等问题

### 说明
- 代理广告隐藏方案在旧 iPad 兼容版浏览器上效果不佳，已默认关闭（`proxy.json` 不入库，默认 disabled）；DNS 过滤可按需开启
- `proxy.json`、`dns.json`、`dns-blocklist.cache`、证书、`battery.json`、`battery-state.json` 均为本机运行数据，不入库

### 运行
1. 双击 `wpf\build.cmd` 编译，运行 `wpf\bin\Release\iPadConsole.exe`
2. 托盘图标可查看地址与配对码、停止服务并退出
3. iPad 打开 `http://<本机局域网IP>:8765/?token=<配对码>`，可「添加到主屏幕」当 App 使用

## [0.0.1] - 2026-12-30

首个可用版本：把旧 iPad 变成 Windows 主机的「攻略副屏」，支持独立浏览网页、PC 一键推送链接、硬件监控与 6 个自定义程序图标。

### 新增
- **统一入口 `main.py`**：自动检测并拉起 `server.js`，弹出置顶控制台，显示 iPad 地址、配对码与连接数
- **链接推送页**：自动读取剪贴板网址、一键推送到 iPad、打开方式 `auto / embed / full`、推送历史、复制 iPad 地址
- **程序与图标配置页（6 槽位）**：在 UI 内设置名称、程序路径（`.exe` / `.lnk`）、参数与图标文件；字段变更约 0.35 秒防抖自动保存，程序页可滚动，图标预览与归一化（ICO 取最大帧、大图缩至 256px、SVG 直存）
- **iPad 副屏页**：地址栏可独立打开攻略网址；侧栏固定 3×2 六图标网格，未配置显示虚线占位，配置后点图标即在电脑上启动程序并收到执行结果提示
- **配置热同步**：服务端按 `actions.json` 与 `icons/` 的修改时间检测变化并广播 `slots`，iPad 约 1 秒内自动刷新，无需重载页面
- **硬件监控**：实时显示 NVIDIA GPU 型号/温度/占用/显存/功耗、CPU、内存与趋势曲线，GPU 高温变色告警
- **电脑打开**：iPad 地址栏「电脑打开」按钮可在主机默认浏览器打开当前网址
- **链接推送工具**：`send_url.py`（命令行读剪贴板或传参）、`push_ui.py`（转发到 `main.py`）
- **窗口置前 `focus_window.py`**：启动程序后按 PID 将窗口置前，绕过 Windows 前台锁并压过常驻置顶窗口
- **服务日志**：`server.log` 记录启动命令、退出码与错误，便于排查

### 安全
- 所有连接与 HTTP 接口使用 6 位配对码鉴权（保存在 `actions.json` 的 `token` 字段）
- iPad 反向启动走白名单槽位：只传动作 ID，服务端以 `spawn(shell: false)` 执行，不接受任意命令
- 图标经 `/icon/<slot>` 提供，不暴露本机文件路径；`{url}` 占位仅允许 `http/https`

### 修复与演进
- 放弃浏览器扩展推屏方案（Edge offscreen document 中 `chrome.storage` 不可用），改为纯本地服务 + 图形控制台
- 截图流因全屏游戏场景错配且每秒刷新刺眼而停用，改为「攻略副屏」为主；双缓冲改用纯 `opacity` 切换消除黑帧闪烁
- 修复测试坏帧缓存导致的破图占位、`.screen.visible` 漏设 `opacity: 1` 导致的黑屏
- 修复 B站等禁嵌域名自动整页跳转导致副屏框架丢失的问题（`embed` 模式可强制内嵌）
- 修复 `push_ui.py` 历史按钮 `ttk.Button` 不支持 `anchor` 引发的崩溃
- 修复 `windowsHide: true` 导致子进程 GUI 窗口不可见，以及 `explorer.exe` 单例退出码 1 被误判为失败
- 修复仅图标生效、名称与程序未落盘的问题（按钮被挤出可视区），改为自动保存 + 滚动布局
- 修复置前辅助脚本 `py` 控制台一闪而过的问题，改用 `pyw` + `CREATE_NO_WINDOW`

### 运行
```bash
py -3.14 main.py
```
服务监听 `0.0.0.0:8765`，iPad 打开 `http://<本机局域网IP>:8765/?token=<配对码>`。

> `extension/` 为早期浏览器扩展方案，已废弃保留；`push_screen.py` 为可选的截图流备用模式。
