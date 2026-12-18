/**
 * 最小可用的 RFC 6455 WebSocket 服务端实现（零第三方依赖）。
 *
 * 只实现本服务需要的子集：
 *   - 文本帧（JSON-RPC）、二进制帧（ASR PCM 音频）；
 *   - 分片续帧、ping/pong、close 握手；
 *   - 服务端→客户端帧不加掩码，客户端帧必须带掩码（否则按协议错误关闭）；
 *   - 控制帧必须 FIN=1 且载荷 ≤125 字节；126/127 长度必须是最短编码；
 *   - 分片消息总长受 maxPayload 限制；文本与关闭原因按 UTF-8 严格解码。
 */

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

const FIN_BIT = 0x80;
const MASK_BIT = 0x80;
const RSV_MASK = 0x70;
const MAX_CONTROL_PAYLOAD = 125;
const DATA_OPCODES = new Set([OP_TEXT, OP_BINARY]);
const CONTROL_OPCODES = new Set([OP_CLOSE, OP_PING, OP_PONG]);
const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * 服务端帧长度字节：MASK 位必须为 0（RFC 6455 §5.1）。
 * 客户端帧的 MASK 位由客户端自己置位，服务端只负责校验，不能复用本函数。
 */
export function encodeLength(payloadLength) {
  if (!Number.isInteger(payloadLength) || payloadLength < 0) {
    throw new RangeError(`payloadLength 必须是非负整数：${payloadLength}`);
  }
  if (payloadLength < 126) {
    return Buffer.from([payloadLength]);
  }
  if (payloadLength < 65536) {
    const head = Buffer.alloc(3);
    head[0] = 126;
    head.writeUInt16BE(payloadLength, 1);
    return head;
  }
  if (!Number.isSafeInteger(payloadLength)) {
    throw new RangeError(`payloadLength 超出安全整数：${payloadLength}`);
  }
  const head = Buffer.alloc(9);
  head[0] = 127;
  head.writeBigUInt64BE(BigInt(payloadLength), 1);
  return head;
}

/** 编码一个完整的（未掩码）服务端帧；仅用于服务端→客户端方向。 */
export function encodeFrame(opcode, payload = Buffer.alloc(0), { fin = true } = {}) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (CONTROL_OPCODES.has(opcode) && body.length > MAX_CONTROL_PAYLOAD) {
    throw new RangeError(`控制帧载荷不能超过 ${MAX_CONTROL_PAYLOAD} 字节：${body.length}`);
  }
  return Buffer.concat([Buffer.from([(fin ? FIN_BIT : 0) | opcode]), encodeLength(body.length), body]);
}

/** RFC 6455 §7.4：1005/1006/1015 与未定义区间不能出现在线路上。 */
export function isValidCloseCode(code) {
  if (!Number.isInteger(code)) return false;
  if (code >= 3000 && code <= 4999) return true;
  return [1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014].includes(code);
}

function closePayload(code, reason) {
  let reasonBuf = Buffer.from(reason ?? '', 'utf8');
  if (reasonBuf.length > 123) {
    let end = 123;
    // 不要把 UTF-8 多字节字符截成半个。
    while (end > 0 && (reasonBuf[end] & 0xc0) === 0x80) end -= 1;
    reasonBuf = reasonBuf.subarray(0, end);
  }
  const buf = Buffer.alloc(2 + reasonBuf.length);
  buf.writeUInt16BE(code, 0);
  reasonBuf.copy(buf, 2);
  return buf;
}

export class WebSocketConnection extends EventEmitter {
  constructor(socket, options = {}) {
    super();
    this.socket = socket;
    this.maxPayload = options.maxPayload ?? 8 * 1024 * 1024;
    // 半帧/分片消息装配的总时限（不是逐字节空闲重置）：慢速逐字节喂帧也不能无限占用连接。
    this.frameTimeoutMs = options.frameTimeoutMs ?? 30000;
    // 主动 close 后给对端的关闭握手宽限；到期必须 destroy，否则不读不写的客户端会一直占着 FD。
    this.closeGraceMs = options.closeGraceMs ?? 1000;
    this.open = true;
    this.closeEmitted = false;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;
    this.fragmentBytes = 0;
    this.closedWith = null;
    this.frameTimer = null;
    this.closeGraceTimer = null;
    this.frameTimedOut = false;

    socket.on('data', (chunk) => this.ingest(chunk));
    socket.on('error', (err) => {
      this.open = false;
      // 没有监听者时 EventEmitter 的 error 会抛出并杀死进程；连接错误只记录不外抛。
      if (this.listenerCount('error') > 0) this.emit('error', err);
    });
    socket.on('close', () => {
      this.open = false;
      this.#clearTimers();
      if (this.closeEmitted) return;
      this.closeEmitted = true;
      this.emit('close', this.closedWith ?? { code: 1006, reason: 'socket closed' });
    });
    // 对端半关闭（半帧后直接 FIN）：升级后的 socket 由 http 服务器交出、不会自动收尾，
    // 不主动 end 就会一直挂着，`server.close()` 会永远等不到连接清空。
    socket.on('end', () => {
      this.open = false;
      if (!socket.destroyed) socket.end();
      this.#scheduleForceDestroy();
    });
    socket.setNoDelay(true);
  }

  get bufferedAmount() {
    return this.socket.writableLength ?? 0;
  }

  get remoteAddress() {
    return this.socket.remoteAddress ?? '';
  }

  sendText(text) {
    this.#write(OP_TEXT, Buffer.from(text, 'utf8'));
  }

  sendBinary(buffer) {
    this.#write(OP_BINARY, Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer));
  }

  sendJson(value) {
    this.sendText(JSON.stringify(value));
  }

  ping(payload = Buffer.alloc(0)) {
    this.#write(OP_PING, payload);
  }

  close(code = 1000, reason = '') {
    if (!this.open) {
      // 已经半关闭也要保证 FD 最终释放：只补一次强制销毁兜底。
      this.#scheduleForceDestroy();
      return;
    }
    this.closedWith = { code, reason };
    this.#clearFrameTimer();
    this.#write(OP_CLOSE, closePayload(code, reason));
    this.open = false;
    this.socket.end();
    // `end()` 只是半关闭；对端不读不写时 socket 仍会常驻。宽限到期必须 destroy。
    this.#scheduleForceDestroy();
  }

  destroy() {
    this.open = false;
    this.#clearTimers();
    this.socket.destroy();
  }

  #clearFrameTimer() {
    if (this.frameTimer) {
      clearTimeout(this.frameTimer);
      this.frameTimer = null;
    }
  }

  #clearTimers() {
    this.#clearFrameTimer();
    if (this.closeGraceTimer) {
      clearTimeout(this.closeGraceTimer);
      this.closeGraceTimer = null;
    }
  }

  #scheduleForceDestroy() {
    if (this.socket.destroyed || this.closeGraceTimer) return;
    this.closeGraceTimer = setTimeout(() => {
      this.closeGraceTimer = null;
      if (!this.socket.destroyed) this.socket.destroy();
    }, Math.max(0, this.closeGraceMs));
  }

  /**
   * 半帧/分片装配超时：从进入“未完成装配”开始计时，后续续帧不重置。
   * 这样逐字节慢喂不能靠不断来数据无限续命。
   */
  #syncFrameTimer() {
    const pending = this.buffer.length > 0 || this.fragmentOpcode !== null;
    // frameTimeoutMs=0（以及负值）显式关闭装配超时；不能用 Math.max(1, …) 把 0 变成 1ms。
    if (!this.open || !pending || !(this.frameTimeoutMs > 0)) {
      this.#clearFrameTimer();
      return;
    }
    if (this.frameTimer) return;
    this.frameTimer = setTimeout(() => {
      this.frameTimer = null;
      if (!this.open) return;
      this.frameTimedOut = true;
      try {
        this.emit('frameTimeout', { timeoutMs: this.frameTimeoutMs });
      } catch {
        // 观测回调异常不得影响连接收尾。
      }
      this.close(1008, 'frame assembly timeout');
    }, this.frameTimeoutMs);
  }

  /** 背压：写入前等待内核缓冲回落到水位以下，返回是否可继续写。 */
  async waitDrain(highWaterBytes, timeoutMs) {
    if (this.socket.writableLength <= highWaterBytes) return true;
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.socket.off('drain', onDrain);
        resolve(ok);
      };
      const onDrain = () => finish(this.socket.writableLength <= highWaterBytes);
      const timer = setTimeout(() => finish(this.socket.writableLength <= highWaterBytes), timeoutMs);
      timer.unref?.();
      this.socket.once('drain', onDrain);
    });
  }

  #write(opcode, payload) {
    if (!this.open || this.socket.destroyed || this.socket.writableEnded) return;
    try {
      this.socket.write(encodeFrame(opcode, payload));
    } catch {
      // RST / 半关闭：写失败只关闭该连接，不影响进程与其他连接。
      this.open = false;
    }
  }

  /** 喂入原始字节（含 upgrade 时多余的 head），便于测试与复用。 */
  ingest(chunk) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (this.#parseOne()) {
      // 继续解析粘包
    }
    // 解析过程中可能因协议错误/正常 close 把 open 置 false；此时不要再起装配定时器。
    if (this.open) this.#syncFrameTimer();
  }

  #protocolError(code, reason) {
    this.close(code, reason);
    return false;
  }

  #emitMessage(opcode, payload) {
    if (opcode === OP_BINARY) {
      this.emit('message', payload, true);
      return;
    }
    let text;
    try {
      text = utf8.decode(payload);
    } catch {
      this.close(1007, 'invalid utf-8');
      return;
    }
    this.emit('message', text, false);
  }

  #parseOne() {
    if (!this.open) return false;
    const buf = this.buffer;
    if (buf.length < 2) return false;

    const first = buf[0];
    const second = buf[1];
    const fin = (first & FIN_BIT) !== 0;
    const opcode = first & 0x0f;
    const masked = (second & MASK_BIT) !== 0;
    const lengthMarker = second & 0x7f;
    const isControl = opcode >= 0x8;

    if ((first & RSV_MASK) !== 0) {
      return this.#protocolError(1002, 'RSV 位必须为 0');
    }
    if (opcode !== OP_CONTINUATION && !DATA_OPCODES.has(opcode) && !CONTROL_OPCODES.has(opcode)) {
      return this.#protocolError(1002, `不支持的 opcode ${opcode}`);
    }
    if (!masked) {
      // RFC 6455 §5.1：客户端→服务端帧必须掩码。
      return this.#protocolError(1002, '客户端帧必须掩码');
    }
    if (isControl) {
      if (!fin) return this.#protocolError(1002, '控制帧不能分片');
      if (lengthMarker > MAX_CONTROL_PAYLOAD) {
        return this.#protocolError(1002, '控制帧载荷超过 125 字节');
      }
    }

    let payloadLength = lengthMarker;
    let offset = 2;

    if (payloadLength === 126) {
      if (buf.length < offset + 2) return false;
      payloadLength = buf.readUInt16BE(offset);
      offset += 2;
      if (payloadLength < 126) {
        return this.#protocolError(1002, '126 长度编码不是最短形式');
      }
    } else if (payloadLength === 127) {
      if (buf.length < offset + 8) return false;
      const big = buf.readBigUInt64BE(offset);
      offset += 8;
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) {
        return this.#protocolError(1009, 'payload 长度超出实现上限');
      }
      payloadLength = Number(big);
      if (payloadLength < 65536) {
        return this.#protocolError(1002, '127 长度编码不是最短形式');
      }
    }

    if (payloadLength > this.maxPayload) {
      this.close(1009, 'payload too large');
      return false;
    }

    if (buf.length < offset + 4) return false;
    const maskKey = buf.subarray(offset, offset + 4);
    offset += 4;

    if (buf.length < offset + payloadLength) return false;

    const raw = buf.subarray(offset, offset + payloadLength);
    this.buffer = buf.subarray(offset + payloadLength);

    let payload;
    if (payloadLength === 0) {
      payload = Buffer.alloc(0);
    } else {
      payload = Buffer.allocUnsafe(payloadLength);
      for (let i = 0; i < payloadLength; i += 1) payload[i] = raw[i] ^ maskKey[i & 3];
    }

    if (isControl) {
      this.#handleControl(opcode, payload);
      return true;
    }

    if (opcode === OP_CONTINUATION) {
      if (this.fragmentOpcode === null) {
        return this.#protocolError(1002, '没有起始帧的续帧');
      }
      this.fragmentBytes += payloadLength;
      if (this.fragmentBytes > this.maxPayload) {
        this.close(1009, 'payload too large');
        return false;
      }
      this.fragments.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragments, this.fragmentBytes);
        const fragOpcode = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentOpcode = null;
        this.fragmentBytes = 0;
        this.#emitMessage(fragOpcode, full);
      }
      return true;
    }

    if (this.fragmentOpcode !== null) {
      return this.#protocolError(1002, '分片消息未结束时又收到新的数据帧');
    }

    if (fin) {
      this.#emitMessage(opcode, payload);
    } else {
      this.fragmentOpcode = opcode;
      this.fragments = [payload];
      this.fragmentBytes = payloadLength;
    }
    return true;
  }

  #handleControl(opcode, payload) {
    if (opcode === OP_PING) {
      this.#write(OP_PONG, payload);
      return;
    }
    if (opcode === OP_PONG) return;
    if (opcode === OP_CLOSE) {
      if (payload.length === 1) {
        this.#protocolError(1002, '关闭帧载荷长度为 1');
        return;
      }
      let code = 1000;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        if (!isValidCloseCode(code)) {
          this.#protocolError(1002, `非法关闭码 ${code}`);
          return;
        }
        try {
          reason = utf8.decode(payload.subarray(2));
        } catch {
          this.#protocolError(1007, '关闭原因不是合法 UTF-8');
          return;
        }
      }
      this.closedWith = { code, reason };
      if (this.open) {
        this.#write(OP_CLOSE, closePayload(code, reason));
        this.open = false;
        this.socket.end();
      }
    }
  }
}

/**
 * 把 WebSocket 挂到已有 http.Server 上。
 * 返回一个卸载函数（关闭时移除 upgrade 监听）。
 */
export function attachWebSocket(server, { path = '/ws', onConnection, maxPayload, frameTimeoutMs, closeGraceMs, authorize } = {}) {
  const handler = (req, socket, head) => {
    try {
      handleUpgrade(req, socket, head);
    } catch {
      // 握手/首帧异常只回收该 socket，不得冒泡成未捕获异常。
      try {
        socket.destroy();
      } catch {
        // 已断开。
      }
    }
  };

  function handleUpgrade(req, socket, head) {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== path) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    // 升级握手在 101 之前完成 Host/Origin/凭据校验，避免“先建连再踢掉”。
    if (typeof authorize === 'function' && !authorize(req, url)) {
      socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
    if (upgrade !== 'websocket' || typeof key !== 'string' || key.length === 0) {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const accept = createHash('sha1').update(`${key}${GUID}`).digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n'
      ].join('\r\n')
    );

    const conn = new WebSocketConnection(socket, { maxPayload, frameTimeoutMs, closeGraceMs });
    if (head && head.length > 0) conn.ingest(head);
    onConnection?.(conn, req, url);
  }

  server.on('upgrade', handler);
  return () => server.off('upgrade', handler);
}
