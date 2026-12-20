'use strict';

/**
 * XHTTP 空闲断开 / 满速传输回归测试（不依赖 wrangler，直接用 Node Web Streams）。
 * 用法：node tools/test-xhttp-idle.mjs [明文源文件路径]
 */

import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = join(import.meta.dirname, '..');
const SOURCE = process.argv[2] || join(ROOT, '_worker.js.backup');
const UUID = '11111111-1111-4111-8111-111111111111';
const IDLE_MS = 150;
const POLL_MS = 15;
const unhandled = [];

process.on('unhandledRejection', (reason) => {
  unhandled.push(reason);
});
globalThis.scheduler = { yield: () => new Promise((resolve) => setTimeout(resolve, 0)) };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function uuidBytes(uuid) {
  const hex = uuid.replace(/-/g, '');
  return Uint8Array.from({ length: 16 }, (_, i) => parseInt(hex.slice(i * 2, i * 2 + 2), 16));
}

function encode(s) {
  return new TextEncoder().encode(s);
}

function concat(...chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function vlessRequest(host = '10.0.0.1', port = 443) {
  return new Uint8Array([
    0x00,
    ...uuidBytes(UUID),
    0x00, // addons length
    0x01, // TCP
    (port >> 8) & 0xff,
    port & 0xff,
    0x01, // IPv4
    ...host.split('.').map(Number),
  ]);
}

class FakeSocket {
  constructor() {
    this.uploads = [];
    this.closedFlag = false;
    let readController;
    let writeController;

    this.readable = new ReadableStream({
      start(controller) {
        readController = controller;
      },
    });
    this._readController = readController;

    this.writable = new WritableStream({
      start(controller) {
        writeController = controller;
      },
      write: (chunk) => {
        const bytes = chunk instanceof Uint8Array ? chunk.slice() : new Uint8Array(chunk);
        this.uploads.push(bytes);
      },
    });
    this._writeController = writeController;
    this.opened = Promise.resolve();
  }

  push(bytes) {
    if (this.closedFlag) throw new Error('socket already closed');
    this._readController.enqueue(bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes));
  }

  endDownlink() {
    if (this.closedFlag) return;
    try { this._readController.close(); } catch (e) { }
  }

  close() {
    if (this.closedFlag) return;
    this.closedFlag = true;
    try { this._readController.close(); } catch (e) { }
    try { this._writeController.error(new Error('socket closed')); } catch (e) { }
  }

  uploadedBytes() {
    return concat(...this.uploads);
  }

  async waitForUpload(predicate, timeoutMs = 1000) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(this.uploadedBytes())) {
      if (Date.now() > deadline) throw new Error(`等待上传数据超时，当前已收到：${JSON.stringify(new TextDecoder().decode(this.uploadedBytes()))}`);
      await sleep(10);
    }
  }
}

class FakeFactory {
  constructor() {
    this.connections = [];
  }
  connect = () => {
    const socket = new FakeSocket();
    this.connections.push(socket);
    return socket;
  };
}

function makeEnv() {
  return {
    UUID,
    ADMIN: 'test-admin',
    KEY: 'test-key',
    PROXYIP: '1.2.3.4',
    TCP_CONCURRENT_DIAL: '1',
  };
}

function makeRequest(factory, uploadWriter) {
  const request = new Request('https://worker.example/program/organization/img/?ed=2560', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: new ReadableStream({
      start(controller) {
        uploadWriter.bind(controller);
      },
    }),
    duplex: 'half',
  });
  Object.defineProperty(request, 'fetcher', { value: { connect: factory.connect } });
  return request;
}

function makeUploadWriter() {
  let controller = null;
  const pending = [];
  let closed = false;
  return {
    bind(nextController) {
      controller = nextController;
      while (pending.length) controller.enqueue(pending.shift());
      if (closed) {
        try { controller.close(); } catch (e) { }
      }
    },
    async write(chunk) {
      const bytes = chunk instanceof Uint8Array ? chunk.slice() : new Uint8Array(chunk);
      if (controller) controller.enqueue(bytes);
      else pending.push(bytes);
    },
    async close() {
      closed = true;
      if (controller) {
        try { controller.close(); } catch (e) { }
      }
    },
  };
}

async function readAtLeast(reader, received, targetLength) {
  while (received.byteLength < targetLength) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value?.byteLength) received = concat(received, value);
  }
  return received;
}

async function loadWorker() {
  let src = readFileSync(SOURCE, 'utf8');
  src = src.replace('const XHTTP空闲超时 = 30000;', `const XHTTP空闲超时 = ${IDLE_MS};`);
  src = src.replace(/},\s*8000\);\s*\n\s*const 占位WS = \{ readyState: WebSocket\.OPEN \};/, `}, ${POLL_MS});\n    const 占位WS = { readyState: WebSocket.OPEN };`);
  assert.match(src, new RegExp(`const XHTTP空闲超时 = ${IDLE_MS};`), '未找到 XHTTP空闲超时 常量');
  assert.match(src, new RegExp(`\\}, ${POLL_MS}\\);\\s*\\n\\s*const 占位WS`), '未找到空闲定时器');
  const dir = mkdtempSync(join(tmpdir(), 'edgetunnel-xhttp-test-'));
  const file = join(dir, 'worker.test.mjs');
  writeFileSync(file, src, 'utf8');
  const mod = await import(pathToFileURL(file).href);
  rmSync(dir, { recursive: true, force: true });
  assert.equal(typeof mod.default?.fetch, 'function');
  return mod.default;
}

async function openConnection(worker, env, payload = 'initial-up') {
  const factory = new FakeFactory();
  const upload = makeUploadWriter();
  const request = makeRequest(factory, upload);
  const responsePromise = worker.fetch(request, env, { waitUntil() { } });
  await upload.write(concat(vlessRequest(), encode(payload)));
  const response = await responsePromise;
  assert.equal(response.status, 200, `期望 200，实际 ${response.status}`);
  assert.equal(factory.connections.length, 1, '应只建立一条直连 TCP');
  const socket = factory.connections[0];
  const reader = response.body.getReader();
  return { upload, reader, socket };
}

async function main() {
  const worker = await loadWorker();
  const env = makeEnv();

  console.log('1) 空闲超时：应优雅结束响应流，不产生未处理异常，且上传/下行数据完整');
  {
    const conn = await openConnection(worker, env, 'hello-upload-');
    conn.socket.push(new Uint8Array([0x41]));
    conn.socket.push(encode('alpha'));
    let received = await readAtLeast(conn.reader, new Uint8Array(0), 6);
    assert.deepEqual([...received.slice(0, 2)], [0, 0], '首包响应头应为 [version,0]');
    assert.equal(new TextDecoder().decode(received.slice(2, 6)), 'Aalp');

    await conn.upload.write(encode('second-upload'));
    await conn.socket.waitForUpload((bytes) => new TextDecoder().decode(bytes).includes('second-upload'));
    assert.equal(new TextDecoder().decode(conn.socket.uploadedBytes()), 'hello-upload-second-upload');

    const pending = conn.reader.read();
    await sleep(IDLE_MS * 2);
    const result = await pending;
    assert.equal(result.done, true, '空闲后应收到 done，而不是 stream error');
    assert.equal(conn.socket.closedFlag, true, '空闲清理应关闭上游 socket');
    await conn.upload.close();
    await sleep(30);
    assert.deepEqual(unhandled, [], '不应有 unhandledRejection');
  }

  console.log('2) 活跃传输期间不应被空闲定时器误杀，且超时后已入队数据不丢失');
  {
    const conn = await openConnection(worker, env, 'u0');
    let received = new Uint8Array(0);
    let expected = new Uint8Array([0, 0]);
    for (let i = 0; i < 5; i++) {
      await sleep(55);
      conn.socket.push(encode(`down-${i}`));
      expected = concat(expected, encode(`down-${i}`));
      received = await readAtLeast(conn.reader, received, expected.byteLength);
      assert.deepEqual([...received], [...expected], `活跃传输第 ${i} 轮数据应完整`);
      await conn.upload.write(encode(`up-${i}`));
      await conn.socket.waitForUpload((bytes) => new TextDecoder().decode(bytes).length >= 2 + 3 * (i + 1));
    }
    assert.equal(conn.socket.closedFlag, false, '持续有流量时不应提前关闭');
    // 连续推两块，第二块留在响应流队列中；即使随后空闲超时，也必须还能读到。
    const beforeQueued = received.byteLength;
    conn.socket.push(encode('queued-1'));
    conn.socket.push(encode('queued-2'));
    received = await readAtLeast(conn.reader, received, beforeQueued + 7);
    assert.equal(new TextDecoder().decode(received.slice(beforeQueued)), 'queued-1');
    await sleep(IDLE_MS * 2);
    const tail = await conn.reader.read();
    assert.equal(tail.done, false, '已入队的下行块不应因空闲 close 被丢弃');
    assert.equal(new TextDecoder().decode(tail.value), 'queued-2');
    const end = await conn.reader.read();
    assert.equal(end.done, true);
    assert.equal(conn.socket.closedFlag, true);
    await conn.upload.close();
    await sleep(30);
    assert.deepEqual(unhandled, [], '持续传输测试不应有 unhandledRejection');
  }

  console.log('3) 客户端取消响应流：应清理上游 socket 且不产生未处理异常');
  {
    const conn = await openConnection(worker, env, 'cancel-up');
    conn.socket.push(encode('data'));
    const first = await conn.reader.read();
    assert.equal(first.done, false);
    await conn.reader.cancel('client disconnected');
    await sleep(30);
    assert.equal(conn.socket.closedFlag, true, 'cancel 后应关闭上游 socket');
    await conn.upload.close().catch(() => { });
    await sleep(30);
    assert.deepEqual(unhandled, [], '取消连接不应有 unhandledRejection');
  }

  console.log('4) 请求体正常结束（半关闭）后，应继续完整接收远端剩余下行数据');
  {
    const conn = await openConnection(worker, env, 'half-close-up');
    await conn.upload.close();
    await sleep(30);
    const tailText = 'remote-still-talking-after-request-eof';
    conn.socket.push(encode(tailText));
    const received = await readAtLeast(conn.reader, new Uint8Array(0), 2 + tailText.length);
    assert.deepEqual([...received.slice(0, 2)], [0, 0]);
    assert.equal(new TextDecoder().decode(received.slice(2)), tailText);
    conn.socket.endDownlink();
    const end = await conn.reader.read();
    assert.equal(end.done, true, '远端关闭后响应流应正常结束');
    await sleep(30);
    assert.equal(conn.socket.closedFlag, true, '远端结束后应完成清理');
    assert.deepEqual(unhandled, [], '半关闭场景不应有 unhandledRejection');
  }

  console.log('5) 连续 36 次空闲断开后仍可建立连接（并发计数正确归还）');
  {
    for (let i = 0; i < 36; i++) {
      const conn = await openConnection(worker, env, `iter-${i}`);
      conn.socket.push(encode('x'));
      await readAtLeast(conn.reader, new Uint8Array(0), 3);
      const pending = conn.reader.read();
      await sleep(IDLE_MS * 2);
      const end = await pending;
      assert.equal(end.done, true, `第 ${i + 1} 次连接应优雅空闲关闭`);
      await conn.upload.close().catch(() => { });
      await sleep(10);
      assert.deepEqual(unhandled, [], `第 ${i + 1} 次连接不应有 unhandledRejection`);
    }
  }

  console.log('全部 XHTTP 回归测试通过');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
