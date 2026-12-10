# demo — 演示录制素材与 GIF 复现

本目录保存演示视频的原始素材，以及 `docs/assets/demo.gif` 的可复现生成过程。**没有新增任何 npm 依赖**，只用了仓库里已有的 ffmpeg。

## 素材清单

| 文件 | 规格 | 大小 | 用途 |
| --- | --- | --- | --- |
| `raw/raw-demo-v2.webm` | 1080×1920 · VP9 · 25fps · 40.4s | 9.4MB | 当前 GIF 的源片（含 3 光标与 HUD） |
| `raw/raw-demo.webm` | 1080×1920 · VP9 · 25fps | 8.8MB | 早期录制 |
| `raw/raw-cut.mp4` | 1080×1920 · H.264 · 30fps · 36.3s | 2.6MB | 剪辑版，体积小、便于二次加工 |
| `raw/captions.srt` | — | 775B | 字幕轨 |

`_work/` 是录制与剪辑的工作目录（Playwright 录制脚本、抽帧图、日志、浏览器内置 ffmpeg），不是交付物；`_work/pw-browsers/ffmpeg-1013/ffmpeg-win64.exe` 是 Playwright 自带的精简 ffmpeg。

## 生成 `docs/assets/demo.gif`

### 现在的方式（推荐）：`npm run demo:layers`

`demo/record-layers.mjs` 直接对页面截图、用 `gifenc` 编码，不经过 WebM，所以只要 `npm install` 装好依赖、机器上有 Edge 就能复现：

```powershell
npm run demo:layers                              # 默认 20s / 8fps / 380px / 12 只光标
node demo/record-layers.mjs --seconds=20 --fps=8 --width=380 --agents=12
```

它会：起本地服务（4572）→ 用 `?agents=12` 打开 playground（把光标数钉死在这一页能并行的层数上，
避免有多余光标闲着）→ 按 `demoPayload` / `demoWavePayload` 一波接一波投递（和 `demo --loop` 同一套
payload）→ 截图序列直接量化为 GIF。

当前成品：**380×676、8fps、20s、约 5.4MB**，12 只光标全程在改写页面的每一层；一波正好 12 个编辑单位（11 个文本节点 + 1 个轮换的样式/结构/bridge 单位），所以每只光标每波都有一个自己的单位。录制脚本按 `{ bridge: true }` 投递波形，`#scene` 的 CSS 3D 立方体会被一只光标按住旋转、改色。新建的卡片先投一张空壳，正文用第二批发两只光标逐字敲进去——建卡的 HTML 里不带文案，否则那两行字就是凭空出现的。

### 早期方式（保留）：WebM → 抽帧 → ffmpeg

旧版 GIF 由 `_work/record-demo.mjs` 录成 WebM 再两步转码，规格 420×747、10fps、24s、约 2.2MB。

Playwright 自带的 ffmpeg 编译时 `--disable-everything`，只开了 VP9 解码、PNG 编码和 `scale/crop/pad`，**没有 GIF 编码器**，所以分两步：

1. 用指定的 `demo/_work/pw-browsers/ffmpeg-1013/ffmpeg-win64.exe` 解码源片、缩放、抽成 PNG 序列（它没有 `fps` 滤镜，改用输出帧率 `-r 10`）：

```powershell
$pw = "demo/_work/pw-browsers/ffmpeg-1013/ffmpeg-win64.exe"
New-Item -ItemType Directory -Force demo/_work/gif-frames | Out-Null
& $pw -y -t 24 -i demo/raw/raw-demo-v2.webm -vf "scale=420:-1" -r 10 -f image2 "demo/_work/gif-frames/f-%03d.png"
# → 242 帧
```

2. 用系统里已有的完整 ffmpeg（`C:\path\to\ffmpeg\bin\ffmpeg.exe`，换成你自己装的 ffmpeg，非 npm 依赖）做调色板量化并编码 GIF：

```powershell
ffmpeg -y -framerate 10 -i demo/_work/gif-frames/f-%03d.png `
  -vf "split[s0][s1];[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=4" `
  docs/assets/demo.gif
```

本轮实际输出：`frame=242 · video:2253kB`，成品 `demo.gif` = **2,307,306 字节**。

### 想再小一点

- 减时长：`-t 16`（截前 16 秒）。
- 降帧率：`-r 8`。
- 降色数：`max_colors=64`。
- 缩宽度：`scale=360:-1`。

## 重新录制

`_work/record-demo-v2.mjs`、`_work/record-demo.mjs` 用 Playwright 打开演示页并按脚本投递操作录制 WebM；`_work/frames.mjs` / `contact-sheet.mjs` 用来抽帧和拼联系表。录制需要先起服务与页面（见根 `README.md`），录制产物落在 `raw/`。这两份是旧版（3 光标）的脚本，新录制请用上文的 `demo/record-layers.mjs`。

## 相关文档

- 根 README：[`../README.md`](../README.md)
- 参赛说明：[`../docs/contest/说明.md`](../docs/contest/说明.md)

