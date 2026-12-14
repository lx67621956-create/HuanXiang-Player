/**
 * build.mjs — 一键打包脚本（含强制校验）
 *
 * 踩过的坑（都写进校验里了）：
 *  1. dist 版本必须 == package.json 版本，否则 --prepackaged 降级成
 *     "0.21MB 引导器 + 150MB 分离 7z" 的坏包
 *  2. 根目录的 幻响影音-安装包.exe 必须在打包前移走，否则被包进 app
 *     （体积翻倍到 300MB）
 *  3. 绝不能用 --ignore="\.exe$"，会把 Electron 主程序也排除，
 *     导致 dist 只有 2 个文件、安装包只有 34MB
 *  4. 打包后必须验证主程序存在且约 238MB、文件数 > 80
 *
 * 用法：node build.mjs [版本号] [--install]
 *
 * 构建流程（方案 P0「失败阻断发布」）：
 *   候选目录构建 → 静态自检 → 晋级（rename 原子替换，.prev 可回滚）→ 最终 verify
 *   任一步失败：正式 dist/release/根安装包保持上一版不动
 *   默认不安装到本机，显式 --install 才调用 install.mjs
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const APP_NAME = 'HuanXiang Player';
const DIST = path.join(ROOT, 'dist', `${APP_NAME}-win32-x64`);
const RELEASE = path.join(ROOT, 'release');
let SETUP_OUT = path.join(ROOT, '幻响影音-安装包.exe');
const STASH = path.join(process.env.TEMP || '.', 'hx-installer-stash.exe');

/* 候选构建目录（方案 P0）：所有构建在候选目录完成，静态自检和最终 verify 全部通过后
   才替换正式 dist/release/根安装包。构建失败时正式交付物原封不动，不再「先删旧的」。
   候选目录放在 ROOT 同盘，晋级用 rename 原子替换（失败可回滚到 .prev）。 */
const DIST_PARENT = path.join(ROOT, 'dist');
const CANDIDATE_DIST_PARENT = path.join(ROOT, 'dist-cand');
const CANDIDATE_DIST = path.join(CANDIDATE_DIST_PARENT, `${APP_NAME}-win32-x64`);
const CANDIDATE_RELEASE = path.join(ROOT, 'release-cand');

const fail = (msg) => {
  console.error(`\n❌ ${msg}\n`);
  // 打包失败时恢复上一版安装包，保证交付物不会凭空消失
  try {
    if (fs.existsSync(STASH)) {
      fs.copyFileSync(STASH, SETUP_OUT);
      console.error(`↩ 已恢复上一版安装包: ${path.basename(SETUP_OUT)}\n`);
    }
  } catch (e) {
    console.error('恢复安装包失败:', e.message);
  }
  process.exit(1);
};
const step = (msg) => console.log(`\n▸ ${msg}`);

// ── 0. 版本号 ──
// 先剔除所有 `--` 开头标志再取第一个位置参数，避免 `node build.mjs --no-install`
// 把 '--no-install' 当版本号写进 package.json
const pkgPath = path.join(ROOT, 'package.json');
const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith('--')));
const includePython = flags.has('--with-python') || process.env.HX_INCLUDE_PYTHON === '1';
const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const versionArg = positional[0] || '';
if (versionArg && !/^\d+\.\d+\.\d+$/.test(versionArg)) {
  console.error(`\n❌ 版本号参数非法: ${versionArg}（应形如 14.30.6）\n`);
  process.exit(1);
}
const version = versionArg || pkg.version;
if (versionArg && versionArg !== pkg.version) {
  pkg.version = versionArg;
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8');
}
console.log(`\n═══ 幻响影音 v${version} 打包 ═══`);
// ── 1. 移走根目录安装包（防止被包进 app）──
step('移走根目录安装包');
if (fs.existsSync(SETUP_OUT)) {
  // 注意：renameSync 不能跨盘（D: -> C:），用 copy + delete。
  // 安装包有时被杀毒/索引占用，rmSync 会 EPERM，这里重试几次。
  fs.copyFileSync(SETUP_OUT, STASH);
  let removed = false;
  for (let i = 0; i < 12; i++) {
    try {
      fs.rmSync(SETUP_OUT, { force: true, maxRetries: 2, retryDelay: 100 });
      removed = true;
      break;
    } catch (e) {
      if (i === 11) {
        // 最后手段：改名（如果连改名都失败才是真的锁死）
        try {
          fs.renameSync(SETUP_OUT, SETUP_OUT + '.locked');
          removed = true;
        } catch {
          console.log(`  ⚠ 无法移走（${e.code}），继续打包`);
        }
      } else {
        // 同步等待（build.mjs 是同步脚本）
        try { require('node:child_process').execSync('ping -n 1 -w 400 127.0.0.1 >nul', { windowsHide: true }); } catch {}
      }
    }
  }
  console.log(removed ? '  已暂存并移走' : '  已暂存（原文件未能删除，不影响打包）');
} else {
  console.log('  无需处理');
}

// ── 2. 准备候选目录（不删正式旧产物；全部通过后才替换）──
step('准备候选目录');
fs.rmSync(CANDIDATE_DIST_PARENT, { recursive: true, force: true });
fs.rmSync(CANDIDATE_RELEASE, { recursive: true, force: true });
fs.mkdirSync(CANDIDATE_DIST_PARENT, { recursive: true });
fs.mkdirSync(CANDIDATE_RELEASE, { recursive: true });
console.log(`  候选 dist: ${CANDIDATE_DIST}`);
console.log('  正式 dist/release 保持不动，等全部校验通过再替换');

// ── 3. electron-packager（注意：不加 --ignore=".exe$"）──
step(`electron-packager (v${version})`);
execSync(
  [
    'npx electron-packager .',
    `"${APP_NAME}"`,
    '--platform=win32 --arch=x64',
    `--out="${CANDIDATE_DIST_PARENT}" --overwrite`,
    '--icon=build/icon.ico',
    `--app-version=${version}`,
    '--no-asar',
    '--ignore="^/dist"',
    '--ignore="^/release"',
    '--ignore="^/dist-cand"',
    '--ignore="^/release-cand"',
    '--ignore="^/test"',
    '--ignore="^/tauri"',
    '--ignore="^/vendor"',
    '--ignore="^/native"',
    '--ignore="^/spikes"',
    '--ignore="^/build"',
    '--ignore="^/\\.git"',
    // 开发脚本/内部文档不进安装包
    '--ignore="^/install.mjs"',
    '--ignore="^/prepare-python.mjs"',
    '--ignore="^/verify.mjs"',
    '--ignore="^/docs"',
    '--ignore="^/测试体系"',
    '--ignore="^/路线图"',
    '--ignore="^/验收报告"',
    // 根目录的安装包绝不能被打进 app（体积会翻倍到 300+MB）。
    // 即使前面「移走」因文件被占用而失败，这里也兜住。
    '--ignore="幻响影音-安装包"',
  ].join(' '),
  { cwd: ROOT, stdio: 'inherit' }
);

// ── 3.5 Python 运行时（仅诊断包；标准包使用 Rust 侧车）──
// Rust 侧车 hx-render.exe 已是默认且唯一必需的渲染后端。
// Python 仅作为诊断后备，标准安装包不再内置（约 60 MB），
// 需要对比两个后端时用 `node build.mjs --with-python` 构建诊断包。
if (includePython) {
  step('复制 Python 运行时（诊断包）');
  const PY_SRC = path.join(ROOT, 'vendor', 'python-embed');
  const PY_DST = path.join(CANDIDATE_DIST, 'resources', 'python');
  if (!fs.existsSync(PY_SRC)) {
    fail('vendor/python-embed 不存在 —— 先运行: node prepare-python.mjs');
  }
  // 注意：fs.cpSync 在「1000+ 小文件 + 中文路径」场景会让 Node 直接崩溃
  // （本机实测退出码 127、无报错），改为逐文件递归复制。
  function copyTree(src, dst) {
    fs.mkdirSync(dst, { recursive: true });
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, e.name);
      const d = path.join(dst, e.name);
      if (e.isDirectory()) copyTree(s, d);
      else fs.copyFileSync(s, d);
    }
  }
  copyTree(PY_SRC, PY_DST);
  let pyBytes = 0;
  const walkPy = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walkPy(p); else pyBytes += fs.statSync(p).size;
    }
  };
  walkPy(PY_DST);
  const pyMB = pyBytes / 1024 / 1024;
  if (pyMB < 30) fail(`Python 运行时只有 ${pyMB.toFixed(1)} MB，异常（应约 60 MB）`);
  console.log(`  ✓ Python 运行时  ${pyMB.toFixed(1)} MB`);
} else {
  step('跳过 Python 运行时（标准包）');
  console.log('  ✓ 标准包不内置 Python（约省 60 MB）；诊断包请加 --with-python');
}

// ── 4. 校验候选 dist 完整性 ──
step('校验候选 dist');
if (!fs.existsSync(CANDIDATE_DIST)) fail(`候选 dist 不存在: ${CANDIDATE_DIST}`);

// 打包前先把根文档版本号同步进 dist 副本：NSIS 在这之后才打安装包，
// 否则安装包内文档永远滞后一版（SHA 是安装包哈希、打包后才有，只能回写根目录）。
// dist 副本的 SHA 行改成明确说明，避免误以为安装包损坏。
{
  const rootDoc = path.join(ROOT, '使用说明.md');
  const distDocPre = path.join(CANDIDATE_DIST, 'resources', 'app', '使用说明.md');
  if (fs.existsSync(rootDoc) && fs.existsSync(distDocPre)) {
    let d = fs.readFileSync(rootDoc, 'utf8');
    d = d.replace(/版本 \*\*[\d.]+\*\*/g, `版本 **${version}**`);
    d = d.replace(/[0-9A-F]{64}/g, '（安装包 SHA 以根目录使用说明.md 为准）');
    fs.writeFileSync(distDocPre, d, 'utf8');
    console.log('  ✓ dist 文档版本号已预同步（SHA 以根目录为准）');
  }
}

const mainExe = path.join(CANDIDATE_DIST, `${APP_NAME}.exe`);
if (!fs.existsSync(mainExe)) fail('主程序 exe 缺失（很可能加了 --ignore="\\.exe$"）');
const exeMB = fs.statSync(mainExe).size / 1024 / 1024;
if (exeMB < 150) fail(`主程序只有 ${exeMB.toFixed(1)} MB，异常（应约 238 MB）`);

const allFiles = [];
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else allFiles.push(p);
  }
};
walk(CANDIDATE_DIST);
if (allFiles.length < 80) fail(`文件数只有 ${allFiles.length}，异常（应 > 80）`);

const srcMain = path.join(CANDIDATE_DIST, 'resources', 'app', 'src', 'main.js');
if (!fs.existsSync(srcMain)) fail('resources/app/src/main.js 缺失（--no-asar 未生效？）');

// 复制 mpv（libmpv-2.dll 是 v14 渲染服务的核心，必须一起进包）
const mpvSrc = path.join(ROOT, 'vendor', 'mpv-full', 'mpv.exe');
const mpvDst = path.join(CANDIDATE_DIST, 'resources', 'mpv-full');
fs.mkdirSync(mpvDst, { recursive: true });
fs.copyFileSync(mpvSrc, path.join(mpvDst, 'mpv.exe'));

const libmpvSrc = path.join(ROOT, 'vendor', 'mpv', 'libmpv-2.dll');
const libmpvDst = path.join(CANDIDATE_DIST, 'resources', 'mpv');
fs.mkdirSync(libmpvDst, { recursive: true });
if (!fs.existsSync(libmpvSrc)) fail('vendor/mpv/libmpv-2.dll 不存在 —— v14 需要它');
fs.copyFileSync(libmpvSrc, path.join(libmpvDst, 'libmpv-2.dll'));

// ── 2.5 供应链校验：vendor 来源清单 + Rust 侧车新鲜度 ──
// 清单在 build/vendor-manifest.json（版本/来源/构建参数/许可/哈希），
// 哈希不符/清单缺失直接失败。换二进制必须人工更新清单来源字段。
step('校验 vendor 来源清单');
try {
  execSync(`"${process.execPath}" "${path.join(ROOT, 'build', 'check-vendor.mjs')}"`, { cwd: ROOT, stdio: 'inherit' });
} catch {
  fail('vendor 清单校验失败（来源/哈希不符，发布已阻断）');
}

// Rust 侧车：自动编译（方案 P0）。输入（源码/Cargo.toml/Cargo.lock）有变化才重编译，
// 缓存命中要求 exe 哈希与 build-info.json 一致——改源码忘编译不再可能静默出货。
step('编译 Rust 渲染侧车');
try {
  execSync(`"${process.execPath}" "${path.join(ROOT, 'build', 'build-render.mjs')}"`, { cwd: ROOT, stdio: 'inherit' });
} catch {
  fail('Rust 侧车编译失败（发布已阻断）');
}

// Rust 渲染侧车（默认后端，D3D11 硬件解码 + 软件回退）
const rustSrc = path.join(ROOT, 'vendor', 'rust-render', 'hx-render.exe');
if (!fs.existsSync(rustSrc)) fail('vendor/rust-render/hx-render.exe 不存在');
const rustDst = path.join(CANDIDATE_DIST, 'resources', 'rust-render');
fs.mkdirSync(rustDst, { recursive: true });
fs.copyFileSync(rustSrc, path.join(rustDst, 'hx-render.exe'));

// 第三方许可证声明随包（GPL/LGPL 组件必须随附归属声明）
{
  const src = path.join(ROOT, 'build', 'THIRD-PARTY-NOTICES.txt');
  const dst = path.join(CANDIDATE_DIST, 'resources', 'licenses');
  fs.mkdirSync(dst, { recursive: true });
  if (fs.existsSync(src)) {
    fs.copyFileSync(src, path.join(dst, 'THIRD-PARTY-NOTICES.txt'));
    console.log('  ✓ 已随附 THIRD-PARTY-NOTICES.txt');
  } else {
    console.log('  ⚠ build/THIRD-PARTY-NOTICES.txt 缺失（许可证声明未随包）');
  }
}

// ── 4.5 自动更新元数据（electron-updater 从 resources/app-update.yml 读取更新源）──
// electron-builder --prepackaged 不负责写 app-update.yml，这里显式生成。
// 源地址在 package.json build.publish；本地联调可用 HX_UPDATE_URL 覆盖。
step('生成自动更新元数据');
const publishCfg = Array.isArray(pkg.build?.publish) ? pkg.build.publish[0] : pkg.build?.publish;
const feedUrl = process.env.HX_UPDATE_URL || (publishCfg && publishCfg.url) || '';
if (!feedUrl) fail('package.json build.publish 未配置更新源 URL');
fs.writeFileSync(
  path.join(CANDIDATE_DIST, 'resources', 'app-update.yml'),
  `provider: generic\nurl: ${feedUrl}\nupdaterCacheDirName: huanxiang-player-updater\n`,
  'utf8'
);
console.log(`  ✓ app-update.yml → ${feedUrl}`);

const distSize = allFiles.reduce((a, p) => a + fs.statSync(p).size, 0) / 1024 / 1024;
console.log(`  ✓ 主程序 ${exeMB.toFixed(1)} MB`);
console.log(`  ✓ 文件数 ${allFiles.length + 1}`);
console.log(`  ✓ 总计 ${distSize.toFixed(1)} MB`);

// ── 5. NSIS（对候选目录打包；非零退出直接失败，不再吞错继续）──
step('electron-builder --prepackaged（候选包）');
const builderCmd = `npx electron-builder --win nsis --x64 --prepackaged "${CANDIDATE_DIST}" --publish never --config.directories.output="${CANDIDATE_RELEASE}"`;
const runBuilder = () => {
  // 测试钩子：人为模拟 builder 非零退出，验证「失败阻断发布」链路（HX_FORCE_BUILDER_FAIL=1）
  if (process.env.HX_FORCE_BUILDER_FAIL === '1') {
    fail('electron-builder 打包失败（HX_FORCE_BUILDER_FAIL=1 人为注入的测试失败）');
  }
  try {
    execSync(builderCmd, { cwd: ROOT, stdio: 'inherit', shell: true, maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    fail('electron-builder 打包失败（非零退出已阻断发布，不再继续校验产物）。上方是 builder 的原始报错。');
  }
};
runBuilder();

// ── 6. 校验候选安装包（失败重试一次；第二次仍非零或产物异常直接失败）──
step('校验候选安装包');
const setupPath = () => path.join(CANDIDATE_RELEASE, `HuanXiang-Player-Setup-${version}.exe`);
const setupOk = () => {
  const p = setupPath();
  if (!fs.existsSync(p)) return false;
  return fs.statSync(p).size / 1024 / 1024 >= 100;
};

if (!setupOk()) {
  console.log('  ⚠ 候选安装包缺失或过小，清理候选目录后重试一次...');
  fs.rmSync(CANDIDATE_RELEASE, { recursive: true, force: true });
  fs.mkdirSync(CANDIDATE_RELEASE, { recursive: true });
  runBuilder();
}

if (!setupOk()) {
  const p = setupPath();
  const mb = fs.existsSync(p) ? (fs.statSync(p).size / 1024 / 1024).toFixed(2) : '0';
  fail(`候选安装包异常（${mb} MB，重试后仍失败）— electron-builder 可能降级为分离模式`);
}

const setup = setupPath();
const setupMB = fs.statSync(setup).size / 1024 / 1024;
console.log(`  ✓ ${path.basename(setup)}  ${setupMB.toFixed(2)} MB`);

// ── 7. 候选安装包 SHA256（先算候选，不动根目录正式包）──
const CANDIDATE_SETUP = path.join(CANDIDATE_RELEASE, `幻响影音-安装包-${version}.exe`);
fs.copyFileSync(setup, CANDIDATE_SETUP);
const hash = crypto.createHash('sha256').update(fs.readFileSync(CANDIDATE_SETUP)).digest('hex').toUpperCase();
console.log(`  ✓ 候选安装包 SHA256 ${hash}（正式替换在自检通过后）`);

// ── 8. 静态自检（对候选目录；不过绝不晋级）──
// 根文档的版本号/SHA 同步推迟到晋级之后，避免构建失败时根文档指向不存在的交付物。
step('静态自检');
const staticChecks = [];
const addCheck = (name, fn) => {
  try {
    const r = fn();
    staticChecks.push({ name, ok: r === true, detail: r === true ? '' : String(r) });
  } catch (e) {
    staticChecks.push({ name, ok: false, detail: e.message.slice(0, 60) });
  }
};

addCheck('main.js 语法', () => {
  execSync(`"${process.execPath}" --check "${path.join(ROOT, 'src', 'main.js')}"`, { stdio: 'ignore' });
  return true;
});
addCheck('preload.js 语法', () => {
  execSync(`"${process.execPath}" --check "${path.join(ROOT, 'src', 'preload.js')}"`, { stdio: 'ignore' });
  return true;
});
addCheck('app.js 语法', () => {
  execSync(`"${process.execPath}" --check "${path.join(ROOT, 'src', 'ui', 'app.js')}"`, { stdio: 'ignore' });
  return true;
});
addCheck(includePython ? '候选 dist 含 Python 运行时（诊断包）' : '候选 dist 不含 Python 运行时（标准包）', () => {
  const has = fs.existsSync(path.join(CANDIDATE_DIST, 'resources', 'python', 'python.exe'));
  return includePython ? has : !has;
});
addCheck('候选 dist 含 mpv-core.py（诊断脚本）', () => fs.existsSync(path.join(CANDIDATE_DIST, 'resources', 'app', 'src', 'mpv-core.py')));
addCheck('候选 dist 含 LICENSE', () => fs.existsSync(path.join(CANDIDATE_DIST, 'resources', 'app', 'LICENSE')));
addCheck('候选 dist 含 electron-updater（生产依赖）', () => fs.existsSync(path.join(CANDIDATE_DIST, 'resources', 'app', 'node_modules', 'electron-updater', 'package.json')));
addCheck('候选 dist 未打入开发依赖 electron', () => !fs.existsSync(path.join(CANDIDATE_DIST, 'resources', 'app', 'node_modules', 'electron', 'package.json')));
addCheck('候选 dist 含 app-update.yml', () => fs.existsSync(path.join(CANDIDATE_DIST, 'resources', 'app-update.yml')));
addCheck('候选 release 含 latest.yml（自动更新清单）', () => fs.existsSync(path.join(CANDIDATE_RELEASE, 'latest.yml')));
addCheck('候选 release 含 blockmap（差分包）', () => fs.existsSync(path.join(CANDIDATE_RELEASE, `HuanXiang-Player-Setup-${version}.exe.blockmap`)));
addCheck('候选 dist 含 Rust 渲染内核', () => fs.existsSync(path.join(CANDIDATE_DIST, 'resources', 'rust-render', 'hx-render.exe')));
addCheck('候选 dist 含许可证声明', () => fs.existsSync(path.join(CANDIDATE_DIST, 'resources', 'licenses', 'THIRD-PARTY-NOTICES.txt')));
addCheck('候选安装包存在', () => fs.existsSync(CANDIDATE_SETUP));
addCheck('候选 dist 未误包安装包', () => {
  const bad = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/幻响影音-安装包.*\.exe$/.test(e.name)) bad.push(p);
    }
  };
  walk(CANDIDATE_DIST);
  return bad.length === 0 || `发现 ${bad.length} 个误包文件`;
});
// 测试钩子：人为让静态自检失败，验证晋级被阻断（HX_FORCE_STATIC_FAIL=1）
if (process.env.HX_FORCE_STATIC_FAIL === '1') {
  addCheck('注入的测试失败', () => 'HX_FORCE_STATIC_FAIL=1');
}

let staticFail = 0;
for (const c of staticChecks) {
  console.log(`  ${c.ok ? '✓' : '✗'} ${c.name}${c.detail ? `  (${c.detail})` : ''}`);
  if (!c.ok) staticFail++;
}
if (staticFail > 0) {
  fail(`${staticFail} 项静态自检未通过（正式 dist/release/安装包保持原样）`);
}

// ── 8.5 真机冒烟（候选包；静态检查证明不了「能播」）──
// HX_SKIP_SMOKE=1 可跳过（仅限无法开窗的环境，跳过会明确标注，视同未验证）
if (process.env.HX_SKIP_SMOKE === '1') {
  console.log('\n⚠ HX_SKIP_SMOKE=1：跳过真机冒烟（本次构建视为「未验证发布」）');
} else {
  step('真机冒烟（候选包）');
  try {
    execSync(`"${process.execPath}" "${path.join(ROOT, 'test', 'release-smoke.mjs')}" --dist "${CANDIDATE_DIST}"`, {
      cwd: ROOT, stdio: 'inherit', timeout: 150000,
    });
  } catch {
    fail('真机冒烟未通过（黑屏/无帧/无音轨/异常退出之一），正式产物保持上一版');
  }
}

// ── 9. 晋级：候选目录原子替换正式目录 ──
// 旧正式目录先改名为 .prev（可回滚），rename 同盘瞬时完成；
// 若中途失败用 rollbackPrev() 恢复。
step('晋级正式产物');
const prevDist = DIST_PARENT + '.prev';
const prevRelease = RELEASE + '.prev';
fs.rmSync(prevDist, { recursive: true, force: true });
fs.rmSync(prevRelease, { recursive: true, force: true });
const rollbackPrev = () => {
  try {
    // .prev 存在 = 旧正式目录已暂存：清掉已就位的新目录，把旧目录换回来。
    // （晋级中途失败时正式目录可能缺失，rmSync force 对不存在的路径是安全的）
    if (fs.existsSync(prevDist)) {
      fs.rmSync(DIST_PARENT, { recursive: true, force: true });
      fs.renameSync(prevDist, DIST_PARENT);
      console.error('↩ 已回滚 dist 到上一版');
    }
    if (fs.existsSync(prevRelease)) {
      fs.rmSync(RELEASE, { recursive: true, force: true });
      fs.renameSync(prevRelease, RELEASE);
      console.error('↩ 已回滚 release 到上一版');
    }
  } catch (e) {
    console.error('回滚正式目录失败:', e.message);
  }
};
try {
  if (fs.existsSync(DIST_PARENT)) fs.renameSync(DIST_PARENT, prevDist);
  if (fs.existsSync(RELEASE)) fs.renameSync(RELEASE, prevRelease);
  fs.renameSync(CANDIDATE_DIST_PARENT, DIST_PARENT);
  fs.renameSync(CANDIDATE_RELEASE, RELEASE);
} catch (e) {
  rollbackPrev();
  fail(`晋级失败: ${e.message}（已回滚到上一版正式目录）`);
}

// 根目录安装包（先验可写，被占用则用带版本号的备用名）
try {
  if (fs.existsSync(SETUP_OUT)) {
    const fd = fs.openSync(SETUP_OUT, 'r+');
    fs.closeSync(fd);
  }
} catch {
  const alt = path.join(ROOT, `幻响影音-安装包-${version}.exe`);
  console.log(`  目标名被占用，改用: ${path.basename(alt)}`);
  SETUP_OUT = alt;
}
const formalSetup = path.join(RELEASE, `幻响影音-安装包-${version}.exe`);
if (!fs.existsSync(formalSetup)) {
  rollbackPrev();
  fail('晋级后正式 release 中找不到安装包');
}
fs.copyFileSync(formalSetup, SETUP_OUT);
console.log(`  ✓ ${path.basename(SETUP_OUT)}  ${setupMB.toFixed(2)} MB`);

// ── 9.5 同步文档（晋级成功后才写，失败时根文档保持上一版）──
step('同步使用说明');
const docPath = path.join(ROOT, '使用说明.md');
let docBackup = null;
if (fs.existsSync(docPath)) {
  docBackup = fs.readFileSync(docPath, 'utf8');
  let doc = docBackup;
  doc = doc.replace(/版本 \*\*[\d.]+\*\*/g, `版本 **${version}**`);
  doc = doc.replace(/[0-9A-F]{64}/, hash);
  fs.writeFileSync(docPath, doc, 'utf8');
  console.log('  已同步版本号和 SHA256（根文档）');
}

// ── 9.6 最终 verify（对晋级后的正式产物 + 根文档复检；失败回滚目录与文档）──
step('最终 verify');
try {
  execSync(`"${process.execPath}" "${path.join(ROOT, 'verify.mjs')}"`, { cwd: ROOT, stdio: 'inherit' });
} catch {
  if (docBackup !== null) { try { fs.writeFileSync(docPath, docBackup, 'utf8'); } catch {} }
  rollbackPrev();
  fail('最终 verify 未通过（正式目录与根文档已回滚，根安装包恢复为上一版）');
}

// 全部通过：清理回滚点与暂存
fs.rmSync(prevDist, { recursive: true, force: true });
fs.rmSync(prevRelease, { recursive: true, force: true });
if (fs.existsSync(STASH)) fs.rmSync(STASH, { force: true });
console.log(`\n✅ 打包完成 v${version}（静态自检 + 最终 verify 全部通过）`);

// ── 10. 安装到已安装目录（仅显式 --install 时；发布流水线绝不自动装）──
if (process.argv.includes('--install')) {
  const installScript = path.join(ROOT, 'install.mjs');
  if (fs.existsSync(installScript)) {
    step('安装到已安装目录');
    try {
      // 用当前 Node 可执行文件，避免 PATH 里没有 node
      execSync(`"${process.execPath}" "${installScript}"`, { cwd: ROOT, stdio: 'inherit' });
    } catch (e) {
      console.error('  ⚠ 自动安装失败，请手动运行: node install.mjs');
      process.exitCode = 1;
    }
  }
} else {
  console.log('  未安装到本机（需要时装：node build.mjs --install 或 node install.mjs）');
}

console.log('');
