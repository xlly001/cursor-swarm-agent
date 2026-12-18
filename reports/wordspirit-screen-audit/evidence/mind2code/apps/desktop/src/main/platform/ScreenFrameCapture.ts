/**
 * 常驻屏幕采集源（宿主侧实现，性能 P2）
 *
 * 与 `acquisition` 的 `ScreenFrameSource` 端口对应：只负责"起一条常驻采集链路并持续吐帧"，
 * 通道复用、最新帧槽位与丢帧统计都在 `ScreenStream` 里完成。
 *
 * 为什么用常驻 ffmpeg 而不是每次 `scrot`：
 *   - 实测单张 `scrot` 205 ms、单帧 ffmpeg 176 ms，其中绝大部分是进程启动 + 设备初始化；
 *   - 同机 x11grab 连续采集 56.4 fps（17.7 ms/帧），抓帧本身很便宜；
 *   - 常驻后 `grab()` 的延迟由"帧间隔"决定，不再由"起进程"决定。
 *
 * 平台差异只在本文件：Windows 走 gdigrab，macOS 走 avfoundation，Linux 走 x11grab。
 * Linux 已在本机实测；Windows/macOS 分支只是静态实现，未在对应主机验证（见 README 口径）。
 */

import { spawn, type ChildProcess } from 'node:child_process';
import type {
  ScreenFrame,
  ScreenFrameHandle,
  ScreenFrameHandlers,
  ScreenFrameOptions,
  ScreenFrameSource,
} from '@mind2code/acquisition';

export interface FfmpegScreenSourceOptions {
  /** ffmpeg 可执行文件，默认 `ffmpeg`（走 PATH） */
  ffmpegPath?: string;
  /** Linux 下透传给 x11grab 的 DISPLAY，默认读进程环境 */
  display?: string;
  /**
   * 像素格式，默认 `rgb24`。
   * 实测（perf-opt/results.csv）：同样 1280×720@60 下 bgra 管道 221 MB/s，
   * 常驻通道 CPU 55%；rgb24 只需 166 MB/s，CPU 降到 21%。
   * 屏幕采集不需要 alpha，rgb24 是等价信息量下更省的格式。
   */
  pixelFormat?: 'bgra' | 'rgba' | 'rgb24';
}

/** 帧缓冲池大小；一帧数据在 POOL_SIZE 帧内有效。 */
const POOL_SIZE = 4;

function bytesPerPixel(format: string): number {
  return format === 'rgb24' ? 3 : 4;
}

/** 按平台拼 ffmpeg 输入参数（平台分支集中在这里）。 */
export function buildFfmpegCaptureArgs(
  platform: NodeJS.Platform,
  options: { fps: number; width: number; height: number; display?: string; pixelFormat: string }
): string[] {
  const size = `${options.width}x${options.height}`;
  const rate = String(Math.max(1, Math.round(options.fps)));
  const input: string[] = [];
  if (platform === 'win32') {
    input.push('-f', 'gdigrab', '-framerate', rate, '-video_size', size, '-i', 'desktop');
  } else if (platform === 'darwin') {
    // 屏幕采集设备在 avfoundation 里通常是 "1:none"（0 是摄像头）
    input.push('-f', 'avfoundation', '-framerate', rate, '-capture_cursor', '0', '-i', '1:none');
  } else {
    input.push('-f', 'x11grab', '-framerate', rate, '-video_size', size, '-i', options.display ?? ':0.0');
  }
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    ...input,
    '-f',
    'rawvideo',
    '-pix_fmt',
    options.pixelFormat,
    '-',
  ];
}

export class FfmpegScreenFrameSource implements ScreenFrameSource {
  readonly persistent = true;

  private readonly ffmpegPath: string;
  private readonly display?: string;
  private readonly pixelFormat: 'bgra' | 'rgba' | 'rgb24';

  constructor(options: FfmpegScreenSourceOptions = {}) {
    this.ffmpegPath = options.ffmpegPath ?? 'ffmpeg';
    this.display = options.display ?? process.env.DISPLAY;
    this.pixelFormat = options.pixelFormat ?? 'rgb24';
  }

  async open(options: ScreenFrameOptions, handlers: ScreenFrameHandlers): Promise<ScreenFrameHandle> {
    const width = Math.max(2, Math.round(options.width ?? 1280));
    const height = Math.max(2, Math.round(options.height ?? 720));
    const fps = Math.max(1, Math.round(options.fps ?? 60));
    const args = buildFfmpegCaptureArgs(process.platform, {
      fps,
      width,
      height,
      display: this.display,
      pixelFormat: this.pixelFormat,
    });

    const child = spawn(this.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const bpp = bytesPerPixel(this.pixelFormat);
    const frameBytes = width * height * bpp;
    // 复用少量帧缓冲：1280×720@60 每秒要吞吐约 221 MB，
    // 若每帧新分配 3.7 MB 会把 CPU 全花在分配与 GC 上（实测会翻几倍）。
    // 约定：一帧数据在 POOL_SIZE 帧内有效（默认 4 帧 ≈ 66ms@60fps），
    // 调用方必须在该窗口内消费或自行拷贝。
    const pool: Buffer[] = Array.from({ length: POOL_SIZE }, () => Buffer.allocUnsafe(frameBytes));
    let poolIndex = 0;
    let frameBuffer = pool[poolIndex];
    let filled = 0;
    let seq = 0;
    let closed = false;
    let stderrTail = '';

    child.stdout?.on('data', (chunk: Buffer) => {
      let offset = 0;
      while (offset < chunk.length) {
        const take = Math.min(frameBytes - filled, chunk.length - offset);
        chunk.copy(frameBuffer, filled, offset, offset + take);
        filled += take;
        offset += take;
        if (filled === frameBytes) {
          handlers.onFrame({
            seq: seq++,
            capturedAt: Date.now(),
            width,
            height,
            bytesPerPixel: bpp,
            data: new Uint8Array(frameBuffer.buffer, frameBuffer.byteOffset, frameBytes),
          });
          poolIndex = (poolIndex + 1) % POOL_SIZE;
          frameBuffer = pool[poolIndex];
          filled = 0;
        }
      }
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000);
    });
    child.on('error', (error) => {
      if (closed) return;
      handlers.onError?.(error);
      handlers.onEnd?.('error');
    });
    child.on('exit', (code) => {
      if (closed) return;
      handlers.onError?.(new Error(`ffmpeg exited with ${code}: ${stderrTail.trim()}`));
      handlers.onEnd?.('error');
    });

    return {
      sourceId: `ffmpeg:${process.platform}:${width}x${height}@${fps}`,
      close: async () => {
        if (closed) return;
        closed = true;
        killChild(child);
      },
    };
  }
}

function killChild(child: ChildProcess): void {
  if (child.exitCode === null && !child.killed) child.kill('SIGKILL');
}
