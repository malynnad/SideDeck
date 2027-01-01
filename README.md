# SideDeck

把闲置的 iPhone / Android 手机 / iPad / 平板变成电脑的第二块屏。电脑上运行一个本地服务，设备用浏览器打开就能获得三个页面：**攻略**（内嵌网页）、**快捷**（一键启动电脑程序）、**监控**（GPU / CPU / 内存与外设电量）。

严格来说它不只是「副屏」：不用装 App，设备通过浏览器或「添加到主屏幕」的 PWA 访问，可横竖屏切换。

## 功能

- **攻略页**：内嵌浏览器视图，地址栏推送网址；竖屏自动切到手机版排版，并识别手机站地址（如游民星空手机版）
- **快捷页**：8 个自定义槽位，点击在电脑上打开对应程序并置前
- **监控页**：GPU 温度 / 占用 / 显存 / 功耗、CPU 占用、内存占用趋势图
- **外设电量**：蓝牙鼠标 / 耳机 / 手柄、罗技无线设备（HID++）、GameSir 手柄（2.4G 接收器）电量；休眠保留上次读数
- **Windows 控制台（SideDeck.exe）**：托盘常驻，设置端口 / 配对码 / 监控设备 / 槽位图标 / 开机自启；托盘悬停与右键可看实时监控摘要与简版监控面板

## 环境要求

- Windows 10 / 11（x64）
- 安装版：无需额外环境（发布包已内置 `node.exe` 与全部依赖，仅需系统自带的 .NET Framework 4.8）
- 源码运行：[Node.js](https://nodejs.org/) 18+（需加入 PATH）
- 编译控制台需要 Visual Studio 2022 Build Tools（C# 桌面开发组件）

## 使用

### 方式一：下载发布版（推荐）

1. 在 Releases 页面下载 `SideDeck-<版本号>-win-x64.zip`，解压到任意目录（如 `D:\SideDeck`）
2. 双击 `SideDeck.exe`，托盘出现图标即服务已启动
3. 在控制台复制「访问地址」，用手机 / 平板浏览器打开；首次访问需输入控制台显示的配对码
4. 设备浏览器菜单「添加到主屏幕」后可像 App 一样全屏使用
5. 游戏 / 工作时可把浏览器窗口留作参考，或把设备摆在显示器旁

发布包目录结构：

```
SideDeck.exe          Windows 控制台
node.exe              内置 Node.js 运行时
server.js 等脚本       本地服务与电量 / DNS / 代理模块
node_modules/         生产依赖（ws / koffi / node-hid / node-forge / iconv-lite）
public/  icons/       设备端页面资源与快捷图标
actions.json          默认配置（端口、配对码、快捷槽位）
```

### 方式二：从源码运行

1. 首次使用双击 `wpf\build.cmd` 编译出 `wpf\bin\Release\SideDeck.exe`（仓库不含二进制产物）
2. 双击运行 `SideDeck.exe`（或运行 `npm install && npm start` 只起服务）
3. 后续同上

## 打包发布

1. 双击 `wpf\build.cmd` 编译控制台（确保 `wpf\bin\Release\SideDeck.exe` 为最新）
2. 在项目根目录执行：

```bash
npm ci
node scripts/build-release.js
```

脚本会生成 `dist/SideDeck-<版本号>-win-x64/`（解压即用目录）和 `dist/SideDeck-<版本号>-win-x64.zip`（约 36MB，内嵌当前 node.exe）。  
把 zip 上传到 GitHub / Gitee / GitCode 的 Releases 即可；推送 `v*` 标签后 GitHub Actions（`.github/workflows/release.yml`）也会自动编译并创建 Release。


## 目录结构

```
server.js            本地 HTTP + WebSocket 服务（静态页、状态接口、槽位启动）
device_battery.js    外设电量采集（蓝牙 SetupAPI / 罗技 HID++ / GameSir）
dns_filter.js        可选：局域网 DNS 过滤（默认关闭）
proxy_filter.js      可选：HTTP/HTTPS 去广告代理（默认关闭，不推荐）
public/              设备端 PWA（index.html / style.css / app.js / manifest / 图标）
wpf/                 Windows 控制台与托盘监控面板（.NET Framework 4.8）
icons/               快捷槽位图标
actions.json         服务端口、配对码、快捷槽位配置
scripts/build-release.js  发布打包脚本（生成 dist/ 与 zip）
```

运行时会在本地生成 `battery.json`、`battery-state.json`、`history.json` 等状态文件，已在 `.gitignore` 中忽略。

## 隐私与安全

- 服务只监听局域网，设备端需配对码通过 WebSocket 校验
- 所有数据都在本地，不上传任何服务器

## 版本

见 [CHANGELOG.md](CHANGELOG.md)。
