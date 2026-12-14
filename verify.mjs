/**
 * verify.mjs — 交付物完整性自检
 *
 * 检查：版本一致性 / 安装包大小 / SHA256 / 文档同步 / dist 完整性
 * 用法：node verify.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const APP_NAME = 'HuanXiang Player';
const SETUP = path.join(ROOT, '幻响影音-安装包.exe');
const DIST = path.join(ROOT, 'dist', `${APP_NAME}-win32-x64`);
const DOC = path.join(ROOT, '使用说明.md');

const R = [];
const ok = (name, cond, detail = '') => R.push({ ok: !!cond, name, detail });
const MB = (n) => (n / 1024 / 1024).toFixed(2);
// 每项检查包异常兜底：文件缺失/JSON 损坏记为一条 ✗ 继续其余检查，而不是整份自检崩掉无报告
const check = (name, fn) => {
  try { fn(); } catch (e) { ok(name, false, String(e && e.message || e).slice(0, 80)); }
};

// ── 1. 版本一致性 ──
let rootPkg = null;
let version = '';
check('package.json 可读', () => {
  rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  version = rootPkg.version;
  ok('package.json 版本', /^\d+\.\d+\.\d+$/.test(version), version);
});

const distPkgPath = path.join(DIST, 'resources', 'app', 'package.json');
let distVer = null;
check('dist package.json 可读', () => {
  if (fs.existsSync(distPkgPath)) {
    distVer = JSON.parse(fs.readFileSync(distPkgPath, 'utf8')).version;
  }
});
ok('dist app 版本一致', distVer === version, `${distVer} vs ${version}`);

// ── 2. dist 完整性 ──
const mainExe = path.join(DIST, `${APP_NAME}.exe`);
ok('主程序存在', fs.existsSync(mainExe));
if (fs.existsSync(mainExe)) {
  const mb = fs.statSync(mainExe).size / 1024 / 1024;
  ok('主程序大小正常', mb > 150, `${mb.toFixed(1)} MB`);
}

const srcMain = path.join(DIST, 'resources', 'app', 'src', 'main.js');
ok('main.js 存在', fs.existsSync(srcMain));

const mpv = path.join(DIST, 'resources', 'mpv-full', 'mpv.exe');
ok('mpv 存在', fs.existsSync(mpv));
if (fs.existsSync(mpv)) {
  const mb = fs.statSync(mpv).size / 1024 / 1024;
  ok('mpv 大小正常', mb > 50, `${mb.toFixed(1)} MB`);
}

const rustRender = path.join(DIST, 'resources', 'rust-render', 'hx-render.exe');
ok('Rust 渲染内核存在', fs.existsSync(rustRender));
if (fs.existsSync(rustRender)) {
  const mb = fs.statSync(rustRender).size / 1024 / 1024;
  ok('Rust 渲染内核大小正常', mb > 0.5, `${mb.toFixed(1)} MB`);
}

const libmpv = path.join(DIST, 'resources', 'mpv', 'libmpv-2.dll');
ok('libmpv 存在', fs.existsSync(libmpv));
if (fs.existsSync(libmpv)) {
  const mb = fs.statSync(libmpv).size / 1024 / 1024;
  ok('libmpv 大小正常', mb > 10, `${mb.toFixed(1)} MB`);
}

let fileCount = 0;
const walk = (d) => {
  if (!fs.existsSync(d)) return;
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else fileCount++;
  }
};
walk(DIST);
ok('dist 文件数', fileCount > 80, `${fileCount} 个`);

// ── 3. 安装包 ──
ok('安装包存在', fs.existsSync(SETUP));
let sha = '';
check('安装包哈希与 PE 头', () => {
  if (fs.existsSync(SETUP)) {
    const size = fs.statSync(SETUP).size;
    ok('安装包大小', size / 1024 / 1024 > 100, `${MB(size)} MB`);
    sha = crypto.createHash('sha256').update(fs.readFileSync(SETUP)).digest('hex').toUpperCase();
    // MZ 头
    const fd = fs.openSync(SETUP, 'r');
    try {
      const buf = Buffer.alloc(2);
      fs.readSync(fd, buf, 0, 2, 0);
      ok('PE 头有效', buf.toString('ascii') === 'MZ', buf.toString('ascii'));
    } finally {
      fs.closeSync(fd);
    }
  }
});

// ── 4. 文档同步（根文档 + dist 内副本都要查，副本滞后一版也要报出来）──
check('根文档同步', () => {
  if (fs.existsSync(DOC)) {
    const doc = fs.readFileSync(DOC, 'utf8');
    ok('文档版本已同步', doc.includes(`版本 **${version}**`), version);
    ok('文档 SHA 已同步', sha ? doc.includes(sha) : true, sha ? sha.slice(0, 16) + '...' : '');
  } else {
    ok('使用说明存在', false);
  }
});
check('dist 内文档同步', () => {
  const distDoc = path.join(DIST, 'resources', 'app', '使用说明.md');
  if (!fs.existsSync(distDoc)) {
    ok('dist 内使用说明存在', false, distDoc);
    return;
  }
  const doc = fs.readFileSync(distDoc, 'utf8');
  // 版本号必须与当前版一致；SHA 行在安装包内是说明文字（哈希打包后才有、进不了 NSIS 副本），不查等值
  ok('dist 文档版本已同步', doc.includes(`版本 **${version}**`), version);
  ok('dist 文档 SHA 说明', doc.includes('安装包 SHA 以根目录') || (sha ? doc.includes(sha) : true), '以根目录为准');
});

// ── 5. 报告 ──
const passed = R.filter((x) => x.ok).length;
console.log('\n═══ 交付物自检 v' + version + ' ═══\n');
for (const x of R) {
  console.log(`[${x.ok ? '✓' : '✗'}] ${x.name}${x.detail ? `  (${x.detail})` : ''}`);
}
console.log('\n' + '─'.repeat(46));
console.log(`${passed}/${R.length} 通过`);

if (passed < R.length) {
  console.log('\n❌ 交付物有异常，请运行 node build.mjs 重新打包\n');
  process.exit(1);
}
console.log(`\n✅ 交付物完整，可以分发\n`);
if (sha) console.log(`SHA256: ${sha}\n`);
