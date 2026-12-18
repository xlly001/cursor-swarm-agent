/**
 * Mind2Code — 信息采集层统一契约
 *
 * 位置：`设备识别层（DeviceRegistry）` 与 `识别/推断层（intent-core）` 之间。
 * 职责：把「用户选定的麦克风 / 摄像头」的设备数据取回来，做分帧、抽帧、时间戳对齐、
 *       丢帧与掉线处理，最终产出两类可消费结果：
 *
 *   1. `AcquisitionEvent`：带会话时间轴的输入事件（音频帧 / 语音段 / 转写 / 视频帧 / 健康 / 设备状态）；
 *   2. `KernelSignalProvider`（见 kernel.ts）：内核 `ISignalSource` 可直接 collect 的 `Partial<RawSignals>`。
 *
 * 约束：
 *   - 本包不修改 `packages/intent-core`，只 `import type` 其公开契约；
 *   - 不依赖任何平台 API（不 import `electron` / `node:*` / 不直接调 `navigator.mediaDevices`）；
 *   - 设备取流通过注入端口（见 ports.ts）实现，Windows / macOS / Linux 共用同一份逻辑。
 */

import type { DeviceKind, RawSignals } from '@mind2code/intent-core';

// ============ 采集类型 ============

/** 采集通道：音频 / 视频 */
export type CaptureKind = 'audio' | 'video';

/** 采集通道与内核设备类型的对应关系 */
export type CaptureDeviceKind = Extract<DeviceKind, 'microphone' | 'camera'>;

export const CAPTURE_DEVICE_KIND: Readonly<Record<CaptureKind, CaptureDeviceKind>> = {
  audio: 'microphone',
  video: 'camera',
};

/** 设备生命周期状态 */
export type DeviceState = 'idle' | 'opening' | 'live' | 'degraded' | 'reconnecting' | 'closed';

/** 设备中断原因 */
export type DeviceLossReason =
  | 'unplugged'
  | 'permission_denied'
  | 'open_failed'
  | 'stream_failed'
  | 'unsupported'
  | 'user_closed';

/** 采集端口自己报告的中断原因 */
export type CaptureEndReason = 'unplugged' | 'closed' | 'error';

// ============ 音频 ============

export type AudioSampleFormat = 'f32le' | 's16le';

/** 采集端口吐出的一块原始音频（长度任意，可能不是整帧） */
export interface AudioChunk {
  /** 设备时间戳：同一设备单调递增；可为 `performance.now()` 或纪元毫秒（> 1e12） */
  capturedAt: number;
  /** 设备侧序号；用于发现不可见的数据缺口 */
  seq?: number;
  /** 交错采样；`Float32Array` 视为归一化 [-1,1]，`Int16Array` 视为 s16le */
  samples: Float32Array | Int16Array;
  /** 输入采样率（如 48000 / 44100） */
  sampleRate: number;
  /** 声道数（1 / 2） */
  channels: number;
  /** 显式声明格式；缺省按 `samples` 的构造类型推断 */
  format?: AudioSampleFormat;
  /** 本块与上一块之间的设备空隙（毫秒）；> 0 表示发生了可观测丢帧 */
  gapMs?: number;
}

/** 已完成时间轴对齐、送入分帧器的音频块 */
export interface TimedAudioChunk extends AudioChunk {
  /** 会话相对时间（毫秒，session 起点为 0） */
  t: number;
  /** 墙上时钟（毫秒） */
  wallTime: number;
}

/** 固定长度音频帧（默认 20ms，输出为 16kHz 单声道 Float32） */
export interface AudioFrame {
  /** 输出帧序号（从 0 开始，连续） */
  seq: number;
  /** 帧起点（会话相对毫秒） */
  t: number;
  /** 帧起点对应的墙上时钟 */
  wallTime: number;
  /** 帧时长（毫秒；末帧可能小于 frameMs） */
  durationMs: number;
  /** 输出采样率 */
  sampleRate: number;
  /** 已下混为单声道 */
  channels: 1;
  /** 归一化采样 */
  samples: Float32Array;
  /** 本帧之前因设备缺口估算丢失的音频帧数 */
  droppedBefore: number;
  /** 本帧之前的设备空隙（毫秒） */
  gapMs: number;
  /** 是否为 flush 产出的半帧 */
  partial: boolean;
}

/** 语音段（送入 ASR 的最小单位） */
export interface SpeechSegment {
  /** 段起点（会话相对毫秒） */
  t: number;
  /** 段终点（会话相对毫秒） */
  endT: number;
  durationMs: number;
  sampleRate: number;
  /** 单声道归一化采样 */
  samples: Float32Array;
}

/** 转写结果 */
export interface Transcript {
  text: string;
  /** 语音段起点（会话相对毫秒） */
  t: number;
  /** 语音段终点（会话相对毫秒） */
  endT: number;
  durationMs: number;
  confidence?: number;
  language?: string;
  /** 只产出终态结果（流式中间结果由 ASR 实现自行合并） */
  isFinal: true;
  /** 识别器标识，如 `whisper` / `mock` */
  recognizerId: string;
}

// ============ 视频 ============

/** 采集端口吐出的一帧原始画面；`frame` 为不透明句柄（ImageBitmap / VideoFrame / Buffer 等） */
export interface VideoFrameInput<T = unknown> {
  /** 设备时间戳（同 AudioChunk.capturedAt 约定） */
  capturedAt: number;
  /** 设备侧帧序号；用于检测源端丢帧与重复帧 */
  seq?: number;
  frame: T;
  width: number;
  height: number;
}

/** 抽帧结果 */
export interface VideoFramePacket<T = unknown> {
  /** 采样后序号（从 0 开始，连续） */
  seq: number;
  /** 帧起点（会话相对毫秒） */
  t: number;
  wallTime: number;
  /** 设备侧序号（原样透传，便于下游定位） */
  sourceSeq?: number;
  frame: T;
  width: number;
  height: number;
  /** 与上一采样帧的真实间隔（毫秒） */
  intervalMs: number;
  /** 本帧之前源端丢失的帧数 */
  droppedBefore: number;
  /** 相对目标采样网格的偏差（正=迟到，负=提前） */
  jitterMs: number;
}

// ============ 流健康 ============

export interface StreamHealth {
  kind: CaptureKind;
  state: DeviceState;
  deviceId?: string;
  /** 已接收的数据包数（音频为块，视频为源帧） */
  received: number;
  /** 估算丢失的源帧数（音频按缺口毫秒换算，视频按源序号 + 采样漏拍合计） */
  dropped: number;
  /** 最近 1 秒内的有效帧率（音频帧 / 视频采样帧） */
  fps: number;
  /** 时钟漂移估计（毫秒；正=设备时钟偏快），EMA 平滑 */
  driftMs: number;
  /** 时间戳抖动（毫秒；相邻间隔与期望间隔之差的 EMA） */
  jitterMs: number;
  /** 连续打开/读流失败次数 */
  failures: number;
  lastAt?: number;
}

// ============ 错误 ============

export type AcquisitionErrorCode =
  | 'PERMISSION_DENIED'
  | 'DEVICE_NOT_FOUND'
  | 'DEVICE_LOST'
  | 'OPEN_FAILED'
  | 'UNSUPPORTED'
  | 'CONFIG_INVALID'
  | 'ASR_FAILED'
  | 'ASR_TIMEOUT'
  | 'NETWORK'
  | 'HTTP'
  | 'PARSE'
  | 'ABORTED'
  | 'DISPOSED'
  | 'QUEUE_OVERFLOW'
  | 'UNKNOWN';

export interface AcquisitionErrorPayload {
  code: AcquisitionErrorCode;
  /** i18n key，禁止在宿主里硬编码文案 */
  messageKey: string;
  params?: Record<string, string | number>;
  /** 已按 locale 渲染的文本（日志 / 兜底展示用） */
  text: string;
  /** 底层原因（截断后的字符串） */
  detail?: string;
}

// ============ 统一输入事件 ============

/** 设备状态变化信息 */
export interface DeviceStateChange {
  kind: CaptureKind;
  state: DeviceState;
  deviceId?: string;
  reason?: DeviceLossReason;
  /** 第几次重连尝试（从 1 开始） */
  attempt?: number;
  /** 本次重连的等待时长（毫秒） */
  retryInMs?: number;
  /** 是否由掉线后成功恢复 */
  recovered?: boolean;
}

/**
 * 采集层输出的统一输入事件。
 *
 * 与内核的消费关系：
 *   - `video.frame` → 可选交给识别层（`IVisionAnalyzer`）→ `CameraSignals` → 内核 `ISignalSource.collect()`
 *   - `transcript`  → 宿主调用 `runtime.runAgentByText(text)`（内核既有的语音兜底入口）
 *   - `device.state` / `stream.health` / `error` → 宿主状态面板与降级策略
 */
export type AcquisitionEvent =
  | { type: 'audio.frame'; frame: AudioFrame; health: StreamHealth }
  | { type: 'audio.gap'; t: number; dropped: number; gapMs: number }
  | { type: 'speech.segment'; segment: SpeechSegment }
  | { type: 'speech.dropped'; t: number; reason: 'busy' | 'disposed' }
  | { type: 'transcript'; transcript: Transcript }
  | { type: 'video.frame'; frame: VideoFramePacket; health: StreamHealth }
  | { type: 'video.dropped'; t: number; dropped: number; reason: 'source' | 'sampling' }
  | ({ type: 'device.state' } & DeviceStateChange)
  | { type: 'stream.health'; health: StreamHealth }
  | { type: 'error'; error: AcquisitionErrorPayload };

export type AcquisitionEventListener = (event: AcquisitionEvent) => void;

/**
 * 内核信号提供者：`AcquisitionHub` 实现它，
 * `AcquisitionSignalSource`（kernel.ts）据此实现内核 `ISignalSource`。
 */
export interface KernelSignalProvider {
  readonly available: boolean;
  collectKernelSignals(): Partial<RawSignals> | Promise<Partial<RawSignals>>;
}
