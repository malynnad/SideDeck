#!/usr/bin/env node
/**
 * 打包 Windows 发布版：
 *   dist/SideDeck-<version>-win-x64/        解压即用的目录（SideDeck.exe + 打包的 node.exe + 脚本 + node_modules）
 *   dist/SideDeck-<version>-win-x64.zip     用于上传到 GitHub / Gitee / GitCode 的 Release 附件
 *
 * 用法：
 *   node scripts/build-release.js              # 使用当前运行脚本的 node.exe 作为内置运行时
 *   node scripts/build-release.js --node X:\path\node.exe
 *
 * 前置：先编译 WPF（wpf\build.cmd），确保存在 wpf\bin\Release\SideDeck.exe
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;
const folderName = `SideDeck-${version}-win-x64`;
const distRoot = path.join(ROOT, 'dist');
const stageDir = path.join(distRoot, folderName);
const zipPath = path.join(distRoot, `${folderName}.zip`);

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : null;
}

function die(msg) {
  console.error('[release] ' + msg);
  process.exit(1);
}

// 需要单独拷入发布包的项目文件（相对于仓库根）
const FILES = [
  'server.js',
  'device_battery.js',
  'dns_filter.js',
  'proxy_filter.js',
  'actions.json', // 默认槽位模板（不含本机运行数据）
  'package.json',
  'README.md',
  'CHANGELOG.md',
];
const DIRS = ['public', 'icons'];

function main() {
  const exeSrc = path.join(ROOT, 'wpf', 'bin', 'Release', 'SideDeck.exe');
  if (!fs.existsSync(exeSrc)) {
    die('未找到 wpf\\bin\\Release\\SideDeck.exe，请先双击 wpf\\build.cmd 编译控制台');
  }

  const nodeSrc = argValue('--node') || process.execPath;
  if (!fs.existsSync(nodeSrc)) die('node.exe 不存在：' + nodeSrc);
  if (path.basename(nodeSrc).toLowerCase() !== 'node.exe') {
    die('--node 需要指向 node.exe 可执行文件（当前发布包只支持 Windows）');
  }
  const nodeModules = path.join(ROOT, 'node_modules');
  if (!fs.existsSync(nodeModules)) die('缺少 node_modules，请先执行 npm ci');

  console.log('[release] version ' + version);
  console.log('[release] node    ' + nodeSrc + ' (' + process.version + ')');

  fs.rmSync(stageDir, { recursive: true, force: true });
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
  fs.mkdirSync(stageDir, { recursive: true });

  // 1) 控制台 exe 放根目录，FindRoot() 会从这里找到 server.js
  fs.copyFileSync(exeSrc, path.join(stageDir, 'SideDeck.exe'));

  // 2) 随包内置 node.exe（FindNode() 优先使用它，用户机器无需安装 Node）
  fs.copyFileSync(nodeSrc, path.join(stageDir, 'node.exe'));

  // 3) 服务端脚本与前端资源
  for (const f of FILES) {
    const src = path.join(ROOT, f);
    if (!fs.existsSync(src)) die('缺少文件：' + f);
    fs.copyFileSync(src, path.join(stageDir, f));
  }
  for (const d of DIRS) {
    const src = path.join(ROOT, d);
    if (!fs.existsSync(src)) die('缺少目录：' + d);
    fs.cpSync(src, path.join(stageDir, d), { recursive: true });
  }

  // 4) 生产依赖（koffi / node-hid 自带预编译二进制，含 win32-x64）
  fs.cpSync(nodeModules, path.join(stageDir, 'node_modules'), {
    recursive: true,
    dereference: false,
  });

  // 5) 压缩为 zip（Windows 10+ 自带 bsdtar 支持按扩展名生成 zip）
  const tar = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'tar.exe')
    : 'tar.exe';
  const r = spawnSync(tar, ['-a', '-c', '-f', zipPath, '-C', distRoot, folderName], {
    stdio: 'inherit',
  });
  if (r.status !== 0) die('压缩失败（tar.exe 退出码 ' + r.status + '）');

  const size = fs.statSync(zipPath).size;
  console.log('[release] 目录：' + path.relative(ROOT, stageDir));
  console.log('[release] 压缩包：' + path.relative(ROOT, zipPath) + '  ' + (size / 1024 / 1024).toFixed(1) + ' MB');
  console.log('[release] 完成');
}

main();
