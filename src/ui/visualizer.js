'use strict';
/**
 * visualizer.js — 音频可视化
 *
 * 原理：用一个隐藏的 <audio> 加载当前音频文件，接 Web Audio 的
 * AnalyserNode 做频谱/波形分析；分析节点不接 destination，因此不会出声，
 * 实际声音仍然由 mpv 输出。播放/暂停/进度/倍速跟随主进程状态同步。
 *
 * 所有画面均为原创 Canvas 绘制，不依赖任何第三方素材。
 */
(function () {
  const TAU = Math.PI * 2;
  const STYLES = [
    { key: 'bars', label: '频谱条' },
    { key: 'ring', label: '环形频谱' },
    { key: 'wave', label: '波形' },
    { key: 'kaleido', label: '万花筒' },
    { key: 'tunnel', label: '频谱隧道' },
    { key: 'particles', label: '粒子星云' },
    { key: 'aurora', label: '极光' },
    { key: 'terrain', label: '合成器山脉' },
    { key: 'pulse', label: '脉冲' },
    { key: 'ink', label: '水墨' },
    { key: 'vinyl', label: '黑胶' },
    { key: 'bauhaus', label: '包豪斯' },
    { key: 'milkdrop', label: 'Milkdrop 经典' },
  ];
  const AUDIO_RE = /\.(mp3|flac|wav|aac|m4a|ogg|oga|opus|wma|ape|alac|wv|mid|midi|mka|ac3|dts|tak|tta|mpc|ofr)$/i;
  const PALETTES = {
    bars: ['#5b8cff', '#7fd4ff'],
    ring: ['#8b7bff', '#ff7bd5'],
    wave: ['#35e0c0', '#5b8cff'],
    kaleido: ['#ff7bd5', '#8b7bff', '#5eead4'],
    tunnel: ['#4dd6ff', '#5b8cff', '#9b7bff'],
    particles: ['#ffd27d', '#ff8a5b'],
    aurora: ['#59f0b0', '#5b8cff', '#b07bff', '#ff7bd5'],
    terrain: ['#ff5fa2', '#7c6bff', '#4dd6ff'],
    pulse: ['#5b8cff', '#9ad0ff'],
    ink: ['#f4efe6', '#14161a', '#c83b2f'],
    vinyl: ['#0b0908', '#e8b878', '#f4ead7'],
    bauhaus: ['#f2ead8', '#d64533', '#2f5fb0', '#e8b32e', '#111111'],
    ambient: ['#5b8cff', '#7fd4ff'],
  };

  let canvas = null, ctx = null, stage = null, badge = null, titleEl = null, labelEl = null;
  let active = false, style = 'bars', mode = 'auto';
  let audioEl = null, actx = null, analyser = null, srcNode = null;
  let freq = null, wave = null;
  let raf = 0, lastT = 0, lastDraw = 0;
  let curFile = '', lastPos = null, pendingSeek = null, pausedNow = true;
  let synthetic = false, metaTimer = 0, audioLoaded = false;
  let energyAvg = 0, lastBeat = 0, beat = 0;
  const barVals = new Float32Array(64);
  let ringColors = [];
  let particles = [];
  let pulseRings = [];
  let lastPulse = 0;
  let auroraPhase = 0;
  const stars = [];
  const inkGrain = [];
  const inkSplats = [];
  let milkCanvas = null, milkViz = null, milkLoaded = false, milkLoading = false;
  let milkFailed = false, milkPresets = [], milkIndex = -1, milkLastSize = '';
  let milkLoadPromise = null, milkLib = null;
  const loadedScripts = new Set();

  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;

  function labelOf(key) {
    const s = STYLES.find((x) => x.key === key);
    return s ? s.label : '频谱条';
  }

  function isAudioFile(p) {
    const s = String(p || '');
    // 网络地址不做可视化（跨域分析拿不到数据）
    return !/^[a-z]+:\/\//i.test(s) && AUDIO_RE.test(s);
  }

  function hexA(hex, a) {
    const h = String(hex).replace('#', '');
    const n = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }

  function mixHex(a, b, t) {
    const pa = parseInt(a.replace('#', ''), 16), pb = parseInt(b.replace('#', ''), 16);
    const r = Math.round(lerp((pa >> 16) & 255, (pb >> 16) & 255, t));
    const g = Math.round(lerp((pa >> 8) & 255, (pb >> 8) & 255, t));
    const bl = Math.round(lerp(pa & 255, pb & 255, t));
    return '#' + ((1 << 24) + (r << 16) + (g << 8) + bl).toString(16).slice(1);
  }

  function initDom() {
    stage = $('stage');
    canvas = $('vizCanvas');
    badge = $('vizBadge');
    titleEl = $('vizTitle');
    labelEl = $('vizStyleLabel');
    if (!canvas || !stage) return false;
    ctx = canvas.getContext('2d', { alpha: false });
    return !!ctx;
  }

  function setStyle(key) {
    if (STYLES.some((s) => s.key === key)) style = key;
    ringColors = [];
    if (stage) stage.classList.toggle('viz-light', key === 'ink' || key === 'bauhaus');
    if (milkCanvas) milkCanvas.style.display = key === 'milkdrop' ? 'block' : 'none';
    if (canvas) canvas.style.display = key === 'milkdrop' ? 'none' : '';
    updateLabel();
  }

  function setMode(m) {
    mode = m === 'off' ? 'off' : 'auto';
  }

  function ensureAudio() {
    if (!audioEl) {
      audioEl = new Audio();
      audioEl.preload = 'auto';
      audioEl.addEventListener('error', () => { synthetic = true; updateLabel(); });
    }
    if (!actx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { synthetic = true; updateLabel(); return false; }
      // 整体包 try/catch：任一建连步骤抛错都全复位走合成兜底，避免 actx 已赋值却半初始化毒化
      try {
        actx = new AC();
        analyser = actx.createAnalyser();
        analyser.fftSize = 2048;
        analyser.smoothingTimeConstant = 0.82;
        srcNode = actx.createMediaElementSource(audioEl);
        srcNode.connect(analyser);           // 不接 destination：只分析，不出声
        freq = new Uint8Array(analyser.frequencyBinCount);
        wave = new Uint8Array(analyser.fftSize);
      } catch (e) {
        console.warn('[viz] 音频分析初始化失败，走动态背景兜底:', e && e.message);
        actx = null; analyser = null; srcNode = null; freq = null; wave = null;
        synthetic = true; updateLabel();
        return false;
      }
    }
    if (actx.state === 'suspended') actx.resume().catch(() => {});
    return true;
  }

  function fileUrl(p) {
    const s = String(p || '');
    if (!s) return '';
    // UNC：\\server\share\file
    if (/^\\\\/.test(s)) {
      const parts = s.replace(/^\\\\/, '').split(/[\\/]+/).filter(Boolean).map(encodeURIComponent);
      return 'file://' + parts.join('/');
    }
    const norm = s.replace(/\\/g, '/');
    const parts = norm.split('/').map((seg, i) => {
      // 盘符的冒号不能编码
      if (i === 0 && /^[A-Za-z]:$/.test(seg)) return seg;
      return encodeURIComponent(seg);
    });
    return 'file:///' + parts.join('/');
  }

  function updateLabel() {
    if (!labelEl) return;
    if (synthetic) { labelEl.textContent = '动态背景'; return; }
    if (style === 'milkdrop') {
      if (milkFailed) { labelEl.textContent = 'Milkdrop（不可用）'; return; }
      const name = milkIndex >= 0 && milkPresets[milkIndex] ? milkPresets[milkIndex].name : '';
      labelEl.textContent = name ? 'Milkdrop · ' + name.slice(0, 26) : 'Milkdrop';
      return;
    }
    labelEl.textContent = labelOf(style);
  }

  function loadAudio(file) {
    if (!ensureAudio()) return;
    const url = fileUrl(file);
    if (!url) { synthetic = true; updateLabel(); return; }
    synthetic = false;
    updateLabel();
    clearTimeout(metaTimer);
    try {
      if (audioEl.src !== url) {
        audioEl.src = url;
        audioEl.load();
      }
      audioLoaded = true;
    } catch { synthetic = true; updateLabel(); return; }
    if (titleEl) titleEl.textContent = String(file).split(/[\\/]/).pop() || '';
    // 3 秒内拿不到元数据：Chromium 不支持该格式，退回动态背景
    metaTimer = setTimeout(() => {
      if (!audioEl || audioEl.readyState < 1) { synthetic = true; updateLabel(); }
    }, 3000);
    audioEl.addEventListener('loadedmetadata', () => {
      synthetic = false;
      updateLabel();
      if (pendingSeek != null && audioEl.readyState >= 1) {
        try { audioEl.currentTime = pendingSeek; } catch {}
        pendingSeek = null;
      }
    }, { once: true });
  }

  function pauseAudio() {
    if (audioEl) { try { audioEl.pause(); } catch {} }
  }

  function stop() {
    pauseAudio();
    curFile = '';
    lastPos = null;
    pendingSeek = null;
    pausedNow = true;
    clearTimeout(metaTimer);
    if (audioEl && audioLoaded) {
      audioLoaded = false;
      try { audioEl.removeAttribute('src'); audioEl.load(); } catch {}
    }
    setActive(false);
  }

  function setActive(on) {
    if (on === active) return;
    active = on;
    if (stage) stage.classList.toggle('viz-on', on);
    if (!on && milkCanvas) milkCanvas.style.display = 'none';
    if (on) {
      lastT = 0;
      if (!raf) raf = requestAnimationFrame(loop);
    } else {
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
    }
  }

  function applyState(S) {
    const file = S && S.file ? String(S.file) : '';
    const want = !!file && isAudioFile(file) && mode !== 'off';
    if (!want) {
      stop();
      return;
    }
    if (!ensureAudio()) return;
    setActive(true);

    if (file !== curFile) {
      curFile = file;
      lastPos = null;
      pendingSeek = Number(S.position) || 0;
      loadAudio(file);
    }

    const pos = Number(S.position) || 0;
    const paused = !!S.paused || !!S.eof;
    pausedNow = paused;
    if (badge) badge.classList.toggle('paused', paused);

    if (audioEl) {
      audioEl.playbackRate = clamp(Number(S.speed) || 1, 0.5, 4);
      if (audioEl.readyState >= 1) {
        if (pendingSeek != null) {
          try { audioEl.currentTime = pendingSeek; } catch {}
          pendingSeek = null;
        } else {
          const jumped = lastPos != null && Math.abs(pos - lastPos) > 1.2;
          const drift = Math.abs(audioEl.currentTime - pos);
          if (jumped || drift > 0.7) {
            try { audioEl.currentTime = pos; } catch {}
          }
        }
      } else {
        pendingSeek = pos;
      }
      if (!paused) {
        if (audioEl.paused) audioEl.play().catch((e) => {
          if (e && e.name === 'NotSupportedError') { synthetic = true; updateLabel(); }
        });
      } else {
        pauseAudio();
      }
    }
    lastPos = pos;
  }

  // ── 分析 ──────────────────────────────────────────────────────────────
  function avgBins(arr, a, b) {
    let s = 0, n = 0;
    for (let i = a; i < b && i < arr.length; i++) { s += arr[i]; n++; }
    return n ? s / n : 0;
  }

  function logIndex(i, n, bins, sampleRate) {
    const minF = 24, maxF = 16000;
    const f = minF * Math.pow(maxF / minF, n <= 1 ? 0 : i / (n - 1));
    const idx = Math.round((f / (sampleRate / 2)) * bins);
    return clamp(idx, 0, bins - 1);
  }

  function prepareData(t) {
    if (!freq || !wave) return { bass: 0, mid: 0, high: 0 };
    let real = false;
    if (analyser && !synthetic) {
      analyser.getByteFrequencyData(freq);
      analyser.getByteTimeDomainData(wave);
      let sum = 0;
      for (let i = 0; i < freq.length; i += 8) sum += freq[i];
      real = sum / (freq.length / 8) > 0.5;
    }

    if (synthetic || (!pausedNow && !real)) {
      // 不支持实时分析 / 长时间无信号：用缓慢起伏的动态背景兜底
      const ph = t * 0.00035;
      for (let i = 0; i < freq.length; i++) {
        const v = 0.30 + 0.18 * Math.sin(ph * 2.2 + i * 0.045)
                + 0.10 * Math.sin(ph * 3.7 + i * 0.13);
        freq[i] = Math.max(0, Math.round(v * 62));
      }
      for (let i = 0; i < wave.length; i++) {
        wave[i] = clamp(128 + Math.round(26 * Math.sin(i * 0.03 + ph * 6)), 0, 255);
      }
    } else if (pausedNow) {
      for (let i = 0; i < freq.length; i++) freq[i] *= 0.90;
      for (let i = 0; i < wave.length; i++) wave[i] = 128 + (wave[i] - 128) * 0.90;
    }

    const bass = avgBins(freq, 0, 24) / 255;
    const mid = avgBins(freq, 24, 180) / 255;
    const high = avgBins(freq, 180, 600) / 255;
    energyAvg = energyAvg * 0.92 + bass * 0.08;
    if (!pausedNow && !synthetic && bass > energyAvg * 1.28 && bass > 0.22 && t - lastBeat > 240) {
      lastBeat = t;
      beat = 1;
    }
    beat *= 0.93;
    return { bass, mid, high };
  }

  // ── 绘制 ──────────────────────────────────────────────────────────────
  function resize() {
    const w = Math.max(1, stage.clientWidth);
    const h = Math.max(1, stage.clientHeight);
    // 限制内部像素尺寸，4K 全屏下 2D 绘制会明显拖慢帧率
    const dpr = Math.min(window.devicePixelRatio || 1, 1.75, 1920 / Math.max(w, 1));
    const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
    if (canvas.width !== pw || canvas.height !== ph) {
      canvas.width = pw;
      canvas.height = ph;
      canvas.style.width = w + 'px';
      canvas.style.height = h + 'px';
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w, h, dpr };
  }

  function drawBg(w, h, bands, pal) {
    ctx.fillStyle = '#05070a';
    ctx.fillRect(0, 0, w, h);
    const g = ctx.createRadialGradient(w / 2, h * 0.55, 0, w / 2, h * 0.55, Math.max(w, h) * 0.72);
    g.addColorStop(0, hexA(pal[0], 0.10 + bands.bass * 0.16));
    g.addColorStop(0.55, hexA(pal[1] || pal[0], 0.04 + bands.mid * 0.06));
    g.addColorStop(1, 'rgba(5,7,10,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  }

  function drawBars(w, h, t, bands) {
    const pal = PALETTES.bars;
    drawBg(w, h, bands, pal);
    const n = 64;
    const x0 = w * 0.08, span = w * 0.84;
    const step = span / n;
    const bw = Math.max(2, step * 0.62);
    const base = h * 0.70;
    const sr = actx ? actx.sampleRate : 48000;
    for (let i = 0; i < n; i++) {
      const idx = logIndex(i, n, freq.length, sr);
      const target = clamp(freq[idx] / 255, 0, 1) * (0.55 + 0.45 * Math.sin(Math.PI * i / (n - 1)));
      barVals[i] = lerp(barVals[i], target, active ? 0.32 : 0.12);
      const amp = Math.max(3, barVals[i] * h * 0.34);
      const x = x0 + i * step + (step - bw) / 2;
      const grad = ctx.createLinearGradient(x, base - amp, x, base);
      grad.addColorStop(0, pal[1]);
      grad.addColorStop(1, pal[0]);
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.roundRect(x, base - amp, bw, amp, bw / 2);
      ctx.fill();
      // 倒影
      ctx.globalAlpha = 0.16;
      ctx.beginPath();
      ctx.roundRect(x, base + 3, bw, Math.min(amp * 0.35, h * 0.12), bw / 2);
      ctx.fill();
      ctx.globalAlpha = 1;
    }
    // 基线
    ctx.strokeStyle = hexA(pal[1], 0.22 + bands.bass * 0.25);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(x0, base + 1.5);
    ctx.lineTo(x0 + span, base + 1.5);
    ctx.stroke();
  }

  function drawRing(w, h, t, bands) {
    const pal = PALETTES.ring;
    drawBg(w, h, bands, pal);
    const cx = w / 2, cy = h / 2;
    const R = Math.min(w, h) * 0.235;
    const n = 96;
    const sr = actx ? actx.sampleRate : 48000;
    if (!ringColors.length) {
      for (let i = 0; i < n; i++) ringColors.push(mixHex(pal[0], pal[1], i / (n - 1)));
    }
    ctx.save();
    ctx.translate(cx, cy);
    // 外圈
    ctx.strokeStyle = hexA(pal[1], 0.16);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(0, 0, R * 1.62, 0, TAU);
    ctx.stroke();
    ctx.strokeStyle = hexA(pal[0], 0.30);
    ctx.beginPath();
    ctx.arc(0, 0, R * 1.62, t * 0.0004, t * 0.0004 + Math.PI * 0.6);
    ctx.stroke();
    // 频谱环
    ctx.lineCap = 'round';
    for (let i = 0; i < n; i++) {
      const idx = logIndex(i, n, freq.length, sr);
      const v = clamp(freq[idx] / 255, 0, 1);
      const a = (i / n) * TAU - Math.PI / 2;
      const len = R * 0.18 + v * R * 0.95;
      ctx.strokeStyle = ringColors[i];
      ctx.globalAlpha = 0.35 + v * 0.65;
      ctx.lineWidth = 2 + v * 3;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * R, Math.sin(a) * R);
      ctx.lineTo(Math.cos(a) * (R + len), Math.sin(a) * (R + len));
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    // 中心圆盘
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, R * 0.78);
    g.addColorStop(0, hexA(pal[0], 0.26 + bands.bass * 0.3));
    g.addColorStop(0.7, 'rgba(10,12,20,0.92)');
    g.addColorStop(1, 'rgba(5,7,10,0.98)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.78, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = hexA(pal[1], 0.55);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, R * (0.55 + bands.bass * 0.12), 0, TAU);
    ctx.stroke();
    ctx.restore();
  }

  function drawWave(w, h, t, bands) {
    const pal = PALETTES.wave;
    drawBg(w, h, bands, pal);
    const cy = h * 0.55;
    const amp = h * (0.08 + bands.bass * 0.16);
    const grad = ctx.createLinearGradient(0, 0, w, 0);
    grad.addColorStop(0, pal[0]);
    grad.addColorStop(1, pal[1]);
    const layers = [
      { a: 1.0, off: 0.0, alpha: 0.95, width: 2.6 },
      { a: 0.55, off: 0.16, alpha: 0.35, width: 1.6 },
      { a: 0.35, off: -0.2, alpha: 0.22, width: 1.2 },
    ];
    ctx.save();
    ctx.lineJoin = 'round';
    for (const L of layers) {
      ctx.beginPath();
      for (let x = 0; x <= w; x += 2) {
        const i = Math.floor((x / w) * (wave.length - 1));
        const v = (wave[i] - 128) / 128;
        const y = cy + v * amp * L.a + Math.sin(x * 0.004 + t * 0.0011 + L.off * 8) * h * 0.02;
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = grad;
      ctx.globalAlpha = L.alpha;
      ctx.lineWidth = L.width;
      // 不用 shadowBlur（Canvas2D 软件阴影路径每帧全宽模糊是大头）：宽低透明层已有辉光效果，只对主层加一次低 blur
      ctx.shadowColor = 'rgba(0,0,0,0)';
      ctx.shadowBlur = 0;
      ctx.stroke();
      if (L.width > 2) {
        ctx.save();
        ctx.globalAlpha = L.alpha * 0.55;
        ctx.lineWidth = L.width * 2.6;
        ctx.stroke();
        ctx.restore();
      }
    }
    ctx.restore();
    // 底部光带
    const g2 = ctx.createLinearGradient(0, cy, 0, h);
    g2.addColorStop(0, hexA(pal[0], 0.10 + bands.mid * 0.12));
    g2.addColorStop(1, 'rgba(5,7,10,0)');
    ctx.fillStyle = g2;
    ctx.fillRect(0, cy, w, h - cy);
  }

  function initParticles() {
    particles = [];
    for (let i = 0; i < 88; i++) {
      particles.push({
        a: Math.random() * TAU,
        r: 0.12 + Math.random() * 0.6,
        spd: 0.15 + Math.random() * 0.5,
        size: 1 + Math.random() * 2.6,
        tw: Math.random() * TAU,
      });
    }
  }

  function drawParticles(w, h, t, bands) {
    const pal = PALETTES.particles;
    drawBg(w, h, bands, pal);
    if (!particles.length) initParticles();
    const cx = w / 2, cy = h / 2;
    const baseR = Math.min(w, h) * 0.62;
    const pts = [];
    for (let i = 0; i < particles.length; i++) {
      const p = particles[i];
      p.a += p.spd * 0.004 * (0.5 + bands.high * 2.2) * (pausedNow ? 0.25 : 1);
      const rr = p.r * baseR * (1 + bands.bass * 0.18) + beat * baseR * 0.05;
      const x = cx + Math.cos(p.a) * rr;
      const y = cy + Math.sin(p.a * 1.13) * rr * 0.72;
      pts.push({ x, y, s: p.size * (0.7 + bands.high), tw: p.tw + t * 0.002 });
    }
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    // 连线
    const maxD = Math.min(w, h) * 0.16;
    for (let i = 0; i < pts.length; i++) {
      for (let j = i + 1; j < pts.length; j++) {
        const dx = pts[i].x - pts[j].x, dy = pts[i].y - pts[j].y;
        const d2 = dx * dx + dy * dy;
        if (d2 > maxD * maxD) continue;
        const a = (1 - Math.sqrt(d2) / maxD) * (0.10 + bands.mid * 0.22);
        ctx.strokeStyle = hexA(pal[0], a);
        ctx.lineWidth = 0.7;
        ctx.beginPath();
        ctx.moveTo(pts[i].x, pts[i].y);
        ctx.lineTo(pts[j].x, pts[j].y);
        ctx.stroke();
      }
    }
    // 粒子
    for (const p of pts) {
      const glow = 0.5 + 0.5 * Math.sin(p.tw);
      const r = p.s * (0.8 + glow * 0.6);
      ctx.fillStyle = hexA(pal[0], 0.25 + glow * 0.5);
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, TAU);
      ctx.fill();
      ctx.fillStyle = hexA(pal[1], 0.22 * glow);
      ctx.beginPath();
      ctx.arc(p.x, p.y, r * 2.6, 0, TAU);
      ctx.fill();
    }
    // 中心核
    const core = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.min(w, h) * 0.16);
    core.addColorStop(0, hexA(pal[1], 0.34 + bands.bass * 0.4));
    core.addColorStop(1, 'rgba(5,7,10,0)');
    ctx.fillStyle = core;
    ctx.beginPath();
    ctx.arc(cx, cy, Math.min(w, h) * 0.16, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  function drawAurora(w, h, t, bands) {
    const pal = PALETTES.aurora;
    drawBg(w, h, bands, pal);
    auroraPhase += 0.0035 * (0.4 + bands.mid * 2.2);
    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    const ribbons = [
      { base: 0.30, amp: 0.10, k: 0.006, sp: 1.0, c: pal[0] },
      { base: 0.44, amp: 0.13, k: 0.0045, sp: 1.35, c: pal[1] },
      { base: 0.58, amp: 0.11, k: 0.0072, sp: 0.8, c: pal[2] },
      { base: 0.72, amp: 0.08, k: 0.0055, sp: 1.6, c: pal[3] },
    ];
    ribbons.forEach((r, ri) => {
      const amp = h * (r.amp + bands.mid * 0.10 + bands.bass * 0.04);
      const yBase = h * r.base;
      ctx.beginPath();
      ctx.moveTo(0, h);
      for (let x = 0; x <= w; x += 4) {
        const y = yBase
          + Math.sin(x * r.k + auroraPhase * r.sp + ri) * amp
          + Math.sin(x * r.k * 2.3 - auroraPhase * (0.6 + ri * 0.2)) * amp * 0.45;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, h);
      ctx.closePath();
      const g = ctx.createLinearGradient(0, yBase - amp * 1.6, 0, yBase + h * 0.25);
      g.addColorStop(0, hexA(r.c, 0.26 + bands.mid * 0.26));
      g.addColorStop(0.55, hexA(r.c, 0.10 + bands.bass * 0.12));
      g.addColorStop(1, 'rgba(5,7,10,0)');
      ctx.fillStyle = g;
      ctx.fill();
      // 顶部高光
      ctx.beginPath();
      for (let x = 0; x <= w; x += 4) {
        const y = yBase
          + Math.sin(x * r.k + auroraPhase * r.sp + ri) * amp
          + Math.sin(x * r.k * 2.3 - auroraPhase * (0.6 + ri * 0.2)) * amp * 0.45;
        if (x === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = hexA(r.c, 0.22 + bands.high * 0.2);
      ctx.lineWidth = 1.2;
      ctx.stroke();
    });
    ctx.restore();
  }

  function drawPulse(w, h, t, bands) {
    const pal = PALETTES.pulse;
    drawBg(w, h, bands, pal);
    const cx = w / 2, cy = h / 2;
    const R0 = Math.min(w, h) * 0.20;
    const dt = lastT ? clamp((t - lastT) / 1000, 0, 0.05) : 0.016;

    if (!pausedNow && (beat > 0.45 || (bands.bass > 0.18 && t - lastPulse > 620))) {
      pulseRings.push({ r: R0 * 0.85, a: 0.55, wd: 2.2 });
      if (beat > 0.85) pulseRings.push({ r: R0 * 0.65, a: 0.35, wd: 1.4 });
      lastPulse = t;
    }
    pulseRings = pulseRings.filter((r) => r.a > 0.01);
    ctx.save();
    // 静态同心圈
    for (let i = 1; i <= 3; i++) {
      ctx.strokeStyle = hexA(pal[0], 0.10 / i + bands.mid * 0.04);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(cx, cy, R0 * (1.15 + i * 0.62), 0, TAU);
      ctx.stroke();
    }
    // 缓慢旋转的虚线外环
    ctx.strokeStyle = hexA(pal[1], 0.28);
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 10]);
    ctx.lineDashOffset = -t * 0.02;
    ctx.beginPath();
    ctx.arc(cx, cy, R0 * 3.1, 0, TAU);
    ctx.stroke();
    ctx.setLineDash([]);
    // 节拍扩散环
    ctx.globalCompositeOperation = 'lighter';
    for (const r of pulseRings) {
      r.r += (70 + bands.high * 170) * dt;
      r.a -= dt * (0.30 + bands.mid * 0.25);
      ctx.strokeStyle = hexA(pal[1], r.a);
      ctx.lineWidth = r.wd;
      ctx.beginPath();
      ctx.arc(cx, cy, r.r, 0, TAU);
      ctx.stroke();
    }
    ctx.restore();
    // 核心
    const coreR = R0 * (0.42 + bands.bass * 0.32);
    const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreR * 2.4);
    g.addColorStop(0, hexA(pal[0], 0.42 + bands.bass * 0.35));
    g.addColorStop(0.45, hexA(pal[1], 0.14 + bands.mid * 0.2));
    g.addColorStop(1, 'rgba(5,7,10,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(cx, cy, coreR * 2.4, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = hexA(pal[1], 0.62);
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.arc(cx, cy, coreR, 0, TAU);
    ctx.stroke();
  }

  function drawKaleido(w, h, t, bands) {
    const pal = PALETTES.kaleido;
    drawBg(w, h, bands, pal);
    const cx = w / 2, cy = h / 2;
    const R = Math.min(w, h) * 0.34;
    const n = 10;
    const sr = actx ? actx.sampleRate : 48000;
    ctx.save();
    ctx.translate(cx, cy);
    const rot = t * 0.00010;
    for (let i = 0; i < n; i++) {
      const v = clamp(freq[logIndex(i, n, freq.length, sr)] / 255, 0, 1);
      const baseA = rot + (i / n) * Math.PI;
      const len = R * (0.32 + v * 1.2) * (0.9 + 0.1 * Math.sin(t * 0.0013 + i * 1.7));
      const spread = 0.16 + 0.12 * v;
      // 四向镜像，形成万花筒式对称
      for (const a of [baseA, -baseA, Math.PI - baseA, Math.PI + baseA]) {
        ctx.save();
        ctx.rotate(a);
        const gr = ctx.createLinearGradient(0, 0, len, 0);
        gr.addColorStop(0, hexA(pal[0], 0.10 + v * 0.45));
        gr.addColorStop(1, hexA(pal[1], 0.03 + v * 0.30));
        ctx.fillStyle = gr;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.quadraticCurveTo(len * 0.55, len * spread, len, 0);
        ctx.quadraticCurveTo(len * 0.55, -len * spread, 0, 0);
        ctx.fill();
        ctx.strokeStyle = hexA(pal[2], 0.06 + v * 0.16);
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.restore();
      }
    }
    // 外圈光点
    for (let i = 0; i < 40; i++) {
      const a = rot * 1.6 + (i / 40) * TAU;
      const rr = R * 1.5;
      const s = 1 + 2 * Math.max(0, Math.sin(a * 3 + t * 0.002));
      ctx.fillStyle = hexA(pal[2], 0.10 + bands.high * 0.35);
      ctx.beginPath();
      ctx.arc(Math.cos(a) * rr, Math.sin(a) * rr, s, 0, TAU);
      ctx.fill();
    }
    // 中心
    const g = ctx.createRadialGradient(0, 0, 0, 0, 0, R * 0.4);
    g.addColorStop(0, hexA(pal[2], 0.28 + bands.bass * 0.42));
    g.addColorStop(1, 'rgba(5,7,10,0)');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.4, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = hexA(pal[2], 0.4);
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.22 * (1 + bands.bass * 0.2), 0, TAU);
    ctx.stroke();
    ctx.restore();
  }

  function drawTunnel(w, h, t, bands) {
    const pal = PALETTES.tunnel;
    const sr = actx ? actx.sampleRate : 48000;
    const cx = w / 2, cy = h / 2;
    const R = Math.hypot(w, h) * 0.55;
    const bg = ctx.createRadialGradient(cx, cy, 0, cx, cy, R);
    bg.addColorStop(0, hexA(pal[0], 0.16 + bands.bass * 0.16));
    bg.addColorStop(0.5, 'rgba(7,9,16,0.9)');
    bg.addColorStop(1, '#04060a');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    const rings = 14, N = 44;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.globalCompositeOperation = 'lighter';
    for (let k = 0; k < rings; k++) {
      const ph = ((k / rings) + t * 0.00010) % 1;
      const base = 14 + R * Math.pow(ph, 1.8);
      const alpha = 0.06 + (1 - ph) * 0.55;
      const rot = ph * 1.4 + t * 0.00015;
      const col = ph < 0.5
        ? mixHex(pal[0], pal[1], ph * 2)
        : mixHex(pal[1], pal[2], (ph - 0.5) * 2);
      ctx.strokeStyle = hexA(col, alpha);
      ctx.lineWidth = 0.8 + (1 - ph) * 1.8;
      ctx.beginPath();
      for (let j = 0; j <= N; j++) {
        const idx = logIndex(j % N, N, freq.length, sr);
        const v = clamp(freq[idx] / 255, 0, 1);
        const rr = base * (0.86 + v * 0.28);
        const a = rot + (j / N) * TAU;
        const x = Math.cos(a) * rr;
        const y = Math.sin(a) * rr;
        if (j === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.stroke();
    }
    // 中心
    const core = ctx.createRadialGradient(0, 0, 0, 0, 0, 90 + bands.bass * 90);
    core.addColorStop(0, hexA(pal[0], 0.35 + bands.bass * 0.4));
    core.addColorStop(1, 'rgba(5,7,10,0)');
    ctx.fillStyle = core;
    ctx.beginPath();
    ctx.arc(0, 0, 90 + bands.bass * 90, 0, TAU);
    ctx.fill();
    ctx.restore();
  }

  function drawTerrain(w, h, t, bands) {
    const pal = PALETTES.terrain;
    const sr = actx ? actx.sampleRate : 48000;
    const horizon = h * 0.56;
    const bg = ctx.createLinearGradient(0, 0, 0, h);
    bg.addColorStop(0, '#060710');
    bg.addColorStop(0.52, '#140b22');
    bg.addColorStop(1, '#05070c');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // 星点
    if (!stars.length) {
      for (let i = 0; i < 90; i++) {
        stars.push({ x: Math.random(), y: Math.random() * 0.48, s: Math.random() * 1.4 + 0.4 });
      }
    }
    for (const s of stars) {
      ctx.fillStyle = `rgba(255,255,255,${0.10 + 0.22 * Math.abs(Math.sin(t * 0.0003 + s.x * 20))})`;
      ctx.fillRect(s.x * w, s.y * h, s.s, s.s);
    }

    // 地平线光晕
    const sun = ctx.createRadialGradient(w / 2, horizon, 0, w / 2, horizon, Math.max(w, h) * 0.4);
    sun.addColorStop(0, hexA(pal[0], 0.18 + bands.bass * 0.22));
    sun.addColorStop(0.55, hexA(pal[1], 0.06 + bands.mid * 0.08));
    sun.addColorStop(1, 'rgba(5,7,10,0)');
    ctx.fillStyle = sun;
    ctx.fillRect(0, 0, w, horizon);

    // 频谱山脉
    const n = 128;
    const pts = [];
    for (let i = 0; i < n; i++) {
      const idx = logIndex(i, n, freq.length, sr);
      const v = clamp(freq[idx] / 255, 0, 1);
      const win = 0.55 + 0.45 * Math.sin(Math.PI * i / (n - 1));
      const x = (i / (n - 1)) * w;
      const y = horizon - v * h * 0.17 * win - Math.sin(i * 0.35 + t * 0.0004) * h * 0.004;
      pts.push([x, y]);
    }
    const fill = ctx.createLinearGradient(0, horizon - h * 0.2, 0, horizon + 2);
    fill.addColorStop(0, hexA(pal[1], 0.55 + bands.mid * 0.2));
    fill.addColorStop(1, hexA(pal[0], 0.12));
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.moveTo(0, horizon);
    for (const [x, y] of pts) ctx.lineTo(x, y);
    ctx.lineTo(w, horizon);
    ctx.closePath();
    ctx.fill();

    // 倒影
    ctx.save();
    ctx.translate(0, horizon * 2);
    ctx.scale(1, -1);
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.moveTo(0, horizon);
    for (const [x, y] of pts) ctx.lineTo(x, y);
    ctx.lineTo(w, horizon);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    // 山顶霓虹线（不用 shadowBlur，改双描边：宽低透明出辉光、窄高透明成线）
    ctx.save();
    ctx.strokeStyle = hexA(pal[2], 0.85);
    ctx.lineWidth = 1.6;
    ctx.shadowBlur = 0;
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const [x, y] = pts[i];
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.save();
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = 5;
    ctx.stroke();
    ctx.restore();
    ctx.restore();

    // 透视网格
    ctx.save();
    ctx.strokeStyle = hexA(pal[1], 0.16 + bands.mid * 0.10);
    ctx.lineWidth = 1;
    for (let i = 1; i <= 14; i++) {
      const z = i / 14;
      const y = horizon + Math.pow(z, 2) * (h - horizon);
      ctx.globalAlpha = 0.25 + z * 0.65;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }
    ctx.globalAlpha = 0.4;
    for (let i = -12; i <= 12; i++) {
      ctx.beginPath();
      ctx.moveTo(w / 2, horizon);
      ctx.lineTo(w / 2 + i * w * 0.085, h);
      ctx.stroke();
    }
    ctx.restore();

    // 地平线
    ctx.strokeStyle = hexA(pal[2], 0.22);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, horizon + 0.5);
    ctx.lineTo(w, horizon + 0.5);
    ctx.stroke();
  }

  function drawInk(w, h, t, bands) {
    const pal = PALETTES.ink;
    if (!inkGrain.length) {
      for (let i = 0; i < 260; i++) {
        inkGrain.push({
          x: Math.random(), y: Math.random(),
          r: Math.random() * 1.4 + 0.3, a: Math.random() * 0.05 + 0.012,
        });
      }
    }
    if (!inkSplats.length) {
      for (let i = 0; i < 18; i++) {
        inkSplats.push({
          x: 0.08 + Math.random() * 0.84, y: 0.12 + Math.random() * 0.6,
          r: Math.random() * 5 + 1.5, ph: Math.random() * TAU,
        });
      }
    }
    const bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, '#f6f1e8');
    bg.addColorStop(0.55, '#efe8db');
    bg.addColorStop(1, '#e4dccb');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    for (const g of inkGrain) {
      ctx.fillStyle = `rgba(70,58,44,${g.a})`;
      ctx.fillRect(g.x * w, g.y * h, g.r, g.r);
    }

    // 月亮
    const mx = w * 0.72, my = h * 0.25, mr = Math.min(w, h) * 0.075;
    const halo = ctx.createRadialGradient(mx, my, mr * 0.6, mx, my, mr * 3.2);
    halo.addColorStop(0, 'rgba(20,22,26,0.10)');
    halo.addColorStop(1, 'rgba(20,22,26,0)');
    ctx.fillStyle = halo;
    ctx.beginPath();
    ctx.arc(mx, my, mr * 3.2, 0, TAU);
    ctx.fill();
    ctx.fillStyle = '#faf6ee';
    ctx.beginPath();
    ctx.arc(mx, my, mr, 0, TAU);
    ctx.fill();
    ctx.strokeStyle = 'rgba(20,22,26,0.16)';
    ctx.lineWidth = 1.2;
    ctx.stroke();

    // 飞鸟
    ctx.strokeStyle = 'rgba(20,22,26,0.55)';
    ctx.lineWidth = 1.6;
    ctx.lineCap = 'round';
    for (let i = 0; i < 3; i++) {
      const bx = w * (0.54 + i * 0.055) + Math.sin(t * 0.0003 + i) * 8;
      const by = h * (0.20 + i * 0.035);
      const wing = 4 + bands.high * 7;
      ctx.beginPath();
      ctx.moveTo(bx - 7, by);
      ctx.quadraticCurveTo(bx - 3, by - wing, bx, by);
      ctx.quadraticCurveTo(bx + 3, by - wing, bx + 7, by);
      ctx.stroke();
    }

    // 水痕
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (let L = 0; L < 3; L++) {
      const baseY = h * (0.36 + L * 0.12);
      const amp = h * (0.025 + bands.mid * 0.05) * (1 + L * 0.2);
      const outline = () => {
        ctx.beginPath();
        for (let x = -30; x <= w + 30; x += 6) {
          const i = Math.floor((x / w) * (wave.length - 1));
          const v = (wave[i] - 128) / 128;
          const y = baseY + v * amp * 0.45
            + Math.sin(x * 0.0032 + L * 1.7 + t * 0.0006) * amp * 0.3;
          if (x === -30) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
      };
      const lw = 2 + L * 1.4 + bands.bass * 6;
      outline();
      ctx.strokeStyle = `rgba(20,22,26,${0.34 - L * 0.07})`;
      ctx.lineWidth = lw;
      ctx.stroke();
      ctx.globalAlpha = 0.14;
      outline();
      ctx.lineWidth = lw * 2.2;
      ctx.stroke();
      ctx.globalAlpha = 1;
    }
    ctx.restore();

    // 远近两层山
    const mountain = (baseY, amp, alpha, ph, fill) => {
      ctx.beginPath();
      ctx.moveTo(0, h);
      for (let x = 0; x <= w; x += 8) {
        const y = baseY
          + Math.sin(x * 0.0038 + ph) * amp
          + Math.sin(x * 0.0105 + ph * 1.7) * amp * 0.38;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(w, h);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
    };
    mountain(h * 0.72 + Math.sin(t * 0.0003) * 4, h * 0.055 + bands.bass * h * 0.01,
      0, t * 0.0002, `rgba(20,22,26,${0.07 + bands.mid * 0.04})`);
    mountain(h * 0.80 + Math.sin(t * 0.00025 + 1) * 4, h * 0.075 + bands.mid * h * 0.015,
      0, t * 0.0003 + 1.4, `rgba(20,22,26,${0.16 + bands.bass * 0.08})`);

    // 墨点
    for (const s of inkSplats) {
      const a = 0.10 + bands.high * 0.35 * (0.5 + 0.5 * Math.sin(s.ph + t * 0.001));
      ctx.fillStyle = `rgba(20,22,26,${a})`;
      ctx.beginPath();
      ctx.arc(s.x * w + Math.sin(t * 0.0004 + s.ph) * 4, s.y * h, s.r * (1 + bands.bass * 0.6), 0, TAU);
      ctx.fill();
    }
    // 印章
    const sa = 0.45 + beat * 0.4;
    const sx = w - 88, sy = h - 108, ss = 32;
    ctx.save();
    ctx.strokeStyle = `rgba(200,59,47,${sa})`;
    ctx.lineWidth = 2;
    ctx.strokeRect(sx, sy, ss, ss);
    ctx.fillStyle = `rgba(200,59,47,${sa})`;
    ctx.font = '600 19px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('音', sx + ss / 2, sy + ss / 2 + 1);
    ctx.restore();
  }

  function drawVinyl(w, h, t, bands) {
    const pal = PALETTES.vinyl;
    const bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, '#0a0807');
    bg.addColorStop(0.55, '#171009');
    bg.addColorStop(1, '#060505');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    const cx = w * 0.46, cy = h * 0.55;
    const R = Math.min(w, h) * 0.32;
    const sp = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 2.3);
    sp.addColorStop(0, `rgba(232,184,120,${0.10 + bands.bass * 0.10})`);
    sp.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = sp;
    ctx.fillRect(0, 0, w, h);

    // 盘身阴影
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.beginPath();
    ctx.ellipse(cx, cy + R * 0.10, R * 1.04, R * 1.0, 0, 0, TAU);
    ctx.fill();

    const rot = t * 0.0004;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(rot);
    const dg = ctx.createRadialGradient(-R * 0.3, -R * 0.3, R * 0.05, 0, 0, R);
    dg.addColorStop(0, '#22201e');
    dg.addColorStop(0.35, '#11100f');
    dg.addColorStop(1, '#050505');
    ctx.fillStyle = dg;
    ctx.beginPath();
    ctx.arc(0, 0, R, 0, TAU);
    ctx.fill();
    // 纹路
    for (let i = 1; i <= 42; i++) {
      ctx.strokeStyle = `rgba(255,255,255,${0.016 + 0.010 * Math.sin(i * 1.7)})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(0, 0, R * (0.30 + (i / 42) * 0.68), 0, TAU);
      ctx.stroke();
    }
    // 高光
    const sg = ctx.createLinearGradient(-R, 0, R, 0);
    sg.addColorStop(0, 'rgba(255,255,255,0)');
    sg.addColorStop(0.45, 'rgba(255,255,255,0.05)');
    sg.addColorStop(0.55, 'rgba(255,255,255,0.10)');
    sg.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.strokeStyle = sg;
    ctx.lineWidth = R * 0.12;
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.7, 0, TAU);
    ctx.stroke();
    // 频谱刻度
    const N = 72;
    const sr = actx ? actx.sampleRate : 48000;
    for (let j = 0; j < N; j++) {
      const v = clamp(freq[logIndex(j, N, freq.length, sr)] / 255, 0, 1);
      const a = (j / N) * TAU;
      const r1 = R * 0.92, r2 = r1 + v * R * 0.07;
      ctx.strokeStyle = `rgba(232,184,120,${0.16 + v * 0.55})`;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(Math.cos(a) * r1, Math.sin(a) * r1);
      ctx.lineTo(Math.cos(a) * r2, Math.sin(a) * r2);
      ctx.stroke();
    }
    // 标签
    const lg = ctx.createRadialGradient(0, 0, 0, 0, 0, R * 0.25);
    lg.addColorStop(0, pal[2]);
    lg.addColorStop(1, '#d8c6a6');
    ctx.fillStyle = lg;
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.24, 0, TAU);
    ctx.fill();
    ctx.fillStyle = pal[0];
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.035, 0, TAU);
    ctx.fill();
    // 标签文字（随唱片旋转）
    ctx.fillStyle = 'rgba(45,36,26,0.78)';
    ctx.font = '600 10px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('幻响影音', 0, -R * 0.13);
    ctx.strokeStyle = 'rgba(200,59,47,0.55)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.19, 0, TAU);
    ctx.stroke();
    ctx.restore();

    // 唱臂
    const px = w * 0.80, py = h * 0.20;
    ctx.fillStyle = 'rgba(240,230,210,0.92)';
    ctx.beginPath();
    ctx.arc(px, py, 12, 0, TAU);
    ctx.fill();
    const wobble = Math.sin(t * 0.001) * 0.004 + bands.bass * 0.02;
    const ang = Math.PI * 0.20 + wobble;
    const ex = cx + Math.cos(ang) * R * 0.82;
    const ey = cy + Math.sin(ang) * R * 0.82;
    const arm = ctx.createLinearGradient(px, py, ex, ey);
    arm.addColorStop(0, '#e2d5bf');
    arm.addColorStop(1, '#8c8172');
    ctx.strokeStyle = arm;
    ctx.lineWidth = 5;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.lineTo(ex, ey);
    ctx.stroke();
    ctx.save();
    ctx.translate(ex, ey);
    ctx.rotate(ang + Math.PI / 2);
    ctx.fillStyle = '#e9dcc6';
    ctx.beginPath();
    ctx.roundRect(-7, -14, 14, 26, 3);
    ctx.fill();
    ctx.fillStyle = '#2a2622';
    ctx.fillRect(-5, 6, 10, 4);
    ctx.restore();

    // 暗角
    const vg = ctx.createRadialGradient(w / 2, h / 2, Math.min(w, h) * 0.3, w / 2, h / 2, Math.max(w, h) * 0.75);
    vg.addColorStop(0, 'rgba(0,0,0,0)');
    vg.addColorStop(1, 'rgba(0,0,0,0.55)');
    ctx.fillStyle = vg;
    ctx.fillRect(0, 0, w, h);
  }

  function drawBauhaus(w, h, t, bands) {
    const pal = PALETTES.bauhaus;
    const bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, '#f7f0e1');
    bg.addColorStop(1, '#e9dfca');
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    // 网格
    const gs = Math.max(48, Math.round(w / 18));
    ctx.strokeStyle = 'rgba(17,17,17,0.06)';
    ctx.lineWidth = 1;
    for (let x = gs; x < w; x += gs) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }
    for (let y = gs; y < h; y += gs) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }

    // 黑色圆 + 月牙
    const cx = w * 0.30 + Math.sin(t * 0.0002) * 8;
    const cy = h * 0.40;
    const cr = Math.min(w, h) * (0.16 + bands.bass * 0.05);
    ctx.fillStyle = '#111';
    ctx.beginPath();
    ctx.arc(cx, cy, cr, 0, TAU);
    ctx.fill();
    ctx.fillStyle = '#f7f0e1';
    ctx.beginPath();
    ctx.arc(cx + cr * 0.40, cy - cr * 0.14, cr * 0.74, 0, TAU);
    ctx.fill();

    // 红色三角
    ctx.save();
    ctx.translate(w * 0.68, h * 0.30);
    ctx.rotate(-0.12 + Math.sin(t * 0.0003) * 0.03 + bands.mid * 0.06);
    ctx.fillStyle = pal[1];
    ctx.beginPath();
    ctx.moveTo(0, -h * 0.13);
    ctx.lineTo(w * 0.08, h * 0.06);
    ctx.lineTo(-w * 0.08, h * 0.06);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    // 蓝色矩形
    ctx.fillStyle = pal[2];
    ctx.fillRect(w * 0.16, h * 0.62, w * 0.18, h * 0.06 + bands.mid * h * 0.05);

    // 黄色半圆
    ctx.save();
    ctx.translate(w * 0.79, h * 0.73);
    ctx.fillStyle = pal[3];
    ctx.beginPath();
    ctx.arc(0, 0, Math.min(w, h) * 0.095, Math.PI, 0);
    ctx.fill();
    ctx.restore();

    // 黑色斜线
    ctx.strokeStyle = '#111';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(w * 0.08, h * 0.87);
    ctx.lineTo(w * 0.92, h * 0.13);
    ctx.stroke();

    // 节拍方块
    const bs = 10 + beat * 28;
    ctx.fillStyle = pal[1];
    ctx.fillRect(w * 0.60 - bs / 2, h * 0.56 - bs / 2, bs, bs);

    // 细边框
    ctx.strokeStyle = 'rgba(17,17,17,0.55)';
    ctx.lineWidth = 2;
    ctx.strokeRect(w * 0.05, h * 0.05, w * 0.9, h * 0.9);
  }

  // ── Milkdrop（Butterchurn，MIT）────────────────────────────────────────
  const MILK_FILES = [
    'vendor/butterchurn-isSupported.min.js',
    'vendor/butterchurn.min.js',
    'vendor/butterchurnExtraImages.min.js',
    'vendor/butterchurnPresets.min.js',
    'vendor/butterchurnPresetsExtra.min.js',
    'vendor/butterchurnPresetsExtra2.min.js',
    'vendor/butterchurnPresetsMD1.min.js',
  ];

  function loadScript(src) {
    if (loadedScripts.has(src)) return Promise.resolve();
    loadedScripts.add(src);
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = () => resolve();
      s.onerror = () => { loadedScripts.delete(src); reject(new Error('load failed: ' + src)); };
      document.head.appendChild(s);
    });
  }

  function ensureMilkdrop() {
    if (milkLoaded) return Promise.resolve(true);
    if (milkLoading && milkLoadPromise) return milkLoadPromise;
    milkLoading = true;
    milkLoadPromise = (async () => {
      try {
        for (const f of MILK_FILES) await loadScript(f);
        // UMD 导出在部分构建里带一层 default
        milkLib = window.butterchurn && (window.butterchurn.default || window.butterchurn);
        const webgl2 = (() => {
          try { return !!document.createElement('canvas').getContext('webgl2'); } catch { return false; }
        })();
        if (!milkLib || typeof milkLib.createVisualizer !== 'function' || !webgl2) {
          throw new Error('WebGL2 unavailable');
        }
        const packs = [
          window.butterchurnPresets,
          window.butterchurnPresetsExtra,
          window.butterchurnPresetsExtra2,
          window.butterchurnPresetsMD1,
        ];
        const seen = new Set();
        const list = [];
        for (const p of packs) {
          if (!p || typeof p.getPresets !== 'function') continue;
          const presets = p.getPresets();
          for (const [name, preset] of Object.entries(presets)) {
            if (seen.has(name)) continue;
            seen.add(name);
            list.push({ name, preset });
          }
        }
        if (!list.length) throw new Error('no presets');
        milkPresets = list;
        milkLoaded = true;
        updateLabel();
        return true;
      } catch (e) {
        milkFailed = true;
        updateLabel();
        return false;
      } finally {
        milkLoading = false;
      }
    })();
    return milkLoadPromise;
  }

  function loadMilkPreset(random) {
    if (!milkViz || !milkPresets.length) return '';
    let i;
    if (random || milkIndex < 0) i = Math.floor(Math.random() * milkPresets.length);
    else i = (milkIndex + 1) % milkPresets.length;
    if (i === milkIndex && milkPresets.length > 1) i = (i + 1) % milkPresets.length;
    milkIndex = i;
    try { milkViz.loadPreset(milkPresets[i].preset, 1.2); } catch {}
    updateLabel();
    return milkPresets[i].name;
  }

  function nextPreset(random) {
    if (style !== 'milkdrop') return null;
    if (!milkLoaded) { ensureMilkdrop(); return null; }
    return loadMilkPreset(!!random);
  }

  function milkPixelSize(w, h) {
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    return { w: Math.max(2, Math.round(w * dpr)), h: Math.max(2, Math.round(h * dpr)) };
  }

  function initMilkdrop(w, h) {
    if (!milkCanvas) {
      milkCanvas = document.createElement('canvas');
      milkCanvas.id = 'milkCanvas';
      milkCanvas.style.cssText =
        'position:absolute;inset:0;width:100%;height:100%;z-index:1;pointer-events:none;display:none;';
      stage.appendChild(milkCanvas);
    }
    const sz = milkPixelSize(w, h);
    milkCanvas.width = sz.w;
    milkCanvas.height = sz.h;
    milkViz = milkLib.createVisualizer(actx, milkCanvas, {
      width: sz.w, height: sz.h, pixelRatio: 1,
    });
    milkViz.connectAudio(srcNode);
    milkLastSize = sz.w + 'x' + sz.h;
    milkIndex = -1;
    loadMilkPreset(true);
    milkCanvas.style.display = 'block';
    if (canvas) canvas.style.display = 'none';
  }

  function drawMilkdrop(w, h, t, bands) {
    if (milkFailed) {
      if (milkCanvas) milkCanvas.style.display = 'none';
      if (canvas) canvas.style.display = '';
      drawStatic(w, h, t, bands);
      return;
    }
    if (!milkLoaded) {
      if (milkCanvas) milkCanvas.style.display = 'none';
      if (canvas) canvas.style.display = '';
      if (!milkLoading) ensureMilkdrop();
      drawStatic(w, h, t, bands);
      return;
    }
    if (!milkViz) {
      try { initMilkdrop(w, h); }
      catch (e) {
        milkFailed = true;
        milkViz = null;
        if (milkCanvas) milkCanvas.style.display = 'none';
        if (canvas) canvas.style.display = '';
        drawStatic(w, h, t, bands);
        return;
      }
    }
    if (milkCanvas && milkCanvas.style.display !== 'block') milkCanvas.style.display = 'block';
    if (canvas) canvas.style.display = 'none';
    const sz = milkPixelSize(w, h);
    const size = sz.w + 'x' + sz.h;
    if (milkLastSize !== size) {
      try {
        milkCanvas.width = sz.w;
        milkCanvas.height = sz.h;
        milkViz.setRendererSize(sz.w, sz.h, { pixelRatio: 1 });
      } catch {}
      milkLastSize = size;
    }
    try { milkViz.render(); } catch {}
  }

  function drawStatic(w, h, t, bands) {
    const pal = PALETTES.ambient;
    drawBg(w, h, bands, pal);
    const cx = w / 2, cy = h / 2;
    const R = Math.min(w, h) * 0.2;
    ctx.strokeStyle = hexA(pal[0], 0.3);
    ctx.lineWidth = 1;
    for (let i = 1; i <= 3; i++) {
      ctx.beginPath();
      ctx.arc(cx, cy, R * i * 0.8, 0, TAU);
      ctx.stroke();
    }
  }

  function loop(t) {
    if (!active) { raf = 0; return; }
    raf = requestAnimationFrame(loop);
    // 切到媒体库/追剧页时舞台不可见，暂停绘制省 CPU（音频同步仍继续）
    if (stage && stage.style.visibility === 'hidden') { lastT = t; return; }
    // 144/165Hz 屏幕上限到 ~60fps，避免动画速度和 CPU 成倍变化
    if (lastDraw && t - lastDraw < 15.5) return;
    lastDraw = t;
    const { w, h } = resize();
    const bands = prepareData(t);
    const fn = {
      bars: drawBars,
      ring: drawRing,
      wave: drawWave,
      kaleido: drawKaleido,
      tunnel: drawTunnel,
      particles: drawParticles,
      aurora: drawAurora,
      terrain: drawTerrain,
      pulse: drawPulse,
      ink: drawInk,
      vinyl: drawVinyl,
      bauhaus: drawBauhaus,
      milkdrop: drawMilkdrop,
    }[style] || drawStatic;
    fn(w, h, t, bands);
    lastT = t;
  }

  function init() {
    if (!initDom()) return;
    setStyle(style);
    setMode(mode);
    // 暴露给 app.js
    window.Viz = {
      STYLES,
      setStyle,
      setMode,
      getStyle: () => style,
      getMode: () => mode,
      applyState,
      stop,
      isActive: () => active,
      isAudioFile,
      labelOf,
      nextPreset,
    };
  }

  init();
})();
