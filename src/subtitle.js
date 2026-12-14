/**
 * subtitle.js — 智能字幕：解析、翻译、语音识别
 *
 * 翻译 / 识别都走 OpenAI 兼容接口，密钥由用户自己填（见 settings.ai）。
 * 不内置任何密钥，也不会上传到第三方（除了用户自己配置的那个地址）。
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

// ── 时间工具 ────────────────────────────────────────────────────────────
function srtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.round((sec - Math.floor(sec)) * 1000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:` +
         `${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

function parseTime(t) {
  const m = String(t).trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/);
  if (!m) return 0;
  const frac = m[4];
  // SRT 用毫秒(3位)，ASS 用厘秒(2位)
  const f = frac.length >= 3 ? (+frac) / 1000 : (+frac) / 100;
  return (+m[1]) * 3600 + (+m[2]) * 60 + (+m[3]) + f;
}

// ── SRT 解析 / 生成 ─────────────────────────────────────────────────────
function parseSRT(text) {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const blocks = clean.split(/\n{2,}/);
  const out = [];
  for (const b of blocks) {
    const lines = b.split('\n').filter((l) => l.trim() !== '');
    if (!lines.length) continue;
    let i = 0;
    // 可选序号行
    if (/^\d+$/.test(lines[0].trim())) i = 1;
    if (i >= lines.length) continue;
    const tm = lines[i].match(/(\d+:\d+:\d+[,.]\d+)\s*-->\s*(\d+:\d+:\d+[,.]\d+)/);
    if (!tm) continue;
    const start = parseTime(tm[1]);
    const end = parseTime(tm[2]);
    const body = lines.slice(i + 1).join('\n').trim();
    if (body) out.push({ start, end, text: body });
  }
  return out;
}

function buildSRT(entries) {
  // 过滤空洞（取消时未完成条目为 undefined）与无效条目，避免读 e.start 抛 TypeError
  const valid = (entries || []).filter((e) => e && Number.isFinite(e.start) && Number.isFinite(e.end));
  return valid.map((e, i) => {
    const text = Array.isArray(e.lines) ? e.lines.join('\n') : e.text;
    return `${i + 1}\n${srtTime(e.start)} --> ${srtTime(e.end)}\n${text}\n`;
  }).join('\n');
}

// ── ASS/SSA 解析（取 Dialogue 行）───────────────────────────────────────
/** 生成 LRC 歌词文件内容 */
function buildLRC(entries, title) {
  const t = (sec) => {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    const ss = (s % 60);
    return `[${String(m).padStart(2, '0')}:${ss.toFixed(2).padStart(5, '0')}]`;
  };
  // LRC 标签：老播放器对非 ASCII 的 [ti:] 兼容性差，但主流播放器（mpv/Foobar/网易云）都支持 UTF-8
  // 这里保留中文标题，同时确保文件本身无 BOM（有 BOM 会导致部分播放器解析失败）
  const cleanTitle = String(title || '').replace(/[\r\n\[\]]/g, ' ').trim();
  const lines = [`[ti:${cleanTitle}]`, '[ar:]', '[al:]', '[by:幻响影音]', '[offset:0]'];
  for (const e of entries) {
    const text = String(e.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    lines.push(t(e.start) + text);
  }
  return lines.join('\n') + '\n';
}

function parseASS(text) {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const lines = clean.split('\n');
  const out = [];
  let fmt = null;
  for (const raw of lines) {
    const line = raw.trim();
    if (/^Format\s*:/i.test(line) && !fmt) {
      fmt = line.split(':').slice(1).join(':').split(',').map((s) => s.trim().toLowerCase());
      continue;
    }
    if (!/^Dialogue\s*:/i.test(line)) continue;
    if (!fmt) fmt = ['layer', 'start', 'end', 'style', 'name',
                     'marginl', 'marginr', 'marginv', 'effect', 'text'];
    const payload = line.split(':').slice(1).join(':');
    const parts = payload.split(',');
    // text 是最后一个字段，可能含逗号
    const head = parts.slice(0, fmt.length - 1);
    const tail = parts.slice(fmt.length - 1).join(',');
    const rec = {};
    fmt.forEach((k, i) => { rec[k] = i === fmt.length - 1 ? tail : (head[i] ?? '').trim(); });
    const start = parseTime(rec.start);
    const end = parseTime(rec.end);
    const body = String(rec.text || '')
      .replace(/\{[^}]*\}/g, '')      // 去样式标记
      .replace(/\\N|\\n/g, '\n')
      .trim();
    if (body) out.push({ start, end, text: body });
  }
  return out;
}

// ── 读取字幕文件（自动识别格式）─────────────────────────────────────────
function readSubtitle(fp) {
  const raw = fs.readFileSync(fp, 'utf8');
  const ext = path.extname(fp).toLowerCase();
  if (ext === '.ass' || ext === '.ssa' || /^\[Script Info\]/i.test(raw.slice(0, 200))) {
    const items = parseASS(raw);
    if (items.length) return { items, kind: 'ass' };
  }
  return { items: parseSRT(raw), kind: 'srt' };
}

// ── LLM 调用（OpenAI 兼容 chat/completions）─────────────────────────────
async function chatJSON(ai, messages, { timeoutMs = 120000, temperature = 0.2, signal } = {}) {
  const url = ai.baseURL.replace(/\/+$/, '') + '/chat/completions';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  // 外部取消信号（用户点取消）与超时合并：任一触发都中止在飞请求
  const onExt = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onExt, { once: true });
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${ai.apiKey}`,
      },
      body: JSON.stringify({
        model: ai.model,
        temperature,
        messages,
      }),
      signal: ctrl.signal,
    });
    const txt = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${txt.slice(0, 300)}`);
    }
    let data;
    try { data = JSON.parse(txt); } catch { throw new Error('接口返回非 JSON：' + txt.slice(0, 200)); }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') throw new Error('接口返回缺少 choices[0].message.content');
    return content;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExt);
  }
}

/** 从模型回复里稳健地抽出 JSON 数组 */
function extractJSONArray(s) {
  if (!s) return null;
  let t = s.trim();
  // 去掉 ```json 围栏
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = t.indexOf('[');
  const b = t.lastIndexOf(']');
  if (a >= 0 && b > a) t = t.slice(a, b + 1);
  try {
    const v = JSON.parse(t);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * 翻译字幕条目
 * @returns 新条目数组（若 bilingual，则原文+译文两行）
 *
 * 性能策略：
 *   - 批次并发执行（默认 4 并发），避免长视频串行等太久
 *   - 每批失败自动重试 3 次（指数退避）
 *   - 单批彻底失败不中断整体，该批保留原文并记录
 *   - 通过 cache 对象支持断点续传：已翻译的批次直接复用
 */
async function translateItems(items, ai, onProgress, opts = {}) {
  if (!ai.apiKey) throw new Error('未配置 API Key');
  const batchSize = Math.max(1, Math.min(60, ai.maxBatch || 30));
  const target = ai.targetLang || '简体中文';
  const result = new Array(items.length);

  const concurrency = Math.max(1, Math.min(8, opts.concurrency || 4));
  const maxRetries = Math.max(0, Math.min(5, opts.maxRetries ?? 3));
  const cache = opts.cache || null;          // { [batchIndex]: [译文...] }
  const cacheOut = opts.cacheOut || null;    // 用于回写缓存的容器
  const onBatchDone = opts.onBatchDone || null;

  // 切分批次
  const batches = [];
  for (let i = 0; i < items.length; i += batchSize) {
    batches.push({ start: i, slice: items.slice(i, i + batchSize) });
  }

  let done = 0;
  const failed = [];
  let lastErr = null;

  const sys = `你是专业的字幕翻译。把下面带编号的字幕逐条翻译成${target}。
要求：
1. 只输出 JSON 数组，形如 [{"i":1,"t":"译文"}]，不要任何解释或 Markdown 围栏。
2. 编号 i 必须与输入一一对应，不可遗漏、不可合并、不可拆分。
3. 保持口语化、简洁，符合字幕阅读习惯；不要添加标点以外的内容。
4. 人名/术语保留原文或采用常见译名。`;

  // 翻译单个批次，带重试
  async function doBatch(b, bi) {
    const i = b.start;
    const slice = b.slice;

    // 断点续传：命中缓存直接复用
    // 注意：不能只看长度。某一批可能"部分成功"（有的条目译文为空字符串），
    // 这种残缺缓存如果被当成命中，会永远返回空译文（实测：3 条只翻出 1 条后
    // 缓存住，之后每次都是 1 条）。所以要求所有条目都有非空译文才算命中。
    const cacheHit = cache
      && Array.isArray(cache[bi])
      && cache[bi].length === slice.length
      && cache[bi].every((t) => typeof t === 'string' && t.trim().length > 0);
    if (cacheHit) {
      slice.forEach((it, k) => {
        const tr = cache[bi][k];
        const src = items[i + k];
        result[i + k] = {
          start: src.start,
          end: src.end,
          text: tr ? (ai.bilingual ? `${src.text}\n${tr}` : tr) : src.text,
          translated: !!tr,
        };
      });
      return { ok: true, cached: true };
    }

    const numbered = slice
      .map((it, k) => `${i + k + 1}\t${it.text.replace(/\n/g, ' ')}`)
      .join('\n');

    let arr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // 重试前先查取消：取消后不再空转重试（每次退避后还会再查已在循环顶）
      if (opts.shouldCancel && opts.shouldCancel()) { cancelled = true; break; }
      try {
        const sysMsg = attempt === 0
          ? sys
          : sys + '\n注意：上次回复不是合法 JSON，这次只能输出 JSON 数组本身。';
        const out = await chatJSON(ai, [
          { role: 'system', content: sysMsg },
          { role: 'user', content: numbered },
        ], { temperature: attempt === 0 ? 0.2 : 0 });
        arr = extractJSONArray(out);
        if (arr) break;
      } catch (e) {
        lastErr = e;
        // 最后一轮不再等
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 500 * Math.pow(2, attempt)));
        }
      }
    }

    if (!arr) {
      // 该批失败：保留原文，记录但不中断
      slice.forEach((it, k) => {
        const src = items[i + k];
        result[i + k] = {
          start: src.start, end: src.end, text: src.text, translated: false,
        };
      });
      return { ok: false, error: lastErr ? lastErr.message : '模型未返回 JSON' };
    }

    const map = new Map();
    for (const o of arr) {
      const idx = Number(o.i ?? o.index ?? o.id);
      const t = o.t ?? o.text ?? o.translation ?? o.zh;
      if (Number.isFinite(idx) && typeof t === 'string') map.set(idx, t);
    }

    const trArr = [];
    slice.forEach((it, k) => {
      const n = i + k + 1;
      const tr = map.get(n);
      const src = items[i + k];
      trArr.push(tr || '');
      result[i + k] = {
        start: src.start,
        end: src.end,
        text: tr
          ? (ai.bilingual ? `${src.text}\n${tr}` : tr)
          : src.text,
        translated: !!tr,
      };
    });

    // 回写缓存（断点续传用）
    if (cacheOut) cacheOut[bi] = trArr;
    return { ok: true, cached: false };
  }

  // 并发调度：固定 concurrency 个 worker 取任务
  let cursor = 0;
  let cancelled = false;
  async function worker() {
    while (true) {
      if (opts.shouldCancel && opts.shouldCancel()) { cancelled = true; return; }
      const bi = cursor++;
      if (bi >= batches.length) return;
      const b = batches[bi];
      const r = await doBatch(b, bi);
      done += b.slice.length;
      if (!r.ok) failed.push({ batch: bi, error: r.error });
      if (onProgress) {
        onProgress(Math.min(items.length, done), items.length, {
          batch: bi + 1, totalBatches: batches.length, failed: failed.length,
        });
      }
      if (onBatchDone) {
        onBatchDone({ batch: bi, ok: r.ok, cached: r.cached, result, failed });
      }
    }
  }

  const workers = [];
  const n = Math.min(concurrency, batches.length);
  for (let i = 0; i < n; i++) workers.push(worker());
  await Promise.all(workers);

  // 用户取消：仍然返回数组（保持调用方结构一致），额外挂 cancelled 标记
  if (cancelled) {
    if (result.__proto__ === Array.prototype) {
      result.cancelled = true;
      result.done = done;
      result.failedBatches = failed.length;
    }
    return result;
  }

  // 全部失败才算真失败
  if (failed.length === batches.length && batches.length > 0) {
    throw new Error(`翻译失败：${lastErr ? lastErr.message : '模型未返回有效内容'}`);
  }

  // 部分失败时把信息挂到返回值上
  if (failed.length > 0 && result.__proto__ === Array.prototype) {
    result.partialFailure = failed.length;
    result.totalBatches = batches.length;
  }

  return result;
}

// ── 语音识别（OpenAI 兼容 /audio/transcriptions）───────────────────────
async function transcribe(audioPath, ai, { timeoutMs = 600000, language, signal } = {}) {
  if (!ai.apiKey) throw new Error('未配置 API Key');
  const base = String(ai.baseURL || '').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) {
    throw new Error(`API 地址无效：${base || '(空)'}\n请在「设置 → 智能字幕」填写完整的 baseURL，例如 https://api.openai.com/v1`);
  }

  // DeepSeek 走独立接口 /tools/asr（不支持 /audio/transcriptions）
  if (/deepseek\.com/i.test(base)) {
    return transcribeDeepSeek(audioPath, ai, timeoutMs, base);
  }

  const url = base + '/audio/transcriptions';
  const buf = fs.readFileSync(audioPath);

  // 是否用 verbose_json：Groq 不支持 response_format=srt（只认 json/text/verbose_json），
  // 用 srt 会返回 400 invalid_response_format。这里按 baseURL 判断服务商：
  //   groq.com        -> verbose_json（返回 segments，再自己转 SRT）
  //   api.deepseek.com-> 另走 /tools/asr（在下方单独分支）
  //   其他（OpenAI 等）-> 保持 srt（若也报 400，下方会自动退回 verbose_json）
  const isGroq = /groq\.com/i.test(base);
  const isDeepSeek = /deepseek\.com/i.test(base);
  const wantVerbose = isGroq || isDeepSeek;

  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'audio/mpeg' }), path.basename(audioPath));
  form.append('model', ai.transcribeModel || 'whisper-1');
  form.append('response_format', wantVerbose ? 'verbose_json' : 'srt');
  if (wantVerbose) form.append('timestamp_granularities[]', 'segment');
  if (language && !isDeepSeek) form.append('language', language);  // DeepSeek ASR 自动检测语种，不接受 language

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onExt = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) ctrl.abort();
    else signal.addEventListener('abort', onExt, { once: true });
  }
  try {
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${ai.apiKey}` },
        body: form,
        signal: ctrl.signal,
      });
    } catch (e) {
      // fetch 自身失败时 e.message 只有 "fetch failed"，真正原因在 e.cause 里。
      // 不把它挖出来，用户只会看到「识别失败」，完全无法定位。
      const code = (e && e.cause && (e.cause.code || e.cause.errno)) || '';
      const msg = (e && e.cause && e.cause.message) || e.message || String(e);
      if (e.name === 'AbortError') {
        throw new Error(`连接 AI 服务超时（${Math.round(timeoutMs / 1000)} 秒）\n地址：${url}`);
      }
      if (code === 'ECONNREFUSED' || /ECONNREFUSED/.test(msg)) {
        throw new Error(
          `无法连接 AI 服务：${base}\n` +
          `该地址没有服务在监听（连接被拒绝）。\n` +
          `请检查「设置 → 智能字幕」的 API 地址是否正确、服务是否已启动。`
        );
      }
      if (code === 'ENOTFOUND' || /ENOTFOUND|getaddrinfo/.test(msg)) {
        throw new Error(`域名解析失败：${base}\n请检查网络或 API 地址拼写。`);
      }
      if (code === 'ETIMEDOUT' || /ETIMEDOUT/.test(msg)) {
        throw new Error(`连接超时：${base}\n可能是网络被拦截，或服务地址不可达。`);
      }
      throw new Error(`连接 AI 服务失败：${msg}${code ? ` (${code})` : ''}\n地址：${url}`);
    }

    const txt = await res.text();
    if (!res.ok) {
      // 把常见状态码翻成人话，否则用户只看到「HTTP 404」不知道要改什么
      const brief = txt.slice(0, 300);
      if (res.status === 401 || res.status === 403) {
        throw new Error(`API Key 被拒绝（HTTP ${res.status}）\n请在「设置 → 智能字幕」重新填写 Key。\n${brief}`);
      }
      if (res.status === 404) {
        throw new Error(
          `接口不存在（HTTP 404）：${url}\n` +
          `很可能这个服务不支持语音识别（/audio/transcriptions）。\n` +
          `OpenAI 兼容服务里支持该接口的有：Groq、OpenAI、硅基流动等。`
        );
      }
      if (res.status === 400 && wantVerbose) {
        // 某些服务连 verbose_json 都不支持，退回纯 text（无时间戳，
        // 生成的是整段平铺字幕）
        throw new Error(`该服务不支持 verbose_json（HTTP 400）\n接口：${url}\n${txt.slice(0, 300)}`);
      }
      if (res.status === 413) {
        throw new Error(`音频文件过大（HTTP 413）\n请调小分段长度后重试。`);
      }
      if (res.status === 429) {
        throw new Error(`请求过于频繁或额度用尽（HTTP 429）\n${brief}`);
      }
      throw new Error(`AI 服务返回错误 HTTP ${res.status}\n接口：${url}\n${brief}`);
    }
    // verbose_json -> 自己拼 SRT（Groq 不支持 response_format=srt）
    if (wantVerbose) {
      let j;
      try { j = JSON.parse(txt); } catch {
        throw new Error("识别结果不是 JSON：" + txt.slice(0, 200));
      }
      const segs = j.segments || [];
      if (segs.length) {
        return segs.map((s, i) => {
          const start = srtTime(Number(s.start) || 0);
          const end = srtTime(Number(s.end) || 0);
          const text = String(s.text || "").trim();
          return `${i + 1}\n${start} --> ${end}\n${text}\n`;
        }).join("\n");
      }
      // 没有 segments（如 DeepSeek 只返回 text+duration_ms）：整段平铺成一条
      const text = String(j.text || "").trim();
      if (!text) throw new Error("识别结果为空（没有文字也没有 segments）");
      const durMs = Number(j.duration_ms) || 0;
      return `1\n${srtTime(0)} --> ${srtTime(durMs / 1000)}\n${text}\n`;
    }
    return txt;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExt);
  }
}

// ── DeepSeek 独立 ASR 接口（/v1/tools/asr）────────────────────────────
// DeepSeek ASR 不是 OpenAI 兼容路径：接口 /tools/asr、只认 WAV/Ogg、
// 返回 {text, duration_ms} 无时间戳。mp3 需先用 mpv 转成 16-bit WAV。
async function transcribeDeepSeek(audioPath, ai, timeoutMs, base) {
  const wavPath = audioPath.replace(/\.[^.]+$/, "") + "-ds.wav";
  const mpv = process.env.HX_MPV_EXE || "mpv";
  await new Promise((resolve, reject) => {
    const p = spawn(mpv, [audioPath, `--o=${wavPath}`, "--no-video", "--oac=pcm_s16le",
      "--of=wav", "--no-terminal", "--msg-level=all=error"], { windowsHide: true, stdio: "ignore" });
    p.on("error", reject);
    p.on("exit", (code) => {
      if (code === 0 && fs.existsSync(wavPath) && fs.statSync(wavPath).size > 44) resolve();
      else reject(new Error(`DeepSeek ASR 转 WAV 失败（退出码 ${code}）`));
    });
  });
  try {
    const buf = fs.readFileSync(wavPath);
    if (buf.length > 8 * 1024 * 1024) throw new Error("DeepSeek ASR 限制 8MB，请调小分段长度");
    const form = new FormData();
    form.append("file", new Blob([buf], { type: "audio/wav" }), path.basename(wavPath));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const url = base + "/tools/asr";
      const res = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${ai.apiKey}` },
        body: form,
        signal: ctrl.signal,
      });
      const txt = await res.text();
      if (!res.ok) throw new Error(`DeepSeek ASR HTTP ${res.status}\n${txt.slice(0, 300)}`);
      let j;
      try { j = JSON.parse(txt); } catch { throw new Error(`DeepSeek ASR 返回非 JSON：${txt.slice(0, 200)}`); }
      const text = String(j.text || "").trim();
      if (!text) throw new Error("DeepSeek ASR 识别结果为空");
      const durMs = Number(j.duration_ms) || 0;
      return `1\n${srtTime(0)} --> ${srtTime(durMs / 1000)}\n${text}\n`;
    } finally { clearTimeout(timer); }
  } finally {
    try { fs.unlinkSync(wavPath); } catch {}
  }
}

// ── 用 mpv 抽取音频（供识别用）──────────────────────────────────────────
function extractAudio(mpvExe, mediaPath, outPath, { maxSeconds = 0, bitrate = '64k' } = {}) {
  return new Promise((resolve, reject) => {
    const args = [
      mediaPath,
      `--o=${outPath}`,
      '--no-video',
      '--oac=libmp3lame',
      // 注意：部分 mpv 构建没有 --oa-bitrate / --ao-lavc-bitrate
      // （带上会 "option not found" 直接退出），码率交给编码器默认值。
      '--no-terminal',
      '--msg-level=all=error',
    ];
    if (maxSeconds > 0) args.push(`--end=${maxSeconds}`);
    const p = spawn(mpvExe, args, { windowsHide: true, stdio: 'ignore' });
    p.on('error', reject);
    p.on('exit', (code) => {
      if (code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
        resolve(outPath);
      } else {
        reject(new Error(`音频抽取失败（mpv 退出码 ${code}）`));
      }
    });
  });
}

/** 探测媒体时长（秒） */
function probeDuration(mpvExe, mediaPath) {
  return new Promise((resolve) => {
    const p = spawn(mpvExe, [
      mediaPath, '--no-video', '--ao=null', '--frames=1',
      '--no-terminal', '--msg-level=all=no',
      '--term-playing-msg=${duration}',
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.on('exit', () => {
      const m = out.match(/([\d.]+)/);
      resolve(m ? parseFloat(m[1]) : 0);
    });
    p.on('error', () => resolve(0));
  });
}

/**
 * 生成带样式的 ASS 字幕
 * 双语时：原文用 Src 样式（小字、灰色、靠下），译文用 Default（大字、白色）
 * 单语时：全部用 Default
 */
function buildASS(entries, opts = {}) {
  const bilingual = !!opts.bilingual;
  const font = opts.font || 'Microsoft YaHei';
  const sizeMain = Number(opts.sizeMain) || 54;
  // PlayRes 必须匹配视频实际尺寸，否则字幕会被定位到画面外（竖屏视频尤其明显）
  const colorMain = opts.color || '&H00FFFFFF';
  const colorOutline = opts.outlineColor || '&H00000000';
  const outline = Number(opts.outline) || 3;
  const marginY = Number(opts.marginY) || 24;
  const boldFlag = opts.bold ? -1 : 0;
  const prx = Number(opts.width) || 1920;
  const pry = Number(opts.height) || 1080;
  const scale = Math.max(0.35, Math.min(3, (Number(opts.height) || 1080) / 1080));
  const sizeSrc = Number(opts.sizeSrc) || Math.round(34 * scale);

  const t = (sec) => {
    const s = Math.max(0, Number(sec) || 0);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const ss = (s % 60).toFixed(2).padStart(5, '0');
    return `${h}:${String(m).padStart(2, '0')}:${ss}`;
  };

  // ASS 颜色是 &HAABBGGRR（AA=透明度，00 不透明）
  const szMain = Math.round(sizeMain * scale);
  const head = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${prx}`,
    `PlayResY: ${pry}`,
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour,'
      + ' Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline,'
      + ' Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    // 译文：白色大字，描边 3
    `Style: Default,${font},${szMain},${colorMain},&H000000FF,${colorOutline},&H80000000,`
      + `${boldFlag},0,0,0,100,100,0,0,1,${outline},1,2,60,60,${marginY},1`,
    // 原文：灰色小字，位置更靠下（MarginV 更大）
    `Style: Src,${font},${sizeSrc},&H00B4B4B4,&H000000FF,&H00000000,&H80000000,`
      + '0,0,0,0,100,100,0,0,1,2,0,2,60,60,' + (42 + Math.round(szMain * 1.35)) + ',1',
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];

  const evs = [];
  for (const e of entries) {
    const txt = String(e.text || '').replace(/\r/g, '');
    if (!txt.trim()) continue;
    if (bilingual && txt.includes('\n')) {
      const parts = txt.split('\n');
      const src = parts[0];
      const tr = parts.slice(1).join(' ');
      evs.push(`Dialogue: 0,${t(e.start)},${t(e.end)},Src,,0,0,0,,${src.replace(/\n/g, '\\N')}`);
      evs.push(`Dialogue: 1,${t(e.start)},${t(e.end)},Default,,0,0,0,,${tr.replace(/\n/g, '\\N')}`);
    } else {
      evs.push(`Dialogue: 0,${t(e.start)},${t(e.end)},Default,,0,0,0,,${txt.replace(/\n/g, '\\N')}`);
    }
  }

  return head.concat(evs).join('\n') + '\n';
}

module.exports = {
  buildASS,
  buildLRC,
  srtTime, parseTime, parseSRT, buildSRT, parseASS,
  readSubtitle, translateItems, transcribe, extractAudio, probeDuration,
  chatJSON,
};
