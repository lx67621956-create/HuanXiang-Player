/**
 * check-vendor.mjs — vendor 二进制来源清单校验（方案 P0「固化许可与来源证据」）
 *
 * 校验 build/vendor-manifest.json 里每个条目的 SHA-256 与真实文件一致；
 * 清单缺失、条目缺失、哈希不符、许可字段缺失 → 非零退出。
 *
 * 用法：
 *   node build/check-vendor.mjs            # 校验（build.mjs 会自动调用）
 *   node build/check-vendor.mjs --update   # 用当前文件哈希重写清单（需人工核对来源字段！）
 *
 * 注意：--update 只更新 sha256/size，不动 source/license 字段——
 * 换二进制必须人工改清单并说明来源，这是刻意的。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = path.join(ROOT, 'build', 'vendor-manifest.json');
const update = process.argv.includes('--update');

const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').toUpperCase();

if (!fs.existsSync(MANIFEST)) {
  console.error('❌ build/vendor-manifest.json 缺失 —— vendor 来源清单是发布必需项');
  process.exit(1);
}
const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
if (!entries.length) {
  console.error('❌ vendor 清单没有任何条目');
  process.exit(1);
}

let failed = 0;
let checked = 0;
for (const e of entries) {
  const label = e.file || '(未命名条目)';
  // 清单完整性：来源与许可必须明确写出（unverified 也是明确记录，允许但在输出里标注）
  if (!e.role || !e.license || !e.source) {
    console.error(`✗ ${label}: 清单缺 role/license/source 字段`);
    failed++;
    continue;
  }
  // 自研产物不做哈希钉扎（每次编译都会变），来源由 build-info.json 记录
  if (e.selfBuilt) {
    console.log(`✓ ${label}（自研产物，由 build-info.json 记录来源）`);
    continue;
  }
  const flags = [];
  if (/unverified/i.test(e.source || '')) flags.push('来源未核实');
  if (/unverified/i.test(e.buildArgs || '')) flags.push('构建参数未核实');

  // 目录型条目：校验 coreFiles
  if (e.coreFiles) {
    for (const cf of e.coreFiles) {
      const p = path.join(ROOT, cf.file);
      if (!fs.existsSync(p)) { console.error(`✗ ${cf.file}: 文件不存在`); failed++; continue; }
      checked++;
      if (update) { cf.sha256 = sha(p); continue; }
      const h = sha(p);
      if (!cf.sha256) { console.error(`✗ ${cf.file}: 清单未记录哈希`); failed++; }
      else if (h !== cf.sha256.toUpperCase()) { console.error(`✗ ${cf.file}: 哈希不匹配\n   清单 ${cf.sha256}\n   实际 ${h}`); failed++; }
    }
    if (!update) console.log(`✓ ${label} 核心文件哈希一致${flags.length ? '  [' + flags.join('、') + ']' : ''}`);
    continue;
  }

  const p = path.join(ROOT, e.file);
  if (!fs.existsSync(p)) { console.error(`✗ ${label}: 文件不存在`); failed++; continue; }
  checked++;
  const size = fs.statSync(p).size;
  if (update) {
    e.sha256 = sha(p);
    e.size = size;
    console.log(`↻ ${label} 哈希已更新 (${e.sha256})`);
    continue;
  }
  const h = sha(p);
  if (!e.sha256) { console.error(`✗ ${label}: 清单未记录哈希`); failed++; }
  else if (h !== e.sha256.toUpperCase()) {
    console.error(`✗ ${label}: 哈希不匹配\n   清单 ${e.sha256}\n   实际 ${h}\n   若确为有意换版：人工更新清单来源字段后运行 node build/check-vendor.mjs --update`);
    failed++;
  } else if (typeof e.size === 'number' && e.size !== size) {
    console.error(`✗ ${label}: 大小不匹配 清单 ${e.size} 实际 ${size}`);
    failed++;
  } else {
    console.log(`✓ ${label} 哈希一致${flags.length ? '  [' + flags.join('、') + ']' : ''}`);
  }
}

if (update) {
  manifest.generatedAt = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`\n✅ 清单已更新（${checked} 项），请 git diff 核对来源字段`);
  process.exit(0);
}

if (failed) {
  console.error(`\n❌ vendor 清单校验失败（${failed} 项）——发布已阻断`);
  process.exit(1);
}
console.log(`\n✅ vendor 清单校验通过（${checked} 项）`);
