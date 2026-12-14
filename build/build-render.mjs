/**
 * build-render.mjs — 编译 Rust 渲染侧车并落到 vendor（方案 P0「自动编译侧车」）
 *
 * 为什么需要：之前 build.mjs 只比较 main.rs 与 hx-render.exe 的 mtime，
 * 依赖/工具链/链接库变化完全漏检，改源码忘编译就静默打旧内核。
 *
 * 行为：
 *   1. cargo build --release --locked（锁定 Cargo.lock，依赖变化即失败而非静默升级）
 *   2. 用本次 target 目录的输出覆盖 vendor/rust-render/hx-render.exe
 *   3. 记录源码哈希 + 二进制哈希到 vendor/rust-render/build-info.json
 *
 * 环境：
 *   CARGO_TARGET_DIR（默认：ASCII 项目路径用 native/hx-render/target，含中文等非 ASCII 路径时用系统临时目录）
 *   RUSTFLAGS（默认 -L native=<vendor/mpv 或 ASCII 临时链接目录>，指向 libmpv 导入库）
 *   找不到 cargo 时：若 vendor 已有 exe 且设置 HX_ALLOW_PRECOMPILED=1 则跳过编译（开发机便利），
 *   否则失败——发布构建必须真编译。
 *
 * 用法：node build/build-render.mjs [--check]
 *   --check 只比较源码/依赖哈希与上次构建记录，不一致时非零退出（不编译）
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'native', 'hx-render');
const SRC_MAIN = path.join(SRC_DIR, 'src', 'main.rs');
const CARGO_TOML = path.join(SRC_DIR, 'Cargo.toml');
const CARGO_LOCK = path.join(SRC_DIR, 'Cargo.lock');
const OUT_EXE = path.join(ROOT, 'vendor', 'rust-render', 'hx-render.exe');
const BUILD_INFO = path.join(ROOT, 'vendor', 'rust-render', 'build-info.json');
const checkOnly = process.argv.includes('--check');

const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// 参与构建的全部输入（源码 + manifest + lock）
function inputHashes() {
  const files = [SRC_MAIN, CARGO_TOML, CARGO_LOCK].filter((p) => fs.existsSync(p));
  // src 下其他 .rs 也纳入（以后拆模块不用改这里）
  const walkRs = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walkRs(p);
      else if (e.name.endsWith('.rs')) files.push(p);
    }
  };
  walkRs(path.join(SRC_DIR, 'src'));
  const out = {};
  for (const f of [...new Set(files)]) out[path.relative(ROOT, f).replace(/\\/g, '/')] = sha(f);
  return out;
}

const inputs = inputHashes();

if (!fs.existsSync(CARGO_LOCK)) {
  console.error('❌ native/hx-render/Cargo.lock 缺失 —— 没有锁文件无法复现构建');
  process.exit(1);
}

if (checkOnly) {
  // 只检查：上次构建记录存在且输入哈希一致
  let info = null;
  try { info = JSON.parse(fs.readFileSync(BUILD_INFO, 'utf8')); } catch {}
  if (!info || !info.inputs) {
    console.error('✗ 没有 build-info.json —— 无法确认 vendor 里的 exe 来自当前源码，请先编译');
    process.exit(1);
  }
  const drift = Object.keys(inputs).filter((k) => info.inputs[k] !== inputs[k]);
  const removed = Object.keys(info.inputs).filter((k) => !(k in inputs));
  if (drift.length || removed.length) {
    console.error(`✗ Rust 构建输入已变化（变更 ${drift.length}，删除 ${removed.length}），vendor exe 是旧的`);
    for (const k of drift.slice(0, 5)) console.error(`   ${k}`);
    process.exit(1);
  }
  if (!fs.existsSync(OUT_EXE)) {
    console.error('✗ vendor/rust-render/hx-render.exe 不存在');
    process.exit(1);
  }
  const exeHash = sha(OUT_EXE);
  if (info.exeSha256 && info.exeSha256 !== exeHash) {
    console.error('✗ vendor 里 exe 的哈希与上次构建记录不一致（被替换过？）');
    process.exit(1);
  }
  console.log('✓ Rust 侧车与当前源码一致（缓存命中）');
  process.exit(0);
}

// ── 正式编译 ──
let cargoOk = true;
try {
  execFileSync('cargo', ['--version'], { stdio: 'ignore', windowsHide: true });
} catch { cargoOk = false; }

if (!cargoOk) {
  if (fs.existsSync(OUT_EXE) && process.env.HX_ALLOW_PRECOMPILED === '1') {
    console.log('⚠ 未找到 cargo，HX_ALLOW_PRECOMPILED=1 → 使用已有 vendor/rust-render/hx-render.exe（仅限开发机）');
    process.exit(0);
  }
  console.error('❌ 未找到 cargo 且未允许预编译产物 —— 发布构建必须在本机编译 Rust 侧车');
  process.exit(1);
}

const isAsciiPath = (p) => /^[\x20-\x7E]*$/.test(p);
// 含非 ASCII 字符的项目路径下，mingw 链接器无法打开输出文件，目标目录与
// 导入库都改放到 ASCII 临时目录。
const targetDir = process.env.CARGO_TARGET_DIR || (isAsciiPath(ROOT)
  ? path.join(ROOT, 'native', 'hx-render', 'target')
  : path.join(os.tmpdir(), 'hx-rust-target'));
let linkDir = path.join(ROOT, 'vendor', 'mpv');
if (!isAsciiPath(ROOT)) {
  linkDir = process.env.HX_RUST_LINK_DIR || path.join(os.tmpdir(), 'hx-rust-deps');
  fs.mkdirSync(linkDir, { recursive: true });
  const importLib = path.join(ROOT, 'vendor', 'mpv', 'libmpv.dll.a');
  if (fs.existsSync(importLib)) fs.copyFileSync(importLib, path.join(linkDir, 'libmpv.dll.a'));
}
const flagPath = linkDir.replace(/\\/g, '/');
const rustflags = process.env.RUSTFLAGS || (/\s/.test(flagPath)
  ? `-L "native=${flagPath}"`
  : `-L native=${flagPath}`);
console.log(`▸ cargo build --release --locked（target: ${targetDir}）`);
try {
  execFileSync('cargo', ['build', '--release', '--locked', '--manifest-path', CARGO_TOML], {
    cwd: SRC_DIR,
    stdio: 'inherit',
    windowsHide: true,
    env: { ...process.env, CARGO_TARGET_DIR: targetDir, RUSTFLAGS: rustflags },
  });
} catch {
  console.error('❌ cargo build 失败（依赖或链接库问题，见上方输出）');
  process.exit(1);
}

const built = path.join(targetDir, 'release', 'hx-render.exe');
if (!fs.existsSync(built)) {
  console.error(`❌ 编译产物不存在: ${built}`);
  process.exit(1);
}
fs.mkdirSync(path.dirname(OUT_EXE), { recursive: true });
fs.copyFileSync(built, OUT_EXE);
const exeSha256 = sha(OUT_EXE);
const size = fs.statSync(OUT_EXE).size;
fs.writeFileSync(BUILD_INFO, JSON.stringify({
  builtAt: new Date().toISOString(),
  inputs,
  exeSha256,
  size,
  targetDir,
  rustflags,
}, null, 2) + '\n', 'utf8');
console.log(`✓ 已编译并更新 vendor/rust-render/hx-render.exe (${(size / 1024 / 1024).toFixed(2)} MB, sha ${exeSha256.slice(0, 16)}…)`);
