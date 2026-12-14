/**
 * install.mjs —— 自动卸载旧版并把新版装到原目录
 *
 * 用法：
 *   node install.mjs                 # 用根目录的 幻响影音-安装包.exe
 *   node install.mjs 路径/安装包.exe
 *   node install.mjs --dir "D:\HuanXiang Player"
 *
 * 流程：
 *   1. 结束运行中的进程
 *   2. 从注册表读旧版安装位置（读不到就用 --dir 或默认值）
 *   3. 静默卸载（等 Uninstall 进程退出）
 *   4. 静默安装到同一目录（NSIS /S /D=）
 *   5. 验证版本
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const APP = 'HuanXiang Player';

const args = process.argv.slice(2);
const dirIdx = args.indexOf('--dir');
const explicitDir = dirIdx >= 0 ? args[dirIdx + 1] : null;
const setupArg = args.find((a) => a !== '--dir' && a !== explicitDir);

const SETUP = setupArg
  ? path.resolve(setupArg)
  : path.join(ROOT, '幻响影音-安装包.exe');

const log = (m) => console.log(m);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ps(script) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 60000,
  }).trim();
}

// ── 0. 先验证安装包存在再动任何东西 ──
// 之前先卸旧再发现安装包缺失，会让用户既没有旧版也没有新版。
if (!fs.existsSync(SETUP)) {
  console.error(`  ❌ 安装包不存在: ${SETUP}`);
  console.error('  未对已安装版本做任何改动。');
  process.exit(1);
}
{
  const sz = fs.statSync(SETUP).size;
  if (sz < 100 * 1024 * 1024) {
    console.error(`  ❌ 安装包只有 ${(sz / 1024 / 1024).toFixed(1)} MB，疑似损坏，拒绝安装。`);
    process.exit(1);
  }
  log(`安装包校验通过: ${SETUP} (${(sz / 1024 / 1024).toFixed(2)} MB)`);
}

// ── 1. 结束运行中的进程（只结束本产品目录下的进程，不误杀其他 mpv/python）──
log('=== 1. 结束运行中的进程 ===');
try {
  // 旧逻辑 Where-Object 里 "mpv" 按进程名匹配会误杀其他软件起的 mpv；
  // 改为要求可执行文件路径位于本产品安装目录或幻响影音工程目录下
  ps(`Get-Process -Name "${APP}","mpv","python","hx-render" -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "*HuanXiang*" -or $_.Path -like "*\\幻响影音\\*" } | Stop-Process -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 500`);
  log('  ✓ 已清理');
} catch (e) {
  log('  (无进程需要结束)');
}

// ── 2. 读旧版安装目录与安装作用域 ──
log('\n=== 2. 查找旧版安装位置 ===');
let installDir = explicitDir;
let installScope = 'user';

if (!installDir) {
  try {
    const reg = ps(`
$found = $null
$scope = ''
foreach ($p in @(
  'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',
  'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
)) {
  $item = Get-ItemProperty $p -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match '幻响|HuanXiang' } | Select-Object -First 1
  if ($item) {
    if ($p -like 'HKCU*') { $scope = 'user' } else { $scope = 'machine' }
    $found = $item.UninstallString
    break
  }
}
if ($found) { Write-Output ($scope + '|' + $found) }`);
    if (reg) {
      const sep = reg.indexOf('|');
      installScope = sep > 0 ? reg.slice(0, sep) : 'user';
      const uninstallString = sep > 0 ? reg.slice(sep + 1) : reg;
      // "D:\HuanXiang Player\Uninstall HuanXiang Player.exe" /allusers
      const m = uninstallString.match(/"([^"]+)"/);
      const uninstExe = m ? m[1] : uninstallString.split(' ')[0];
      installDir = path.dirname(uninstExe);
      log(`  注册表（${installScope === 'user' ? '用户级' : '全机级'}）→ ${installDir}`);
    }
  } catch {
    log('  注册表未找到');
  }
}

if (!installDir) {
  for (const c of [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', APP),
    path.join(process.env.PROGRAMFILES || '', APP),
    'D:\\HuanXiang Player',
  ]) {
    if (c && fs.existsSync(c)) { installDir = c; log(`  常见路径 → ${installDir}`); break; }
  }
}

if (!installDir) {
  installDir = path.join(process.env.LOCALAPPDATA || 'C:\\', 'Programs', APP);
  log(`  未找到，使用默认 → ${installDir}`);
}

// ── 3. 旧版处理 ──
log('\n=== 3. 处理旧版 ===');

const canWrite = (() => {
  try {
    const probe = path.join(installDir, '.hx-write-test');
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(probe, 'x');
    fs.unlinkSync(probe);
    return true;
  } catch { return false; }
})();

// 旧的全机安装不换作用域升级：新版安装器固定当前用户，走 NSIS 会把
// 程序装到 %LOCALAPPDATA% 形成两份。原地覆盖 dist，保持原目录与原卸载器。
const localApp = String(process.env.LOCALAPPDATA || '').toLowerCase();
const legacyMachineInstall = installScope === 'machine' &&
  !(localApp && String(installDir).toLowerCase().startsWith(localApp));

let directCopy = false;
if (legacyMachineInstall) {
  log('  检测到旧的全机安装，原地覆盖（不切换作用域，避免出现两份安装）');
  directCopy = true;
} else if (canWrite) {
  // 用户级安装：NSIS 覆盖安装会自己替换旧文件，不需要先卸载
  log('  用户级目录可写，直接覆盖安装（NSIS 会自动替换旧文件）');
} else {
  log('  目录不可写，先静默卸载');
  const uninstExe = path.join(installDir, `Uninstall ${APP}.exe`);
  if (fs.existsSync(uninstExe)) {
    log(`  卸载器: ${uninstExe}`);
    try {
      spawn(uninstExe, ['/S'], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      for (let i = 0; i < 60; i++) {
        await sleep(500);
        let alive = false;
        try {
          const out = ps(`(Get-Process -Name "Un_A" -ErrorAction SilentlyContinue | Measure-Object).Count`);
          alive = Number(out) > 0;
        } catch {}
        if (!alive && i > 4) break;
      }
      await sleep(1500);
      log(fs.existsSync(installDir) ? '  卸载完成（目录保留）' : '  ✓ 目录已移除');
    } catch (e) {
      log(`  ⚠ 卸载异常: ${e.message}`);
    }
  } else {
    log(`  无卸载器，跳过卸载（首次安装）`);
  }
}

// ── 4. 安装新版 ──
log('\n=== 4. 安装新版 ===');
if (!fs.existsSync(SETUP)) {
  console.error(`  ❌ 安装包不存在: ${SETUP}`);
  process.exit(1);
}

const DIST = path.join(ROOT, 'dist', `${APP}-win32-x64`);

if (directCopy) {
  // 注意：fs.cpSync 在这种「1000+ 小文件 + 中文路径」场景不稳定，
  //       实测会中途失败，所以改用 PowerShell 的 Copy-Item。
  log('  用 dist 直接覆盖（保持旧版安装位置）');
  log(`  源: ${DIST}`);

  // 保留卸载器（否则控制面板的卸载项会失效）
  const keep = {};
  if (fs.existsSync(installDir)) {
    for (const n of fs.readdirSync(installDir)) {
      if (/^Uninstall/i.test(n)) {
        try { keep[n] = fs.readFileSync(path.join(installDir, n)); } catch {}
      }
    }
  }

  log('  复制中（约 1-2 分钟）...');
  const t0 = Date.now();
  try {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
$ErrorActionPreference = 'Stop'
if (Test-Path '${installDir}') { Remove-Item '${installDir}' -Recurse -Force }
Copy-Item '${DIST}' '${installDir}' -Recurse -Force
Write-Output 'copied'
`], { encoding: 'utf8', windowsHide: true, timeout: 600000 });
    log(`  ✓ 复制完成 (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  } catch (e) {
    console.error(`  ❌ 复制失败: ${String(e.message).slice(0, 300)}`);
    if (e.stderr) console.error(String(e.stderr).slice(0, 500));
    process.exit(1);
  }

  for (const [n, buf] of Object.entries(keep)) {
    try { fs.writeFileSync(path.join(installDir, n), buf); } catch {}
  }
  if (Object.keys(keep).length) log(`  保留卸载器: ${Object.keys(keep).join(', ')}`);
} else {
  const setupMB = (fs.statSync(SETUP).size / 1024 / 1024).toFixed(2);
  log(`  安装包: ${SETUP}  (${setupMB} MB)`);
  log(`  目标目录: ${installDir}`);
  // 用户级安装（perMachine:false）：静默安装不需要管理员权限，也不会弹 UAC。
  log('  静默安装（用户级，无需管理员权限）');
  try {
    execFileSync(SETUP, ['/S', `/D=${installDir}`], { stdio: 'ignore', timeout: 600000 });
    log('  ✓ 安装完成');
  } catch (e) {
    console.error(`  ❌ 安装失败: ${String(e.message).slice(0, 200)}`);
    process.exit(1);
  }

  // 等文件稳定
  const exePath0 = path.join(installDir, `${APP}.exe`);
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    if (fs.existsSync(exePath0)) {
      const s1 = fs.statSync(exePath0).size;
      await sleep(600);
      if (fs.statSync(exePath0).size === s1) break;
    }
  }
}

// ── 5. 验证 ──
log('\n=== 5. 验证 ===');
const exePath = path.join(installDir, `${APP}.exe`);
if (!fs.existsSync(exePath)) {
  console.error(`  ❌ 主程序不存在: ${exePath}`);
  process.exit(1);
}
const ver = (() => {
  try {
    return ps(`(Get-Item "${exePath}").VersionInfo.FileVersion`);
  } catch { return '?'; }
})();
const sizeMB = (fs.statSync(exePath).size / 1024 / 1024).toFixed(1);
log(`  主程序: ${exePath}`);
log(`  版本:   v${ver}`);
log(`  大小:   ${sizeMB} MB`);

// Python 运行时（标准包不再内置，诊断包才有）
const pyDir = path.join(installDir, 'resources', 'python');
log(`  Python 运行时: ${fs.existsSync(pyDir) ? '✓ 已内置（诊断包）' : '未内置（标准包，正常）'}`);

// 兼容旧版本检查
const mainJs = path.join(installDir, 'resources', 'app', 'src', 'main.js');
if (fs.existsSync(mainJs)) {
  const src = fs.readFileSync(mainJs, 'utf8');
  log(`  libmpv 架构:   ${src.includes('USE_LIBMPV') ? '✓' : '（旧版）'}`);
}

// 版本校验：UAC 被取消时 Start-Process 往往不返回非零，必须核对实际版本，
// 否则会误报「安装完成」而目录里还是旧版。
const expectedVersion = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version; }
  catch { return null; }
})();
if (expectedVersion && String(ver).trim() !== expectedVersion) {
  console.error(`\n  ❌ 安装未完成：期望 v${expectedVersion}，实际 v${String(ver).trim()}`);
  console.error('  安装可能被中断或目录被占用。请关闭播放器后重试，或手动运行安装包：');
  console.error(`     ${SETUP}\n`);
  process.exit(1);
}

log(`\n✅ 完成。启动：`);
log(`   "${exePath}"\n`);
