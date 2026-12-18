/**
 * Mind2Code 信息采集层 — 屏幕画面持续通道（性能 P2）
 *
 * 背景（见 perf/report.md B3）：
 *   - 逐张截图（scrot / 单帧 ffmpeg）单帧 192–213 ms，回合制动作上限只有 178.8 次/分；
 *   - 同一台机器上 x11grab 连续采集是 56.4 fps（17.7 ms/帧）。
 *   差距不在"抓一张图"，而在"每次动作都重新建一条采集链路"（进程启动 + 设备初始化）。
 *
 * 本模块只做**通道复用**，不碰平台 API：
 *   - 平台侧实现 `ScreenFrameSource`（常驻 ffmpeg / ScreenCaptureKit / 手机投屏），
 *     持续推送原始帧；
 *   - `ScreenStream` 维护"最新帧"槽位：新帧到达即覆盖旧帧（旧帧记一次 superseded），
 *     调用方 `grab()` 直接取最新帧，不再触发一次采集；
 *   - 无帧可用时 `grab()` 最多等到下一帧到达（受 timeoutMs 约束），
 *     把"采集延迟"从 O(进程启动) 降为 O(帧间隔)。
 *
 * 边界：本文件不 import `node:*`、不判断平台；进程与设备差异全部在宿主侧实现。
 */

import type { CaptureEndReason } from '../types';

export interface ScreenFrameOptions {
  /** 期望采集帧率，默认 60 */
  fps?: number;
  width?: number;
  height?: number;
}

/** 一帧屏幕原始像素（默认 BGRA，bytesPerPixel 由源声明）。 */
export interface ScreenFrame {
  /** 通道内连续序号（从 0 开始） */
  seq: number;
  /** 采集时间（与调用方同一时钟基准，毫秒） */
  capturedAt: number;
  width: number;
  height: number;
  bytesPerPixel: number;
  data: Uint8Array;
}

export interface ScreenFrameHandlers {
  onFrame(frame: ScreenFrame): void;
  onError?(error: unknown): void;
  onEnd?(reason: CaptureEndReason): void;
}

export interface ScreenFrameHandle {
  readonly sourceId: string;
  /** 关闭采集源；实现方需保证幂等。 */
  close(): Promise<void>;
}

/** 平台侧持续采集源（常驻进程 / 系统 API 回调）。 */
export interface ScreenFrameSource {
  /** 是否为常驻通道；false 表示只支持一次性截图（会退化为旧的逐张路径）。 */
  readonly persistent: boolean;
  open(options: ScreenFrameOptions, handlers: ScreenFrameHandlers): Promise<ScreenFrameHandle>;
}

export interface ScreenStreamStats {
  /** 源推送的帧数 */
  received: number;
  /** 被 `grab()` / `captureOnce()` 取走的帧数 */
  served: number;
  /** 未被消费就被新帧覆盖的帧数（复用通道的正常代价） */
  superseded: number;
  /** `grab()` 等待下一帧的次数 */
  waits: number;
  /** 等待超时次数 */
  timeouts: number;
  /** 源重启次数（宿主实现支持重连时累加） */
  restarts: number;
}

const DEFAULT_FPS = 60;
const DEFAULT_TIMEOUT_MS = 2000;

export class ScreenStream {
  readonly options: Required<ScreenFrameOptions>;

  private readonly source: ScreenFrameSource;
  private readonly clock: () => number;
  private handle: ScreenFrameHandle | null = null;
  private opening: Promise<void> | null = null;
  private latestFrame: ScreenFrame | null = null;
  private latestServed = false;
  private waiters: Array<{
    resolve: (frame: ScreenFrame | null) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private counters: ScreenStreamStats = {
    received: 0,
    served: 0,
    superseded: 0,
    waits: 0,
    timeouts: 0,
    restarts: 0,
  };

  constructor(source: ScreenFrameSource, options: ScreenFrameOptions = {}, clock = () => Date.now()) {
    this.source = source;
    this.clock = clock;
    this.options = {
      fps: Math.max(1, options.fps ?? DEFAULT_FPS),
      width: Math.max(1, options.width ?? 1280),
      height: Math.max(1, options.height ?? 720),
    };
  }

  get started(): boolean {
    return this.handle !== null;
  }

  get persistent(): boolean {
    return this.source.persistent;
  }

  /** 打开常驻通道（幂等）。 */
  async start(): Promise<void> {
    if (this.handle) return;
    if (!this.opening) {
      this.opening = this.source
        .open(this.options, {
          onFrame: (frame) => this.ingest(frame),
          onError: () => {
            // 采集源自身上报的错误不改变已有帧；是否重启由宿主决定
          },
          onEnd: () => {
            this.handle = null;
          },
        })
        .then((handle) => {
          this.handle = handle;
        })
        .finally(() => {
          this.opening = null;
        });
    }
    await this.opening;
  }

  /**
   * 取最新帧。
   * 新鲜帧（默认 ≤1 个帧间隔 + 抖动）直接返回；否则等待下一帧，最多 `timeoutMs`。
   */
  async grab(options: { maxAgeMs?: number; timeoutMs?: number } = {}): Promise<ScreenFrame | null> {
    await this.start();
    const maxAge = options.maxAgeMs ?? Math.ceil(1000 / this.options.fps) + 4;
    const fresh = this.latestFrame;
    if (fresh && this.clock() - fresh.capturedAt <= maxAge) {
      this.latestServed = true;
      this.counters.served += 1;
      return fresh;
    }
    this.counters.waits += 1;
    return new Promise<ScreenFrame | null>((resolve) => {
      const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const waiter = {
        resolve,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          this.counters.timeouts += 1;
          resolve(null);
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  /** 单帧模式兼容入口：返回"当前这一帧"，语义等价于旧截图调用，但走复用通道。 */
  async captureOnce(options: { timeoutMs?: number } = {}): Promise<ScreenFrame | null> {
    return this.grab({ maxAgeMs: 0, timeoutMs: options.timeoutMs });
  }

  stats(): ScreenStreamStats {
    return { ...this.counters };
  }

  /** 宿主侧重连后可调用，统计上是"换了一条源"。 */
  markRestart(): void {
    this.counters.restarts += 1;
  }

  async close(): Promise<void> {
    const handle = this.handle;
    this.handle = null;
    this.latestFrame = null;
    this.failWaiters();
    if (handle) await handle.close();
  }

  private ingest(frame: ScreenFrame): void {
    if (this.latestFrame && !this.latestServed) {
      this.counters.superseded += 1;
    }
    this.counters.received += 1;
    this.latestFrame = frame;
    this.latestServed = false;
    if (this.waiters.length > 0) {
      const pending = this.waiters;
      this.waiters = [];
      this.latestServed = true;
      for (const waiter of pending) {
        clearTimeout(waiter.timer);
        this.counters.served += 1;
        waiter.resolve(frame);
      }
    }
  }

  private failWaiters(): void {
    const pending = this.waiters;
    this.waiters = [];
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
  }
}
