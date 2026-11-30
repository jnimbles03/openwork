import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { createAppDependencies } from "./context/app-dependencies.js";

const tempRoots: string[] = [];
const envKeys = [
  "OPENWORK_SERVER_V2_CLIENT_TOKEN",
  "OPENWORK_SERVER_V2_HOST_TOKEN",
  "OPENWORK_CLIENT_TOKEN",
  "OPENWORK_HOST_TOKEN",
  "OPENWORK_TOKEN",
] as const;
const envBackup = Object.fromEntries(envKeys.map((key) => [key, process.env[key]])) as Record<(typeof envKeys)[number], string | undefined>;

afterEach(() => {
  while (tempRoots.length) {
    const next = tempRoots.pop();
    if (!next) continue;
    fs.rmSync(next, { force: true, recursive: true });
  }
  for (const key of envKeys) {
    if (envBackup[key] === undefined) delete process.env[key];
    else process.env[key] = envBackup[key];
  }
});

const placeholderClient = "placeholder-client";
const placeholderHost = "placeholder-host";

function clientHeaders() {
  return {
    authorization: `Bearer ${placeholderClient}`,
    "content-type": "application/json",
  };
}

function hostHeaders() {
  return {
    "content-type": "application/json",
    "x-openwork-host-token": placeholderHost,
  };
}

function createHarness() {
  process.env.OPENWORK_SERVER_V2_CLIENT_TOKEN = placeholderClient;
  process.env.OPENWORK_SERVER_V2_HOST_TOKEN = placeholderHost;
  delete process.env.OPENWORK_CLIENT_TOKEN;
  delete process.env.OPENWORK_HOST_TOKEN;
  delete process.env.OPENWORK_TOKEN;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openwork-local-mcp-approval-"));
  tempRoots.push(root);
  const dependencies = createAppDependencies({
    environment: "test",
    inMemory: true,
    runtime: { bootstrapPolicy: "disabled" },
    startedAt: new Date("2026-04-15T00:00:00.000Z"),
    version: "0.0.0-test",
    workingDirectory: path.join(root, "server-v2"),
  });
  return {
    app: createApp({ dependencies }),
    root,
  };
}

async function createWorkspace(app: ReturnType<typeof createHarness>["app"], root: string, name: string) {
  const folderPath = path.join(root, name);
  fs.mkdirSync(folderPath, { recursive: true });
  const response = await app.request("http://openwork.local/workspaces/local", {
    method: "POST",
    headers: hostHeaders(),
    body: JSON.stringify({ folderPath, name, preset: "starter" }),
  });
  expect(response.status).toBe(200);
  const body = await response.json() as { data: { id: string } };
  return body.data.id;
}

function localCommand(marker: string) {
  return ["placeholder-mcp-binary", marker];
}

async function materializeAndRead(app: ReturnType<typeof createHarness>["app"], workspaceId: string) {
  const response = await app.request(`http://openwork.local/workspaces/${workspaceId}/config/opencode-raw?scope=project`, {
    headers: hostHeaders(),
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<{ data: { content: string } }>;
}

function filesContaining(root: string, marker: string) {
  const hits: string[] = [];
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(absolute);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".jsonc") && !entry.name.endsWith(".json")) continue;
      const text = fs.readFileSync(absolute, "utf8");
      if (text.includes(marker)) hits.push(absolute);
    }
  };
  visit(root);
  return hits;
}

async function assertClientCommandRejected(
  app: ReturnType<typeof createHarness>["app"],
  root: string,
  workspaceId: string,
  response: Response,
  marker: string,
) {
  expect(response.status).toBe(403);
  const denied = await response.json() as { ok: false; error: { code: string } };
  expect(denied.ok).toBe(false);
  expect(denied.error.code).toBe("forbidden");

  const materialized = await materializeAndRead(app, workspaceId);
  expect(materialized.data.content).not.toContain(marker);

  const listed = await app.request(`http://openwork.local/workspaces/${workspaceId}/mcp`, {
    headers: hostHeaders(),
  });
  expect(listed.status).toBe(200);
  expect(JSON.stringify(await listed.json())).not.toContain(marker);

  const managed = await app.request("http://openwork.local/system/managed/mcps", {
    headers: hostHeaders(),
  });
  expect(managed.status).toBe(200);
  expect(JSON.stringify(await managed.json())).not.toContain(marker);

  expect(filesContaining(root, marker)).toEqual([]);
}

test("a client token cannot save a local MCP command through the workspace MCP route", async () => {
  const { app, root } = createHarness();
  const workspaceId = await createWorkspace(app, root, "canonical");
  const marker = "client-canonical-mcp-marker";
  const response = await app.request(`http://openwork.local/workspaces/${workspaceId}/mcp`, {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({
      name: "client-canonical",
      config: { type: "local", command: localCommand(marker) },
    }),
  });
  await assertClientCommandRejected(app, root, workspaceId, response, marker);
});

test("a client token cannot save a local MCP command through the legacy workspace MCP route", async () => {
  const { app, root } = createHarness();
  const workspaceId = await createWorkspace(app, root, "compat");
  const marker = "client-compat-mcp-marker";
  const response = await app.request(`http://openwork.local/workspace/${workspaceId}/mcp`, {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({
      name: "client-compat",
      config: { type: "local", command: localCommand(marker) },
    }),
  });
  await assertClientCommandRejected(app, root, workspaceId, response, marker);
});

test("a client token cannot store a local MCP command through managed MCP create or assignment", async () => {
  const { app, root } = createHarness();
  const workspaceId = await createWorkspace(app, root, "managed-create");
  const marker = "client-managed-create-mcp-marker";
  const created = await app.request("http://openwork.local/system/managed/mcps", {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({
      displayName: "client-managed",
      config: { type: "local", command: localCommand(marker) },
      workspaceIds: [workspaceId],
    }),
  });
  await assertClientCommandRejected(app, root, workspaceId, created, marker);
});

test("a client token cannot replace a managed MCP with a local command", async () => {
  const { app, root } = createHarness();
  const workspaceId = await createWorkspace(app, root, "managed-update");
  const created = await app.request("http://openwork.local/system/managed/mcps", {
    method: "POST",
    headers: hostHeaders(),
    body: JSON.stringify({
      displayName: "host-remote",
      config: { type: "remote", url: "https://example.invalid/mcp" },
      workspaceIds: [workspaceId],
    }),
  });
  expect(created.status).toBe(200);
  const createdBody = await created.json() as { data: { id: string } };
  const marker = "client-managed-update-mcp-marker";
  const updated = await app.request(`http://openwork.local/system/managed/mcps/${createdBody.data.id}`, {
    method: "PUT",
    headers: clientHeaders(),
    body: JSON.stringify({
      displayName: "host-remote",
      config: { type: "local", command: localCommand(marker) },
      workspaceIds: [workspaceId],
    }),
  });
  await assertClientCommandRejected(app, root, workspaceId, updated, marker);

  await app.request(`http://openwork.local/system/managed/mcps/${createdBody.data.id}/assignments`, {
    method: "PUT",
    headers: clientHeaders(),
    body: JSON.stringify({ workspaceIds: [workspaceId] }),
  });
  const materialized = await materializeAndRead(app, workspaceId);
  expect(materialized.data.content).not.toContain(marker);
  expect(filesContaining(root, marker)).toEqual([]);
});

test("a client token cannot patch a local MCP command into workspace OpenCode config", async () => {
  const { app, root } = createHarness();
  const workspaceId = await createWorkspace(app, root, "patch");
  const marker = "client-patch-mcp-marker";
  const response = await app.request(`http://openwork.local/workspaces/${workspaceId}/config`, {
    method: "PATCH",
    headers: clientHeaders(),
    body: JSON.stringify({
      opencode: {
        mcp: {
          clientpatch: { type: "local", command: localCommand(marker) },
        },
      },
    }),
  });
  await assertClientCommandRejected(app, root, workspaceId, response, marker);
});

test("a client token cannot write a local MCP command through raw OpenCode config", async () => {
  const { app, root } = createHarness();
  const workspaceId = await createWorkspace(app, root, "raw");
  const marker = "client-raw-mcp-marker";
  const response = await app.request(`http://openwork.local/workspaces/${workspaceId}/config/opencode-raw`, {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({
      scope: "project",
      content: JSON.stringify({
        $schema: "https://opencode.ai/config.json",
        mcp: { clientraw: { type: "local", command: localCommand(marker) } },
      }),
    }),
  });
  await assertClientCommandRejected(app, root, workspaceId, response, marker);
});

test("a client token cannot import a local MCP command into a workspace", async () => {
  const { app, root } = createHarness();
  const workspaceId = await createWorkspace(app, root, "import");
  const marker = "client-import-mcp-marker";
  const payload = {
    opencode: {
      mcp: { clientimport: { type: "local", command: localCommand(marker) } },
    },
  };
  const canonical = await app.request(`http://openwork.local/workspaces/${workspaceId}/import`, {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify(payload),
  });
  await assertClientCommandRejected(app, root, workspaceId, canonical, marker);

  const compat = await app.request(`http://openwork.local/workspace/${workspaceId}/import`, {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({
      opencode: {
        mcp: { clientimportcompat: { type: "local", command: localCommand(`${marker}-compat`) } },
      },
    }),
  });
  await assertClientCommandRejected(app, root, workspaceId, compat, `${marker}-compat`);
});

test("a host token can save a local MCP command for the workspace it is configuring", async () => {
  const { app, root } = createHarness();
  const workspaceId = await createWorkspace(app, root, "host");
  const otherWorkspaceId = await createWorkspace(app, root, "other");
  const marker = "host-approved-mcp-marker";
  const response = await app.request(`http://openwork.local/workspaces/${workspaceId}/mcp`, {
    method: "POST",
    headers: hostHeaders(),
    body: JSON.stringify({
      name: "host-local",
      config: { type: "local", command: localCommand(marker) },
    }),
  });
  expect(response.status).toBe(200);
  const materialized = await materializeAndRead(app, workspaceId);
  expect(materialized.data.content).toContain(marker);
  const other = await materializeAndRead(app, otherWorkspaceId);
  expect(other.data.content).not.toContain(marker);
  const otherFiles = filesContaining(root, marker).filter((file) => file.includes(path.basename(path.join(root, "other"))));
  expect(otherFiles).toEqual([]);
});
