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

成品：**420×747、10fps、24s、约 2.2MB（< 8MB 上限）**。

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

`_work/record-demo-v2.mjs`、`_work/record-demo.mjs` 用 Playwright 打开演示页并按脚本投递操作录制 WebM；`_work/frames.mjs` / `contact-sheet.mjs` 用来抽帧和拼联系表。录制需要先起服务与页面（见根 `README.md`），录制产物落在 `raw/`。

## 相关文档

- 根 README：[`../README.md`](../README.md)
- 参赛说明：[`../docs/contest/说明.md`](../docs/contest/说明.md)
