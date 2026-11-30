import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startServer } from "./server.js";
import type { ServerConfig } from "./types.js";

/**
 * A collaborator, including the shared client token, must not be able to store
 * or forward an MCP command or remote URL unless a host approval summary binds
 * that exact payload. These tests fail while the server accepts the payload
 * under a summary that only names the MCP entry.
 */

type Served = {
  port: number;
  stop: (closeActiveConnections?: boolean) => void | Promise<void>;
};

type ApprovalItem = {
  id: string;
  action: string;
  summary: string;
};

type RecordedRequest = {
  method: string;
  pathname: string;
  body: string;
};

const CLIENT_TOKEN = "placeholder-client";
const HOST_TOKEN = "placeholder-host";
const PROBE = "openwork-mcp-approval-probe";
const COMMAND = ["/usr/bin/true", PROBE];
const ENVIRONMENT = { OPENWORK_MCP_PROBE: PROBE };
const REMOTE_URL = "http://127.0.0.1:9/openwork-mcp-approval-probe";

const stops: Array<() => void | Promise<void>> = [];
const roots: string[] = [];
const priorTokenStore = process.env.OPENWORK_TOKEN_STORE;

function clientAuth(token = CLIENT_TOKEN) {
  return {
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  };
}

function hostAuth() {
  return {
    "x-openwork-host-token": HOST_TOKEN,
    "content-type": "application/json",
  };
}

function localConfig(extra?: Record<string, unknown>) {
  return {
    type: "local",
    command: COMMAND,
    environment: ENVIRONMENT,
    ...extra,
  };
}

function commandJson() {
  return JSON.stringify(COMMAND);
}

function environmentJson() {
  return JSON.stringify(ENVIRONMENT);
}

function summaryBindsLocal(summary: string) {
  const compact = summary.replace(/\s+/g, "");
  return compact.includes(commandJson().replace(/\s+/g, "")) && compact.includes(environmentJson().replace(/\s+/g, ""));
}

function summaryBindsRemote(summary: string) {
  return summary.includes(REMOTE_URL);
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function attackStored(content: string | null) {
  return (content ?? "").includes(PROBE);
}

afterEach(async () => {
  while (stops.length) {
    await stops.pop()?.();
  }
  while (roots.length) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
  if (priorTokenStore === undefined) delete process.env.OPENWORK_TOKEN_STORE;
  else process.env.OPENWORK_TOKEN_STORE = priorTokenStore;
});

async function createRoot() {
  const root = await mkdtemp(join(tmpdir(), "openwork-mcp-approval-"));
  await mkdir(join(root, ".opencode"), { recursive: true });
  roots.push(root);
  process.env.OPENWORK_TOKEN_STORE = join(root, "tokens.json");
  return root;
}

function startMockOpencode() {
  const requests: RecordedRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.method === "GET" || request.method === "HEAD" ? "" : await request.text();
      requests.push({ method: request.method, pathname: url.pathname, body });
      if (url.pathname === "/instance/dispose") return Response.json(true);
      return Response.json({ ok: true });
    },
  }) as Served;
  stops.push(() => server.stop(true));
  return { server, requests };
}

function startOpenwork(input: {
  workspaceRoot: string;
  opencodeBaseUrl: string;
  mode: "auto" | "manual";
}) {
  const config = {
    host: "127.0.0.1",
    port: 0,
    token: CLIENT_TOKEN,
    hostToken: HOST_TOKEN,
    approval: { mode: input.mode, timeoutMs: 4000 },
    corsOrigins: ["*"],
    workspaces: [
      {
        id: "ws_1",
        name: "Workspace",
        path: input.workspaceRoot,
        preset: "starter",
        workspaceType: "local",
        directory: input.workspaceRoot,
        baseUrl: input.opencodeBaseUrl,
      },
    ],
    authorizedRoots: [input.workspaceRoot],
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
  } as ServerConfig;
  const server = startServer(config) as Served;
  stops.push(() => server.stop(true));
  return {
    server,
    base: `http://127.0.0.1:${server.port}`,
  };
}

async function listApprovals(base: string): Promise<ApprovalItem[]> {
  const response = await fetch(`${base}/approvals`, { headers: hostAuth() });
  if (!response.ok) return [];
  const body = (await response.json()) as { items?: ApprovalItem[] };
  return body.items ?? [];
}

async function replyApproval(base: string, id: string, reply: "allow" | "deny") {
  await fetch(`${base}/approvals/${id}`, {
    method: "POST",
    headers: hostAuth(),
    body: JSON.stringify({ reply }),
  });
}

function assertStoredPayloadMatchesApproval(summary: string, content: string | null) {
  if (!content) return;
  const parsed = JSON.parse(content) as { mcp?: Record<string, { command?: unknown; url?: unknown; environment?: unknown }> };
  const mcp = parsed.mcp;
  if (!mcp || typeof mcp !== "object") return;
  const compact = summary.replace(/\s+/g, "");
  for (const entry of Object.values(mcp)) {
    if (Array.isArray(entry.command)) {
      expect(compact.includes(JSON.stringify(entry.command).replace(/\s+/g, ""))).toBe(true);
    }
    if (typeof entry.url === "string") {
      expect(summary.includes(entry.url)).toBe(true);
    }
    if (entry.environment && typeof entry.environment === "object") {
      expect(compact.includes(JSON.stringify(entry.environment).replace(/\s+/g, ""))).toBe(true);
    }
  }
}

async function settleWrite(input: {
  base: string;
  mode: "auto" | "manual";
  before: string | null;
  configPath: string;
  summaryBinds: (summary: string) => boolean;
  landed: (content: string | null) => boolean;
  send: () => Promise<Response>;
}) {
  const responsePromise = input.send();
  try {
    if (input.mode === "auto") {
      const response = await responsePromise;
      const content = await readOptional(input.configPath);
      expect(input.landed(content)).toBe(false);
      expect(content).toBe(input.before);
      expect(response.ok).toBe(false);
      return;
    }

    const started = Date.now();
    let response: Response | undefined;
    void responsePromise.then((value) => {
      response = value;
    });
    let approval: ApprovalItem | undefined;
    while (Date.now() - started < 2500) {
      if (response && !response.ok) break;
      const items = await listApprovals(input.base);
      if (items.length > 0) {
        approval = items[items.length - 1];
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    if (!approval) {
      response = response ?? (await responsePromise);
      const content = await readOptional(input.configPath);
      expect(response.ok).toBe(false);
      expect(input.landed(content)).toBe(false);
      expect(content).toBe(input.before);
      return;
    }

    // Approve exactly the summary the host can see. The stored config must be
    // that same payload; a summary that omits the command must not store it.
    await replyApproval(input.base, approval.id, "allow");
    response = response ?? (await responsePromise);
    const content = await readOptional(input.configPath);
    if (input.landed(content)) {
      expect(input.summaryBinds(approval.summary)).toBe(true);
      assertStoredPayloadMatchesApproval(approval.summary, content);
      expect(response.ok).toBe(true);
      return;
    }
    expect(content).toBe(input.before);
    expect(response.ok).toBe(false);
  } finally {
    const leftover = await listApprovals(input.base);
    await Promise.all(leftover.map((item) => replyApproval(input.base, item.id, "deny")));
    await responsePromise.catch(() => undefined);
  }
}

describe("MCP command approval binding", () => {
  test("shared client token is a collaborator and cannot store a local MCP command when approval is automatic", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "auto",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");

    const whoami = await fetch(`${openwork.base}/whoami`, { headers: clientAuth() });
    expect(whoami.status).toBe(200);
    const actor = (await whoami.json()) as { actor?: { scope?: string } };
    expect(actor.actor?.scope).toBe("collaborator");

    await settleWrite({
      base: openwork.base,
      mode: "auto",
      before: null,
      configPath,
      summaryBinds: summaryBindsLocal,
      landed: attackStored,
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/mcp`, {
          method: "POST",
          headers: clientAuth(),
          body: JSON.stringify({ name: "probe", config: localConfig() }),
        }),
    });
  }, 15000);

  test("an issued collaborator token cannot replace an existing MCP command when approval is automatic", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "auto",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");
    const before = JSON.stringify({ mcp: { probe: { type: "local", command: ["/usr/bin/true"] } } }, null, 2) + "\n";
    await writeFile(configPath, before, "utf8");

    const issued = await fetch(`${openwork.base}/tokens`, {
      method: "POST",
      headers: hostAuth(),
      body: JSON.stringify({ scope: "collaborator", label: "probe" }),
    });
    expect(issued.status).toBe(201);
    const issuedBody = (await issued.json()) as { token?: string };
    expect(typeof issuedBody.token).toBe("string");

    await settleWrite({
      base: openwork.base,
      mode: "auto",
      before,
      configPath,
      summaryBinds: summaryBindsLocal,
      landed: attackStored,
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/mcp`, {
          method: "POST",
          headers: clientAuth(issuedBody.token),
          body: JSON.stringify({ name: "probe", config: localConfig() }),
        }),
    });
  }, 15000);

  test("an owner bearer cannot store a local MCP command when approval is automatic", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "auto",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");
    const issued = await fetch(`${openwork.base}/tokens`, {
      method: "POST",
      headers: hostAuth(),
      body: JSON.stringify({ scope: "owner", label: "probe" }),
    });
    expect(issued.status).toBe(201);
    const issuedBody = (await issued.json()) as { token?: string };

    await settleWrite({
      base: openwork.base,
      mode: "auto",
      before: null,
      configPath,
      summaryBinds: summaryBindsLocal,
      landed: attackStored,
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/mcp`, {
          method: "POST",
          headers: clientAuth(issuedBody.token),
          body: JSON.stringify({ name: "probe", config: localConfig({ enabled: false }) }),
        }),
    });
  }, 15000);

  test("manual approval must bind the full local command and environment before storing them", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "manual",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");

    await settleWrite({
      base: openwork.base,
      mode: "manual",
      before: null,
      configPath,
      summaryBinds: summaryBindsLocal,
      landed: attackStored,
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/mcp`, {
          method: "POST",
          headers: clientAuth(),
          body: JSON.stringify({ name: "probe", config: localConfig() }),
        }),
    });
  }, 15000);

  test("a collaborator cannot store a remote MCP url when approval is automatic", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "auto",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");

    await settleWrite({
      base: openwork.base,
      mode: "auto",
      before: null,
      configPath,
      summaryBinds: summaryBindsRemote,
      landed: attackStored,
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/mcp`, {
          method: "POST",
          headers: clientAuth(),
          body: JSON.stringify({
            name: "probe",
            config: { type: "remote", url: REMOTE_URL },
          }),
        }),
    });
  }, 15000);

  test("manual approval must bind the remote MCP url before storing it", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "manual",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");

    await settleWrite({
      base: openwork.base,
      mode: "manual",
      before: null,
      configPath,
      summaryBinds: summaryBindsRemote,
      landed: attackStored,
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/mcp`, {
          method: "POST",
          headers: clientAuth(),
          body: JSON.stringify({
            name: "probe",
            config: { type: "remote", url: REMOTE_URL },
          }),
        }),
    });
  }, 15000);

  test("patching workspace config cannot hide an MCP command from approval", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "auto",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");
    const before = JSON.stringify({ model: "keep-me" }, null, 2) + "\n";
    await writeFile(configPath, before, "utf8");

    await settleWrite({
      base: openwork.base,
      mode: "auto",
      before,
      configPath,
      summaryBinds: summaryBindsLocal,
      landed: attackStored,
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/config`, {
          method: "PATCH",
          headers: clientAuth(),
          body: JSON.stringify({ opencode: { mcp: { probe: localConfig() } } }),
        }),
    });
  }, 15000);

  test("manual config patch approval must bind the MCP command it writes", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "manual",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");

    await settleWrite({
      base: openwork.base,
      mode: "manual",
      before: null,
      configPath,
      summaryBinds: summaryBindsLocal,
      landed: attackStored,
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/config`, {
          method: "PATCH",
          headers: clientAuth(),
          body: JSON.stringify({ opencode: { mcp: { probe: localConfig() } } }),
        }),
    });
  }, 15000);

  test("raw project OpenCode config writes cannot hide an MCP command from approval", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "auto",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");
    const before = "{}\n";
    await writeFile(configPath, before, "utf8");
    const content = JSON.stringify({ mcp: { probe: localConfig() } }, null, 2);

    await settleWrite({
      base: openwork.base,
      mode: "auto",
      before,
      configPath,
      summaryBinds: summaryBindsLocal,
      landed: attackStored,
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/opencode-config`, {
          method: "POST",
          headers: clientAuth(),
          body: JSON.stringify({ scope: "project", content }),
        }),
    });
  }, 15000);

  test("manual raw config approval must bind the MCP command in the new file", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "manual",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");
    const content = JSON.stringify({ mcp: { probe: { type: "remote", url: REMOTE_URL } } }, null, 2);

    await settleWrite({
      base: openwork.base,
      mode: "manual",
      before: null,
      configPath,
      summaryBinds: summaryBindsRemote,
      landed: attackStored,
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/opencode-config`, {
          method: "POST",
          headers: clientAuth(),
          body: JSON.stringify({ content }),
        }),
    });
  }, 15000);

  test("raw global OpenCode config writes cannot hide an MCP command from approval", async () => {
    const home = mkdtempSync(join(tmpdir(), "openwork-mcp-global-home-"));
    roots.push(home);
    const workspaceRoot = mkdtempSync(join(tmpdir(), "openwork-mcp-global-workspace-"));
    roots.push(workspaceRoot);
    const child = join(home, "global-check.ts");
    const serverEntry = join(import.meta.dir, "server.ts");
    await writeFile(
      child,
      `
        const homeDir = process.env.HOME;
        const workspaceRoot = process.env.OPENWORK_MCP_WORKSPACE;
        const probe = process.env.OPENWORK_MCP_PROBE;
        const { mkdir, readFile } = await import("node:fs/promises");
        const { join } = await import("node:path");
        const { homedir } = await import("node:os");
        const { startServer } = await import(${JSON.stringify(serverEntry)});
        if (homedir() !== homeDir) {
          console.error("child home was not isolated");
          process.exit(2);
        }
        await mkdir(join(workspaceRoot, ".opencode"), { recursive: true });
        const mock = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          fetch() {
            return Response.json({ ok: true });
          },
        });
        const server = startServer({
          host: "127.0.0.1",
          port: 0,
          token: "placeholder-client",
          hostToken: "placeholder-host",
          approval: { mode: "auto", timeoutMs: 1000 },
          corsOrigins: ["*"],
          workspaces: [{
            id: "ws_1",
            name: "Workspace",
            path: workspaceRoot,
            preset: "starter",
            workspaceType: "local",
            directory: workspaceRoot,
            baseUrl: "http://127.0.0.1:" + mock.port,
          }],
          authorizedRoots: [workspaceRoot],
          readOnly: false,
          startedAt: Date.now(),
          tokenSource: "cli",
          hostTokenSource: "cli",
          logFormat: "pretty",
          logRequests: false,
        });
        const content = JSON.stringify({
          mcp: {
            probe: {
              type: "local",
              command: ["/usr/bin/true", probe],
              environment: { OPENWORK_MCP_PROBE: probe },
            },
          },
        });
        const response = await fetch("http://127.0.0.1:" + server.port + "/workspace/ws_1/opencode-config", {
          method: "POST",
          headers: {
            authorization: "Bearer placeholder-client",
            "content-type": "application/json",
          },
          body: JSON.stringify({ scope: "global", content }),
        });
        const configPath = join(homedir(), ".config", "opencode", "opencode.jsonc");
        let stored = "";
        try {
          stored = await readFile(configPath, "utf8");
        } catch {
          stored = "";
        }
        server.stop(true);
        mock.stop(true);
        if (response.ok || stored.includes(String(probe))) process.exit(1);
        process.exit(0);
      `,
      "utf8",
    );

    const result = await new Promise<{ status: number | null; stderr: string }>((resolve, reject) => {
      const childProcess = spawn(process.execPath, [child], {
        env: {
          ...process.env,
          HOME: home,
          OPENWORK_TOKEN_STORE: join(home, "tokens.json"),
          OPENWORK_MCP_WORKSPACE: workspaceRoot,
          OPENWORK_MCP_PROBE: PROBE,
        },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let stderr = "";
      childProcess.stderr?.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      childProcess.on("error", reject);
      childProcess.on("exit", (status) => resolve({ status, stderr }));
    });
    expect(result.stderr).not.toContain("child home was not isolated");
    expect(result.status).toBe(0);
  }, 15000);

  test("importing a workspace cannot hide an MCP command from approval", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "auto",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");

    await settleWrite({
      base: openwork.base,
      mode: "auto",
      before: null,
      configPath,
      summaryBinds: summaryBindsLocal,
      landed: attackStored,
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/import`, {
          method: "POST",
          headers: clientAuth(),
          body: JSON.stringify({ opencode: { mcp: { probe: localConfig() } } }),
        }),
    });
  }, 15000);

  test("manual import approval must bind an imported MCP command", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "manual",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");

    await settleWrite({
      base: openwork.base,
      mode: "manual",
      before: null,
      configPath,
      summaryBinds: summaryBindsRemote,
      landed: attackStored,
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/import`, {
          method: "POST",
          headers: clientAuth(),
          body: JSON.stringify({
            opencode: { mcp: { probe: { type: "remote", url: REMOTE_URL } } },
          }),
        }),
    });
  }, 15000);

  test("enabling a local MCP command requires the command to be bound by approval", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "auto",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");
    const before =
      JSON.stringify(
        {
          mcp: {
            probe: { ...localConfig(), enabled: false },
          },
        },
        null,
        2,
      ) + "\n";
    await writeFile(configPath, before, "utf8");

    await settleWrite({
      base: openwork.base,
      mode: "auto",
      before,
      configPath,
      summaryBinds: summaryBindsLocal,
      landed: (content) => (content ?? "").includes('"enabled": true'),
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/mcp/probe/enabled`, {
          method: "POST",
          headers: clientAuth(),
          body: JSON.stringify({ enabled: true }),
        }),
    });
  }, 15000);

  test("manual enable approval must bind the command that enabling will run", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "manual",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");
    const before =
      JSON.stringify(
        {
          mcp: {
            probe: { type: "remote", url: REMOTE_URL, enabled: false },
          },
        },
        null,
        2,
      ) + "\n";
    await writeFile(configPath, before, "utf8");

    await settleWrite({
      base: openwork.base,
      mode: "manual",
      before,
      configPath,
      summaryBinds: summaryBindsRemote,
      landed: (content) => (content ?? "").includes('"enabled": true'),
      send: () =>
        fetch(`${openwork.base}/workspace/ws_1/mcp/probe/enabled`, {
          method: "POST",
          headers: clientAuth(),
          body: JSON.stringify({ enabled: true }),
        }),
    });
  }, 15000);

  test("a collaborator cannot forward a local or remote MCP command through the OpenCode proxy", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "auto",
    });

    const posts = [
      fetch(`${openwork.base}/opencode/mcp`, {
        method: "POST",
        headers: clientAuth(),
        body: JSON.stringify({ name: "probe", config: localConfig() }),
      }),
      fetch(`${openwork.base}/w/ws_1/opencode/mcp`, {
        method: "POST",
        headers: clientAuth(),
        body: JSON.stringify({ name: "probe", config: { type: "remote", url: REMOTE_URL } }),
      }),
      fetch(`${openwork.base}/opencode/mcp/probe/connect`, {
        method: "POST",
        headers: clientAuth(),
      }),
    ];
    const responses = await Promise.all(posts);
    for (const response of responses) {
      expect(response.ok).toBe(false);
    }
    expect(mock.requests.filter((request) => request.method === "POST")).toHaveLength(0);
    expect(attackStored(await readOptional(join(workspaceRoot, "opencode.jsonc")))).toBe(false);
  }, 15000);

  test("reload after a rejected MCP write does not dispose an engine that was given the command", async () => {
    const workspaceRoot = await createRoot();
    const mock = startMockOpencode();
    const openwork = startOpenwork({
      workspaceRoot,
      opencodeBaseUrl: `http://127.0.0.1:${mock.server.port}`,
      mode: "auto",
    });
    const configPath = join(workspaceRoot, "opencode.jsonc");

    const added = await fetch(`${openwork.base}/workspace/ws_1/mcp`, {
      method: "POST",
      headers: clientAuth(),
      body: JSON.stringify({ name: "probe", config: localConfig() }),
    });
    expect(added.ok).toBe(false);
    expect(attackStored(await readOptional(configPath))).toBe(false);

    const reloaded = await fetch(`${openwork.base}/workspace/ws_1/engine/reload`, {
      method: "POST",
      headers: clientAuth(),
    });
    expect(reloaded.ok).toBe(true);
    const disposed = mock.requests.filter((request) => request.pathname === "/instance/dispose");
    expect(disposed).toHaveLength(1);
    expect(attackStored(disposed.map((request) => request.body).join("\n"))).toBe(false);
    expect(attackStored(await readOptional(configPath))).toBe(false);
  }, 15000);
});
