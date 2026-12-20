/**
 * 审计事件日志（node 桥与 M1 vendor 逐字节共用，改一处必须同步另一处）。
 *
 * 设计要点：
 *   1. 只追加，不修改；每条事件带 `seq` 与 `prevHash`/`hash`，任何一条被改动或删除
 *      `verify()` 都会在断点处报出来（哈希链）。
 *   2. 同一文件被多次运行复用时，启动阶段从链尾续 seq/prevHash，形成一条连续长链；
 *      链断裂只读降级（拒绝高危动作并明确报错），绝不静默从 genesis 重开。
 *   3. 同步写入 + fsync：写失败当场可见（fileFailed/lastError），不会静默降级成内存审计。
 *   4. 崩溃留下的尾部半行会被截断修复；写失败区间在恢复时补一条 `audit.gap`，
 *      宁可让 verify 明确报缺口，也不假装链完整。
 *   5. `<file>.lock` 保证单写者；崩溃留下的僵尸锁按 PID 存活探测自动回收，
 *      但绝不删除持有者仍存活的锁。
 *   6. 每次成功追加后原子写 `<file>.head` 锚点（tmp+rename），用于检出“尾部整行截断”。
 *   7. 审计文件与侧车固定 0600：既不受 umask 影响，也会收紧历史遗留的 0644 文件。
 *   8. 可选按大小轮转：活跃文件切到 `<file>.NNNNNN`，链跨段连续、verify 跨段可校验。
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
  writeSync
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { basename, dirname } from 'node:path';
import { performance } from 'node:perf_hooks';
import { sha256, stableJson, now } from './util.mjs';
import { redactAuditData } from './audit-redaction.mjs';

const FILE_MODE = 0o600;
const MAX_DATA_STRING = 512;
const DEFAULT_STALE_LOCK_MS = 5000;
const MAX_APPEND_ATTEMPTS = 4;

function truncate(value) {
  if (typeof value === 'string' && value.length > MAX_DATA_STRING) {
    return `${value.slice(0, MAX_DATA_STRING)}…(${value.length})`;
  }
  if (Array.isArray(value)) return value.slice(0, 20).map(truncate);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) out[key] = truncate(val);
    return out;
  }
  return value;
}

function materialFor(prevHash, event) {
  return `${prevHash}|${event.seq}|${event.ts}|${event.type}|${stableJson(event.data)}`;
}

const SESSION_GENESIS = 'session-genesis';

/**
 * 固定大小的 sessionId 存在性过滤器。只置位、不删除，因此不会产生假阴性；
 * 假阳性只会让缓存未命中时多一次恢复扫描。用于避免新会话每次都扫描完整审计文件。
 */
class SessionIdBloom {
  constructor({ bits = 1 << 20, hashes = 7 } = {}) {
    this.bits = bits;
    this.hashes = hashes;
    this.bytes = new Uint8Array(Math.ceil(bits / 8));
  }

  #positions(sessionId) {
    let h1 = 2166136261;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < sessionId.length; i += 1) {
      const code = sessionId.charCodeAt(i);
      h1 ^= code;
      h1 = Math.imul(h1, 16777619);
      h2 = Math.imul(h2 ^ code, 2246822519);
    }
    h1 >>>= 0;
    h2 >>>= 0;
    return { h1, h2: h2 | 1 };
  }

  add(sessionId) {
    const { h1, h2 } = this.#positions(sessionId);
    for (let i = 0; i < this.hashes; i += 1) {
      const bit = (h1 + Math.imul(i, h2)) >>> 0;
      const position = bit % this.bits;
      this.bytes[position >>> 3] |= 1 << (position & 7);
    }
  }

  mightContain(sessionId) {
    const { h1, h2 } = this.#positions(sessionId);
    for (let i = 0; i < this.hashes; i += 1) {
      const bit = (h1 + Math.imul(i, h2)) >>> 0;
      const position = bit % this.bits;
      if ((this.bytes[position >>> 3] & (1 << (position & 7))) === 0) return false;
    }
    return true;
  }
}

/** 会话链材料：额外绑定 sessionId 与全局 seq，任何全局位置变化都会断开会话链。 */
function sessionMaterial(prevHash, event, sessionSeq) {
  return `${prevHash}|${sessionSeq}|${event.seq}|${event.ts}|${event.type}|${event.sessionId}|${stableJson(event.data)}`;
}

function isGapEvent(event) {
  return event?.type === 'audit.gap' && Number.isInteger(event.data?.missingFrom) && Number.isInteger(event.data?.missingTo);
}

function procAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM 说明进程存在但属于别的用户，同样按“活着”处理。
    return err?.code === 'EPERM';
  }
}

let cachedBootId;

/** 本次开机标识：Linux 读 /proc/sys/kernel/random/boot_id，macOS 读 kern.boottime，取不到返回 null。 */
function currentBootId() {
  if (cachedBootId !== undefined) return cachedBootId;
  cachedBootId = null;
  try {
    if (process.platform === 'linux') {
      const value = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      if (value) cachedBootId = `linux:${value}`;
    } else if (process.platform === 'darwin') {
      const out = execFileSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', timeout: 1000 });
      const match = out.match(/sec\s*=\s*(\d+)/);
      if (match) cachedBootId = `darwin:${match[1]}`;
    }
  } catch {
    cachedBootId = null;
  }
  return cachedBootId;
}

/** 进程启动标识：Linux 取 /proc/<pid>/stat 第 22 字段；自身进程退化用 uptime 估算。 */
function procStartId(pid) {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const tail = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const startTicks = tail[19];
      if (startTicks) return `linux:${startTicks}`;
    } catch {
      // 进程不存在或不可读，交给调用方判定。
    }
  }
  if (pid === process.pid) return `uptime:${Math.round(Date.now() - process.uptime() * 1000)}`;
  return null;
}

function lockIdentity(pid = process.pid) {
  return {
    pid,
    bootId: currentBootId(),
    startId: procStartId(pid),
    host: hostname()
  };
}

/** 锁内容：首行 PID（运维 `head -1` 可读），后面是 boot/start/host 键值。 */
function encodeLock(identity) {
  return [
    String(identity.pid),
    `boot=${identity.bootId ?? '-'}`,
    `start=${identity.startId ?? '-'}`,
    `host=${identity.host ?? '-'}`,
    ''
  ].join('\n');
}

function decodeLock(text) {
  const lines = String(text ?? '').split('\n').map((line) => line.trimEnd());
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  const pid = Number.parseInt((lines[0] ?? '').trim(), 10);
  const fields = {};
  for (const line of lines.slice(1)) {
    const index = line.indexOf('=');
    if (index > 0) fields[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  const value = (key) => (fields[key] && fields[key] !== '-' ? fields[key] : null);
  return {
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    bootId: value('boot'),
    startId: value('start'),
    host: value('host'),
    legacy: lines.length <= 1
  };
}

/**
 * 僵尸锁判定：PID 死了 / 开机标识对不上（重启过）/ 启动标识对不上（PID 被复用）
 * 都算僵尸；只有“PID 活着且身份吻合”才算活锁。判定不了的身份维度跳过。
 */
function judgeLock(decoded) {
  const pidAlive = decoded.pid !== null && procAlive(decoded.pid);
  const boot = currentBootId();
  const bootMismatch = Boolean(decoded.bootId && boot && decoded.bootId !== boot);
  const holderStart = decoded.startId && pidAlive ? procStartId(decoded.pid) : null;
  const pidReused = Boolean(decoded.startId && holderStart && decoded.startId !== holderStart);
  let reason = null;
  if (decoded.pid === null) reason = 'unknown_pid';
  else if (!pidAlive) reason = 'dead_pid';
  else if (bootMismatch) reason = 'boot_mismatch';
  else if (pidReused) reason = 'pid_reused';
  return {
    pidAlive,
    bootMismatch,
    pidReused,
    alive: pidAlive && !bootMismatch && !pidReused,
    stale: reason !== null,
    reason
  };
}

/** 原子接管陈旧锁：先 rename 到旁路名，再核对内容仍是“判死时那个持有者”。 */
function breakLockAtomically(lockPath, expected) {
  const target = typeof expected === 'object' && expected !== null ? expected : { pid: expected };
  const aside = `${lockPath}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    renameSync(lockPath, aside);
  } catch (err) {
    return err?.code === 'ENOENT';
  }
  const decoded = decodeLock(readFileSyncSafe(aside));
  const same = decoded.pid === target.pid
    && (!target.bootId || !decoded.bootId || decoded.bootId === target.bootId)
    && (!target.startId || !decoded.startId || decoded.startId === target.startId);
  if (!same) {
    // 锁在判定后被别人接管：还原，冲突交给下一轮报 AUDIT_LOCKED。
    try {
      renameSync(aside, lockPath);
    } catch {
      // 对方已重建锁：保留对方的锁，丢弃旁路文件即可。
      try {
        unlinkSync(aside);
      } catch {
        // 忽略。
      }
    }
    return false;
  }
  try {
    unlinkSync(aside);
  } catch {
    // 旁路文件删不掉不影响锁已被接管的事实。
  }
  return true;
}

function readFileSyncSafe(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

/**
 * 校验一串事件（可跨轮转段拼接）：
 *   - 首条 seq 不是 1 时，从首条自身 prevHash 起校验，并标 complete=false（头部缺失）；
 *   - `audit.gap` 允许“带自我说明的 seq 跳跃”，其余断点仍判失败。
 */
export function verifyEventStream(events) {
  if (!Array.isArray(events)) throw new Error('events 必须是数组');
  if (events.length === 0) {
    return { ok: true, count: 0, firstSeq: null, lastSeq: 0, complete: true, head: 'genesis', gaps: [] };
  }

  const first = events[0];
  if (first.seq === 1 && first.prevHash !== 'genesis') {
    return { ok: false, reason: 'genesis_mismatch', atSeq: 1, gaps: [] };
  }

  const gaps = [];
  let prevHash = first.prevHash;
  let expectedSeq = first.seq;
  let last = first;
  if (expectedSeq !== 1 && isGapEvent(first) && first.data.missingFrom === 1) {
    gaps.push({ from: 1, to: expectedSeq - 1 });
  }

  for (const event of events) {
    if (!Number.isInteger(event?.seq) || !Number.isInteger(event?.ts) || typeof event?.type !== 'string') {
      return { ok: false, reason: 'malformed_event', atSeq: event?.seq ?? null, count: 0, gaps };
    }
    if (event.seq !== expectedSeq) {
      if (isGapEvent(event) && event.data.missingFrom === expectedSeq && event.data.missingTo === event.seq - 1) {
        gaps.push({ from: event.data.missingFrom, to: event.data.missingTo });
      } else {
        return { ok: false, reason: 'seq_gap', atSeq: event.seq, expectedSeq, gaps };
      }
    }
    if (event.prevHash !== prevHash) {
      return { ok: false, reason: 'prev_hash_mismatch', atSeq: event.seq, gaps };
    }
    if (event.hash !== sha256(materialFor(prevHash, event))) {
      return { ok: false, reason: 'hash_mismatch', atSeq: event.seq, gaps };
    }
    prevHash = event.hash;
    expectedSeq = event.seq + 1;
    last = event;
  }

  return {
    ok: true,
    count: events.length,
    firstSeq: first.seq,
    lastSeq: last.seq,
    complete: first.seq === 1 && gaps.length === 0,
    head: prevHash,
    gaps
  };
}

export class AuditLog {
  constructor(options = {}) {
    this.file = options.file ?? null;
    this.maxEvents = options.maxEvents ?? 5000;
    // 会话链头只用于续写最近活跃的会话；旧会话再次出现时可从审计事件恢复。
    // 必须有界：长跑中 sessionId 唯一且不复用，否则 Map 会随 run 数单调增长。
    const configuredHeadLimit = Math.floor(Number(options.sessionHeadLimit ?? 1024));
    this.sessionHeadLimit = Number.isFinite(configuredHeadLimit) && configuredHeadLimit > 0
      ? configuredHeadLimit
      : 1024;
    this.clock = options.clock ?? now;
    this.redact = typeof options.redact === 'function' ? options.redact : redactAuditData;
    this.maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : 0;
    this.fsync = options.fsync !== false;
    this.staleLockMs = Number.isFinite(options.staleLockMs) ? options.staleLockMs : DEFAULT_STALE_LOCK_MS;
    this.onRotate = typeof options.onRotate === 'function' ? options.onRotate : null;
    // 断链处理：read-only（node 默认：只读降级、继续服务只读能力）/ fail（M1：拒绝启动）。
    this.onCorrupt = options.onCorrupt === 'fail' ? 'fail' : 'read-only';

    this.events = [];
    this.seq = 0;
    this.prevHash = 'genesis';
    this.sessionHeads = new Map();
    this.sessionIdFilter = new SessionIdBloom();
    this.trimmed = false;
    this.listeners = new Set();

    this.fd = null;
    this.bytes = 0;
    this.rotationHits = 0;
    this.capacityWarned = false;
    this.segments = [];
    this.lockPath = null;
    this.lockHeld = false;
    this.staleLockRemoved = null;
    this.headPath = null;

    this.fileFailed = false;
    this.readOnly = false;
    this.tampered = false;
    this.loadError = null;
    this.lastError = null;
    this.readOnlyReason = null;

    this.resumedFrom = null;
    this.repairedPartialTail = false;
    this.recoveredPartial = false;
    this.addedTrailingNewline = false;
    this.gap = null;
    this.droppedEvents = 0;
    this.lastPersistedSeq = 0;
    this.lastPersistedHash = 'genesis';
    this.lastWriteIdentity = null;

    // 校验检查点：记录「已校验到哪一条 seq / 哪个 hash」，之后只校验新增段。
    // 缓冲区很小（<= fullVerifyBelow）时仍走全量，保证「篡改立刻可见」的老行为。
    this.verifyCheckpoint = null;
    this.fullVerifyBelow = Math.max(0, Number(options.fullVerifyBelow ?? 512));
    // 导出专用：最近一次严格全量结果及其覆盖区间。verify({full:true}) 始终重算并刷新。
    this.exportVerifyCache = null;
    this.exportVerifyStats = { calls: 0, reused: 0, full: 0, fallbacks: 0, appendedEvents: 0 };
    this.lastScrub = null;
    this.scrubCursor = 0;

    if (this.file) this.#initPersistence();
  }

  /* ------------------------------------------------------------------ 持久化 */

  #initPersistence() {
    mkdirSync(dirname(this.file), { recursive: true });
    this.headPath = `${this.file}.head`;
    this.lockPath = `${this.file}.lock`;
    this.#acquireLock();
    try {
      this.#load();
      if (!this.readOnly) this.#openActive();
    } catch (err) {
      this.#releaseLock();
      throw err;
    }
  }

  /**
   * 独占锁。判定顺序：拿到 → 持有者活着（报错，绝不删除）→ 持有者已死（原子接管）
   * → 内容不可读且超过宽限期（按僵尸处理）→ 宽限期内（报错，等持有者写完 PID）。
   */
  #acquireLock() {
    this.lockPath = `${this.file}.lock`;
    for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt += 1) {
      try {
        const fd = openSync(this.lockPath, 'wx', FILE_MODE);
        try {
          writeSync(fd, encodeLock(lockIdentity()));
          if (this.fsync) fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        this.lockHeld = true;
        this.#restrictPermissions();
        return;
      } catch (err) {
        if (err?.code !== 'EEXIST') {
          const error = new Error(`无法创建审计文件锁：${this.lockPath}（${err?.code ?? err?.message}）`);
          error.code = 'AUDIT_LOCK_FAILED';
          throw error;
        }
      }

      const inspected = AuditLog.inspectLock(this.file);
      if (inspected.alive) {
        const error = new Error(
          `审计文件已被进程 ${inspected.pid} 占用：${this.file}（锁：${this.lockPath}，开机标识 ${inspected.bootId ?? '未知'}）`
        );
        error.code = 'AUDIT_LOCKED';
        error.holder = inspected.pid;
        error.reason = inspected.reason;
        throw error;
      }
      if (inspected.pid === null && inspected.ageMs < this.staleLockMs) {
        // 另一个进程刚创建锁、还没写完 PID：给它宽限期，不误删活锁。
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        continue;
      }
      const broke = this.#breakLockFile(inspected);
      if (broke) this.staleLockRemoved = inspected.pid;
    }
    const error = new Error(`无法获取审计文件锁：${this.lockPath}`);
    error.code = 'AUDIT_LOCKED';
    throw error;
  }

  /** 原子接管陈旧锁：先 rename 到旁路名，再核对持有者身份（PID + boot + 启动标识）。 */
  #breakLockFile(inspected) {
    if (!this.lockPath) return false;
    return breakLockAtomically(this.lockPath, inspected);
  }

  #releaseLock() {
    if (!this.lockHeld || !this.lockPath) return;
    try {
      const decoded = decodeLock(readFileSync(this.lockPath, 'utf8'));
      if (decoded.pid === process.pid) unlinkSync(this.lockPath);
    } catch {
      // 锁已被清理或不可读。
    }
    this.lockHeld = false;
  }

  /** 审计内容属于敏感数据：活跃文件、锚点、锁统一 0600（含历史 0644 文件）。 */
  #restrictPermissions() {
    for (const path of [this.file, this.headPath, this.lockPath]) {
      if (!path || !existsSync(path)) continue;
      try {
        chmodSync(path, FILE_MODE);
      } catch {
        // Windows 无 POSIX mode / 非文件所有者：交给系统 ACL，不阻塞审计。
      }
    }
  }

  #openActive() {
    if (!this.file) return false;
    if (this.fd !== null) return true;
    try {
      this.fd = openSync(this.file, 'a', FILE_MODE);
      this.#restrictPermissions();
      this.bytes = this.#sizeOf(this.file);
      return true;
    } catch (err) {
      this.lastError = err;
      this.fileFailed = true;
      return false;
    }
  }

  #sizeOf(path) {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  }

  #readHead() {
    if (!this.headPath || !existsSync(this.headPath)) return null;
    try {
      const item = JSON.parse(readFileSync(this.headPath, 'utf8'));
      if (!item || !Number.isInteger(item.seq) || typeof item.hash !== 'string') return { corrupt: true };
      return item;
    } catch {
      return { corrupt: true };
    }
  }

  /** 锚点：tmp + rename 原子替换，每次成功追加后更新，崩溃后仍能检出尾部截断。 */
  #writeAnchor() {
    if (!this.headPath) return;
    if (this.lastPersistedSeq === 0) return;
    const tmp = `${this.headPath}.tmp-${process.pid}`;
    try {
      writeFileSync(tmp, `${JSON.stringify({
        seq: this.lastPersistedSeq,
        hash: this.lastPersistedHash,
        ts: this.clock(),
        file: basename(this.file)
      })}\n`, { mode: FILE_MODE });
      renameSync(tmp, this.headPath);
    } catch (err) {
      this.lastError = this.lastError ?? err;
    }
  }

  #markCorrupt(message, reason) {
    this.readOnly = true;
    this.tampered = true;
    this.loadError = message;
    this.readOnlyReason = reason;
    this.fileFailed = false;
    if (this.onCorrupt === 'fail') {
      // M1 语义：断链时不启动，绝不带着一条不可信的链继续运行。
      const error = new Error(`审计文件不可用（${reason}）：${message}`);
      error.code = 'AUDIT_CORRUPT';
      error.reason = reason;
      throw error;
    }
  }

  /** 读取活跃文件；崩溃留下的半行就地截断，完整 JSON 缺换行则补换行。 */
  #readRepaired(file) {
    let raw;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return '';
      throw err;
    }
    if (!raw || raw.endsWith('\n')) return raw;

    const lastNewline = raw.lastIndexOf('\n');
    const tail = lastNewline >= 0 ? raw.slice(lastNewline + 1) : raw;
    let complete = false;
    try {
      const parsed = JSON.parse(tail);
      complete = Boolean(parsed) && typeof parsed === 'object' && Number.isInteger(parsed.seq);
    } catch {
      complete = false;
    }
    if (complete) {
      writeFileSync(file, '\n', { flag: 'a' });
      this.addedTrailingNewline = true;
      return `${raw}\n`;
    }
    const keep = lastNewline >= 0 ? lastNewline + 1 : 0;
    truncateSync(file, Buffer.byteLength(raw.slice(0, keep), 'utf8'));
    this.repairedPartialTail = true;
    // 兼容旧字段名（批次 5 红队用例按 recoveredPartial 断言）。
    this.recoveredPartial = true;
    return raw.slice(0, keep);
  }

  #load() {
    const raw = this.#readRepaired(this.file);
    const lines = raw.split('\n');
    const events = [];
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index].trim();
      if (!line) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        this.#markCorrupt(`第 ${index + 1} 行不是合法 JSON，拒绝续写`, 'parse_error');
        break;
      }
    }

    const result = verifyEventStream(events);
    if (result.ok !== true) {
      // 头部缺失（首条 seq 不是 1）是“文件被裁剪过”，仍可只读查看，但不再追加。
      this.events = events.slice(-this.maxEvents);
      this.seq = events.length > 0 ? events.at(-1).seq : 0;
      this.prevHash = events.length > 0 ? events.at(-1).hash : 'genesis';
      this.#markCorrupt(`审计文件断链：${result.reason} atSeq=${result.atSeq ?? '-'}`, result.reason);
      return;
    }

    this.events = events.slice(-this.maxEvents);
    const last = events.at(-1) ?? null;
    this.seq = last ? last.seq : 0;
    this.prevHash = last ? last.hash : 'genesis';
    this.lastPersistedSeq = this.seq;
    this.lastPersistedHash = this.prevHash;
    this.gap = null;
    if (this.seq > 0) this.resumedFrom = { seq: this.seq, hash: this.prevHash };

    if (this.seq === 0) {
      const seeded = this.#seedFromSegments();
      if (seeded) {
        this.seq = seeded.seq;
        this.prevHash = seeded.hash;
        this.lastPersistedSeq = seeded.seq;
        this.lastPersistedHash = seeded.hash;
        this.resumedFrom = { seq: seeded.seq, hash: seeded.hash };
      }
    }

    const sidecar = this.#readHead();
    if (sidecar && !sidecar.corrupt) {
      if (sidecar.seq > this.seq) {
        this.#markCorrupt(
          `锚点 seq=${sidecar.seq} 领先日志 seq=${this.seq}（疑似尾部被截断）`,
          'tail_truncated'
        );
        return;
      }
      if (sidecar.seq === this.seq && sidecar.hash !== this.prevHash) {
        this.#markCorrupt('锚点 hash 与日志尾部不一致（疑似篡改）', 'anchor_mismatch');
        return;
      }
      if (sidecar.seq < this.seq) this.#writeAnchor();
    } else if (this.seq > 0) {
      // 老文件迁移：没有锚点就补一个，下次起即可检出尾部截断。
      this.#writeAnchor();
    }
    this.#rebuildSessionHeads();
    // #load 已对本次读入的完整事件完成 verifyEventStream。以链尾建立检查点，
    // 避免服务启动后第一次（以及环形缓冲裁剪后的每次）内存校验都退回全文件重读。
    this.verifyCheckpoint = {
      seq: this.seq,
      hash: this.prevHash,
      complete: result.complete === true,
      at: this.clock()
    };
  }

  /** 重放全部轮转段 + 活跃段，重建会话链头；旧事件（无会话字段）按同一公式派生。 */
  #rebuildSessionHeads() {
    const replayed = new Map();
    let events = this.events;
    if (this.file) {
      const read = this.#readAllEvents();
      if (read.ok) events = read.events;
    }
    // 重放期间不能按 LRU 丢弃旧格式会话的中间头，否则交错会话会派生错 sessionSeq。
    for (const event of events) this.#trackSession(event, replayed);
    this.sessionHeads = new Map([...replayed].slice(-this.sessionHeadLimit));
  }

  /** LRU 写入：Map 的插入顺序即最近使用顺序，超出上限只淘汰最久未用的链头。 */
  #setSessionHead(sessionId, head) {
    if (!sessionId) return;
    this.sessionHeads.delete(sessionId);
    this.sessionHeads.set(sessionId, head);
    while (this.sessionHeads.size > this.sessionHeadLimit) {
      const oldest = this.sessionHeads.keys().next().value;
      if (oldest === undefined) break;
      this.sessionHeads.delete(oldest);
    }
  }

  /**
   * 恢复被 LRU 淘汰的会话链头。
   * 文件模式分块扫描全部段，以兼容跨轮转段续写和 maxEvents 裁剪；无文件模式查环形缓冲。
   * 返回 null 表示确实没有该会话历史；无法证明旧格式起点或读取失败时抛错，绝不从 genesis 重置。
   */
  #restoreSessionHead(sessionId) {
    let found = null;
    let head = { sessionSeq: 0, hash: SESSION_GENESIS, lastSeq: 0 };
    for (const event of this.events) {
      if (event?.sessionId !== sessionId) continue;
      found = event;
      if (typeof event.sessionHash === 'string' && Number.isInteger(event.sessionSeq)) {
        head = { sessionSeq: event.sessionSeq, hash: event.sessionHash, lastSeq: event.seq };
      } else {
        const sessionSeq = head.sessionSeq + 1;
        head = { sessionSeq, hash: sha256(sessionMaterial(head.hash, event, sessionSeq)), lastSeq: event.seq };
      }
    }
    if (found && typeof found.sessionHash === 'string' && Number.isInteger(found.sessionSeq)) {
      this.#setSessionHead(sessionId, head);
      return head;
    }
    if (this.file) {
      // 旧格式事件需要完整会话前缀；环形缓冲可能已裁剪，交给磁盘全段派生。
      return this.#restoreSessionHeadFromFile(sessionId);
    }
    if (!found) return null;
    if (this.trimmed) {
      // 无文件且环形缓冲已裁掉旧格式前缀，不能从 seq=1 假装续接。
      const error = new Error(`内存审计缺少会话 ${sessionId} 的旧格式链前缀，无法恢复链头`);
      error.code = 'AUDIT_SESSION_HEAD_UNAVAILABLE';
      throw error;
    }
    this.#setSessionHead(sessionId, head);
    return head;
  }

  /** 分块扫描全部段，只保留目标会话的一个头，不构造完整 events[]。 */
  #restoreSessionHeadFromFile(sessionId) {
    const files = [...this.#sealedSegments().map((item) => item.file), this.file];
    let found = false;
    let head = { sessionSeq: 0, hash: SESSION_GENESIS, lastSeq: 0 };
    const buffer = Buffer.allocUnsafe(256 * 1024);

    const consume = (line) => {
      const raw = line.trim();
      if (!raw) return;
      let event;
      try {
        event = JSON.parse(raw);
      } catch {
        const error = new Error(`恢复会话链头 ${sessionId} 时审计 JSON 解析失败`);
        error.code = 'AUDIT_SESSION_HEAD_UNAVAILABLE';
        throw error;
      }
      if (event?.sessionId !== sessionId) return;
      found = true;
      if (typeof event.sessionHash === 'string' && Number.isInteger(event.sessionSeq)) {
        head = { sessionSeq: event.sessionSeq, hash: event.sessionHash, lastSeq: event.seq };
      } else {
        const sessionSeq = head.sessionSeq + 1;
        head = { sessionSeq, hash: sha256(sessionMaterial(head.hash, event, sessionSeq)), lastSeq: event.seq };
      }
    };

    for (const file of files) {
      let fd;
      try {
        fd = openSync(file, 'r');
      } catch (err) {
        if (err?.code === 'ENOENT' && file === this.file) continue;
        const error = new Error(`无法恢复会话链头 ${sessionId}：${err?.message ?? String(err)}`);
        error.code = 'AUDIT_SESSION_HEAD_UNAVAILABLE';
        throw error;
      }
      const decoder = new StringDecoder('utf8');
      const pending = [];
      try {
        let position = 0;
        for (;;) {
          let got = 0;
          while (got < buffer.length) {
            const n = readSync(fd, buffer, got, buffer.length - got, position + got);
            if (n <= 0) break;
            got += n;
          }
          if (got === 0) break;
          position += got;
          const text = decoder.write(buffer.subarray(0, got));
          let start = 0;
          let newline = text.indexOf('\n');
          while (newline >= 0) {
            const part = text.slice(start, newline);
            if (pending.length > 0) {
              pending.push(part);
              consume(pending.join(''));
              pending.length = 0;
            } else {
              consume(part);
            }
            start = newline + 1;
            newline = text.indexOf('\n', start);
          }
          if (start < text.length) pending.push(text.slice(start));
        }
        const tail = decoder.end();
        if (tail) pending.push(tail);
        if (pending.length > 0) consume(pending.join(''));
      } finally {
        try {
          closeSync(fd);
        } catch {
          // 忽略关闭错误。
        }
      }
    }
    if (!found) return null;
    this.#setSessionHead(sessionId, head);
    return head;
  }

  /** 取当前链头；缓存未命中时恢复，避免 LRU 淘汰造成 sessionSeq 重置。 */
  #sessionHeadForAppend(sessionId) {
    const cached = this.sessionHeads.get(sessionId);
    if (cached) {
      // 命中也刷新 LRU 顺序。
      this.#setSessionHead(sessionId, cached);
      return cached;
    }
    if (!this.sessionIdFilter.mightContain(sessionId)) {
      return { sessionSeq: 0, hash: SESSION_GENESIS, lastSeq: 0 };
    }
    const restored = this.#restoreSessionHead(sessionId);
    if (restored) return restored;
    return { sessionSeq: 0, hash: SESSION_GENESIS, lastSeq: 0 };
  }

  /** 推进会话链头；已锚定事件直接采用其 sessionHash，旧事件按公式派生。 */
  #trackSession(event, target = this.sessionHeads) {
    const sessionId = event.sessionId;
    if (!sessionId) return;
    this.sessionIdFilter.add(sessionId);
    if (typeof event.sessionHash === 'string' && Number.isInteger(event.sessionSeq)) {
      target.delete(sessionId);
      target.set(sessionId, {
        sessionSeq: event.sessionSeq,
        hash: event.sessionHash,
        lastSeq: event.seq
      });
      return;
    }
    const head = target.get(sessionId) ?? { sessionSeq: 0, hash: SESSION_GENESIS };
    const sessionSeq = head.sessionSeq + 1;
    const hash = sha256(sessionMaterial(head.hash, event, sessionSeq));
    target.delete(sessionId);
    target.set(sessionId, { sessionSeq, hash, lastSeq: event.seq });
  }

  /** 活跃段为空（刚轮转/被清空）时，从最后一个已封段续 seq/prevHash。 */
  #seedFromSegments() {
    const sealed = this.#sealedSegments();
    if (sealed.length === 0) return null;
    const lastSegment = sealed.at(-1);
    try {
      const raw = readFileSync(lastSegment.file, 'utf8');
      const lines = raw.split('\n').filter((line) => line.trim());
      if (lines.length === 0) return null;
      const event = JSON.parse(lines.at(-1));
      if (!Number.isInteger(event.seq) || typeof event.hash !== 'string') return null;
      return { seq: event.seq, hash: event.hash };
    } catch {
      return null;
    }
  }

  #sealedSegments() {
    if (!this.file) return [];
    const dir = dirname(this.file);
    const prefix = `${basename(this.file)}.`;
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      return [];
    }
    const out = [];
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const suffix = name.slice(prefix.length);
      if (!/^\d{6}$/.test(suffix)) continue;
      out.push({ file: `${dir}/${name}`, index: Number.parseInt(suffix, 10) });
    }
    return out.sort((a, b) => a.index - b.index);
  }

  /* ------------------------------------------------------------------ 写入 */

  append(type, data = {}, meta = {}) {
    if (this.readOnly) return null;
    if (this.file && this.gap) this.#recoverGap();

    const event = this.#buildEvent(type, data, meta);
    if (!this.file) {
      this.#emit(event);
      return event;
    }

    const before = this.bytes;
    if (this.#writeLine(event)) {
      this.#emit(event);
      // #writeLine 还可能写容量告警并触发轮转；所有副作用结束后记录最终活跃段身份。
      this.lastWriteIdentity = this.#segmentIdentity(this.file);
      return event;
    }
    // 审计只承认已落盘的事件：写失败就回滚 seq/prevHash，并在恢复时写 audit.gap。
    this.#rollback(event, before);
    return null;
  }

  /**
   * 写失败后的自愈：先修掉可能的半行，再重开文件；成功后补一条 `audit.gap`
   * 记录“这段时间丢了 N 条事件”，然后继续正常追加。
   */
  #recoverGap() {
    try {
      this.#readRepaired(this.file);
    } catch {
      // 读不了就让 #openActive 暴露错误。
    }
    if (!this.#openActive()) return;
    const gap = this.gap;
    this.gap = null;
    const dropped = gap.dropped ?? 0;
    const firstSeq = gap.firstSeq ?? null;
    const gapEvent = this.#buildEvent(
      'audit.gap',
      {
        reason: 'audit_write_failure',
        error: gap.code ?? null,
        droppedEvents: dropped,
        firstDroppedSeq: firstSeq,
        fromTs: gap.fromTs ?? null,
        toTs: gap.toTs ?? null,
        // 兼容字段：旧工具（fault-injection 01 及以它的格式写的解析器）只认这一对，
        // 语义是“这段逻辑 seq 范围没落盘”。本实现会复用这些 seq，所以仅作兼容读取用。
        missingFrom: dropped > 0 && firstSeq ? firstSeq : null,
        missingTo: dropped > 0 && firstSeq ? firstSeq + dropped - 1 : null
      },
      { level: 'error' }
    );
    const before = this.bytes;
    if (!this.#writeLine(gapEvent)) {
      this.gap = gap;
      this.#rollback(gapEvent, before, { count: false });
      return;
    }
    this.#emit(gapEvent);
  }

  #rollback(event, bytesBefore, { count = true } = {}) {
    this.seq = event.seq - 1;
    this.prevHash = event.prevHash;
    if (event.sessionId && Number.isInteger(event.sessionSeq)) {
      // 会话链随全局事件一起回滚，避免“写失败但会话头已前进”。
      if (event.sessionSeq <= 1) this.sessionHeads.delete(event.sessionId);
      else this.sessionHeads.set(event.sessionId, {
        sessionSeq: event.sessionSeq - 1,
        hash: event.sessionPrevHash,
        lastSeq: event.seq - 1
      });
    }
    this.bytes = bytesBefore;
    if (!count) return;
    this.droppedEvents += 1;
    if (!this.gap) this.gap = { firstSeq: event.seq, dropped: 0, fromTs: event.ts, code: this.lastError?.code ?? null };
    this.gap.dropped = (this.gap.dropped ?? 0) + 1;
    this.gap.toTs = event.ts;
  }

  #buildEvent(type, data = {}, meta = {}) {
    const seq = this.seq + 1;
    const event = {
      seq,
      ts: this.clock(),
      type,
      level: meta.level ?? 'info',
      sessionId: meta.sessionId ?? null,
      data: truncate(data)
    };
    event.data = this.redact ? this.redact(event.data) : event.data;
    event.prevHash = this.prevHash;
    if (event.sessionId) {
      const head = this.#sessionHeadForAppend(event.sessionId);
      const sessionSeq = head.sessionSeq + 1;
      event.sessionSeq = sessionSeq;
      event.sessionPrevHash = head.hash;
      event.sessionHash = sha256(sessionMaterial(head.hash, event, sessionSeq));
      this.sessionIdFilter.add(event.sessionId);
      this.#setSessionHead(event.sessionId, { sessionSeq, hash: event.sessionHash, lastSeq: event.seq });
    }
    event.hash = sha256(materialFor(this.prevHash, event));
    // 所有可能抛错的恢复/序列化步骤完成后再提交全局序号。
    this.seq = seq;
    this.prevHash = event.hash;
    return event;
  }

  #emit(event) {
    this.events.push(event);
    if (this.events.length > this.maxEvents) {
      this.events.shift();
      this.trimmed = true;
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 订阅者异常不影响审计写入。
      }
    }
  }

  #writeLine(event) {
    if (!this.file) return true;
    if (this.fd === null) {
      this.fileFailed = true;
      return false;
    }
    const payload = `${JSON.stringify(event)}\n`;
    try {
      writeSync(this.fd, payload);
      if (this.fsync) fsyncSync(this.fd);
    } catch (err) {
      this.lastError = err;
      this.fileFailed = true;
      try {
        closeSync(this.fd);
      } catch {
        // 已关闭。
      }
      this.fd = null;
      return false;
    }
    this.bytes += Buffer.byteLength(payload);
    this.lastPersistedSeq = event.seq;
    this.lastPersistedHash = event.hash;
    this.fileFailed = false;
    this.lastWriteIdentity = this.#segmentIdentity(this.file);
    this.#writeAnchor();
    // 容量告警：轮转阈值 80% 时先落一条警告事件，便于运维在切段前看到趋势。
    if (this.maxBytes > 0 && this.capacityWarned !== true && this.bytes >= this.maxBytes * 0.8 && this.rotating !== true) {
      this.capacityWarned = true;
      const warning = this.#buildEvent(
        'audit.capacity.warning',
        { bytes: this.bytes, maxBytes: this.maxBytes, utilization: Number((this.bytes / this.maxBytes).toFixed(3)) },
        { level: 'warn' }
      );
      const before = this.bytes;
      if (this.#writeLine(warning)) this.#emit(warning);
      else this.#rollback(warning, before);
      return true;
    }
    if (this.maxBytes > 0 && this.bytes >= this.maxBytes && this.rotating !== true) this.rotate('size');
    return true;
  }

  /** 手动/自动轮转：封段 → 新建活跃段 → 在新段首条写 `audit.rotate`（链不断）。 */
  rotate(reason = 'manual') {
    if (!this.file || this.readOnly) return null;
    if (this.fd === null) return null;
    if (this.rotating === true) return null;
    this.rotating = true;
    try {
      const sealedIndex = this.#sealedSegments().reduce((max, item) => Math.max(max, item.index), 0) + 1;
      const target = `${this.file}.${String(sealedIndex).padStart(6, '0')}`;
      const bytes = this.bytes;
      const previous = { seq: this.lastPersistedSeq, hash: this.lastPersistedHash };
      try {
        closeSync(this.fd);
      } catch {
        // 已关闭。
      }
      this.fd = null;
      try {
        renameSync(this.file, target);
        chmodSync(target, FILE_MODE);
      } catch (err) {
        this.lastError = err;
        this.fileFailed = true;
        this.gap = { firstSeq: this.lastPersistedSeq + 1, dropped: 0, fromTs: this.clock(), code: err?.code ?? null };
        return null;
      }
      this.segments.push({ file: target, index: sealedIndex, bytes });
      this.rotationHits += 1;
      if (!this.#openActive()) return null;

      const event = this.#buildEvent(
        'audit.rotate',
        { segment: sealedIndex, reason, bytes, previous },
        { level: 'info' }
      );
      const before = this.bytes;
      if (this.#writeLine(event)) {
        this.#emit(event);
      } else {
        this.#rollback(event, before);
      }
      if (typeof this.onRotate === 'function') {
        try {
          this.onRotate({ file: target, index: sealedIndex, bytes });
        } catch {
          // 观察者异常不影响审计写入。
        }
      }
      return { file: target, index: sealedIndex, bytes };
    } finally {
      this.rotating = false;
    }
  }

  /* ------------------------------------------------------------------ 查询 */

  list({ since = 0, limit = 100, sessionId = null, types = null } = {}) {
    let out = this.events.filter((event) => event.seq > since);
    if (sessionId) out = out.filter((event) => event.sessionId === sessionId);
    if (Array.isArray(types) && types.length > 0) {
      const wanted = new Set(types);
      out = out.filter((event) => wanted.has(event.type));
    }
    return out.slice(0, Math.max(1, limit));
  }

  /** 读全部轮转段 + 活跃段（按段号升序），任一段解析失败即报错。 */
  #readAllEvents() {
    const files = [...this.#sealedSegments().map((item) => item.file), this.file];
    const events = [];
    const segments = [];
    for (const file of files) {
      let raw;
      try {
        raw = readFileSync(file, 'utf8');
      } catch (err) {
        if (err?.code === 'ENOENT' && file === this.file) continue;
        return { ok: false, reason: 'read_error', message: err?.message ?? String(err), events, segments };
      }
      const before = events.length;
      const lines = raw.split('\n');
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index].trim();
        if (!line) continue;
        try {
          events.push(JSON.parse(line));
        } catch {
          return {
            ok: false,
            reason: 'parse_error',
            line: index + 1,
            file,
            events,
            segments
          };
        }
      }
      segments.push({
        file,
        count: events.length - before,
        firstSeq: events[before]?.seq ?? null,
        lastSeq: events.length > 0 ? events.at(-1).seq : null,
        bytes: Buffer.byteLength(raw)
      });
    }
    return { ok: true, events, segments };
  }

  #segmentIdentity(file) {
    try {
      const stat = statSync(file, { bigint: true });
      return {
        file,
        size: stat.size,
        mtimeNs: stat.mtimeNs,
        ctimeNs: stat.ctimeNs,
        ino: stat.ino,
        dev: stat.dev
      };
    } catch (err) {
      if (err?.code === 'ENOENT') return { file, missing: true };
      return { file, error: err?.code ?? 'stat_error' };
    }
  }

  #rememberExportVerification(result) {
    if (!this.file || result.ok !== true) return;
    const files = [...this.#sealedSegments().map((item) => item.file), this.file];
    this.exportVerifyCache = {
      seq: result.lastSeq ?? 0,
      head: result.head ?? 'genesis',
      complete: result.complete === true,
      gaps: Array.isArray(result.gaps) ? structuredClone(result.gaps) : [],
      firstSeq: result.firstSeq ?? null,
      result: structuredClone(result),
      identities: files.map((file) => this.#segmentIdentity(file)),
      at: this.clock()
    };
  }

  /**
   * 导出专用：复用最近一次严格全量结果，只校验其后新增的内存事件。
   * 无法证明文件未被外部修改、段集合/大小异常或事件区间不连续时返回 null，
   * 由调用方执行 verify({full:true})。严格审计入口绝不使用这个快捷路径。
   */
  verifyForExport() {
    this.exportVerifyStats.calls += 1;
    if (!this.file) {
      this.exportVerifyStats.full += 1;
      return this.verify({ full: true });
    }
    const hadCache = this.exportVerifyCache !== null;
    const cache = this.exportVerifyCache;
    const files = [...this.#sealedSegments().map((item) => item.file), this.file];
    const current = files.map((file) => this.#segmentIdentity(file));
    const canTry = cache
      && this.readOnly !== true
      && this.fileFailed !== true
      && cache.seq <= this.seq
      && current.length === cache.identities.length
      && current.every((item, index) => {
        const old = cache.identities[index];
        if (!old || item.file !== old.file || item.missing || item.error || old.missing || old.error) return false;
        // 已封段在本进程内不可变；活跃段必须停在本进程最后一次成功写入后的状态。
        // 外部写入/篡改会改变 size/mtime/ctime，使缓存失效并退回全量。
        if (item.file !== this.file) {
          return item.size === old.size
            && item.mtimeNs === old.mtimeNs
            && item.ctimeNs === old.ctimeNs
            && item.ino === old.ino
            && item.dev === old.dev;
        }
        const expected = this.lastWriteIdentity && !this.lastWriteIdentity.missing
          ? this.lastWriteIdentity
          : old;
        return item.size === expected.size
          && item.mtimeNs === expected.mtimeNs
          && item.ctimeNs === expected.ctimeNs
          && item.ino === expected.ino
          && item.dev === expected.dev;
      });
    if (canTry) {
      const firstNewIndex = this.events.findIndex((event) => event.seq > cache.seq);
      const hasNew = this.seq > cache.seq;
      const firstNew = firstNewIndex >= 0 ? this.events[firstNewIndex] : null;
      const coveredByMemory = !hasNew
        || (firstNewIndex === 0
          ? this.events[0]?.seq === cache.seq + 1
          : firstNew?.seq === cache.seq + 1);
      if (coveredByMemory) {
        let prevHash = cache.head;
        let expectedSeq = cache.seq + 1;
        const appended = [];
        for (let i = Math.max(0, firstNewIndex); i < this.events.length; i += 1) {
          const event = this.events[i];
          if (event.seq <= cache.seq) continue;
          if (!Number.isInteger(event?.seq) || !Number.isInteger(event?.ts) || typeof event?.type !== 'string'
            || event.seq !== expectedSeq || event.prevHash !== prevHash
            || event.hash !== sha256(materialFor(prevHash, event))) {
            if (hadCache) this.exportVerifyStats.fallbacks += 1;
            this.exportVerifyStats.full += 1;
            return this.verify({ full: true });
          }
          appended.push(event);
          prevHash = event.hash;
          expectedSeq = event.seq + 1;
        }
        if (expectedSeq - 1 !== this.seq || prevHash !== this.prevHash) {
          if (hadCache) this.exportVerifyStats.fallbacks += 1;
          this.exportVerifyStats.full += 1;
          return this.verify({ full: true });
        }

        // 活跃段从缓存时到当前的字节增量必须恰好等于已验证事件的序列化长度，
        // 以防外部追加了未进入内存的内容或修改了缓存之前的字节。
        const active = current.at(-1);
        const oldActive = cache.identities.at(-1);
        let appendedBytes = 0n;
        for (const event of appended) appendedBytes += BigInt(Buffer.byteLength(`${JSON.stringify(event)}\n`));
        if (active.size - oldActive.size !== appendedBytes) {
          if (hadCache) this.exportVerifyStats.fallbacks += 1;
          this.exportVerifyStats.full += 1;
          return this.verify({ full: true });
        }

        const result = structuredClone(cache.result);
        result.count += appended.length;
        result.lastSeq = this.seq;
        result.head = this.prevHash;
        result.complete = cache.complete;
        result.gaps = structuredClone(cache.gaps);
        result.ok = true;
        result.reason = undefined;
        result.readOnly = false;
        result.tampered = this.tampered;
        result.fileFailed = this.fileFailed;
        result.mode = 'file';
        result.verifiedEvents += appended.length;
        this.verifyCheckpoint = {
          seq: this.seq,
          hash: this.prevHash,
          complete: cache.complete,
          at: this.clock()
        };
        result.checkpoint = { seq: this.seq };
        result.segments = result.segments.map((segment, index) => {
          if (index !== result.segments.length - 1) return segment;
          const segmentEvents = appended.filter((event) => event.seq > cache.seq);
          const bytes = Number(active.size);
          return {
            ...segment,
            count: segment.count + segmentEvents.length,
            lastSeq: this.seq,
            bytes
          };
        });
        cache.seq = this.seq;
        cache.head = this.prevHash;
        cache.result = structuredClone(result);
        cache.identities = current;
        this.exportVerifyStats.reused += 1;
        this.exportVerifyStats.appendedEvents += appended.length;
        return result;
      }
    }
    if (hadCache) this.exportVerifyStats.fallbacks += 1;
    this.exportVerifyStats.full += 1;
    return this.verify({ full: true });
  }

  /**
   * 校验哈希链。不传 sessionId 时行为与旧版一致（只有全局链）。
   * 传 `{ sessionId }` 或直接传字符串时，额外校验该会话的独立链。
   * `{ full: true }` 强制回到全量重算（人工对账 / 篡改排查用）。
   */
  verify(options = {}) {
    const opts = typeof options === 'string' ? { sessionId: options } : options ?? {};
    const global = this.#verifyGlobal({ allowEmpty: opts.allowEmpty === true, full: opts.full === true });
    if (!opts.sessionId) return global;
    if (global.ok !== true) {
      // 全局链已断时不再单独判定会话链，直接标出根因。
      return {
        ...global,
        ok: false,
        sessionId: opts.sessionId,
        session: {
          ok: false,
          reason: 'global_chain_broken',
          sessionId: opts.sessionId,
          atSeq: global.atSeq ?? null,
          source: this.file ? 'file' : 'memory'
        }
      };
    }

    let events = this.events;
    let source = 'memory';
    if (this.file) {
      const read = this.#readAllEvents();
      if (!read.ok) {
        return {
          ...global,
          ok: false,
          sessionId: opts.sessionId,
          session: {
            ok: false,
            reason: 'global_chain_broken',
            sessionId: opts.sessionId,
            atSeq: read.atSeq ?? null,
            source: 'file'
          }
        };
      }
      events = read.events;
      source = 'file';
    }

    const session = this.#verifySession(opts.sessionId, events, source);
    return {
      ...global,
      ok: global.ok && session.ok,
      reason: global.ok ? (session.ok ? undefined : session.reason) : global.reason,
      sessionId: opts.sessionId,
      session
    };
  }

  /** 校验单个会话的链；旧事件没有会话字段时按同一公式派生并标 legacy。 */
  #verifySession(sessionId, events, source) {
    const firstEvent = events.find((event) => event.sessionId === sessionId);
    if (!firstEvent) {
      return { ok: false, reason: 'session_not_found', sessionId, count: 0, source };
    }

    let head = { sessionSeq: 0, hash: SESSION_GENESIS };
    let complete = true;
    if (typeof firstEvent.sessionHash === 'string') {
      // 环缓冲/轮转文件可能从会话中段开始：用事件自带的 sessionPrevHash 作起点。
      if (firstEvent.sessionSeq > 1) {
        head = { sessionSeq: firstEvent.sessionSeq - 1, hash: firstEvent.sessionPrevHash };
        complete = false;
      }
    } else if (source === 'memory' && this.trimmed) {
      complete = false;
    }

    let count = 0;
    let legacy = 0;
    let anchored = 0;
    let firstSeq = null;
    let lastSeq = null;

    for (const event of events) {
      if (event.sessionId !== sessionId) continue;
      count += 1;
      if (firstSeq === null) firstSeq = event.seq;
      lastSeq = event.seq;
      const expectedSessionSeq = head.sessionSeq + 1;
      const computed = sha256(sessionMaterial(head.hash, event, expectedSessionSeq));
      const hasAnchor = typeof event.sessionHash === 'string';
      if (hasAnchor) {
        if (event.sessionSeq !== expectedSessionSeq) {
          return {
            ok: false,
            reason: 'session_seq_gap',
            sessionId,
            atSeq: event.seq,
            expectedSessionSeq,
            actualSessionSeq: event.sessionSeq,
            source
          };
        }
        if (event.sessionPrevHash !== head.hash) {
          return { ok: false, reason: 'session_prev_hash_mismatch', sessionId, atSeq: event.seq, source };
        }
        if (event.sessionHash !== computed) {
          return { ok: false, reason: 'session_hash_mismatch', sessionId, atSeq: event.seq, source };
        }
        anchored += 1;
      } else {
        if (event.sessionSeq !== undefined || event.sessionPrevHash !== undefined) {
          return { ok: false, reason: 'session_fields_incomplete', sessionId, atSeq: event.seq, source };
        }
        legacy += 1;
      }
      head = { sessionSeq: expectedSessionSeq, hash: computed, lastSeq: event.seq };
    }

    return {
      ok: true,
      sessionId,
      count,
      firstSeq,
      lastSeq,
      sessionSeq: head.sessionSeq,
      head: head.hash,
      mode: legacy > 0 ? 'derived' : 'anchored',
      legacy: legacy > 0,
      legacyEvents: legacy,
      anchoredEvents: anchored,
      complete,
      source
    };
  }

  #verifyGlobal({ allowEmpty = false, full = false } = {}) {
    if (!full && this.readOnly !== true) {
      const fast = this.#verifyIncremental();
      if (fast) return fast;
    }
    if (this.file) {
      const read = this.#readAllEvents();
      if (!read.ok) {
        return {
          ok: false,
          reason: read.reason,
          line: read.line,
          file: read.file ?? this.file,
          count: read.events.length,
          readOnly: this.readOnly,
          tampered: true,
          fileFailed: this.fileFailed,
          gaps: []
        };
      }
      if (read.events.length === 0) {
        const anchor = this.#readHead();
        if (anchor && !anchor.corrupt && anchor.seq > 0) {
          return {
            ok: false,
            reason: 'tail_truncated',
            file: this.file,
            count: 0,
            lastSeq: 0,
            anchor,
            readOnly: this.readOnly,
            fileFailed: this.fileFailed,
            gaps: []
          };
        }
        return {
          ok: !allowEmpty ? false : true,
          reason: allowEmpty ? undefined : 'empty_audit',
          file: this.file,
          count: 0,
          firstSeq: null,
          lastSeq: 0,
          complete: allowEmpty,
          head: 'genesis',
          readOnly: this.readOnly,
          fileFailed: this.fileFailed,
          gaps: [],
          segments: read.segments
        };
      }

      const base = verifyEventStream(read.events);
      if (!base.ok) {
        return {
          ...base,
          file: this.file,
          readOnly: this.readOnly,
          tampered: true,
          fileFailed: this.fileFailed,
          segments: read.segments
        };
      }

      const anchor = this.#readHead();
      if (anchor && !anchor.corrupt && Number.isInteger(anchor.seq)) {
        if (base.lastSeq < anchor.seq) {
          return {
            ...base,
            ok: false,
            reason: 'tail_truncated',
            message: `文件最后 seq=${base.lastSeq} 小于链头锚点 seq=${anchor.seq}`,
            anchor,
            file: this.file,
            readOnly: this.readOnly,
            fileFailed: this.fileFailed,
            segments: read.segments
          };
        }
        if (base.lastSeq === anchor.seq && base.head !== anchor.hash) {
          return {
            ...base,
            ok: false,
            reason: 'anchor_mismatch',
            message: '文件最后一条与链头锚点不一致',
            anchor,
            file: this.file,
            readOnly: this.readOnly,
            fileFailed: this.fileFailed,
            segments: read.segments
          };
        }
      }

      // 全量对账后刷新检查点，后续请求回到「只校验新增段」。
      this.verifyCheckpoint = {
        seq: base.lastSeq ?? 0,
        hash: base.head ?? 'genesis',
        complete: base.complete === true,
        at: this.clock()
      };
      const result = {
        ...base,
        ok: !this.readOnly,
        reason: this.readOnly ? this.readOnlyReason ?? 'read_only' : undefined,
        file: this.file,
        readOnly: this.readOnly,
        tampered: this.tampered,
        fileFailed: this.fileFailed,
        mode: 'file',
        verifiedEvents: read.events.length,
        checkpoint: { seq: this.verifyCheckpoint.seq },
        segments: read.segments
      };
      if (result.ok === true) this.#rememberExportVerification(result);
      return result;
    }

    return this.#verifyAll('full');
  }

  /**
   * 增量校验：只重算 checkpoint 之后新增的事件，成本与新增事件数成正比
   * （长跑里约 13 条/会话 ≈ 0.06 ms），不再每次重算整个 5000 条环形缓冲（20.4 ms）。
   *
   * 判定不了安全返回 null，由调用方退回全量：
   *   - 环形缓冲不超过 fullVerifyBelow（默认 512 条）：小规模场景保持「改一条旧事件立刻可见」；
   *   - 没有检查点 / 检查点失效 / 缓冲起点已经跳到检查点之后。
   *
   * 安全边界（与全量的差异，必须写进文档）：
   *   - 检查点之前的旧事件不在本次请求路径里重算，改由 scrub()（默认 30 s 一轮分片全量复核）
   *     与 verify({full:true}) 发现；
   *   - 锚点 `<file>.head` 仍然每次比对（一次小文件读），尾部截断/末尾替换当场可检出。
   */
  #verifyIncremental() {
    if (this.readOnly === true) return null;
    if (this.events.length === 0) return null;
    if (this.events.length <= this.fullVerifyBelow) return null;
    const checkpoint = this.verifyCheckpoint;
    if (!checkpoint) return null;
    if (checkpoint.seq > this.seq) return null;
    const first = this.events[0];
    const checkpointTrimmed = first.seq > checkpoint.seq + 1;
    // 文件模式下，检查点之前的旧字节由启动全量、scrub()、独立 AuditFileIndex
    // 与 ?full=1 负责；不能仅因环形缓冲裁掉了检查点事件就每次重读整个文件。
    // 无文件模式没有第二套磁盘复核，仍退回 #verifyAll 保留旧语义。
    if (checkpointTrimmed && !this.file) return null;

    // 二分找到第一条 seq > checkpoint.seq 的事件
    let lo = 0;
    let hi = this.events.length - 1;
    let index = this.events.length;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.events[mid].seq > checkpoint.seq) {
        index = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }

    let prevHash = checkpoint.hash;
    let expectedSeq = checkpoint.seq + 1;
    if (checkpointTrimmed && index === 0) {
      // 检查点及其后的一段事件已离开环形缓冲。文件模式从当前首条继续，
      // 首条 prevHash 是磁盘链提供的锚点；缺失区间由磁盘巡检/scrub 负责。
      prevHash = first.prevHash;
      expectedSeq = first.seq;
    }
    // 边界事件（检查点那一条）也要重算：否则「改检查点自己的 data」会被整段跳过。
    if (index > 0 && !checkpointTrimmed) {
      const boundary = this.events[index - 1];
      if (boundary.seq === checkpoint.seq && boundary.hash !== sha256(materialFor(boundary.prevHash, boundary))) {
        return {
          ok: false,
          reason: 'hash_mismatch',
          atSeq: boundary.seq,
          lastSeq: this.seq,
          head: this.prevHash,
          mode: 'incremental',
          readOnly: false,
          fileFailed: this.fileFailed,
          gaps: []
        };
      }
    }
    for (let i = index; i < this.events.length; i += 1) {
      const event = this.events[i];
      if (!Number.isInteger(event?.seq) || !Number.isInteger(event?.ts) || typeof event?.type !== 'string') {
        return {
          ok: false,
          reason: 'malformed_event',
          atSeq: event?.seq ?? null,
          lastSeq: this.seq,
          head: this.prevHash,
          mode: 'incremental',
          readOnly: false,
          fileFailed: this.fileFailed,
          gaps: []
        };
      }
      if (event.seq !== expectedSeq) {
        return {
          ok: false,
          reason: 'seq_gap',
          atSeq: event.seq,
          expectedSeq,
          lastSeq: this.seq,
          head: this.prevHash,
          mode: 'incremental',
          readOnly: false,
          fileFailed: this.fileFailed,
          gaps: []
        };
      }
      if (event.prevHash !== prevHash) {
        return {
          ok: false,
          reason: 'prev_hash_mismatch',
          atSeq: event.seq,
          lastSeq: this.seq,
          head: this.prevHash,
          mode: 'incremental',
          readOnly: false,
          fileFailed: this.fileFailed,
          gaps: []
        };
      }
      if (event.hash !== sha256(materialFor(prevHash, event))) {
        return {
          ok: false,
          reason: 'hash_mismatch',
          atSeq: event.seq,
          lastSeq: this.seq,
          head: this.prevHash,
          mode: 'incremental',
          readOnly: false,
          fileFailed: this.fileFailed,
          gaps: []
        };
      }
      prevHash = event.hash;
      expectedSeq = event.seq + 1;
    }

    this.verifyCheckpoint = {
      seq: expectedSeq - 1,
      hash: prevHash,
      complete: checkpoint.complete === true,
      at: this.clock()
    };
    const result = {
      ok: true,
      count: this.events.length,
      verifiedEvents: this.events.length - index,
      firstSeq: first.seq,
      lastSeq: this.seq,
      // 完整性只看检查点建立时的结论（文件模式下来自全文件校验，不受环形缓冲裁剪影响）。
      complete: checkpoint.complete === true,
      head: prevHash,
      mode: 'incremental',
      readOnly: false,
      tampered: this.tampered,
      fileFailed: this.fileFailed,
      gaps: [],
      checkpoint: { seq: this.verifyCheckpoint.seq },
      ...(this.file ? { file: this.file } : {})
    };

    if (this.file) {
      // 锚点比对很便宜（一个小 JSON），保留批次 6 的「尾部整行截断」检出能力。
      const anchor = this.#readHead();
      if (anchor && !anchor.corrupt && Number.isInteger(anchor.seq)) {
        if (anchor.seq > this.seq) {
          return {
            ...result,
            ok: false,
            reason: 'tail_truncated',
            anchor,
            message: `内存链尾 seq=${this.seq} 小于链头锚点 seq=${anchor.seq}`
          };
        }
        if (anchor.seq === this.seq && anchor.hash !== this.prevHash) {
          return {
            ...result,
            ok: false,
            reason: 'anchor_mismatch',
            anchor,
            message: '内存链尾与链头锚点不一致'
          };
        }
      }
    }
    return result;
  }

  /** 全量校验（内存环形缓冲）并刷新检查点。 */
  #verifyAll(mode = 'full') {
    const memory = verifyEventStream(this.events);
    this.verifyCheckpoint = memory.ok === true
      ? {
          seq: memory.lastSeq ?? 0,
          hash: memory.head ?? 'genesis',
          complete: memory.complete === true,
          at: this.clock()
        }
      : null;
    return {
      ...memory,
      ok: memory.ok === true && !this.readOnly,
      reason: this.readOnly ? this.readOnlyReason ?? 'read_only' : memory.reason,
      lastSeq: this.seq,
      head: memory.head ?? this.prevHash,
      mode,
      verifiedEvents: this.events.length,
      readOnly: this.readOnly,
      tampered: this.tampered,
      fileFailed: this.fileFailed
    };
  }

  /**
   * 后台分片全量复核：把「重算所有事件」拆到多个 tick 里，单次不超过 chunk 条，
   * 用来在有限时间内发现「检查点之前的旧事件被改动」。
   * 返回最近一次复核结论；进度用 scrubCursor 轮转，保证整圈都会被扫到。
   */
  async scrub({ chunk = 500 } = {}) {
    const startedAt = performance.now();
    const total = this.events.length;
    if (total === 0) return { ok: true, checked: 0 };
    const size = Math.min(chunk, total);
    let ok = true;
    let failure = null;
    for (let n = 0; n < size; n += 1) {
      const index = (this.scrubCursor + n) % total;
      const event = this.events[index];
      const prevHash = event.prevHash;
      if (event.hash !== sha256(materialFor(prevHash, event))) {
        ok = false;
        failure = { reason: 'hash_mismatch', atSeq: event.seq };
        break;
      }
      if (n % 100 === 99) await new Promise((resolve) => setImmediate(resolve));
    }
    this.scrubCursor = (this.scrubCursor + size) % total;
    if (!ok) this.verifyCheckpoint = null; // 让下一次 verify() 回到全量
    this.lastScrub = {
      ok,
      checked: size,
      at: this.clock(),
      ms: Number((performance.now() - startedAt).toFixed(3)),
      cursor: this.scrubCursor,
      ...(failure ?? {})
    };
    return this.lastScrub;
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  head() {
    return {
      seq: this.seq,
      hash: this.prevHash,
      readOnly: this.readOnly,
      tampered: this.tampered,
      fileFailed: this.fileFailed
    };
  }

  /** 高危动作闸门用：审计必须真的能落盘。 */
  isDurable() {
    if (!this.file) return true;
    return !this.readOnly && !this.fileFailed && this.fd !== null;
  }

  status() {
    return {
      file: this.file,
      durable: this.isDurable(),
      readOnly: this.readOnly,
      readOnlyReason: this.readOnlyReason,
      loadError: this.loadError,
      fileFailed: this.fileFailed,
      error: this.lastError ? { code: this.lastError.code ?? null, message: this.lastError.message } : null,
      lock: {
        path: this.lockPath,
        held: this.lockHeld,
        staleRemoved: this.staleLockRemoved,
        bootId: currentBootId(),
        startId: procStartId(process.pid)
      },
      resumedFrom: this.resumedFrom,
      repairedPartialTail: this.repairedPartialTail,
      addedTrailingNewline: this.addedTrailingNewline,
      gap: this.gap,
      droppedEvents: this.droppedEvents,
      lastPersistedSeq: this.lastPersistedSeq,
      bytes: this.bytes,
      maxBytes: this.maxBytes,
      utilization: this.maxBytes > 0 ? Number((this.bytes / this.maxBytes).toFixed(3)) : null,
      rotationHits: this.rotationHits,
      capacityWarned: this.capacityWarned,
      segments: this.segments.map((item) => ({ file: item.file, index: item.index, bytes: item.bytes }))
    };
  }

  async close() {
    if (this.fd !== null) {
      try {
        if (this.fsync) fsyncSync(this.fd);
      } catch {
        // 落盘失败已在写入路径记录。
      }
      try {
        closeSync(this.fd);
      } catch {
        // 已关闭。
      }
      this.fd = null;
    }
    this.#writeAnchor();
    this.#releaseLock();
  }

  /* -------------------------------------------------------------- 锁自助工具 */

  /** 只读探测锁：给运维/CLI 判断“是否有活写者”“是否是僵尸锁”。 */
  static inspectLock(file) {
    const path = `${file}.lock`;
    if (!existsSync(path)) {
      return {
        path,
        exists: false,
        pid: null,
        bootId: null,
        startId: null,
        host: null,
        pidAlive: false,
        alive: false,
        stale: false,
        reason: null,
        sameBoot: null,
        ageMs: 0
      };
    }
    const decoded = decodeLock(readFileSyncSafe(path));
    const judgement = judgeLock(decoded);
    let ageMs = 0;
    try {
      ageMs = Date.now() - statSync(path).mtimeMs;
    } catch {
      ageMs = 0;
    }
    const boot = currentBootId();
    return {
      path,
      exists: true,
      pid: decoded.pid,
      bootId: decoded.bootId,
      startId: decoded.startId,
      host: decoded.host,
      legacy: decoded.legacy,
      pidAlive: judgement.pidAlive,
      alive: judgement.alive,
      stale: judgement.stale,
      reason: judgement.reason,
      sameBoot: decoded.bootId && boot ? decoded.bootId === boot : null,
      ageMs
    };
  }

  /**
   * 自助解锁：默认只清理“持有者已死/已换 boot/PID 被复用”的僵尸锁；活锁必须显式 force。
   * 接管仍走 rename + 内容复核，避免与恢复启动的进程互相踩。
   */
  static breakLock(file, { force = false, expectPid = undefined } = {}) {
    const inspected = AuditLog.inspectLock(file);
    if (!inspected.exists) return { ...inspected, broken: false, reason: 'absent' };
    if (inspected.alive && !force) {
      const error = new Error(`锁持有者进程 ${inspected.pid} 仍存活，拒绝删除：${inspected.path}`);
      error.code = 'AUDIT_LOCKED';
      error.holder = inspected.pid;
      throw error;
    }
    const expected = expectPid === undefined
      ? inspected
      : { pid: expectPid, bootId: inspected.bootId, startId: inspected.startId };
    const broken = breakLockAtomically(inspected.path, expected);
    return { ...inspected, broken, reason: broken ? 'broken' : 'changed' };
  }
}
