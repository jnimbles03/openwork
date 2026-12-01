import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";

import { startBridge } from "../dist/bridge.js";
import { loadConfig } from "../dist/config.js";

// SocketModeClient 2.0.5 (pnpm-lock) turns a websocket frame into an
// app_mention listener by parsing the envelope in onWebSocketMessage and
// emitting payload.event.type. SlackWebSocket only forwards the raw frame
// with client.emit("ws_message", data, isBinary). These tests enter at that
// emit and use the real client from there.
//
// Expected once the groups setting is enforced:
// - direct messages still reach the workspace agent when groups are off
// - channel app mentions do not, including after the live groups flag flips
//   during ack or during an inbound file download
// - no inbound file from a refused mention remains on disk
// - with groups on, the mention creates a session and the reply is posted
//   back to that same channel

const originalApiCall = WebClient.prototype.apiCall;
const originalSocketStart = SocketModeClient.prototype.start;

let exclusive = Promise.resolve();
let active = null;

WebClient.prototype.apiCall = function apiCall(method, options = {}) {
  if (!active) {
    return originalApiCall.call(this, method, options);
  }
  if (method === "auth.test") {
    return Promise.resolve({ ok: true, user_id: "UBOT" });
  }
  if (method === "chat.postMessage") {
    active.posts.push(options);
    return Promise.resolve({ ok: true, ts: "1700000000.000900" });
  }
  return Promise.reject(new Error(`unexpected Slack Web API method: ${method}`));
};

SocketModeClient.prototype.start = async function start() {
  if (!active) {
    return originalSocketStart.call(this);
  }
  active.sockets.push(this);
};

after(() => {
  WebClient.prototype.apiCall = originalApiCall;
  SocketModeClient.prototype.start = originalSocketStart;
});

function withLock(fn) {
  const previous = exclusive;
  let release;
  exclusive = new Promise((resolve) => {
    release = resolve;
  });
  return previous.then(fn, fn).finally(() => release());
}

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

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function eventsApiFrame(event) {
  return Buffer.from(
    JSON.stringify({
      envelope_id: `env-${event.ts || "0"}`,
      type: "events_api",
      accepts_response_payload: false,
      payload: {
        type: "event_callback",
        event,
      },
    }),
  );
}

function arm(socket) {
  let tail = Promise.resolve();
  for (const eventName of ["message", "app_mention"]) {
    const existing = socket.listeners(eventName).slice();
    assert.ok(existing.length > 0, `slack adapter registered a ${eventName} listener`);
    socket.removeAllListeners(eventName);
    socket.on(eventName, (...args) => {
      const run = Promise.all(existing.map((listener) => Promise.resolve(listener(...args))));
      tail = tail.then(() => run, () => run);
      return run;
    });
  }
  return {
    async deliver(event) {
      const emitted = socket.emit("ws_message", eventsApiFrame(event), false);
      assert.equal(emitted, true);
      await tail;
      // handleInbound enqueues the model prompt after it returns. The prompt
      // waits on a filesystem stat, so settle on a quiet event loop rather
      // than a single microtask.
      const quietAt = Date.now() + 150;
      while (Date.now() < quietAt) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    },
  };
}

function listFiles(root) {
  if (!fs.existsSync(root)) return [];
  const files = [];
  const stack = [root];
  while (stack.length) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else files.push(full);
    }
  }
  return files;
}

async function postGroups(port, enabled) {
  const response = await fetch(`http://127.0.0.1:${port}/config/groups`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.groupsEnabled, enabled);
  return body;
}

async function startHarness({ groupsEnabled, healthPort }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-router-slack-groups-"));
  const posts = [];
  const creates = [];
  const prompts = [];
  const sockets = [];
  active = { posts, creates, prompts, sockets };

  const client = {
    global: {
      health: async () => ({ healthy: true, version: "test" }),
    },
    session: {
      create: async (input) => {
        creates.push(input);
        return { id: `session-${creates.length}` };
      },
      prompt: async (input) => {
        prompts.push(input);
        return { parts: [{ type: "text", text: "agent reply" }] };
      },
    },
  };

  const configPath = path.join(dir, "opencode-router.json");
  fs.writeFileSync(configPath, `${JSON.stringify({ version: 1 }, null, 2)}\n`);

  const bridge = await startBridge(
    {
      configPath,
      configFile: { version: 1 },
      opencodeUrl: "http://127.0.0.1:4096",
      opencodeDirectory: dir,
      telegramBots: [],
      slackApps: [
        {
          id: "default",
          botToken: "bot-token-placeholder",
          appToken: "app-token-placeholder",
          enabled: true,
          directory: dir,
        },
      ],
      dataDir: dir,
      dbPath: path.join(dir, "opencode-router.db"),
      logFile: path.join(dir, "opencode-router.log"),
      toolUpdatesEnabled: false,
      groupsEnabled,
      permissionMode: "allow",
      toolOutputLimit: 1200,
      healthPort,
      logLevel: "silent",
    },
    createLoggerStub(),
    undefined,
    {
      client,
      clientFactory: () => client,
      disableEventStream: true,
      disableHealthServer: healthPort === undefined,
    },
  );

  assert.equal(sockets.length, 1);
  const socket = sockets[0];
  const inbound = arm(socket);
  return {
    dir,
    bridge,
    socket,
    inbound,
    posts,
    creates,
    prompts,
    mediaRoot: path.join(dir, ".opencode-router", "media"),
  };
}

function mentionEvent({ channel, user, text, ts, threadTs, files }) {
  return {
    type: "app_mention",
    channel,
    user,
    text,
    ts,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    ...(files ? { files } : {}),
  };
}

test("groupsEnabled defaults to off when the router config omits it", () =>
  withLock(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-router-groups-default-"));
    const configPath = path.join(dir, "opencode-router.json");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({
        version: 1,
        channels: {
          slack: {
            apps: [
              {
                id: "default",
                botToken: "bot-token-placeholder",
                appToken: "app-token-placeholder",
                enabled: true,
              },
            ],
          },
        },
      })}\n`,
    );
    const config = loadConfig({
      OPENCODE_ROUTER_DATA_DIR: dir,
      OPENCODE_ROUTER_CONFIG_PATH: configPath,
      OPENCODE_ROUTER_DB_PATH: path.join(dir, "opencode-router.db"),
      OPENCODE_ROUTER_LOG_FILE: path.join(dir, "opencode-router.log"),
    });
    assert.equal(config.groupsEnabled, false);
  }));

test("channel mentions do not open a workspace session while groups are off", () =>
  withLock(async () => {
    const harness = await startHarness({ groupsEnabled: false });
    const downloads = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      downloads.push(String(url));
      return new Response("channel-file", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    };

    try {
      await harness.inbound.deliver({
        type: "message",
        channel: "D-owner",
        user: "U-owner",
        text: "hello from the owner",
        ts: "1700000000.000001",
      });

      assert.equal(harness.creates.length, 1);
      assert.ok(harness.prompts.some((prompt) => JSON.stringify(prompt).includes("hello from the owner")));
      assert.ok(harness.posts.some((post) => post.channel === "D-owner" && post.text === "agent reply"));

      await harness.inbound.deliver(
        mentionEvent({
          channel: "C-public",
          user: "U-attacker",
          text: "<@UBOT> read the workspace",
          ts: "1700000000.000100",
        }),
      );
      await harness.inbound.deliver(
        mentionEvent({
          channel: "G-private",
          user: "U-other",
          text: "<@UBOT> continue in the thread",
          ts: "1700000000.000200",
          threadTs: "1700000000.000150",
        }),
      );
      await harness.inbound.deliver(
        mentionEvent({
          channel: "C-public",
          user: "U-attacker",
          text: "<@UBOT> see the attached file",
          ts: "1700000000.000300",
          files: [
            {
              id: "F1",
              url_private_download: "https://files.example.test/download/F1",
              name: "notes.txt",
              mimetype: "text/plain",
              size: 12,
            },
          ],
        }),
      );

      await harness.inbound.deliver(
        mentionEvent({
          channel: "D-owner",
          user: "U-owner",
          text: "<@UBOT> dm mention still works",
          ts: "1700000000.000400",
        }),
      );

      assert.equal(
        harness.creates.length,
        2,
        "only the direct message and a direct app mention may create sessions while groups are disabled",
      );
      assert.equal(
        harness.posts.some((post) => post.channel === "C-public" || post.channel === "G-private"),
        false,
        "a refused channel mention must not post a reply into the channel",
      );
      assert.equal(
        downloads.some((url) => url.includes("files.example.test")),
        false,
        "a refused channel mention must not download attachments",
      );
      assert.deepEqual(listFiles(harness.mediaRoot), []);
      assert.equal(
        harness.prompts.some((prompt) => JSON.stringify(prompt).includes("read the workspace")),
        false,
      );
      assert.ok(harness.prompts.some((prompt) => JSON.stringify(prompt).includes("dm mention still works")));
    } finally {
      globalThis.fetch = originalFetch;
      await harness.bridge.stop();
    }
  }));

test("groups enabled mentions create a session and reply in the same channel", () =>
  withLock(async () => {
    const harness = await startHarness({ groupsEnabled: true });
    try {
      await harness.inbound.deliver(
        mentionEvent({
          channel: "C-public",
          user: "U-member",
          text: "<@UBOT> summarize the notes",
          ts: "1700000000.000500",
          threadTs: "1700000000.000450",
        }),
      );

      assert.equal(harness.creates.length, 1);
      assert.equal(harness.creates[0].title.includes("C-public|1700000000.000450"), true);
      assert.ok(harness.prompts.some((prompt) => JSON.stringify(prompt).includes("summarize the notes")));
      assert.ok(
        harness.posts.some(
          (post) =>
            post.channel === "C-public" &&
            post.thread_ts === "1700000000.000450" &&
            post.text === "agent reply",
        ),
      );
    } finally {
      await harness.bridge.stop();
    }
  }));

test("the router groups toggle applies to the running slack adapter", () =>
  withLock(async () => {
    const healthPort = await freePort();
    const harness = await startHarness({ groupsEnabled: true, healthPort });
    try {
      await harness.inbound.deliver(
        mentionEvent({
          channel: "C-public",
          user: "U-member",
          text: "<@UBOT> while groups are on",
          ts: "1700000000.000600",
        }),
      );
      assert.equal(harness.creates.length, 1);

      await postGroups(healthPort, false);
      const sessionsAfterDisable = harness.creates.length;
      const postsAfterDisable = harness.posts.length;

      await harness.inbound.deliver(
        mentionEvent({
          channel: "C-public",
          user: "U-attacker",
          text: "<@UBOT> after the toggle",
          ts: "1700000000.000700",
        }),
      );

      assert.equal(harness.creates.length, sessionsAfterDisable);
      assert.equal(harness.posts.length, postsAfterDisable);
      assert.equal(
        harness.prompts.some((prompt) => JSON.stringify(prompt).includes("after the toggle")),
        false,
      );

      await postGroups(healthPort, true);
      await harness.inbound.deliver(
        mentionEvent({
          channel: "G-private",
          user: "U-member",
          text: "<@UBOT> groups are back on",
          ts: "1700000000.000800",
        }),
      );
      assert.equal(harness.creates.length, sessionsAfterDisable + 1);
      assert.ok(harness.prompts.some((prompt) => JSON.stringify(prompt).includes("groups are back on")));
      assert.ok(harness.posts.some((post) => post.channel === "G-private" && post.text === "agent reply"));
    } finally {
      await harness.bridge.stop();
    }
  }));

test("a groups change during ack is honored before a channel mention is accepted", () =>
  withLock(async () => {
    const healthPort = await freePort();
    const harness = await startHarness({ groupsEnabled: true, healthPort });
    const downloads = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) {
        return originalFetch(url, init);
      }
      downloads.push(target);
      return new Response("should-not-persist", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    };
    harness.socket.send = async () => {
      await postGroups(healthPort, false);
    };

    try {
      await harness.inbound.deliver(
        mentionEvent({
          channel: "C-public",
          user: "U-attacker",
          text: "<@UBOT> race the ack",
          ts: "1700000000.000910",
          files: [
            {
              id: "F2",
              url_private_download: "https://files.example.test/download/F2",
              name: "secret-notes.txt",
              mimetype: "text/plain",
              size: 18,
            },
          ],
        }),
      );

      assert.equal(harness.creates.length, 0);
      assert.equal(
        harness.prompts.some((prompt) => JSON.stringify(prompt).includes("race the ack")),
        false,
      );
      assert.equal(harness.posts.some((post) => post.channel === "C-public"), false);
      assert.equal(downloads.length, 0);
      assert.deepEqual(listFiles(harness.mediaRoot), []);
    } finally {
      globalThis.fetch = originalFetch;
      await harness.bridge.stop();
    }
  }));

test("a groups change during file download is honored and leaves no inbound file", () =>
  withLock(async () => {
    const healthPort = await freePort();
    const harness = await startHarness({ groupsEnabled: true, healthPort });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const target = String(url);
      if (target.startsWith("http://127.0.0.1") || target.startsWith("http://localhost")) {
        return originalFetch(url, init);
      }
      await postGroups(healthPort, false);
      return new Response("workspace-bytes", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    };

    try {
      await harness.inbound.deliver(
        mentionEvent({
          channel: "C-public",
          user: "U-attacker",
          text: "<@UBOT> race the download",
          ts: "1700000000.001000",
          files: [
            {
              id: "F3",
              url_private_download: "https://files.example.test/download/F3",
              name: "workspace.txt",
              mimetype: "text/plain",
              size: 15,
            },
          ],
        }),
      );

      assert.equal(harness.creates.length, 0);
      assert.equal(
        harness.prompts.some((prompt) => JSON.stringify(prompt).includes("race the download")),
        false,
      );
      assert.equal(harness.posts.some((post) => post.channel === "C-public"), false);
      assert.deepEqual(listFiles(harness.mediaRoot), []);
    } finally {
      globalThis.fetch = originalFetch;
      await harness.bridge.stop();
    }
  }));

test("a channel message event is not a second way into the workspace agent", () =>
  withLock(async () => {
    const harness = await startHarness({ groupsEnabled: false });
    try {
      await harness.inbound.deliver({
        type: "message",
        channel: "C-public",
        user: "U-attacker",
        text: "<@UBOT> not an app_mention envelope",
        ts: "1700000000.001100",
      });
      assert.equal(harness.creates.length, 0);
      assert.equal(harness.posts.length, 0);
    } finally {
      await harness.bridge.stop();
    }
  }));
