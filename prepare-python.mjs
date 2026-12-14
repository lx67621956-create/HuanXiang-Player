/**
 * prepare-python.mjs —— 把精简 Python 运行时准备到 vendor/python-embed/
 *
 * v14 架构用 Python 跑 libmpv 渲染服务，安装包必须自带 Python。
 * 复制策略：完整标准库（排除 test/site-packages 等大目录）+ numpy。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SRC = process.env.HX_PY_SRC || 'C:\\Python312';
const DST = path.join(ROOT, 'vendor', 'python-embed');

// Lib 下排除的目录
const SKIP_DIRS = new Set([
  'site-packages', 'test', '__pycache__', 'ensurepip', 'idlelib',
  'tkinter', 'lib2to3', 'venv', 'pydoc_data', 'turtledemo', 'distutils',
]);

function copyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
}

function copyDir(src, dst, dirFilter, fileFilter) {
  if (!fs.existsSync(src)) return 0;
  let n = 0;
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (dirFilter && !dirFilter(e.name)) continue;
      n += copyDir(path.join(src, e.name), path.join(dst, e.name), dirFilter, fileFilter);
    } else {
      if (fileFilter && !fileFilter(e.name)) continue;
      copyFile(path.join(src, e.name), path.join(dst, e.name));
      n++;
    }
  }
  return n;
}

console.log('=== 准备精简 Python 运行时 ===');
console.log(`  源: ${SRC}`);

if (!fs.existsSync(SRC)) {
  console.error(`源 Python 不存在: ${SRC}`);
  process.exit(1);
}

fs.rmSync(DST, { recursive: true, force: true });
fs.mkdirSync(DST, { recursive: true });

// 1. 核心
let core = 0;
for (const f of ['python.exe', 'python312.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']) {
  const p = path.join(SRC, f);
  if (fs.existsSync(p)) { copyFile(p, path.join(DST, f)); core++; }
}
console.log(`  核心: ${core} 个文件`);

// 2. DLLs（扩展模块）
const dllCount = copyDir(path.join(SRC, 'DLLs'), path.join(DST, 'DLLs'),
  null, (name) => !/^(_test|xxlimited)/.test(name));
console.log(`  DLLs: ${dllCount} 个文件`);

// 3. Lib：完整标准库，排除大目录
const libCount = copyDir(path.join(SRC, 'Lib'), path.join(DST, 'Lib'),
  (name) => !SKIP_DIRS.has(name),
  (name) => !/\.pyc$/.test(name) || true);   // 保留 pyc（加速启动）
console.log(`  Lib: ${libCount} 个文件`);

// 4. numpy（唯一需要的第三方包）
const npSrc = path.join(SRC, 'Lib', 'site-packages', 'numpy');
if (fs.existsSync(npSrc)) {
  const n = copyDir(npSrc, path.join(DST, 'Lib', 'site-packages', 'numpy'),
    (name) => !/^(tests?|__pycache__|distutils|f2py)$/.test(name));
  console.log(`  numpy: ${n} 个文件`);
  for (const libs of ['numpy.libs']) {
    const p = path.join(SRC, 'Lib', 'site-packages', libs);
    if (fs.existsSync(p)) {
      const c = copyDir(p, path.join(DST, 'Lib', 'site-packages', libs));
      console.log(`  ${libs}: ${c} 个文件`);
    }
  }
} else {
  console.log('  numpy: 未找到');
}

// 5. 统计
let total = 0; let files = 0;
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else { total += fs.statSync(p).size; files++; }
  }
};
walk(DST);
console.log(`\n  ${files} 个文件, ${(total / 1024 / 1024).toFixed(1)} MB`);

// 6. 验证（用打包后的相对结构运行）
console.log('\n=== 验证 ===');
const env = {
  ...process.env,
  PYTHONHOME: DST,
  PYTHONPATH: path.join(DST, 'Lib'),
  PYTHONDONTWRITEBYTECODE: '1',
};
try {
  const out = execFileSync(path.join(DST, 'python.exe'),
    ['-c', 'import sys, json, ctypes, numpy; print("py", sys.version.split()[0], "numpy", numpy.__version__)'],
    { encoding: 'utf8', timeout: 40000, env });
  console.log('  ' + out.trim());
  console.log('  ✅ 可用');
} catch (e) {
  console.log('  ❌ 失败:', String(e.message).slice(0, 200));
  if (e.stderr) console.log(String(e.stderr).slice(0, 600));
  process.exit(1);
}
