/**
 * 3D 粒子圣诞树
 * ---------------------------------------------------------------
 * · 约 5 万颗 GPU 粒子组成冷杉树体 / 顶部星辰 / 飘雪 / 地面辉光
 * · 自定义后处理：亮度提取 → 多级高斯模糊 → 泛光合成 → ACES 色调映射
 * · 交互：鼠标拖拽 / 滚轮 / 双击，以及摄像头手势（见 gestures.js）
 */
import * as THREE from 'three';
import { createHandTracker } from './gestures.js?v=4';

/* ══════════════════════════════════════════════════════════════
   0. 基础工具
   ══════════════════════════════════════════════════════════════ */
const TAU = Math.PI * 2;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const lerp = (a, b, t) => a + (b - a) * t;
const damp = (cur, target, lambda, dt) => lerp(cur, target, 1 - Math.exp(-lambda * dt));
const rnd = (a = 1, b = 0) => b + Math.random() * (a - b);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const isCoarse = window.matchMedia('(pointer: coarse)').matches;
const isSmall = Math.min(window.innerWidth, window.innerHeight) < 640;
const MOBILE = isCoarse || isSmall;
const MAX_DPR = Math.min(window.devicePixelRatio || 1, MOBILE ? 2 : 1.75);

const TREE = {
  base: -3.45,
  height: 7.1,
  radius: 2.72,
  get tip() { return this.base + this.height; }
};

const PALETTES = [
  {
    name: '翡翠森林',
    a: '#07301f', b: '#1c9c6e', c: '#7dffc9', light: '#ffcf7a',
    core: '#fffdf2', tip: '#ffc86b', glow: '#5fe6b0'
  },
  {
    name: '极光冰蓝',
    a: '#04202e', b: '#1580ab', c: '#5fe0ff', light: '#d8fbff',
    core: '#f4ffff', tip: '#7fdcff', glow: '#61d8ff'
  },
  {
    name: '玫瑰糖霜',
    a: '#2a0a17', b: '#a8315c', c: '#ff8fba', light: '#ffd6e0',
    core: '#fff6f6', tip: '#ff9bbf', glow: '#ff9fc4'
  },
  {
    name: '鎏金暖夜',
    a: '#2a1803', b: '#b07414', c: '#ffd06a', light: '#ffe6ae',
    core: '#fff6e0', tip: '#ffb84d', glow: '#ffcf6b'
  }
];

/* ══════════════════════════════════════════════════════════════
   1. 渲染器 / 场景 / 相机
   ══════════════════════════════════════════════════════════════ */
const canvas = document.getElementById('scene');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    alpha: true,
    powerPreference: 'high-performance',
    stencil: false
  });
} catch (err) {
  document.getElementById('loadSub').textContent = '当前浏览器不支持 WebGL';
  throw err;
}
renderer.setPixelRatio(MAX_DPR);
renderer.setSize(window.innerWidth, window.innerHeight, false);
renderer.setClearColor(0x000000, 0);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(45, window.innerWidth / window.innerHeight, 0.1, 200);
camera.position.set(0, 0.7, 16);

/* ══════════════════════════════════════════════════════════════
   2. 后处理：泛光 + 天空 + 色调映射
   ══════════════════════════════════════════════════════════════ */
const QUAD_VERT = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}`;

const BRIGHT_FRAG = /* glsl */`
varying vec2 vUv;
uniform sampler2D tDiffuse;
uniform float uThreshold;
uniform float uKnee;

void main() {
  vec3 c = texture2D(tDiffuse, vUv).rgb;
  float br = max(c.r, max(c.g, c.b));
  float knee = uKnee;
  float soft = clamp(br - uThreshold + knee, 0.0, 2.0 * knee);
  soft = soft * soft / (4.0 * knee + 1e-4);
  float contrib = max(soft, br - uThreshold) / max(br, 1e-4);
  gl_FragColor = vec4(c * contrib, 1.0);
}`;

const BLUR_FRAG = /* glsl */`
varying vec2 vUv;
uniform sampler2D tDiffuse;
uniform vec2 uDirection;

void main() {
  vec4 sum = texture2D(tDiffuse, vUv) * 0.2270270270;
  sum += texture2D(tDiffuse, vUv + uDirection * 1.3846153846) * 0.3162162162;
  sum += texture2D(tDiffuse, vUv - uDirection * 1.3846153846) * 0.3162162162;
  sum += texture2D(tDiffuse, vUv + uDirection * 3.2307692308) * 0.0702702703;
  sum += texture2D(tDiffuse, vUv - uDirection * 3.2307692308) * 0.0702702703;
  gl_FragColor = sum;
}`;

const UPSAMPLE_FRAG = /* glsl */`
varying vec2 vUv;
uniform sampler2D tDiffuse;
uniform float uWeight;
void main() {
  gl_FragColor = vec4(texture2D(tDiffuse, vUv).rgb * uWeight, 1.0);
}`;

const COMPOSITE_FRAG = /* glsl */`
precision highp float;
varying vec2 vUv;

uniform sampler2D tScene;
uniform sampler2D tBloom;
uniform vec2  uResolution;
uniform float uTime;
uniform float uBloom;
uniform float uExposure;
uniform vec3  uTint;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

vec3 ACES(vec3 x) {
  return clamp((x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14), 0.0, 1.0);
}

// 一层星点：cell 越小越密，keep 越大越稀
float starField(vec2 uv, float cell, float keep, float core, float speed) {
  vec2 g = uv * uResolution / cell;
  vec2 id = floor(g);
  vec2 f = fract(g) - 0.5;
  float h = hash21(id);
  float d = length(f);
  float s = (1.0 - smoothstep(0.0, core, d)) * step(keep, h);
  s *= 0.55 + 0.45 * sin(uTime * speed + h * 43.0);
  return s;
}

// 流星：一条拖尾划过夜空
float meteor(vec2 uv, float offset, float speed) {
  float t = fract(uTime * speed + offset);
  float life = smoothstep(0.0, 0.06, t) * (1.0 - smoothstep(0.26, 0.42, t));
  vec2 dir = normalize(vec2(0.88, -0.48));
  vec2 head = vec2(0.68 - 0.86 * t, 0.94 - 0.47 * t);
  vec2 q = uv - head;
  float bh = -dot(q, dir);
  float perp = abs(dot(q, vec2(-dir.y, dir.x)));
  float tail = smoothstep(0.40, 0.02, bh) * step(-0.04, bh);
  float line = exp(-perp * perp * 9000.0);
  return tail * line * life;
}

vec3 sky(vec2 uv) {
  float aspect = uResolution.x / max(uResolution.y, 1.0);
  vec3 top = vec3(0.004, 0.011, 0.019);
  vec3 mid = vec3(0.008, 0.030, 0.036);
  vec3 low = vec3(0.014, 0.018, 0.015);

  vec3 c = mix(low, mid, smoothstep(0.0, 0.52, uv.y));
  c = mix(c, top, smoothstep(0.42, 1.0, uv.y));

  // 树后暖光
  vec2 d = (uv - vec2(0.5, 0.40)) * vec2(aspect, 1.0);
  c += vec3(0.030, 0.022, 0.010) * exp(-length(d) * 3.4);

  // 极光辉带
  float band = sin(uv.x * 5.2 + uTime * 0.055) * 0.5 + 0.5;
  band *= sin(uv.x * 2.1 - uTime * 0.031 + 1.7) * 0.5 + 0.5;
  c += vec3(0.006, 0.026, 0.022) * band * smoothstep(0.5, 1.0, uv.y);

  // 星云（淡银河带）
  float n1 = sin(uv.x * 3.2 + sin(uv.y * 2.4 + uTime * 0.02) * 1.35) * 0.5 + 0.5;
  float n2 = sin(uv.y * 4.6 - uv.x * 1.7 + uTime * 0.012) * 0.5 + 0.5;
  float neb = smoothstep(0.52, 1.0, n1 * 0.62 + n2 * 0.55);
  neb *= smoothstep(0.0, 0.5, uv.y) * (1.0 - smoothstep(0.55, 1.05, abs(uv.x - 0.5) * 1.5));
  c += mix(vec3(0.020, 0.032, 0.075), vec3(0.055, 0.028, 0.070), n2) * neb * 1.15;

  // 星点：细密 → 明亮 → 疏散，三层叠加
  float st = starField(uv, 2.2, 0.9920, 0.085, 1.6) * 0.55;
  st += starField(uv, 4.7, 0.9820, 0.075, 2.4) * 0.75;
  st += starField(uv, 9.5, 0.9500, 0.060, 3.3) * 0.55;
  c += vec3(0.66, 0.76, 0.94) * st * smoothstep(0.02, 0.35, uv.y);

  // 流星（两道，交替划过）
  float mt = meteor(uv, 0.0, 0.055) + meteor(uv, 0.55, 0.037) * 0.8;
  c += vec3(0.78, 0.90, 1.0) * mt * 1.4;

  return c;
}

void main() {
  vec3 base = sky(vUv);
  vec3 sc = texture2D(tScene, vUv).rgb;
  vec3 bloom = texture2D(tBloom, vUv).rgb;

  vec3 col = base + sc + bloom * uBloom;
  col *= uExposure;
  col *= uTint;

  // 暗角
  float v = length((vUv - 0.5) * vec2(1.02, 1.0)) * 1.42;
  col *= mix(0.62, 1.0, smoothstep(1.05, 0.25, v));

  col = ACES(col);
  col = pow(max(col, 0.0), vec3(1.0 / 2.2));

  // 细颗粒，消除色带
  float g = hash21(vUv * uResolution + fract(uTime) * 131.0);
  col += (g - 0.5) * 0.012;

  gl_FragColor = vec4(col, 1.0);
}`;

class PostFX {
  constructor(renderer, scene, camera) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.enabled = true;

    this.quadScene = new THREE.Scene();
    this.quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial());
    this.quad.frustumCulled = false;
    this.quadScene.add(this.quad);

    const type = renderer.capabilities.isWebGL2 ? THREE.HalfFloatType : THREE.UnsignedByteType;
    this.rtType = type;
    this.base = {
      type,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false
    };

    this.brightMat = new THREE.ShaderMaterial({
      vertexShader: QUAD_VERT,
      fragmentShader: BRIGHT_FRAG,
      uniforms: { tDiffuse: { value: null }, uThreshold: { value: 0.52 }, uKnee: { value: 0.22 } },
      depthTest: false,
      depthWrite: false
    });

    this.blurMat = new THREE.ShaderMaterial({
      vertexShader: QUAD_VERT,
      fragmentShader: BLUR_FRAG,
      uniforms: { tDiffuse: { value: null }, uDirection: { value: new THREE.Vector2() } },
      depthTest: false,
      depthWrite: false
    });

    this.upsampleMat = new THREE.ShaderMaterial({
      vertexShader: QUAD_VERT,
      fragmentShader: UPSAMPLE_FRAG,
      uniforms: { tDiffuse: { value: null }, uWeight: { value: 0.85 } },
      transparent: true,
      blending: THREE.AdditiveBlending,
      depthTest: false,
      depthWrite: false
    });

    this.compositeMat = new THREE.ShaderMaterial({
      vertexShader: QUAD_VERT,
      fragmentShader: COMPOSITE_FRAG,
      uniforms: {
        tScene: { value: null },
        tBloom: { value: null },
        uResolution: { value: new THREE.Vector2(1, 1) },
        uTime: { value: 0 },
        uBloom: { value: 0.72 },
        uExposure: { value: 0.92 },
        uTint: { value: new THREE.Color(1, 1, 1) }
      },
      depthTest: false,
      depthWrite: false
    });

    this.levels = [];
    this.rtScene = null;
    this.rtBright = null;
  }

  setSize(w, h) {
    this.dispose();
    this.width = w;
    this.height = h;

    this.rtScene = new THREE.WebGLRenderTarget(w, h, { ...this.base, depthBuffer: true });
    this.rtScene.texture.colorSpace = THREE.NoColorSpace;

    const hw = Math.max(2, Math.floor(w / 2));
    const hh = Math.max(2, Math.floor(h / 2));
    this.rtBright = new THREE.WebGLRenderTarget(hw, hh, this.base);
    this.rtBright.texture.colorSpace = THREE.NoColorSpace;

    let lw = hw;
    let lh = hh;
    for (let i = 0; i < 3; i++) {
      if (i > 0) {
        lw = Math.max(2, Math.floor(lw / 2));
        lh = Math.max(2, Math.floor(lh / 2));
      }
      const a = new THREE.WebGLRenderTarget(lw, lh, this.base);
      const b = new THREE.WebGLRenderTarget(lw, lh, this.base);
      a.texture.colorSpace = THREE.NoColorSpace;
      b.texture.colorSpace = THREE.NoColorSpace;
      this.levels.push({ a, b, w: lw, h: lh });
    }

    this.compositeMat.uniforms.uResolution.value.set(w, h);
  }

  dispose() {
    if (this.rtScene) this.rtScene.dispose();
    if (this.rtBright) this.rtBright.dispose();
    for (const lv of this.levels) {
      lv.a.dispose();
      lv.b.dispose();
    }
    this.levels = [];
  }

  blit(material, target) {
    const r = this.renderer;
    this.quad.material = material;
    r.setRenderTarget(target);
    r.render(this.quadScene, this.quadCam);
  }

  blurPass(src, dst, w, h, horiz) {
    const u = this.blurMat.uniforms;
    u.tDiffuse.value = src;
    u.uDirection.value.set(horiz ? 1 / w : 0, horiz ? 0 : 1 / h);
    this.blit(this.blurMat, dst);
  }

  addPass(src, dst, weight) {
    const r = this.renderer;
    const u = this.upsampleMat.uniforms;
    u.tDiffuse.value = src;
    u.uWeight.value = weight;
    const prev = r.autoClear;
    r.autoClear = false;
    this.blit(this.upsampleMat, dst);
    r.autoClear = prev;
  }

  render(time) {
    const r = this.renderer;
    if (!this.rtScene) return;

    r.setRenderTarget(this.rtScene);
    r.render(this.scene, this.camera);

    this.brightMat.uniforms.tDiffuse.value = this.rtScene.texture;
    this.blit(this.brightMat, this.rtBright);

    let src = this.rtBright.texture;
    for (const lv of this.levels) {
      this.blurPass(src, lv.a, lv.w, lv.h, true);
      this.blurPass(lv.a.texture, lv.b, lv.w, lv.h, false);
      src = lv.b.texture;
    }

    for (let i = this.levels.length - 1; i > 0; i--) {
      this.addPass(this.levels[i].b.texture, this.levels[i - 1].b, 0.72);
    }

    const c = this.compositeMat.uniforms;
    c.tScene.value = this.rtScene.texture;
    c.tBloom.value = this.levels[0].b.texture;
    c.uTime.value = time;
    this.blit(this.compositeMat, null);
  }
}

const post = new PostFX(renderer, scene, camera);

/* ══════════════════════════════════════════════════════════════
   3. 粒子着色器
   ══════════════════════════════════════════════════════════════ */
const TREE_VERT = /* glsl */`
uniform float uTime;
uniform float uIntro;
uniform float uExpand;
uniform float uPixelRatio;
uniform float uSizeScale;
uniform float uBright;
uniform float uSway;
uniform vec3  uColA;
uniform vec3  uColB;
uniform vec3  uColC;
uniform vec3  uColL;

attribute float aGrad;
attribute float aKind;
attribute float aHue;
attribute float aSize;
attribute float aPhase;
attribute vec3  aDir;

varying vec3  vColor;
varying float vFade;

void main() {
  float t = uTime;

  // 入场：粒子从远处飞入
  float reveal = smoothstep(0.0, 1.0, clamp(uIntro * 1.45 - aPhase * 0.45, 0.0, 1.0));
  float ease = 1.0 - pow(1.0 - reveal, 3.0);
  vec3 p = position + aDir * (1.0 - ease) * 11.0;

  // 呼吸摇曳
  p.x += sin(t * 0.55 + position.y * 0.9 + aPhase * 2.0) * 0.045 * uSway;
  p.z += cos(t * 0.47 + position.y * 0.8 + aPhase * 2.4) * 0.045 * uSway;

  // 绽放 / 聚拢
  p += aDir * uExpand * (0.72 + aPhase * 1.9);
  p.y += uExpand * (aHue - 0.5) * 1.1;

  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;

  vec3 base = aGrad < 0.5
    ? mix(uColA, uColB, aGrad * 2.0)
    : mix(uColB, uColC, (aGrad - 0.5) * 2.0);

  vec3 col = base;
  if (aKind > 1.5)      col = mix(vec3(0.92, 1.0, 1.0), uColL, 0.2);
  else if (aKind > 0.5) col = uColL;

  float isLight = step(0.5, aKind);
  float tw = 0.74 + 0.26 * sin(t * 2.2 + aPhase * 37.0);
  float sparkle = 0.32 + 0.95 * pow(0.5 + 0.5 * sin(t * 3.3 + aPhase * 63.0), 4.0);
  tw = mix(tw, sparkle, isLight);

  float size = aSize * uSizeScale * uPixelRatio * (1.0 / max(-mv.z, 0.6));
  gl_PointSize = clamp(size, 0.55, 46.0) * (1.0 + uExpand * 0.3);

  vColor = col * (0.44 + 0.56 * tw) * uBright * (0.5 + 0.5 * ease) * (0.8 + aHue * 0.34);
  vFade = ease * 0.94 + 0.06;
}`;

const SNOW_VERT = /* glsl */`
uniform float uTime;
uniform float uPixelRatio;
uniform float uSizeScale;
uniform float uOpacity;

attribute float aSize;
attribute float aPhase;
attribute float aSpeed;

varying float vA;

void main() {
  vec3 p = position;
  float range = 32.0;
  p.y = mod(p.y - uTime * (0.42 + aSpeed * 0.9), range) - 14.0;
  p.x += sin(uTime * 0.23 + aPhase * 19.0) * 1.1;
  p.z += cos(uTime * 0.19 + aPhase * 15.0) * 1.1;

  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mv;

  gl_PointSize = clamp(aSize * uSizeScale * uPixelRatio * (1.0 / max(-mv.z, 0.6)), 0.5, 9.0);

  float twinkle = 0.45 + 0.55 * abs(sin(uTime * 0.8 + aPhase * 31.0));
  vA = twinkle * uOpacity * smoothstep(34.0, 12.0, length(p.xz));
}`;

const SOFT_FRAG = /* glsl */`
varying vec3 vColor;
varying float vFade;

void main() {
  vec2 q = gl_PointCoord - 0.5;
  float d2 = dot(q, q) * 4.0;
  if (d2 > 1.0) discard;
  float core = exp(-d2 * 10.0);
  float halo = exp(-d2 * 2.6) * 0.4;
  float a = (core * 0.92 + halo) * vFade;
  gl_FragColor = vec4(vColor, a);
}`;

const SNOW_FRAG = /* glsl */`
varying float vA;
uniform vec3 uColor;
void main() {
  vec2 q = gl_PointCoord - 0.5;
  float d2 = dot(q, q) * 4.0;
  if (d2 > 1.0) discard;
  float a = exp(-d2 * 3.4) * vA;
  gl_FragColor = vec4(uColor, a);
}`;

function particleMaterial(colors) {
  return new THREE.ShaderMaterial({
    vertexShader: TREE_VERT,
    fragmentShader: SOFT_FRAG,
    uniforms: {
      uTime: { value: 0 },
      uIntro: { value: 0 },
      uExpand: { value: 0 },
      uPixelRatio: { value: MAX_DPR },
      uSizeScale: { value: 900 },
      uBright: { value: 1 },
      uSway: { value: 1 },
      uColA: { value: new THREE.Color(colors.a) },
      uColB: { value: new THREE.Color(colors.b) },
      uColC: { value: new THREE.Color(colors.c) },
      uColL: { value: new THREE.Color(colors.light) }
    },
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthTest: false,
    depthWrite: false
  });
}

/* ══════════════════════════════════════════════════════════════
   4. 几何生成
   ══════════════════════════════════════════════════════════════ */
const COUNT = MOBILE ? 26000 : 52000;

function buildTreeGeometry(count) {
  const pos = new Float32Array(count * 3);
  const dir = new Float32Array(count * 3);
  const grad = new Float32Array(count);
  const kind = new Float32Array(count);
  const hue = new Float32Array(count);
  const size = new Float32Array(count);
  const phase = new Float32Array(count);

  const { base, height: H, radius: R } = TREE;

  for (let i = 0; i < count; i++) {
    const i3 = i * 3;

    const lightRoll = Math.random();
    let kindVal = 0;
    if (lightRoll < 0.055) kindVal = 1;
    else if (lightRoll < 0.073) kindVal = 2;

    // 圆锥面积加权：底部更密
    let u = 1 - Math.sqrt(1 - Math.random());
    u = Math.pow(u, 0.94);
    u = clamp(u + rnd(0.006, -0.006), 0, 1);

    // 冷杉的分层轮廓
    const tier = 1 + 0.055 * Math.cos(u * Math.PI * 6.8);
    let r = R * Math.pow(1 - u, 1.06) * tier;
    if (u < 0.05) r *= 1.05;

    // 38% 螺旋枝层，其余均匀铺面
    let theta;
    if (Math.random() < 0.38) {
      const band = (Math.random() * 4) | 0;
      theta = u * TAU * 5.0 + band * (TAU / 4) + rnd(0.3, -0.3);
    } else {
      theta = Math.random() * TAU;
    }

    // 少量粒子放到内部，形成体积感
    r *= Math.random() < 0.12 ? rnd(0.95, 0.55) : rnd(1.0, 0.93);

    const y = base + u * H + rnd(0.05, -0.05);
    const x = Math.cos(theta) * r;
    const z = Math.sin(theta) * r;

    pos[i3] = x;
    pos[i3 + 1] = y;
    pos[i3 + 2] = z;

    // 绽放方向：自轴线向外、略向上
    const dl = Math.hypot(x, z) || 1;
    const dx = (x / dl) * 0.92 + rnd(0.35, -0.35);
    const dy = rnd(0.55, -0.15);
    const dz = (z / dl) * 0.92 + rnd(0.35, -0.35);
    const dn = Math.hypot(dx, dy, dz) || 1;
    dir[i3] = dx / dn;
    dir[i3 + 1] = dy / dn;
    dir[i3 + 2] = dz / dn;

    grad[i] = u;
    kind[i] = kindVal;
    hue[i] = Math.random();
    phase[i] = Math.random();

    if (kindVal === 1) size[i] = rnd(0.058, 0.03);
    else if (kindVal === 2) size[i] = rnd(0.044, 0.024);
    else size[i] = rnd(0.028, 0.011);
  }

  // 金色灯串：两条反向缠绕的螺线
  const garland = Math.min(1600, Math.floor(count * 0.03));
  for (let k = 0; k < garland; k++) {
    const i = count - 1 - k;
    const i3 = i * 3;
    const u = 0.03 + (k / garland) * 0.95;
    const theta = u * TAU * 4.2 + (k % 2) * Math.PI;
    const r = R * Math.pow(1 - u, 1.06) * rnd(1.03, 0.99);
    const y = base + u * H + rnd(0.02, -0.02);
    const x = Math.cos(theta) * r;
    const z = Math.sin(theta) * r;

    pos[i3] = x;
    pos[i3 + 1] = y;
    pos[i3 + 2] = z;

    const dl = Math.hypot(x, z) || 1;
    dir[i3] = (x / dl) * 0.9;
    dir[i3 + 1] = rnd(0.5, -0.1);
    dir[i3 + 2] = (z / dl) * 0.9;

    grad[i] = u;
    kind[i] = 1;
    hue[i] = Math.random();
    phase[i] = Math.random();
    size[i] = rnd(0.05, 0.032);
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aDir', new THREE.BufferAttribute(dir, 3));
  g.setAttribute('aGrad', new THREE.BufferAttribute(grad, 1));
  g.setAttribute('aKind', new THREE.BufferAttribute(kind, 1));
  g.setAttribute('aHue', new THREE.BufferAttribute(hue, 1));
  g.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
  g.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1));
  return g;
}

function buildStarGeometry(count) {
  const pos = new Float32Array(count * 3);
  const dir = new Float32Array(count * 3);
  const grad = new Float32Array(count);
  const kind = new Float32Array(count);
  const hue = new Float32Array(count);
  const size = new Float32Array(count);
  const phase = new Float32Array(count);

  // 五角星：外顶点 / 内顶点交替，扇形三角剖分后均匀采样
  const R = 1.0;
  const POINTS = 5;
  const INNER = 0.42;
  const verts = [];
  for (let i = 0; i < POINTS * 2; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / POINTS;
    const rad = i % 2 === 0 ? R : R * INNER;
    verts.push({ x: Math.cos(a) * rad, y: Math.sin(a) * rad });
  }
  const tris = [];
  let total = 0;
  for (let i = 0; i < verts.length; i++) {
    const a = verts[i];
    const b = verts[(i + 1) % verts.length];
    const area = Math.abs(a.x * b.y - b.x * a.y) * 0.5;
    total += area;
    tris.push({ a, b, area });
  }
  let acc = 0;
  for (const t of tris) {
    acc += t.area / total;
    t.acc = acc;
  }

  for (let i = 0; i < count; i++) {
    const i3 = i * 3;
    const onEdge = Math.random() < 0.58;
    let x;
    let y;

    if (onEdge) {
      // 轮廓：沿 10 条边分布，让星形更锐利
      const e = (Math.random() * verts.length) | 0;
      const a = verts[e];
      const b = verts[(e + 1) % verts.length];
      const t = Math.random();
      x = a.x + (b.x - a.x) * t + rnd(0.014, -0.014);
      y = a.y + (b.y - a.y) * t + rnd(0.014, -0.014);
    } else {
      const pick = Math.random();
      const tri = tris.find((tt) => pick <= tt.acc) || tris[tris.length - 1];
      let u = Math.random();
      let v = Math.random();
      if (u + v > 1) { u = 1 - u; v = 1 - v; }
      x = tri.a.x * u + tri.b.x * v;
      y = tri.a.y * u + tri.b.y * v;
    }

    const rr = Math.hypot(x, y);
    const z = rnd(0.05, -0.05) * (1 - (rr / R) * 0.8);

    pos[i3] = x;
    pos[i3 + 1] = y;
    pos[i3 + 2] = z;

    const dl = Math.hypot(x, y, 0.001) || 1;
    dir[i3] = (x / dl) * 0.7;
    dir[i3 + 1] = (y / dl) * 0.7;
    dir[i3 + 2] = rnd(0.6, -0.6);

    grad[i] = clamp(rr / R + 0.04, 0, 1);
    kind[i] = 0;
    hue[i] = Math.random();
    phase[i] = Math.random();
    size[i] = onEdge ? rnd(0.034, 0.02) : rnd(0.026, 0.012);
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aDir', new THREE.BufferAttribute(dir, 3));
  g.setAttribute('aGrad', new THREE.BufferAttribute(grad, 1));
  g.setAttribute('aKind', new THREE.BufferAttribute(kind, 1));
  g.setAttribute('aHue', new THREE.BufferAttribute(hue, 1));
  g.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
  g.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1));
  return g;
}

function buildSnowGeometry(count) {
  const pos = new Float32Array(count * 3);
  const size = new Float32Array(count);
  const phase = new Float32Array(count);
  const speed = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    const i3 = i * 3;
    const radius = 3 + Math.sqrt(Math.random()) * 15;
    const angle = Math.random() * TAU;
    pos[i3] = Math.cos(angle) * radius;
    pos[i3 + 1] = rnd(18, -14);
    pos[i3 + 2] = Math.sin(angle) * radius * 0.8 - 2;
    size[i] = rnd(0.028, 0.008);
    phase[i] = Math.random();
    speed[i] = Math.random();
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
  g.setAttribute('aPhase', new THREE.BufferAttribute(phase, 1));
  g.setAttribute('aSpeed', new THREE.BufferAttribute(speed, 1));
  return g;
}

/* ══════════════════════════════════════════════════════════════
   5. 场景装配
   ══════════════════════════════════════════════════════════════ */
const theme = PALETTES[0];
const treeMat = particleMaterial(theme);
const tree = new THREE.Points(buildTreeGeometry(COUNT), treeMat);
tree.frustumCulled = false;
scene.add(tree);

const starMat = particleMaterial({
  a: theme.core, b: theme.core, c: theme.tip, light: theme.tip
});
starMat.uniforms.uSway.value = 0.25;
starMat.uniforms.uBright.value = 0.92;
const starGeo = buildStarGeometry(MOBILE ? 1500 : 2600);
const star = new THREE.Points(starGeo, starMat);
star.position.set(0, TREE.tip + 0.95, 0);
star.frustumCulled = false;
scene.add(star);

// 星芒光晕
function glowTexture() {
  const s = 256;
  const cv = document.createElement('canvas');
  cv.width = cv.height = s;
  const ctx = cv.getContext('2d');
  const g = ctx.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
  g.addColorStop(0.0, 'rgba(255,255,255,0.95)');
  g.addColorStop(0.12, 'rgba(255,246,220,0.62)');
  g.addColorStop(0.32, 'rgba(255,214,150,0.20)');
  g.addColorStop(0.62, 'rgba(255,196,120,0.05)');
  g.addColorStop(1.0, 'rgba(255,180,100,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, s, s);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const haloMat = new THREE.SpriteMaterial({
  map: glowTexture(),
  color: new THREE.Color(theme.tip),
  transparent: true,
  blending: THREE.AdditiveBlending,
  depthTest: false,
  depthWrite: false,
  opacity: 0.34
});
const halo = new THREE.Sprite(haloMat);
halo.position.copy(star.position);
halo.scale.set(2.7, 2.7, 1);
scene.add(halo);

// 飘雪
const snowMat = new THREE.ShaderMaterial({
  vertexShader: SNOW_VERT,
  fragmentShader: SNOW_FRAG,
  uniforms: {
    uTime: { value: 0 },
    uPixelRatio: { value: MAX_DPR },
    uSizeScale: { value: 900 },
    uOpacity: { value: 0.78 },
    uColor: { value: new THREE.Color('#d9f5ff') }
  },
  transparent: true,
  blending: THREE.AdditiveBlending,
  depthTest: false,
  depthWrite: false
});
const snow = new THREE.Points(buildSnowGeometry(MOBILE ? 1200 : 2400), snowMat);
snow.frustumCulled = false;
scene.add(snow);

// 地面辉光
const groundMat = new THREE.ShaderMaterial({
  vertexShader: /* glsl */`
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */`
    varying vec2 vUv;
    uniform float uTime;
    uniform vec3  uColor;
    void main() {
      vec2 p = (vUv - 0.5) * 2.0;
      float d = length(p);
      float a = exp(-d * d * 3.4) * 0.24;
      a *= smoothstep(0.96, 0.45, d);
      float pulse = 0.85 + 0.15 * sin(uTime * 0.7);
      gl_FragColor = vec4(uColor * a * pulse, 1.0);
    }`,
  uniforms: {
    uTime: { value: 0 },
    uColor: { value: new THREE.Color(theme.glow) }
  },
  transparent: true,
  blending: THREE.AdditiveBlending,
  depthTest: false,
  depthWrite: false
});
const ground = new THREE.Mesh(new THREE.PlaneGeometry(16, 16), groundMat);
ground.rotation.x = -Math.PI / 2;
ground.position.y = TREE.base - 0.02;
scene.add(ground);

/* ══════════════════════════════════════════════════════════════
   6. 状态与相机
   ══════════════════════════════════════════════════════════════ */
const state = {
  time: 0,
  intro: 0,
  introAt: -1,
  introDone: false,
  expand: 0,
  expandGoal: 0,
  burst: 0,
  themeIndex: 0,
  autoSpin: true,
  gestureOn: false,
  lastInput: 0
};

const rig = {
  yaw: 0.55,
  pitch: 0.1,
  dist: 15.6,
  tYaw: 0.55,
  tPitch: 0.1,
  tDist: 15.6
};

/** 让树完整入镜所需的相机距离（同时考虑竖屏窄视野） */
let fitDist = 13.4;
function computeFit() {
  const vFov = THREE.MathUtils.degToRad(camera.fov);
  const tanV = Math.tan(vFov / 2);
  const needV = 4.45 / tanV;
  const needH = 3.15 / (tanV * camera.aspect);
  return Math.max(needV, needH) * 1.16;
}

const colorTargets = {
  tree: ['a', 'b', 'c', 'light'].map((k) => new THREE.Color(theme[k])),
  star: ['core', 'core', 'tip', 'tip'].map((k) => new THREE.Color(theme[k])),
  glow: new THREE.Color(theme.glow)
};
const colorCurrent = {
  tree: ['a', 'b', 'c', 'light'].map((k) => new THREE.Color(theme[k])),
  star: ['core', 'core', 'tip', 'tip'].map((k) => new THREE.Color(theme[k])),
  glow: new THREE.Color(theme.glow)
};

function setTheme(index, instant = false) {
  state.themeIndex = ((index % PALETTES.length) + PALETTES.length) % PALETTES.length;
  const p = PALETTES[state.themeIndex];
  ['a', 'b', 'c', 'light'].forEach((k, i) => colorTargets.tree[i].set(p[k]));
  ['core', 'core', 'tip', 'tip'].forEach((k, i) => colorTargets.star[i].set(p[k]));
  colorTargets.glow.set(p.glow);
  if (instant) {
    colorTargets.tree.forEach((c, i) => colorCurrent.tree[i].copy(c));
    colorTargets.star.forEach((c, i) => colorCurrent.star[i].copy(c));
    colorCurrent.glow.copy(colorTargets.glow);
  }
}

function updateCamera(dt) {
  const idle = state.time - state.lastInput > 2.6;
  if (state.autoSpin && idle) rig.tYaw += dt * 0.055;

  rig.tPitch = clamp(rig.tPitch, -0.32, 0.66);
  rig.tDist = clamp(rig.tDist, fitDist * 0.62, 32);

  rig.yaw = damp(rig.yaw, rig.tYaw, 3.2, dt);
  rig.pitch = damp(rig.pitch, rig.tPitch, 3.2, dt);
  rig.dist = damp(rig.dist, rig.tDist, 2.6, dt);

  const cp = Math.cos(rig.pitch);
  camera.position.set(
    Math.sin(rig.yaw) * rig.dist * cp,
    0.55 + Math.sin(rig.pitch) * rig.dist,
    Math.cos(rig.yaw) * rig.dist * cp
  );
  camera.lookAt(0, 0.62, 0);
}

/* ══════════════════════════════════════════════════════════════
   7. 鼠标 / 触摸
   ══════════════════════════════════════════════════════════════ */
const pointers = new Map();
let dragging = false;
let lastPointer = { x: 0, y: 0 };
let pinchStart = 0;
let pinchDistStart = 0;

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (pointers.size === 1) {
    dragging = true;
    lastPointer = { x: e.clientX, y: e.clientY };
    canvas.classList.add('dragging');
  } else if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinchStart = Math.hypot(a.x - b.x, a.y - b.y);
    pinchDistStart = rig.tDist;
  }
  state.lastInput = state.time;
});

canvas.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y);
    if (pinchStart > 0) rig.tDist = clamp(pinchDistStart * (pinchStart / Math.max(d, 1)), fitDist * 0.62, 32);
    return;
  }
  if (!dragging) return;

  const dx = e.clientX - lastPointer.x;
  const dy = e.clientY - lastPointer.y;
  lastPointer = { x: e.clientX, y: e.clientY };
  rig.tYaw -= dx * 0.0052;
  rig.tPitch += dy * 0.0036;
  state.lastInput = state.time;
});

function endPointer(e) {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinchStart = 0;
  if (pointers.size === 0) {
    dragging = false;
    canvas.classList.remove('dragging');
  }
}
canvas.addEventListener('pointerup', endPointer);
canvas.addEventListener('pointercancel', endPointer);
canvas.addEventListener('pointerleave', endPointer);

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  rig.tDist = clamp(rig.tDist + e.deltaY * (e.deltaMode === 1 ? 0.9 : 0.011), fitDist * 0.62, 32);
  state.lastInput = state.time;
}, { passive: false });

canvas.addEventListener('dblclick', () => {
  state.burst = 1;
  state.lastInput = state.time;
  toast('✨ 绽放');
});

/* ══════════════════════════════════════════════════════════════
   8. 手势 → 场景
   ══════════════════════════════════════════════════════════════ */
const GESTURE_LABEL = {
  open: { icon: '🖐', text: '张开手掌 · 绽放', goal: 1.0, strength: 1 },
  fist: { icon: '✊', text: '握拳 · 聚拢', goal: 0.0, strength: 0.85 },
  pinch: { icon: '🤏', text: '捏合 · 旋转 / 缩放', goal: 0.32, strength: 0.7 },
  point: { icon: '☝️', text: '食指 · 视角跟随', goal: 0.45, strength: 0.6 },
  peace: { icon: '✌️', text: '剪刀手 · 切换配色', goal: 0.6, strength: 0.8 },
  two: { icon: '🙌', text: '双手 · 缩放', goal: 0.8, strength: 0.9 },
  none: { icon: '👀', text: '等待手势', goal: null, strength: 0.2 }
};

let gesturePrevAnchor = null;
let gesturePrevPinch = null;
let lastPeaceAt = 0;
let gestureName = 'none';
let gestureStrength = 0;

function onGestureFrame(s) {
  if (!state.gestureOn) return;
  const el = GESTURE_LABEL[s.gesture] || GESTURE_LABEL.none;

  els.gestureIcon.textContent = s.detected ? el.icon : '👀';
  els.gestureName.textContent = s.detected ? el.text : '未检测到手';
  gestureStrength = damp(gestureStrength, s.detected ? el.strength : 0.08, 8, 1 / 60);
  els.gestureBar.style.width = `${Math.round(gestureStrength * 100)}%`;

  if (s.gesture !== gestureName) {
    if (s.gesture === 'peace' && performance.now() - lastPeaceAt > 1400) {
      lastPeaceAt = performance.now();
      cycleTheme();
      toast('🎨 已切换配色');
    }
    gestureName = s.gesture;
  }

  if (!s.detected) {
    gesturePrevAnchor = null;
    gesturePrevPinch = null;
    return;
  }

  if (s.gesture !== 'none' && el.goal != null) state.expandGoal = el.goal;

  const ax = s.anchor.x;
  const ay = s.anchor.y;

  if (s.gesture === 'pinch') {
    if (gesturePrevAnchor) {
      rig.tYaw += (ax - gesturePrevAnchor.x) * 4.4;
      rig.tPitch += (ay - gesturePrevAnchor.y) * 2.2;
      state.lastInput = state.time;
    }
    if (gesturePrevPinch != null) {
      rig.tDist = clamp(rig.tDist + (s.pinch - gesturePrevPinch) * 22, fitDist * 0.62, 32);
    }
    gesturePrevPinch = s.pinch;
  } else {
    gesturePrevPinch = null;
  }

  if (s.gesture === 'point') {
    rig.tYaw = lerp(rig.tYaw, (0.5 - ax) * 4.2, 0.06);
    rig.tPitch = lerp(rig.tPitch, 0.1 + (ay - 0.5) * 0.8, 0.05);
    state.lastInput = state.time;
  }

  if (s.gesture === 'two') {
    if (gesturePrevAnchor) {
      rig.tYaw += (ax - gesturePrevAnchor.x) * 2.6;
      rig.tPitch += (ay - gesturePrevAnchor.y) * 1.4;
    }
    rig.tDist = clamp(lerp(rig.tDist, fitDist * (1.32 - s.spread * 0.14), 0.05), fitDist * 0.62, 32);
    state.lastInput = state.time;
  }

  gesturePrevAnchor = { x: ax, y: ay };
}

function onGestureSwipe(vx) {
  if (!state.gestureOn) return;
  rig.tYaw += vx * 0.55;
  state.lastInput = state.time;
  toast(vx > 0 ? '→ 向右挥动' : '← 向左挥动');
}

/* ══════════════════════════════════════════════════════════════
   9. 界面
   ══════════════════════════════════════════════════════════════ */
const els = {
  loader: document.getElementById('loader'),
  loaderRing: document.getElementById('loaderRing'),
  loadPct: document.getElementById('loadPct'),
  loadSub: document.getElementById('loadSub'),
  hud: document.getElementById('hud'),
  hudMini: document.getElementById('hudMini'),
  hudSplash: document.getElementById('hudSplash'),
  cam: document.getElementById('cam'),
  camCanvas: document.getElementById('camCanvas'),
  gestureIcon: document.getElementById('gestureIcon'),
  gestureName: document.getElementById('gestureName'),
  gestureBar: document.getElementById('gestureBar'),
  btnGesture: document.getElementById('btnGesture'),
  btnTheme: document.getElementById('btnTheme'),
  themeName: document.getElementById('themeName'),
  btnSound: document.getElementById('btnSound'),
  btnFull: document.getElementById('btnFull'),
  btnHelp: document.getElementById('btnHelp'),
  help: document.getElementById('help'),
  toast: document.getElementById('toast'),
  btnHudClose: document.getElementById('btnHudClose')
};

let toastTimer = 0;
function toast(message, duration = 1600) {
  const t = els.toast;
  t.textContent = message;
  t.classList.add('is-on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('is-on'), duration);
}

function cycleTheme() {
  setTheme(state.themeIndex + 1);
  els.themeName.textContent = `配色 · ${PALETTES[state.themeIndex].name}`;
  if (audio.on) audio.chord([523.25, 659.25, 783.99], 0.05);
}

/* ── 音效（纯 WebAudio，无外部素材） ───────────────── */
const audio = {
  ctx: null,
  bus: null,
  on: false,
  ensure() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      this.ctx = new AC();
      this.bus = this.ctx.createGain();
      this.bus.gain.value = 0.55;
      this.bus.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') this.ctx.resume();
    return this.ctx;
  },
  bell(freq, when, dur = 2.6, gain = 0.11) {
    const ctx = this.ensure();
    if (!ctx) return;
    const t = ctx.currentTime + when;
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    env.gain.setValueAtTime(0, t);
    env.gain.linearRampToValueAtTime(gain, t + 0.012);
    env.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(env).connect(this.bus);
    osc.start(t);
    osc.stop(t + dur + 0.05);

    const osc2 = ctx.createOscillator();
    const env2 = ctx.createGain();
    osc2.type = 'sine';
    osc2.frequency.value = freq * 2.002;
    env2.gain.setValueAtTime(0, t);
    env2.gain.linearRampToValueAtTime(gain * 0.28, t + 0.008);
    env2.gain.exponentialRampToValueAtTime(0.0001, t + dur * 0.55);
    osc2.connect(env2).connect(this.bus);
    osc2.start(t);
    osc2.stop(t + dur);
  },
  chord(freqs, gain = 0.08) {
    freqs.forEach((f, i) => this.bell(f, i * 0.055, 2.8, gain));
  }
};

/* ── 手势控制器（模型约 17MB，只有启用时才下载） ────── */
const tracker = createHandTracker({
  video: els.cam,
  canvas: els.camCanvas,
  onFrame: onGestureFrame,
  onSwipe: onGestureSwipe,
  onStatus: onGestureStatus
});

function onGestureStatus(s) {
  if (s.phase === 'loading' || s.phase === 'ready') {
    els.hud.hidden = false;
    els.hudSplash.classList.remove('is-off');
    els.hudSplash.textContent = s.phase === 'ready'
      ? '手势已就绪'
      : `${s.message} ${Math.round((s.progress || 0) * 100)}%`;
    if (s.phase === 'ready') {
      setTimeout(() => els.hudSplash.classList.add('is-off'), 700);
    }
  }
  if (s.phase === 'error') {
    els.hud.hidden = true;
    els.hud.classList.remove('is-open');
    els.btnGesture.setAttribute('aria-pressed', 'false');
    state.gestureOn = false;
    state.expandGoal = 0;
    toast(`⚠️ ${s.message}`);
  }
}

async function toggleGesture() {
  if (tracker.running) {
    tracker.stop();
    state.gestureOn = false;
    els.btnGesture.setAttribute('aria-pressed', 'false');
    els.hud.classList.remove('is-open');
    els.hud.hidden = true;
    state.expandGoal = 0;
    toast('👋 已关闭手势');
    return;
  }

  state.gestureOn = true;
  els.btnGesture.setAttribute('aria-pressed', 'true');
  els.hud.classList.remove('is-open');
  els.hud.hidden = false;
  els.hudSplash.classList.remove('is-off');
  els.hudSplash.textContent = '正在请求摄像头…';
  state.expandGoal = 0.35;
  await tracker.start();
}

els.btnGesture.addEventListener('click', toggleGesture);
els.btnTheme.addEventListener('click', cycleTheme);
els.btnSound.addEventListener('click', () => {
  audio.on = !audio.on;
  els.btnSound.setAttribute('aria-pressed', String(audio.on));
  if (audio.on) {
    audio.ensure();
    audio.chord([523.25, 783.99, 1046.5], 0.06);
    toast('🔔 音效已开启');
  } else {
    toast('🔕 音效已关闭');
  }
});
els.btnFull.addEventListener('click', () => {
  if (!document.fullscreenElement) {
    document.documentElement.requestFullscreen?.().catch(() => {});
  } else {
    document.exitFullscreen?.().catch(() => {});
  }
});
els.btnHelp.addEventListener('click', () => {
  els.help.hidden = !els.help.hidden;
  els.btnHelp.setAttribute('aria-expanded', String(!els.help.hidden));
});
els.hudMini.addEventListener('click', () => {
  els.hud.classList.add('is-open');
  els.hudMini.setAttribute('aria-expanded', 'true');
});
els.btnHudClose.addEventListener('click', () => {
  els.hud.classList.remove('is-open');
  els.hudMini.setAttribute('aria-expanded', 'false');
});

/* ══════════════════════════════════════════════════════════════
   10. 尺寸与渲染循环
   ══════════════════════════════════════════════════════════════ */
let dpr = MAX_DPR;

function resize() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();

  fitDist = computeFit();
  if (rig.tDist < fitDist) {
    rig.tDist = fitDist;
    rig.dist = Math.max(rig.dist, fitDist);
  }

  renderer.setPixelRatio(dpr);
  renderer.setSize(w, h, false);

  const bw = Math.floor(w * dpr);
  const bh = Math.floor(h * dpr);
  post.setSize(bw, bh);

  const sizeScale = h / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
  for (const m of [treeMat, starMat]) {
    m.uniforms.uSizeScale.value = sizeScale;
    m.uniforms.uPixelRatio.value = dpr;
  }
  snowMat.uniforms.uSizeScale.value = sizeScale;
  snowMat.uniforms.uPixelRatio.value = dpr;
}

window.addEventListener('resize', resize);

let lastFrame = performance.now();
let slowFrames = 0;
let frameCount = 0;

function frame(now) {
  requestAnimationFrame(frame);

  const dt = Math.min((now - lastFrame) / 1000, 0.06);
  lastFrame = now;
  if (dt <= 0) return;
  state.time += dt;

  // 入场进度
  if (state.introAt > 0) {
    const t = clamp((now - state.introAt) / 2600, 0, 1);
    state.intro = t;
    if (t >= 1 && !state.introDone) {
      state.introDone = true;
      state.expandGoal = 0;
    }
  }

  // 手势驱动的绽放量
  const burst = state.burst;
  const target = Math.max(state.expandGoal, burst, forcedExpand);
  state.expand = damp(state.expand, target, 4.2, dt);
  state.burst = Math.max(0, burst - dt * 1.5);

  treeMat.uniforms.uTime.value = state.time;
  treeMat.uniforms.uIntro.value = state.intro;
  treeMat.uniforms.uExpand.value = state.expand;

  starMat.uniforms.uTime.value = state.time;
  starMat.uniforms.uIntro.value = state.intro;
  starMat.uniforms.uExpand.value = state.expand * 0.55;
  starMat.uniforms.uBright.value = 1.05 + state.expand * 0.45 + Math.sin(state.time * 1.6) * 0.06;
  star.rotation.z = Math.sin(state.time * 0.45) * 0.055;

  snowMat.uniforms.uTime.value = state.time;
  groundMat.uniforms.uTime.value = state.time;

  halo.material.opacity = (0.32 + Math.sin(state.time * 1.3) * 0.06 + state.expand * 0.2) * clamp(state.intro * 1.4, 0, 1);
  const hs = 2.6 + Math.sin(state.time * 0.9) * 0.12 + state.expand * 0.7;
  halo.scale.set(hs, hs, 1);

  // 配色过渡
  const k = 1 - Math.exp(-3.4 * dt);
  colorCurrent.tree.forEach((c, i) => c.lerp(colorTargets.tree[i], k));
  colorCurrent.star.forEach((c, i) => c.lerp(colorTargets.star[i], k));
  colorCurrent.glow.lerp(colorTargets.glow, k);

  treeMat.uniforms.uColA.value.copy(colorCurrent.tree[0]);
  treeMat.uniforms.uColB.value.copy(colorCurrent.tree[1]);
  treeMat.uniforms.uColC.value.copy(colorCurrent.tree[2]);
  treeMat.uniforms.uColL.value.copy(colorCurrent.tree[3]);
  starMat.uniforms.uColA.value.copy(colorCurrent.star[0]);
  starMat.uniforms.uColB.value.copy(colorCurrent.star[1]);
  starMat.uniforms.uColC.value.copy(colorCurrent.star[2]);
  starMat.uniforms.uColL.value.copy(colorCurrent.star[3]);
  haloMat.color.copy(colorCurrent.star[3]);
  groundMat.uniforms.uColor.value.copy(colorCurrent.glow);

  updateCamera(dt);

  if (post.enabled) {
    try {
      post.render(state.time);
    } catch (err) {
      console.warn('[postfx] 失败，降级为直接渲染', err);
      post.enabled = false;
      scene.background = new THREE.Color('#04100d');
      renderer.render(scene, camera);
    }
  } else {
    renderer.render(scene, camera);
  }

  // 自适应降质
  frameCount++;
  if (frameCount > 120) {
    if (dt > 0.026) slowFrames++;
    else slowFrames = Math.max(0, slowFrames - 1);
    if (slowFrames > 90 && dpr > 1) {
      dpr = 1;
      slowFrames = 0;
      resize();
    }
  }
}

/* ══════════════════════════════════════════════════════════════
   11. 启动
   ══════════════════════════════════════════════════════════════ */
function setProgress(p, text) {
  const v = Math.round(clamp(p, 0, 1) * 100);
  els.loaderRing.style.setProperty('--p', String(v));
  els.loadPct.textContent = `${v}%`;
  if (text) els.loadSub.textContent = text;
}

async function boot() {
  resize();

  setProgress(0.05, '初始化 WebGL 渲染器…');
  await sleep(120);
  setProgress(0.3, `生成 ${COUNT.toLocaleString()} 颗粒子…`);
  await sleep(160);
  setProgress(0.58, '编织冷杉枝层…');
  await sleep(160);
  setProgress(0.82, '点亮星辰与雪…');
  await sleep(200);
  setProgress(1, 'Merry Christmas');
  await sleep(420);

  els.loader.classList.add('is-done');
  state.introAt = performance.now();
  rig.tDist = fitDist * 1.02;
  rig.dist = fitDist * 1.24;

  requestAnimationFrame(frame);

  setTimeout(() => {
    toast('拖动旋转 · 滚轮缩放 · 双击绽放', 2600);
  }, 900);
}

window.addEventListener('keydown', (e) => {
  if (e.key === 't' || e.key === 'T') cycleTheme();
  if (e.key === 'h' || e.key === 'H') els.btnHelp.click();
  if (e.key === ' ') { e.preventDefault(); state.burst = 1; }
  if (e.key === 'g' || e.key === 'G') toggleGesture();
});

document.addEventListener('visibilitychange', () => {
  lastFrame = performance.now();
});

// 调试钩子，便于自动化截图与调试
const urlParams = new URLSearchParams(location.search);
if (urlParams.has('theme')) {
  setTheme(parseInt(urlParams.get('theme'), 10) || 0, true);
  els.themeName.textContent = `配色 · ${PALETTES[state.themeIndex].name}`;
}
const forcedExpand = urlParams.has('expand') ? clamp(parseFloat(urlParams.get('expand')) || 0, 0, 1) : 0;

window.__tree = {
  state,
  rig,
  setTheme,
  setExpand(v) { state.expandGoal = v; }
};

boot();
