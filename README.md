# 🎄 3D 粒子圣诞树 · 手势互动

> 一颗由 **5 万颗粒子**实时组成的圣诞树。拖拽旋转、滚轮缩放、双击绽放，也可以打开摄像头，用手掌、拳头、捏合、手势来“指挥”它。

![预览](./docs/preview.jpg)

<p align="center"><i>纯前端实现 · 无框架 · 无构建步骤 · three.js 与手势模型全部本地托管（不依赖任何国外 CDN）</i></p>

---

## ✨ 特性

| | |
|---|---|
| **50,000 颗粒子** | 全部在 GPU 顶点着色器里做位移、闪烁、绽放，CPU 每帧只更新几个 uniform。移动端自动降到 2.6 万颗。 |
| **冷杉造型** | 圆锥面积加权采样 + 4 条螺旋枝层 + 分层的树枝轮廓，底部自动加密，金色灯串沿两条反向螺线缠绕。 |
| **自研泛光管线** | 亮度提取 → 3 级降采样高斯模糊 → 加法回升 → ACES 色调映射 → 暗角 / 颗粒，全部手写 shader，不依赖 `EffectComposer`。 |
| **六种手势** | MediaPipe HandLandmarker + 21 个关键点几何判定，带 5 帧多数表决去抖，摄像头画面实时叠加骨骼预览。 |
| **4 套配色** | 翡翠森林 / 极光冰蓝 / 玫瑰糖霜 / 鎏金暖夜，切换时颜色在 shader 内平滑过渡。 |
| **氛围细节** | 五角星树顶（轮廓 + 光晕）、飘雪、地面光池、星空极光背景、程序化 WebAudio 钟声。 |
| **自适应** | 竖屏自动拉远相机保证整树入镜；帧率过低自动降低渲染分辨率。 |

<table>
<tr>
<td width="50%"><img src="./docs/expand.jpg" alt="张手绽放"><br><sub>🖐 张开手掌：粒子绽放，树体舒展</sub></td>
<td width="50%"><img src="./docs/theme-rose.jpg" alt="玫瑰糖霜配色"><br><sub>✌️ 剪刀手：切换配色（图为「玫瑰糖霜」）</sub></td>
</tr>
</table>

## 🖐 手势玩法

| 手势 | 效果 |
| --- | --- |
| 🖐 **张开手掌** | 粒子向外绽放、亮度提升 |
| ✊ **握拳** | 粒子向树干聚拢、压缩 |
| 🤏 **捏合** | 拖动旋转视角，捏合距离控制远近 |
| ☝️ **食指** | 视角跟随指尖环绕 |
| ✌️ **剪刀手** | 切换一套配色 |
| 🙌 **双手** | 两掌靠近 / 拉远来缩放 |
| 👋 **快速挥手** | 给树一个惯性旋转 |

> 没有摄像头也能玩：**拖拽**旋转、**滚轮 / 双指**缩放、**双击 / 空格**绽放、`T` 换配色、`H` 玩法说明、`G` 开关手势。

## 🚀 本地运行

因为用了 ES Module，不能直接双击 `index.html`，起一个静态服务器即可：

```bash
# 任选一种
python -m http.server 8080
npx serve .
```

Windows 用户也可以直接双击 `本地预览.cmd`：它会自动启动服务器并打开浏览器。

然后打开 <http://localhost:8080>。

> 摄像头需要安全上下文（`https://` 或 `localhost`），部署到 GitHub Pages 后是 https，可以直接使用。

## 📁 项目结构

```
.
├── index.html                 # 页面与 UI
├── assets/
│   ├── style.css              # 毛玻璃 UI / 响应式布局
│   ├── app.js                 # 渲染管线、粒子几何、相机、交互
│   └── gestures.js            # MediaPipe 手势识别与手势语义化
├── vendor/
│   ├── three.module.min.js    # three.js r160
│   └── mediapipe/             # HandLandmarker 的 wasm 与模型（按需加载）
├── docs/                      # README 预览图
└── .nojekyll
```

## 🛠 实现要点

**1. 粒子即数据**
每颗粒子携带 `aGrad`（高度渐变）、`aKind`（0 树体 / 1 金色灯串 / 2 冷白闪点）、`aSize`、`aPhase`、`aDir`（绽放方向）等属性。颜色由 4 个 uniform 渐变端点插值得到，所以换配色不需要重建几何。

**2. 所有动画都在顶点着色器里**

```glsl
float reveal = smoothstep(0.0, 1.0, clamp(uIntro * 1.45 - aPhase * 0.45, 0.0, 1.0));
vec3 p = position + aDir * (1.0 - ease) * 11.0;   // 入场：从远处飞入
p += aDir * uExpand * (0.72 + aPhase * 1.9);      // 手势绽放
```

**3. 泛光不用 EffectComposer**
场景先渲染到半浮点 RT，再做「阈值提取 → 横向 + 纵向可分离高斯（每级降采样一半）→ 加法上采样」，最后合成时叠加天空渐变、ACES 色调映射和暗角。3 级 mip 已经足够柔和，还省掉了 6 个额外 draw call 的复杂度。

**4. 手势判定是纯几何**
以手腕到中指根的距离做归一化，比较指尖/指节到手腕的距离判断手指伸展；拇指用「拇指尖到食指根」的距离判定。捏合阈值 0.30，配合 5 帧多数表决，避免抖动误触。

## 🌐 部署到 GitHub Pages

仓库 Settings → Pages → Source 选 `Deploy from a branch` → 分支 `main` / 根目录即可。仓库已带 `.nojekyll`，无需构建。

## 📄 License

[MIT](./LICENSE)

---

<sub>Made with three.js r160 + MediaPipe Tasks Vision. 圣诞快乐！ 🎁</sub>
