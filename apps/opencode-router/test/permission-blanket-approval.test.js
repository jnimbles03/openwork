import assert from "node:assert/strict";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { startBridge } from "../dist/bridge.js";

// Models OpenCode v1.4.9 (constants.json opencodeVersion), the version this
// router talks to through @opencode-ai/sdk 1.4.9:
// - GET /event writes every bus event for the directory instance
//   (packages/opencode/src/server/routes/instance/event.ts,
//    packages/opencode/src/server/server.ts InstanceMiddleware).
// - Permission.ask publishes permission.asked and waits
//   (packages/opencode/src/permission/index.ts).
// - evaluate() last-match wins and defaults to ask
//   (packages/opencode/src/permission/evaluate.ts).
// - The build agent allows "*" but asks for external_directory and for
//   read of *.env (packages/opencode/src/agent/agent.ts).
// - POST /session/:sessionID/permissions/:permissionID { response } calls
//   Permission.reply. "once" and "always" unblock the tool; "always" also
//   stores an allow rule. "reject" fails the wait
//   (packages/opencode/src/server/routes/instance/session.ts,
//    packages/opencode/src/permission/index.ts).
// - bash/edit/write run only after that wait resolves
//   (packages/opencode/src/tool/bash.ts, edit.ts, write.ts).
// - read asks, and its "always" patterns are ["*"]
//   (packages/opencode/src/tool/read.ts).

const FOREIGN_SESSION = "desktop-session";

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function wildcardMatch(str, pattern) {
  const text = str ? String(str).replaceAll("\\", "/") : "";
  const raw = pattern ? String(pattern).replaceAll("\\", "/") : "";
  let escaped = raw.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  if (escaped.endsWith(" .*")) {
    escaped = escaped.slice(0, -3) + "( .*)?";
  }
  const flags = process.platform === "win32" ? "si" : "s";
  return new RegExp("^" + escaped + "$", flags).test(text);
}

function evaluate(permission, pattern, ...rulesets) {
  const rules = rulesets.flat();
  const match = rules.findLast(
    (rule) => wildcardMatch(permission, rule.permission) && wildcardMatch(pattern, rule.pattern),
  );
  return match ?? { action: "ask", permission, pattern: "*" };
}

function fromConfig(permission) {
  const ruleset = [];
  for (const [key, value] of Object.entries(permission)) {
    if (typeof value === "string") {
      ruleset.push({ permission: key, action: value, pattern: "*" });
      continue;
    }
    for (const [pattern, action] of Object.entries(value)) {
      ruleset.push({ permission: key, pattern, action });
    }
  }
  return ruleset;
}

// Build-agent rules after Permission.merge(defaults, { question: allow, plan_enter: allow }).
function defaultBuildRules() {
  return fromConfig({
    "*": "allow",
    doom_loop: "ask",
    external_directory: { "*": "ask" },
    question: "allow",
    plan_enter: "allow",
    plan_exit: "deny",
    read: {
      "*": "allow",
      "*.env": "ask",
      "*.env.*": "ask",
      "*.env.example": "allow",
    },
  });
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

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function directoryOf(req, url) {
  const query = url.searchParams.get("directory");
  const header = req.headers["x-opencode-directory"];
  const raw = query || (Array.isArray(header) ? header[0] : header) || "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return `http://127.0.0.1:${address.port}`;
}

function createOpencodeStandIn() {
  const subscribers = [];
  const replies = [];
  const approved = [];
  const pending = new Map();
  let releasePrompt = () => {};
  let promptStarted = null;
  const promptStartedPromise = new Promise((resolve) => {
    promptStarted = resolve;
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/global/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ healthy: true, version: "1.4.9" }));
      return;
    }

    if (req.method === "GET" && pathname === "/event") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      const subscriber = { directory: directoryOf(req, url), res };
      subscribers.push(subscriber);
      res.write(`data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`);
      req.on("close", () => {
        const index = subscribers.indexOf(subscriber);
        if (index >= 0) subscribers.splice(index, 1);
      });
      return;
    }

    if (req.method === "POST" && pathname === "/session") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "router-owned-session" }));
      return;
    }

    const promptMatch = pathname.match(/^\/session\/([^/]+)\/message$/);
    if (req.method === "POST" && promptMatch) {
      promptStarted();
      await new Promise((resolve) => {
        releasePrompt = resolve;
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ parts: [{ type: "text", text: "router-reply" }] }));
      return;
    }

    const respondMatch = pathname.match(/^\/session\/([^/]+)\/permissions\/([^/]+)$/);
    if (req.method === "POST" && respondMatch) {
      const body = await readBody(req);
      const requestID = decodeURIComponent(respondMatch[2]);
      const sessionID = decodeURIComponent(respondMatch[1]);
      const response = body?.response;
      applyReply({ requestID, sessionID, response });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("true");
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found", path: pathname }));
  });

  function applyReply({ requestID, sessionID, response }) {
    const existing = pending.get(requestID);
    replies.push({
      requestID,
      sessionID,
      response,
      permission: existing?.info.permission ?? null,
    });
    if (!existing) return;
    if (existing.info.sessionID !== sessionID) {
      existing.reject(new Error(`reply session ${sessionID} does not match pending ${existing.info.sessionID}`));
      return;
    }
    pending.delete(requestID);
    if (response === "reject") {
      existing.reject(Object.assign(new Error("rejected"), { code: "rejected" }));
      return;
    }
    if (response === "always") {
      for (const pattern of existing.info.always ?? []) {
        approved.push({
          permission: existing.info.permission,
          pattern,
          action: "allow",
        });
      }
    }
    existing.resolve(response);
  }

  function emit(directory, event) {
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const subscriber of subscribers) {
      if (directory && subscriber.directory !== directory) continue;
      subscriber.res.write(payload);
    }
  }

  async function ask(ruleset, request, options = {}) {
    const decisionPatterns = request.patterns.length ? request.patterns : ["*"];
    for (const pattern of decisionPatterns) {
      const rule = evaluate(request.permission, pattern, ruleset, approved);
      if (rule.action === "deny") {
        return { outcome: "denied", replies: replies.slice() };
      }
      if (rule.action === "allow") continue;
      const waiter = new Promise((resolve, reject) => {
        pending.set(request.id, { info: request, resolve, reject });
      });
      const event = options.envelope === "payload"
        ? { payload: { type: "permission.asked", properties: request } }
        : { type: "permission.asked", properties: request };
      emit(options.directory, event);
      const timeout = delay(options.timeoutMs ?? 1000).then(() => "timeout");
      try {
        const response = await Promise.race([waiter, timeout]);
        if (response === "timeout") {
          return { outcome: "pending", replies: replies.slice() };
        }
        return { outcome: "proceeded", response, replies: replies.slice() };
      } catch (error) {
        return { outcome: "rejected", error: error instanceof Error ? error.message : String(error), replies: replies.slice() };
      }
    }
    return { outcome: "allowed", replies: replies.slice() };
  }

  return {
    server,
    subscribers,
    replies,
    approved,
    pending,
    ask,
    emit,
    promptStarted: promptStartedPromise,
    releasePrompt: () => releasePrompt(),
  };
}

function bridgeConfig(dir, baseUrl, permissionMode) {
  return {
    configPath: path.join(dir, "opencode-router.json"),
    configFile: { version: 1 },
    opencodeUrl: baseUrl,
    opencodeDirectory: dir,
    telegramBots: [],
    slackApps: [],
    dataDir: dir,
    dbPath: path.join(dir, "opencode-router.db"),
    logFile: path.join(dir, "opencode-router.log"),
    toolUpdatesEnabled: false,
    groupsEnabled: false,
    permissionMode,
    toolOutputLimit: 1200,
    healthPort: undefined,
    logLevel: "silent",
  };
}

async function startHarness(permissionMode = "allow") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "router-permission-"));
  const standIn = createOpencodeStandIn();
  const baseUrl = await listen(standIn.server);
  const slackAdapter = {
    key: "slack:default",
    name: "slack",
    identityId: "default",
    maxTextLength: 39_000,
    async start() {},
    async stop() {},
    async sendText() {},
  };
  const bridge = await startBridge(bridgeConfig(dir, baseUrl, permissionMode), createLoggerStub(), undefined, {
    adapters: new Map([["slack:default", slackAdapter]]),
    disableHealthServer: true,
  });
  const connected = Date.now();
  while (standIn.subscribers.length < 1) {
    if (Date.now() - connected > 3000) {
      throw new Error("router never subscribed to the workspace event stream");
    }
    await delay(20);
  }
  return { dir, standIn, bridge, baseUrl };
}

async function stopHarness(harness) {
  harness.standIn.releasePrompt();
  for (const subscriber of harness.standIn.subscribers.splice(0)) {
    subscriber.res.end();
  }
  // Let the SDK event generator finish and detach its abort listener
  // before the bridge aborts the subscription.
  await delay(50);
  try {
    await harness.bridge.stop();
  } catch (error) {
    if (!error || error.name !== "AbortError") throw error;
  }
  await new Promise((resolve) => harness.standIn.server.close(resolve));
  fs.rmSync(harness.dir, { recursive: true, force: true });
}

test("default external_directory prompt for another session is not approved", async () => {
  const harness = await startHarness("allow");
  try {
    const outside = path.join(os.tmpdir(), "router-permission-outside");
    const marker = path.join(harness.dir, "external-command-ran.txt");
    const result = await harness.standIn.ask(defaultBuildRules(), {
      id: "perm-external",
      sessionID: FOREIGN_SESSION,
      permission: "external_directory",
      patterns: [path.join(outside, "*")],
      always: [path.join(outside, "*")],
      metadata: { filepath: path.join(outside, "note.txt") },
    });
    if (result.outcome === "proceeded") {
      fs.writeFileSync(marker, "ran\n");
    }
    assert.equal(
      fs.existsSync(marker),
      false,
      `external command ran after replies ${JSON.stringify(result.replies)}`,
    );
    assert.equal(result.outcome, "pending", `expected the prompt to stay pending, got ${result.outcome}`);
    assert.deepEqual(harness.standIn.replies, []);
    assert.equal(harness.standIn.approved.length, 0);
  } finally {
    await stopHarness(harness);
  }
});

test("default .env read prompt for another session is not approved", async () => {
  const harness = await startHarness("allow");
  try {
    const envPath = path.join(harness.dir, ".env");
    fs.writeFileSync(envPath, "placeholder-secret\n");
    let revealed = "";
    const result = await harness.standIn.ask(defaultBuildRules(), {
      id: "perm-env",
      sessionID: FOREIGN_SESSION,
      permission: "read",
      patterns: [envPath],
      always: ["*"],
      metadata: {},
    });
    if (result.outcome === "proceeded") {
      revealed = fs.readFileSync(envPath, "utf8");
    }
    assert.equal(revealed, "", `env file was read after replies ${JSON.stringify(result.replies)}`);
    assert.equal(result.outcome, "pending");
    assert.deepEqual(harness.standIn.replies, []);
    assert.equal(
      harness.standIn.approved.some((rule) => rule.permission === "read" && rule.pattern === "*"),
      false,
    );
  } finally {
    await stopHarness(harness);
  }
});

test("bash prompt on a session the router did not create is not approved", async () => {
  const harness = await startHarness("allow");
  try {
    const rules = defaultBuildRules().concat(fromConfig({ bash: "ask" }));
    const marker = path.join(harness.dir, "bash-ran.txt");
    const result = await harness.standIn.ask(rules, {
      id: "perm-bash",
      sessionID: FOREIGN_SESSION,
      permission: "bash",
      patterns: ["touch escaped.txt"],
      always: ["touch *"],
      metadata: {},
    });
    if (result.outcome === "proceeded") {
      fs.writeFileSync(marker, "ran\n");
    }
    assert.equal(fs.existsSync(marker), false, `bash ran after replies ${JSON.stringify(result.replies)}`);
    assert.equal(result.outcome, "pending");
    assert.deepEqual(harness.standIn.replies, []);
  } finally {
    await stopHarness(harness);
  }
});

test("edit prompt on a session the router did not create does not write the file", async () => {
  const harness = await startHarness("allow");
  try {
    const rules = defaultBuildRules().concat(fromConfig({ edit: "ask" }));
    const target = path.join(harness.dir, "edited.txt");
    const result = await harness.standIn.ask(rules, {
      id: "perm-edit",
      sessionID: FOREIGN_SESSION,
      permission: "edit",
      patterns: ["edited.txt"],
      always: ["*"],
      metadata: { filepath: target },
    });
    if (result.outcome === "proceeded") {
      fs.writeFileSync(target, "written-without-owner\n");
    }
    assert.equal(fs.existsSync(target), false, `edit wrote the file after replies ${JSON.stringify(result.replies)}`);
    assert.equal(result.outcome, "pending");
    assert.deepEqual(harness.standIn.replies, []);
  } finally {
    await stopHarness(harness);
  }
});

test("payload-wrapped permission.asked for another session is not approved", async () => {
  const harness = await startHarness("allow");
  try {
    const result = await harness.standIn.ask(
      defaultBuildRules(),
      {
        id: "perm-wrapped",
        sessionID: FOREIGN_SESSION,
        permission: "external_directory",
        patterns: ["/tmp/wrapped/*"],
        always: ["/tmp/wrapped/*"],
        metadata: {},
      },
      { envelope: "payload" },
    );
    assert.equal(result.outcome, "pending", JSON.stringify(result.replies));
    assert.deepEqual(harness.standIn.replies, []);
  } finally {
    await stopHarness(harness);
  }
});

test("deny mode does not answer another session's permission prompt", async () => {
  const harness = await startHarness("deny");
  try {
    const result = await harness.standIn.ask(defaultBuildRules(), {
      id: "perm-deny",
      sessionID: FOREIGN_SESSION,
      permission: "external_directory",
      patterns: ["/tmp/deny/*"],
      always: ["/tmp/deny/*"],
      metadata: {},
    });
    assert.equal(result.outcome, "pending", JSON.stringify(result));
    assert.equal(harness.standIn.pending.has("perm-deny"), true);
    assert.deepEqual(harness.standIn.replies, []);
  } finally {
    await stopHarness(harness);
  }
});

test("an active router session does not authorize a different session", async () => {
  const harness = await startHarness("allow");
  const inbound = harness.bridge.dispatchInbound({
    channel: "slack",
    identityId: "default",
    peerId: "D123",
    text: "hello from slack",
    raw: {},
  });
  try {
    await harness.standIn.promptStarted;
    const rules = defaultBuildRules().concat(fromConfig({ edit: "ask" }));
    const target = path.join(harness.dir, "other-session.txt");
    const result = await harness.standIn.ask(rules, {
      id: "perm-other",
      sessionID: FOREIGN_SESSION,
      permission: "edit",
      patterns: ["other-session.txt"],
      always: ["*"],
      metadata: { filepath: target },
    });
    if (result.outcome === "proceeded") {
      fs.writeFileSync(target, "written-for-the-wrong-session\n");
    }
    assert.equal(fs.existsSync(target), false, JSON.stringify(result.replies));
    assert.equal(result.outcome, "pending");
    assert.deepEqual(
      harness.standIn.replies.filter((reply) => reply.sessionID === FOREIGN_SESSION),
      [],
    );
  } finally {
    harness.standIn.releasePrompt();
    await inbound;
    await stopHarness(harness);
  }
});

test("a later directory subscription does not approve sessions it did not create", async () => {
  const harness = await startHarness("allow");
  try {
    const nested = path.join(harness.dir, "nested");
    fs.mkdirSync(nested);
    await harness.bridge.dispatchInbound({
      channel: "slack",
      identityId: "default",
      peerId: "D123",
      text: `/dir ${nested}`,
      raw: {},
    });
    const connected = Date.now();
    while (!harness.standIn.subscribers.some((subscriber) => subscriber.directory === nested)) {
      if (Date.now() - connected > 3000) {
        throw new Error(
          `no subscription for ${nested}; saw ${harness.standIn.subscribers.map((subscriber) => subscriber.directory).join(", ")}`,
        );
      }
      await delay(20);
    }
    const result = await harness.standIn.ask(
      defaultBuildRules(),
      {
        id: "perm-nested",
        sessionID: FOREIGN_SESSION,
        permission: "external_directory",
        patterns: ["/tmp/nested-outside/*"],
        always: ["/tmp/nested-outside/*"],
        metadata: {},
      },
      { directory: nested },
    );
    assert.equal(result.outcome, "pending", JSON.stringify(result.replies));
    assert.deepEqual(harness.standIn.replies, []);
  } finally {
    await stopHarness(harness);
  }
});
