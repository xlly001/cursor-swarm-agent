/**
 * Mind2Code 信息采集层 — 画面抽帧
 *
 * 摄像头通常以 30/60fps 出帧，而识别层（人脸 / 虹膜 / 表情）只需要 5~10fps。
 * 这里按**目标采样网格**抽帧：过密的帧直接丢弃（不搬运像素），
 * 同时统计两类丢帧：
 *   - `source`：设备序号跳变（驱动/链路丢帧）；
 *   - `sampling`：抽帧网格漏拍（设备出帧变慢导致）。
 */

import type { VideoFrameInput, VideoFramePacket } from '../types';

export interface VideoSamplerOptions {
  /** 目标采样帧率，默认 5 */
  fps?: number;
  /** 允许提前多少毫秒仍然采样（吸收设备抖动），默认 10 */
  earlyToleranceMs?: number;
}

export interface VideoSamplerStats {
  /** 收到的源帧数 */
  received: number;
  /** 采样输出帧数 */
  sampled: number;
  /** 因过密被跳过的帧数 */
  skipped: number;
  /** 重复帧数（序号或时间戳重复） */
  duplicates: number;
  /** 源序号缺口（设备/链路丢帧） */
  sourceDropped: number;
  /** 采样网格漏拍（设备出帧变慢） */
  samplingDropped: number;
  /** 丢帧合计（sourceDropped + samplingDropped） */
  dropped: number;
}

const DEFAULT_FPS = 5;
const DEFAULT_TOLERANCE_MS = 10;

export class VideoFrameSampler<T = unknown> {
  readonly intervalMs: number;

  private readonly toleranceMs: number;
  private nextDueT?: number;
  private lastEmitT?: number;
  private lastSourceSeq?: number;
  private lastCapturedAt?: number;
  private pendingSourceGaps = 0;

  private sampledSeq = 0;
  private readonly counters: VideoSamplerStats = {
    received: 0,
    sampled: 0,
    skipped: 0,
    duplicates: 0,
    sourceDropped: 0,
    samplingDropped: 0,
    dropped: 0,
  };

  constructor(options: VideoSamplerOptions = {}) {
    const fps = Math.max(1, options.fps ?? DEFAULT_FPS);
    this.intervalMs = 1000 / fps;
    this.toleranceMs = Math.max(0, options.earlyToleranceMs ?? DEFAULT_TOLERANCE_MS);
  }

  /**
   * 喂入一帧源画面。
   * 返回 `null` 表示这一帧不进入采样网格（过密 / 重复）。
   */
  sample(
    input: VideoFrameInput<T>,
    stamp: { t: number; wallTime: number }
  ): VideoFramePacket<T> | null {
    this.counters.received++;

    if (input.capturedAt === this.lastCapturedAt) {
      this.counters.duplicates++;
      return null;
    }
    this.lastCapturedAt = input.capturedAt;

    if (input.seq !== undefined) {
      if (this.lastSourceSeq !== undefined) {
        if (input.seq === this.lastSourceSeq) {
          this.counters.duplicates++;
          return null;
        }
        if (input.seq > this.lastSourceSeq + 1) {
          const gap = input.seq - this.lastSourceSeq - 1;
          this.counters.dropped += gap;
          this.counters.sourceDropped += gap;
          this.pendingSourceGaps += gap;
        }
      }
      this.lastSourceSeq = input.seq;
    }

    const due = this.nextDueT ?? stamp.t;
    if (stamp.t + this.toleranceMs < due) {
      this.counters.skipped++;
      return null;
    }

    const jitterMs = stamp.t - due;
    if (this.nextDueT !== undefined && jitterMs >= this.intervalMs) {
      // 设备出帧变慢：按网格估算漏拍数
      const missed = Math.floor(jitterMs / this.intervalMs);
      if (missed > 0) {
        this.counters.dropped += missed;
        this.counters.samplingDropped += missed;
      }
    }

    const packet: VideoFramePacket<T> = {
      seq: this.sampledSeq++,
      t: stamp.t,
      wallTime: stamp.wallTime,
      sourceSeq: input.seq,
      frame: input.frame,
      width: input.width,
      height: input.height,
      intervalMs:
        this.lastEmitT === undefined ? this.intervalMs : stamp.t - this.lastEmitT,
      droppedBefore: this.pendingSourceGaps,
      jitterMs,
    };

    this.pendingSourceGaps = 0;
    this.lastEmitT = stamp.t;
    this.nextDueT = stamp.t + this.intervalMs;
    this.counters.sampled++;
    return packet;
  }

  stats(): VideoSamplerStats {
    return { ...this.counters };
  }

  reset(): void {
    this.nextDueT = undefined;
    this.lastEmitT = undefined;
    this.lastSourceSeq = undefined;
    this.lastCapturedAt = undefined;
    this.pendingSourceGaps = 0;
    this.sampledSeq = 0;
    this.counters.received = 0;
    this.counters.sampled = 0;
    this.counters.skipped = 0;
    this.counters.duplicates = 0;
    this.counters.dropped = 0;
    this.counters.sourceDropped = 0;
    this.counters.samplingDropped = 0;
  }
}
