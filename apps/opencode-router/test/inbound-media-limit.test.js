import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MediaStore } from "../src/media-store.ts";
import { createSlackAdapter } from "../src/slack.ts";
import { createTelegramAdapter } from "../src/telegram.ts";

// Same default as startBridge's outbound media cap (OPENCODE_ROUTER_MAX_MEDIA_BYTES).
const DEFAULT_MEDIA_CAP_BYTES = 50 * 1024 * 1024;
const SMALL_CAP_BYTES = 8 * 1024;
const CHUNK_BYTES = 4 * 1024;
const CHUNK_DELAY_MS = 25;
const OVERSIZE_CHUNKED_BYTES = 96 * 1024;
const MAX_CHUNKED_BYTES_WHEN_CAPPED = 48 * 1024;
const HEADER_SETTLE_MS = 750;
const CHUNKED_SETTLE_MS = 2_000;

function createLoggerStub() {
  const base = {
    child() {
      return base;
    },
    debug() {},
    info() {},
    warn() {},
    error() {},
  };
  return base;
}

function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listFiles(full));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

function watchFiles(root) {
  const seen = new Set();
  const watcher = fs.watch(root, { recursive: true }, (_event, filename) => {
    if (!filename) return;
    const full = path.join(root, filename.toString());
    try {
      if (fs.statSync(full).isFile()) seen.add(full);
    } catch {
      seen.add(full);
    }
  });
  let stopped = false;
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      watcher.close();
    },
    seen() {
      return [...seen];
    },
  };
}

function useMediaCap(value) {
  const previous = process.env.OPENCODE_ROUTER_MAX_MEDIA_BYTES;
  if (value === undefined) delete process.env.OPENCODE_ROUTER_MAX_MEDIA_BYTES;
  else process.env.OPENCODE_ROUTER_MAX_MEDIA_BYTES = String(value);
  return () => {
    if (previous === undefined) delete process.env.OPENCODE_ROUTER_MAX_MEDIA_BYTES;
    else process.env.OPENCODE_ROUTER_MAX_MEDIA_BYTES = previous;
  };
}

function settlesWithin(start, ms) {
  const promise = Promise.resolve().then(start);
  promise.catch(() => {});
  let timer;
  return Promise.race([
    promise.then(
      (value) => ({ state: "fulfilled", value }),
      (error) => ({ state: "rejected", error }),
    ),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve({ state: "pending" }), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function startMediaServer() {
  const sockets = new Set();
  const held = new Set();
  let bodyBytes = 0;
  let requests = 0;

  const server = http.createServer((req, res) => {
    requests += 1;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const mode = url.searchParams.get("mode") ?? "hold";
    const total = Number(url.searchParams.get("total") ?? "0");
    req.socket.setNoDelay(true);
    sockets.add(req.socket);
    req.socket.on("close", () => sockets.delete(req.socket));

    if (mode === "full") {
      const payload = Buffer.alloc(total, 0x61);
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(payload.length),
      });
      bodyBytes += payload.length;
      res.end(payload);
      return;
    }

    if (mode === "chunked") {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      let sent = 0;
      const tick = () => {
        if (res.destroyed || req.destroyed || res.writableEnded || res.socket?.destroyed) return;
        if (sent >= total) {
          res.end();
          return;
        }
        const size = Math.min(CHUNK_BYTES, total - sent);
        let wrote = false;
        try {
          wrote = res.write(Buffer.alloc(size, 0x62));
        } catch {
          return;
        }
        sent += size;
        bodyBytes += size;
        if (!wrote) {
          res.once("drain", () => setTimeout(tick, CHUNK_DELAY_MS));
          return;
        }
        setTimeout(tick, CHUNK_DELAY_MS);
      };
      tick();
      return;
    }

    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(total),
    });
    res.flushHeaders();
    held.add(res);
    res.on("close", () => held.delete(res));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        origin: `http://127.0.0.1:${address.port}`,
        get bodyBytes() {
          return bodyBytes;
        },
        get requests() {
          return requests;
        },
        pour(byteCount) {
          const payload = Buffer.alloc(byteCount, 0x63);
          for (const res of held) {
            if (res.destroyed || res.socket?.destroyed || res.writableEnded) continue;
            try {
              res.write(payload);
              bodyBytes += payload.length;
            } catch {
              // The client aborted the socket.
            }
          }
        },
        async close() {
          for (const socket of sockets) socket.destroy();
          if (server.closeAllConnections) server.closeAllConnections();
          await new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

function redirectTelegramDownloads(localUrl) {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    let target = raw;
    try {
      const parsed = new URL(raw);
      if (parsed.hostname === "api.telegram.org") target = localUrl;
    } catch {
      // Keep non-URL input unchanged.
    }
    return original(target, init);
  };
  return () => {
    globalThis.fetch = original;
  };
}

function assertNothingStored(root, watcher) {
  watcher.stop();
  assert.deepEqual(watcher.seen(), []);
  assert.deepEqual(listFiles(root), []);
}

function tempMediaRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "opencode-router-inbound-limit-"));
}

async function openStore(root) {
  const store = new MediaStore(root);
  await store.ensureReady();
  return store;
}

class FakeWebClient {
  constructor() {
    this.auth = {
      test: async () => ({ ok: true, user_id: "UBOT" }),
    };
    this.chat = { postMessage: async () => ({ ok: true }) };
    this.files = { uploadV2: async () => ({ ok: true }) };
  }
}

class FakeSocketModeClient {
  constructor() {
    this.handlers = new Map();
  }
  on(event, handler) {
    this.handlers.set(event, handler);
  }
  async start() {}
  async disconnect() {}
  async emit(event, args) {
    const handler = this.handlers.get(event);
    if (handler) await handler(args);
  }
}

function slackHarness(root, groupsEnabled, inbound) {
  let socket;
  class SocketClient extends FakeSocketModeClient {
    constructor(opts) {
      super(opts);
      socket = this;
    }
  }
  const adapter = createSlackAdapter(
    {
      id: "default",
      botToken: "xoxb-test",
      appToken: "xapp-test",
      enabled: true,
    },
    { groupsEnabled },
    createLoggerStub(),
    async (message) => inbound.push(message),
    { WebClient: FakeWebClient, SocketModeClient: SocketClient },
    new MediaStore(root),
  );
  return {
    adapter,
    socket: () => socket,
  };
}

class FakeBot {
  constructor() {
    this.handlers = new Map();
    this.me = { id: 999, username: "routerbot" };
    this.api = {
      getFile: async (fileId) => ({ file_path: `downloads/${fileId}.bin` }),
    };
  }
  catch() {}
  on(event, handler) {
    this.handlers.set(event, handler);
  }
  async start() {}
  stop() {}
  async emitMessage(message) {
    const handler = this.handlers.get("message");
    if (handler) await handler({ message, me: this.me });
  }
}

function telegramHarness(root, groupsEnabled, inbound) {
  let bot;
  class BotClient extends FakeBot {
    constructor() {
      super();
      bot = this;
    }
  }
  createTelegramAdapter(
    { id: "default", token: "tg-token", enabled: true },
    { groupsEnabled },
    createLoggerStub(),
    async (message) => inbound.push(message),
    new MediaStore(root),
    { Bot: BotClient },
  );
  return { bot: () => bot };
}

function assertFailedAttachment(outcome) {
  assert.equal(outcome.state, "fulfilled");
  assert.equal(outcome.value.length, 1);
  const media = outcome.value[0].parts.filter((part) => part.type === "media");
  assert.ok(media.length >= 1);
  for (const part of media) {
    assert.equal(part.media.status, "failed");
    assert.equal(part.media.filePath, undefined);
    assert.equal(String(part.media.error ?? "").includes("payload_too_large"), true);
  }
}

async function refuseDeclaredSize({ run, capEnv = SMALL_CAP_BYTES }) {
  const restoreCap = useMediaCap(capEnv);
  const server = await startMediaServer();
  const root = tempMediaRoot();
  const watcher = watchFiles(root);
  try {
    const outcome = await settlesWithin(() => run(server, root), HEADER_SETTLE_MS);
    assert.equal(outcome.state, "fulfilled");
    assertFailedAttachment(outcome);
    assert.equal(server.requests, 0, "oversized declared size still started a download");
    assert.equal(server.bodyBytes, 0);
    assertNothingStored(root, watcher);
    return outcome;
  } finally {
    watcher.stop();
    await server.close();
    restoreCap();
  }
}

async function rejectBeforeBody({ root, total, run, capEnv = SMALL_CAP_BYTES }) {
  const restoreCap = useMediaCap(capEnv);
  const server = await startMediaServer();
  const storeRoot = path.join(root, "media");
  await openStore(storeRoot);
  const watcher = watchFiles(storeRoot);
  try {
    const outcome = await settlesWithin(() => run(server, storeRoot), HEADER_SETTLE_MS);
    assert.notEqual(
      outcome.state,
      "pending",
      "download kept waiting on the response body after the size was already known",
    );
    await sleep(150);
    server.pour(256 * 1024);
    await sleep(100);
    assert.equal(server.bodyBytes, 0, `response body was read (${server.bodyBytes} bytes, declared ${total})`);
    assertNothingStored(storeRoot, watcher);
    return outcome;
  } finally {
    watcher.stop();
    await server.close();
    restoreCap();
  }
}

test("downloadInbound stores a body that is exactly the outbound media cap", async () => {
  const restoreCap = useMediaCap(SMALL_CAP_BYTES);
  const server = await startMediaServer();
  const root = tempMediaRoot();
  try {
    const store = await openStore(root);
    const stored = await store.downloadInbound({
      channel: "slack",
      identityId: "default",
      peerId: "D123",
      kind: "file",
      url: `${server.origin}/file?mode=full&total=${SMALL_CAP_BYTES}`,
      filename: "exact.bin",
      mimeType: "application/octet-stream",
    });
    assert.equal(stored.sizeBytes, SMALL_CAP_BYTES);
    assert.equal(fs.statSync(stored.filePath).size, SMALL_CAP_BYTES);
  } finally {
    await server.close();
    restoreCap();
  }
});

test("downloadInbound rejects Content-Length above the cap before reading the body", async () => {
  const root = tempMediaRoot();
  const total = SMALL_CAP_BYTES + 1;
  const outcome = await rejectBeforeBody({
    root,
    total,
    async run(server, storeRoot) {
      const store = await openStore(storeRoot);
      await store.downloadInbound({
        channel: "slack",
        identityId: "default",
        peerId: "D123",
        kind: "file",
        url: `${server.origin}/file?mode=hold&total=${total}`,
        filename: "over.bin",
      });
    },
  });
  assert.equal(outcome.state, "rejected");
  assert.equal(outcome.error?.status, 413);
});

test("downloadInbound stops a chunked body once it passes the cap and leaves no file", async () => {
  const restoreCap = useMediaCap(SMALL_CAP_BYTES);
  const server = await startMediaServer();
  const root = tempMediaRoot();
  const watcher = watchFiles(root);
  try {
    const store = await openStore(root);
    const outcome = await settlesWithin(
      () =>
        store.downloadInbound({
          channel: "slack",
          identityId: "default",
          peerId: "D123",
          kind: "file",
          url: `${server.origin}/file?mode=chunked&total=${OVERSIZE_CHUNKED_BYTES}`,
          filename: "stream.bin",
        }),
      CHUNKED_SETTLE_MS,
    );
    assert.equal(outcome.state, "rejected");
    assert.equal(outcome.error?.status, 413);
    assert.ok(
      server.bodyBytes <= MAX_CHUNKED_BYTES_WHEN_CAPPED,
      `download read ${server.bodyBytes} bytes past the ${SMALL_CAP_BYTES}-byte cap`,
    );
    assertNothingStored(root, watcher);
  } finally {
    watcher.stop();
    await server.close();
    restoreCap();
  }
});

test("downloadInbound uses the 50 MiB outbound cap when the env cap is unset", async () => {
  const root = tempMediaRoot();
  const total = DEFAULT_MEDIA_CAP_BYTES + 1;
  const outcome = await rejectBeforeBody({
    root,
    total,
    capEnv: undefined,
    async run(server, storeRoot) {
      const store = await openStore(storeRoot);
      await store.downloadInbound({
        channel: "telegram",
        identityId: "default",
        peerId: "777",
        kind: "file",
        url: `${server.origin}/file?mode=hold&total=${total}`,
      });
    },
  });
  assert.equal(outcome.state, "rejected");
  assert.equal(outcome.error?.status, 413);
});

test("downloadInbound keeps the 50 MiB cap when the env cap is not a positive integer", async () => {
  const root = tempMediaRoot();
  const total = DEFAULT_MEDIA_CAP_BYTES + 1;
  const outcome = await rejectBeforeBody({
    root,
    total,
    capEnv: "0",
    async run(server, storeRoot) {
      const store = await openStore(storeRoot);
      await store.downloadInbound({
        channel: "slack",
        identityId: "default",
        peerId: "D123",
        kind: "file",
        url: `${server.origin}/file?mode=hold&total=${total}`,
      });
    },
  });
  assert.equal(outcome.state, "rejected");
  assert.equal(outcome.error?.status, 413);
});

test("slack direct messages do not download a file whose event size is above the cap when groups are off", async () => {
  const declared = SMALL_CAP_BYTES + 1;
  const inbound = [];
  await refuseDeclaredSize({
    async run(server, root) {
      const { adapter, socket } = slackHarness(root, false, inbound);
      await adapter.start();
      await socket().emit("message", {
        ack: async () => {},
        event: {
          type: "message",
          subtype: "file_share",
          channel: "D123",
          user: "U1",
          text: "see attached",
          files: [
            {
              id: "F1",
              url_private_download: `${server.origin}/file?mode=full&total=128`,
              name: "big.bin",
              mimetype: "application/octet-stream",
              size: declared,
            },
          ],
        },
      });
      await adapter.stop();
      return inbound;
    },
  });
});

test("slack direct messages stop when the declared file size is under the cap but the body is larger", async () => {
  const restoreCap = useMediaCap(SMALL_CAP_BYTES);
  const server = await startMediaServer();
  const root = tempMediaRoot();
  const watcher = watchFiles(root);
  const inbound = [];
  try {
    const { adapter, socket } = slackHarness(root, false, inbound);
    await adapter.start();
    const outcome = await settlesWithin(async () => {
      await socket().emit("message", {
        ack: async () => {},
        event: {
          type: "message",
          subtype: "file_share",
          channel: "D123",
          user: "U1",
          files: [
            {
              id: "F2",
              url_private_download: `${server.origin}/file?mode=chunked&total=${OVERSIZE_CHUNKED_BYTES}`,
              name: "lie.bin",
              mimetype: "application/octet-stream",
              size: 32,
            },
          ],
        },
      });
      return inbound;
    }, CHUNKED_SETTLE_MS);
    assertFailedAttachment(outcome);
    assert.ok(
      server.bodyBytes <= MAX_CHUNKED_BYTES_WHEN_CAPPED,
      `slack download read ${server.bodyBytes} bytes after a ${32}-byte declared size`,
    );
    assertNothingStored(root, watcher);
    await adapter.stop();
  } finally {
    watcher.stop();
    await server.close();
    restoreCap();
  }
});

test("slack direct messages reject Content-Length above the cap when the event omits size", async () => {
  const root = tempMediaRoot();
  const total = SMALL_CAP_BYTES + 1;
  const inbound = [];
  const outcome = await rejectBeforeBody({
    root,
    total,
    async run(server, storeRoot) {
      const { adapter, socket } = slackHarness(storeRoot, false, inbound);
      await adapter.start();
      await socket().emit("message", {
        ack: async () => {},
        event: {
          type: "message",
          subtype: "file_share",
          channel: "D999",
          user: "U9",
          files: [
            {
              id: "F3",
              url_private_download: `${server.origin}/file?mode=hold&total=${total}`,
              name: "nosize.bin",
              mimetype: "application/octet-stream",
            },
          ],
        },
      });
      return inbound;
    },
  });
  assertFailedAttachment(outcome);
});

test("slack app mentions do not download a file whose event size is above the cap", async () => {
  const declared = SMALL_CAP_BYTES + 1;
  const inbound = [];
  await refuseDeclaredSize({
    async run(server, root) {
      const { adapter, socket } = slackHarness(root, false, inbound);
      await adapter.start();
      await socket().emit("app_mention", {
        ack: async () => {},
        event: {
          type: "app_mention",
          channel: "C123",
          user: "U2",
          text: "<@UBOT> look",
          ts: "1700000000.000100",
          files: [
            {
              id: "F4",
              url_private: `${server.origin}/file?mode=full&total=128`,
              name: "mention.bin",
              mimetype: "application/octet-stream",
              size: declared,
            },
          ],
        },
      });
      return inbound;
    },
  });
});

test("slack still stores an inbound file that is under the cap", async () => {
  const restoreCap = useMediaCap(SMALL_CAP_BYTES);
  const server = await startMediaServer();
  const root = tempMediaRoot();
  const inbound = [];
  try {
    const { adapter, socket } = slackHarness(root, false, inbound);
    await adapter.start();
    await socket().emit("message", {
      ack: async () => {},
      event: {
        type: "message",
        subtype: "file_share",
        channel: "D123",
        user: "U1",
        text: "small",
        files: [
          {
            id: "F5",
            url_private_download: `${server.origin}/file?mode=full&total=128`,
            name: "small.bin",
            mimetype: "application/octet-stream",
            size: 128,
          },
        ],
      },
    });
    assert.equal(inbound.length, 1);
    const media = inbound[0].parts.find((part) => part.type === "media");
    assert.equal(media.media.status, "ready");
    assert.equal(fs.statSync(media.media.filePath).size, 128);
    await adapter.stop();
  } finally {
    await server.close();
    restoreCap();
  }
});

const telegramOversizedKinds = [
  {
    name: "photo",
    message(total) {
      return {
        chat: { id: 777, type: "private" },
        from: { id: 5, is_bot: false },
        photo: [{ file_id: "PH1", file_unique_id: "PHU", file_size: total }],
      };
    },
  },
  {
    name: "document",
    message(total) {
      return {
        chat: { id: 777, type: "private" },
        from: { id: 5, is_bot: false },
        document: {
          file_id: "DOC1",
          file_unique_id: "DOCU",
          file_name: "doc.bin",
          mime_type: "application/octet-stream",
          file_size: total,
        },
      };
    },
  },
  {
    name: "audio",
    message(total) {
      return {
        chat: { id: 777, type: "private" },
        from: { id: 5, is_bot: false },
        audio: {
          file_id: "AUD1",
          file_unique_id: "AUDU",
          file_name: "clip.mp3",
          mime_type: "audio/mpeg",
          file_size: total,
        },
      };
    },
  },
  {
    name: "voice",
    message(total) {
      return {
        chat: { id: 777, type: "private" },
        from: { id: 5, is_bot: false },
        voice: { file_id: "VOI1", file_unique_id: "VOIU", file_size: total },
      };
    },
  },
];

for (const kind of telegramOversizedKinds) {
  test(`telegram private ${kind.name} downloads do not start when file_size is above the cap and groups are off`, async () => {
    const declared = SMALL_CAP_BYTES + 1;
    const inbound = [];
    await refuseDeclaredSize({
      async run(server, root) {
        const restoreFetch = redirectTelegramDownloads(`${server.origin}/file?mode=full&total=128`);
        try {
          const { bot } = telegramHarness(root, false, inbound);
          await bot().emitMessage(kind.message(declared));
          return inbound;
        } finally {
          restoreFetch();
        }
      },
    });
  });
}

test("telegram downloads stop when file_size is under the cap but the body is larger", async () => {
  const restoreCap = useMediaCap(SMALL_CAP_BYTES);
  const server = await startMediaServer();
  const root = tempMediaRoot();
  const watcher = watchFiles(root);
  const inbound = [];
  const restoreFetch = redirectTelegramDownloads(
    `${server.origin}/file?mode=chunked&total=${OVERSIZE_CHUNKED_BYTES}`,
  );
  try {
    const { bot } = telegramHarness(root, false, inbound);
    const outcome = await settlesWithin(
      () =>
        bot().emitMessage({
          chat: { id: 777, type: "private" },
          from: { id: 5, is_bot: false },
          document: {
            file_id: "DOC2",
            file_unique_id: "DOC2U",
            file_name: "lie.bin",
            mime_type: "application/octet-stream",
            file_size: 32,
          },
        }),
      CHUNKED_SETTLE_MS,
    );
    assert.equal(outcome.state, "fulfilled");
    assertFailedAttachment({ state: "fulfilled", value: inbound });
    assert.ok(
      server.bodyBytes <= MAX_CHUNKED_BYTES_WHEN_CAPPED,
      `telegram download read ${server.bodyBytes} bytes after a 32-byte file_size`,
    );
    assertNothingStored(root, watcher);
  } finally {
    watcher.stop();
    restoreFetch();
    await server.close();
    restoreCap();
  }
});

test("telegram group downloads do not start when groups are on and file_size is above the cap", async () => {
  const declared = SMALL_CAP_BYTES + 1;
  const inbound = [];
  await refuseDeclaredSize({
    async run(server, root) {
      const restoreFetch = redirectTelegramDownloads(`${server.origin}/file?mode=full&total=128`);
      try {
        const { bot } = telegramHarness(root, true, inbound);
        await bot().emitMessage({
          chat: { id: -100, type: "supergroup" },
          from: { id: 5, is_bot: false },
          text: "@routerbot look",
          document: {
            file_id: "DOC3",
            file_unique_id: "DOC3U",
            file_name: "group.bin",
            mime_type: "application/octet-stream",
            file_size: declared,
          },
        });
        return inbound;
      } finally {
        restoreFetch();
      }
    },
  });
});
