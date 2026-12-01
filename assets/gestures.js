/**
 * 手势识别模块：MediaPipe HandLandmarker → 语义手势
 * ---------------------------------------------------------------
 * 输出（约 30fps）：
 *   { detected, gesture, handCount, anchor:{x,y}, pinch, spread }
 * gesture ∈ 'open' | 'fist' | 'pinch' | 'point' | 'peace' | 'two' | 'none'
 * anchor  已镜像（x = 1 - x），直接与屏幕方向一致。
 */

const BONES = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17]
];

const TIPS = [4, 8, 12, 16, 20];

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

/** 单只手的几何分析 */
function analyze(hand) {
  const wrist = hand[0];
  const scale = Math.max(1e-4, dist(wrist, hand[9]));
  const ext = {
    index: dist(hand[8], wrist) > dist(hand[6], wrist) * 1.12,
    middle: dist(hand[12], wrist) > dist(hand[10], wrist) * 1.12,
    ring: dist(hand[16], wrist) > dist(hand[14], wrist) * 1.12,
    pinky: dist(hand[20], wrist) > dist(hand[18], wrist) * 1.12
  };
  ext.thumb = dist(hand[4], hand[5]) / scale > 1.02;

  const count = (ext.index ? 1 : 0) + (ext.middle ? 1 : 0) + (ext.ring ? 1 : 0) + (ext.pinky ? 1 : 0);
  const pinch = dist(hand[4], hand[8]) / scale;

  const center = { x: 0, y: 0 };
  [0, 5, 9, 13, 17].forEach((i) => {
    center.x += hand[i].x / 5;
    center.y += hand[i].y / 5;
  });

  let gesture;
  if (pinch < 0.3) gesture = 'pinch';
  else if (count === 4) gesture = 'open';
  else if (count === 0) gesture = 'fist';
  else if (ext.index && !ext.middle && !ext.ring && !ext.pinky) gesture = 'point';
  else if (ext.index && ext.middle && !ext.ring && !ext.pinky) gesture = 'peace';
  else if (count >= 3) gesture = 'open';
  else gesture = 'none';

  return { hand, ext, count, pinch, center, scale, gesture };
}

function majority(list) {
  const tally = new Map();
  let best = 'none';
  let bestN = 0;
  for (const g of list) {
    const n = (tally.get(g) || 0) + 1;
    tally.set(g, n);
    if (n > bestN) { bestN = n; best = g; }
  }
  return best;
}

/**
 * @param {object} opts
 * @param {HTMLVideoElement} opts.video
 * @param {HTMLCanvasElement} [opts.canvas]  预览画布
 * @param {(s:object)=>void} opts.onFrame
 * @param {(s:object)=>void} [opts.onStatus]
 * @param {(vx:number,vy:number)=>void} [opts.onSwipe]
 */
export function createHandTracker(opts = {}) {
  const video = opts.video;
  const preview = opts.canvas;
  const onFrame = opts.onFrame || (() => {});
  const onStatus = opts.onStatus || (() => {});
  const onSwipe = opts.onSwipe || (() => {});

  let landmarker = null;
  let stream = null;
  let raf = 0;
  let running = false;
  let starting = false;
  let lastVideoTime = -1;

  let smoothPinch = 0.6;
  let smoothAnchor = { x: 0.5, y: 0.5 };
  let smoothSpread = 0;
  const classHistory = [];
  const anchorHistory = [];
  let lastSwipe = 0;
  let lastState = { detected: false, gesture: 'none', handCount: 0, anchor: { x: 0.5, y: 0.5 }, pinch: 0.6, spread: 0 };

  const url = (p) => new URL(p, document.baseURI).href;

  /** 带进度地预取模型，返回 blob URL（失败则退回原始地址）；命中 Cache Storage 时秒开 */
  async function prefetchModel(path, onProgress) {
    const href = url(path);
    const CACHE = 'mp-hand-landmarker-v1';
    try {
      if ('caches' in self) {
        const cache = await caches.open(CACHE);
        const hit = await cache.match(href);
        if (hit) {
          onProgress(1);
          return URL.createObjectURL(await hit.blob());
        }
      }

      const buf = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', href, true);
        xhr.responseType = 'arraybuffer';
        xhr.onprogress = (e) => {
          if (e.lengthComputable) onProgress(e.loaded / e.total);
        };
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) { onProgress(1); resolve(xhr.response); }
          else reject(new Error('HTTP ' + xhr.status));
        };
        xhr.onerror = () => reject(new Error('network'));
        xhr.send();
      });

      if ('caches' in self) {
        caches.open(CACHE)
          .then((c) => c.put(href, new Response(buf.slice(0))))
          .catch(() => {});
      }
      return URL.createObjectURL(new Blob([buf], { type: 'application/octet-stream' }));
    } catch (err) {
      console.warn('[gesture] 模型预取失败，回退直连：', err);
      return href;
    }
  }

  async function loadModule() {
    const mod = await import('../vendor/mediapipe/vision_bundle.mjs');
    return mod;
  }

  async function start() {
    if (running || starting) return;
    starting = true;
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw Object.assign(new Error('浏览器不支持摄像头'), { code: 'unsupported' });
      }

      onStatus({ phase: 'loading', message: '请求摄像头权限…', progress: 0.02 });

      // 摄像头 / 模型 / 推理模块 三路并发，谁慢等谁
      const camPromise = navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } }
      });
      const modelPromise = prefetchModel('./vendor/mediapipe/hand_landmarker.task', (p) => {
        onStatus({ phase: 'loading', message: '下载手势模型…', progress: 0.1 + p * 0.5 });
      });
      const modulePromise = loadModule();

      stream = await camPromise;
      video.srcObject = stream;
      video.play().catch(() => {});
      startPreview();  // 权限一到就先把画面亮出来，模型继续在后台下载

      onStatus({ phase: 'loading', message: '准备手势模型…', progress: 0.08 });
      const modelUrl = await modelPromise;

      onStatus({ phase: 'loading', message: '加载推理引擎…', progress: 0.72 });
      const vision = await modulePromise;
      const fileset = await vision.FilesetResolver.forVisionTasks(url('./vendor/mediapipe/wasm'));

      onStatus({ phase: 'loading', message: '初始化神经网络…', progress: 0.86 });

      const baseOptions = { modelAssetPath: modelUrl, delegate: 'GPU' };
      const build = () => vision.HandLandmarker.createFromOptions(fileset, {
        baseOptions,
        runningMode: 'VIDEO',
        numHands: 2,
        minHandDetectionConfidence: 0.55,
        minHandPresenceConfidence: 0.5,
        minTrackingConfidence: 0.5
      });

      try {
        landmarker = await build();
      } catch (err) {
        console.warn('[gesture] GPU 推理不可用，改用 CPU：', err);
        baseOptions.delegate = 'CPU';
        landmarker = await build();
      }

      onStatus({ phase: 'ready', message: '手势已就绪', progress: 1 });
      running = true;
      stopPreview();
      loop();
    } catch (err) {
      console.error('[gesture]', err);
      const code = err && (err.code || err.name);
      let message = '手势初始化失败';
      if (code === 'NotAllowedError' || code === 'PermissionDeniedError') message = '摄像头权限被拒绝';
      else if (code === 'NotFoundError' || code === 'DevicesNotFoundError') message = '未找到摄像头设备';
      else if (code === 'unsupported') message = '浏览器不支持摄像头';
      else if (err && err.message) message = err.message.slice(0, 60);
      teardown();
      onStatus({ phase: 'error', message, progress: 0 });
    } finally {
      starting = false;
    }
  }

  function teardown() {
    running = false;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    stopPreview();
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    video.srcObject = null;
    if (landmarker) {
      try { landmarker.close(); } catch (_) { /* noop */ }
      landmarker = null;
    }
    lastVideoTime = -1;
  }

  /* ── 模型就绪前的预览：只画摄像头画面，让「点开就有画面」 ── */
  let previewRaf = 0;
  function startPreview() {
    if (!preview) return;
    stopPreview();
    const tick = () => {
      if (landmarker) { stopPreview(); return; }
      if (video.readyState >= 2) draw(null);
      previewRaf = requestAnimationFrame(tick);
    };
    previewRaf = requestAnimationFrame(tick);
  }
  function stopPreview() {
    if (previewRaf) cancelAnimationFrame(previewRaf);
    previewRaf = 0;
  }

  function loop() {
    if (!running) return;
    raf = requestAnimationFrame(loop);
    if (!landmarker || video.readyState < 2) return;
    if (video.currentTime === lastVideoTime) return;
    lastVideoTime = video.currentTime;

    let result;
    try {
      result = landmarker.detectForVideo(video, performance.now());
    } catch (err) {
      console.warn('[gesture] detect error', err);
      return;
    }
    handle(result);
  }

  function handle(result) {
    const hands = (result && result.landmarks) || [];
    if (!hands.length) {
      classHistory.length = 0;
      anchorHistory.length = 0;
      const s = { detected: false, gesture: 'none', handCount: 0, anchor: lastState.anchor, pinch: 0.6, spread: 0 };
      lastState = s;
      onFrame(s);
      draw(null);
      return;
    }

    const analyses = hands.map(analyze);
    analyses.sort((a, b) => b.scale - a.scale);

    let gesture;
    let count = analyses.length;
    let anchor = analyses[0].center;
    let spread = 0;

    if (analyses.length >= 2) {
      const [a, b] = analyses;
      spread = dist(a.center, b.center) / Math.max(a.scale, b.scale);
      anchor = { x: (a.center.x + b.center.x) / 2, y: (a.center.y + b.center.y) / 2 };
      if (a.count >= 3 && b.count >= 3) gesture = 'two';
      else gesture = a.count >= b.count ? a.gesture : b.gesture;
    } else {
      gesture = analyses[0].gesture;
    }

    // 连续量平滑
    const pinch = analyses[0].pinch;
    smoothPinch += (pinch - smoothPinch) * 0.35;
    smoothSpread += (spread - smoothSpread) * 0.25;
    smoothAnchor.x += (anchor.x - smoothAnchor.x) * 0.4;
    smoothAnchor.y += (anchor.y - smoothAnchor.y) * 0.4;

    // 手势去抖（近 5 帧多数表决）
    classHistory.push(gesture);
    if (classHistory.length > 5) classHistory.shift();
    const stable = majority(classHistory);

    const now = performance.now();
    const mx = 1 - smoothAnchor.x;
    anchorHistory.push({ x: mx, y: smoothAnchor.y, t: now });
    while (anchorHistory.length && now - anchorHistory[0].t > 160) anchorHistory.shift();

    // 挥手：横向速度足够大时触发一次
    if (anchorHistory.length >= 3 && stable === 'open' && now - lastSwipe > 700) {
      const first = anchorHistory[0];
      const last = anchorHistory[anchorHistory.length - 1];
      const dt = Math.max(0.001, (last.t - first.t) / 1000);
      const vx = (last.x - first.x) / dt;
      const vy = (last.y - first.y) / dt;
      if (Math.abs(vx) > 1.6 && Math.abs(vx) > Math.abs(vy) * 1.4) {
        lastSwipe = now;
        onSwipe(clamp(vx, -6, 6), vy);
      }
    }

    const state = {
      detected: true,
      gesture: stable,
      handCount: count,
      anchor: { x: mx, y: smoothAnchor.y },
      pinch: clamp(smoothPinch, 0, 2),
      spread: smoothSpread
    };
    lastState = state;
    onFrame(state);
    draw(analyses);
  }

  /* ── 预览绘制 ─────────────────────────────────────── */
  function draw(analyses) {
    if (!preview) return;
    const ctx = preview.getContext('2d');
    const W = preview.width;
    const H = preview.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#04100d';
    ctx.fillRect(0, 0, W, H);

    let ox = 0; let oy = 0; let dw = W; let dh = H;
    if (video.videoWidth) {
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const k = Math.max(W / vw, H / vh);
      dw = vw * k;
      dh = vh * k;
      ox = (W - dw) / 2;
      oy = (H - dh) / 2;
      ctx.save();
      ctx.translate(W, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(video, ox, oy, dw, dh);
      ctx.restore();
    }

    // 暗化 + 色调
    ctx.fillStyle = 'rgba(3, 16, 13, 0.42)';
    ctx.fillRect(0, 0, W, H);
    const grad = ctx.createRadialGradient(W / 2, H * 0.55, 0, W / 2, H * 0.55, W * 0.75);
    grad.addColorStop(0, 'rgba(125, 255, 201, 0.06)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0.35)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, W, H);

    if (!analyses) return;

    const px = (lm) => W - (ox + lm.x * dw);
    const py = (lm) => oy + lm.y * dh;

    for (const a of analyses) {
      const color = a.gesture === 'open' ? '125,255,201'
        : a.gesture === 'fist' ? '255,214,140'
        : a.gesture === 'pinch' ? '160,220,255'
        : '125,255,201';

      ctx.lineCap = 'round';
      ctx.lineWidth = 2;
      ctx.strokeStyle = `rgba(${color}, 0.55)`;
      ctx.beginPath();
      for (const [i, j] of BONES) {
        ctx.moveTo(px(a.hand[i]), py(a.hand[i]));
        ctx.lineTo(px(a.hand[j]), py(a.hand[j]));
      }
      ctx.stroke();

      for (let i = 0; i < a.hand.length; i++) {
        const isTip = TIPS.includes(i);
        ctx.beginPath();
        ctx.arc(px(a.hand[i]), py(a.hand[i]), isTip ? 3.1 : 1.9, 0, Math.PI * 2);
        ctx.fillStyle = isTip ? `rgba(${color}, 1)` : 'rgba(235,255,247,0.72)';
        ctx.fill();
      }

      // 捏合指示
      if (a.pinch < 0.55) {
        const x1 = px(a.hand[4]); const y1 = py(a.hand[4]);
        const x2 = px(a.hand[8]); const y2 = py(a.hand[8]);
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        ctx.lineTo(x2, y2);
        ctx.strokeStyle = 'rgba(160,220,255,0.9)';
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
    }
  }

  function stop() {
    teardown();
    if (preview) {
      const ctx = preview.getContext('2d');
      ctx.clearRect(0, 0, preview.width, preview.height);
      ctx.fillStyle = '#04100d';
      ctx.fillRect(0, 0, preview.width, preview.height);
    }
  }

  return {
    start,
    stop,
    get running() { return running; },
    get starting() { return starting; }
  };
}

/** 供测试使用的几何分类器 */
export function analyzeLandmarks(hand) {
  return analyze(hand);
}
