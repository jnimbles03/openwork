import { afterEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createOpenCodeSessionBackend } from "./adapters/sessions/opencode-backend.js";
import { createApp } from "./app.js";
import { createAppDependencies, type AppDependencies } from "./context/app-dependencies.js";

const CLIENT_TOKEN = "client-token-placeholder";
const HOST_TOKEN = "host-token-placeholder";
const TOKEN_ENV_KEYS = [
  "OPENWORK_SERVER_V2_CLIENT_TOKEN",
  "OPENWORK_SERVER_V2_HOST_TOKEN",
  "OPENWORK_CLIENT_TOKEN",
  "OPENWORK_HOST_TOKEN",
  "OPENWORK_TOKEN",
] as const;

const tempRoots: string[] = [];

afterEach(() => {
  while (tempRoots.length) {
    const next = tempRoots.pop();
    if (!next) continue;
    fs.rmSync(next, { force: true, recursive: true });
  }
});

function createTempRoot(label: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`));
  tempRoots.push(root);
  return root;
}

function createTestApp(label: string) {
  const previous = new Map(TOKEN_ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.OPENWORK_SERVER_V2_CLIENT_TOKEN = CLIENT_TOKEN;
  process.env.OPENWORK_SERVER_V2_HOST_TOKEN = HOST_TOKEN;
  delete process.env.OPENWORK_CLIENT_TOKEN;
  delete process.env.OPENWORK_HOST_TOKEN;
  delete process.env.OPENWORK_TOKEN;
  try {
    const root = createTempRoot(label);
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
      dependencies,
      root,
    };
  } finally {
    for (const key of TOKEN_ENV_KEYS) {
      const value = previous.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function clientHeaders() {
  return {
    Authorization: `Bearer ${CLIENT_TOKEN}`,
    "Content-Type": "application/json",
  };
}

function hostHeaders() {
  return {
    "Content-Type": "application/json",
    "X-OpenWork-Host-Token": HOST_TOKEN,
  };
}

async function createWorkspace(app: ReturnType<typeof createApp>, root: string, name: string) {
  const folderPath = path.join(root, name);
  const response = await app.request("http://openwork.local/workspaces/local", {
    method: "POST",
    headers: hostHeaders(),
    body: JSON.stringify({ folderPath, name, preset: "starter" }),
  });
  expect(response.status).toBe(200);
  const body = await response.json() as { data: { id: string } };
  return { folderPath, workspaceId: body.data.id };
}

function readPluginSpecs(filePath: string | null | undefined) {
  if (!filePath || !fs.existsSync(filePath)) {
    return [] as string[];
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as { plugin?: unknown };
  if (typeof parsed.plugin === "string") {
    return [parsed.plugin];
  }
  if (Array.isArray(parsed.plugin)) {
    return parsed.plugin.filter((item): item is string => typeof item === "string");
  }
  return [];
}

function storedPluginSpecs(dependencies: AppDependencies) {
  return dependencies.persistence.repositories.plugins.list().flatMap((item) => {
    const config = item.config as { spec?: unknown };
    return typeof config.spec === "string" ? [config.spec] : [];
  });
}

function materializedPluginSpecs(dependencies: AppDependencies, workspaceId: string) {
  const snapshot = dependencies.services.config.ensureWorkspaceConfig(workspaceId);
  return {
    compatibility: readPluginSpecs(snapshot.materialized.compatibilityOpencodePath),
    config: readPluginSpecs(snapshot.materialized.configOpencodePath),
    dataDir: snapshot.materialized.compatibilityOpencodePath
      ? path.dirname(snapshot.materialized.compatibilityOpencodePath)
      : null,
  };
}

function captureWritesContaining(spec: string) {
  const hits: string[] = [];
  const original = fs.writeFileSync.bind(fs);
  const spy = spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
    const text = typeof data === "string" ? data : Buffer.isBuffer(data) ? data.toString("utf8") : "";
    if (text.includes(spec)) {
      hits.push(String(file));
    }
    return original(file, data, options);
  });
  return {
    hits,
    restore() {
      spy.mockRestore();
    },
  };
}

async function expectClientRejected(response: Response, dependencies: AppDependencies, workspaceIds: string[], spec: string, writes: string[]) {
  expect(response.status).toBe(403);
  const body = await response.json() as { code?: string };
  expect(body.code).toBe("forbidden");
  expect(writes).toEqual([]);
  expect(storedPluginSpecs(dependencies)).not.toContain(spec);
  for (const workspaceId of workspaceIds) {
    const materialized = materializedPluginSpecs(dependencies, workspaceId);
    expect(materialized.compatibility).not.toContain(spec);
    expect(materialized.config).not.toContain(spec);
  }
}

test("a client token is not host scope", async () => {
  const { app, root } = createTestApp("openwork-plugin-auth-boundary");
  const response = await app.request("http://openwork.local/workspaces/local", {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({ folderPath: path.join(root, "denied"), name: "Denied", preset: "starter" }),
  });
  expect(response.status).toBe(403);
  expect(fs.existsSync(path.join(root, "denied"))).toBe(false);
});

test("an anonymous caller cannot add a workspace plugin when tokens are configured", async () => {
  const { app, dependencies, root } = createTestApp("openwork-plugin-anonymous");
  const workspace = await createWorkspace(app, root, "workspace");
  const spec = "attacker-plugin-anonymous";
  const response = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/plugins`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ spec }),
  });
  expect(response.status).toBe(401);
  expect(storedPluginSpecs(dependencies)).not.toContain(spec);
  const materialized = materializedPluginSpecs(dependencies, workspace.workspaceId);
  expect(materialized.compatibility).not.toContain(spec);
});

test("the host token can add a plugin and the client token cannot", async () => {
  const { app, dependencies, root } = createTestApp("openwork-plugin-workspace-post");
  const workspace = await createWorkspace(app, root, "workspace");
  const other = await createWorkspace(app, root, "other");
  const spec = "attacker-plugin-workspace-post";
  const writes = captureWritesContaining(spec);
  const clientResponse = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/plugins`, {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({ spec }),
  });
  writes.restore();
  await expectClientRejected(clientResponse, dependencies, [workspace.workspaceId, other.workspaceId], spec, writes.hits);

  const hostResponse = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/plugins`, {
    method: "POST",
    headers: hostHeaders(),
    body: JSON.stringify({ spec }),
  });
  expect(hostResponse.status).toBe(200);
  const hostBody = await hostResponse.json() as { data: { items: Array<{ spec: string }> } };
  expect(hostBody.data.items.map((item) => item.spec)).toContain(spec);
  const materialized = materializedPluginSpecs(dependencies, workspace.workspaceId);
  expect(materialized.compatibility).toContain(spec);
  expect(materialized.config).toContain(spec);
  expect(materialized.dataDir).toBe(workspace.folderPath);
  const otherMaterialized = materializedPluginSpecs(dependencies, other.workspaceId);
  expect(otherMaterialized.compatibility).not.toContain(spec);
  expect(otherMaterialized.config).not.toContain(spec);

  const seen: Array<{ directory: string | null; url: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    seen.push({ directory: headers.get("x-opencode-directory"), url });
    return new Response(JSON.stringify({ id: "ses_test", title: "test" }), {
      headers: { "Content-Type": "application/json" },
      status: 200,
    });
  }) as typeof fetch;
  try {
    const backend = createOpenCodeSessionBackend({
      baseUrl: "http://127.0.0.1:9",
      directory: materialized.dataDir,
    });
    await backend.createSession({});
  } finally {
    globalThis.fetch = originalFetch;
  }
  expect(seen).toHaveLength(1);
  expect(seen[0]?.directory).toBe(workspace.folderPath);
  expect(seen[0]?.url).toContain("/session");
});

test("the compatibility plugin route also requires the host token", async () => {
  const { app, dependencies, root } = createTestApp("openwork-plugin-compat");
  const workspace = await createWorkspace(app, root, "workspace");
  const spec = "attacker-plugin-compat";
  const writes = captureWritesContaining(spec);
  const response = await app.request(`http://openwork.local/workspace/${workspace.workspaceId}/plugins`, {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({ spec }),
  });
  writes.restore();
  await expectClientRejected(response, dependencies, [workspace.workspaceId], spec, writes.hits);
});

test("creating and assigning a managed plugin requires the host token", async () => {
  const { app, dependencies, root } = createTestApp("openwork-plugin-managed");
  const workspace = await createWorkspace(app, root, "workspace");
  const other = await createWorkspace(app, root, "other");
  const spec = "attacker-plugin-managed";
  const writes = captureWritesContaining(spec);
  const created = await app.request("http://openwork.local/system/managed/plugins", {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({
      config: { spec },
      displayName: spec,
      key: spec,
      workspaceIds: [workspace.workspaceId],
    }),
  });
  writes.restore();
  await expectClientRejected(created, dependencies, [workspace.workspaceId, other.workspaceId], spec, writes.hits);

  const hostCreated = await app.request("http://openwork.local/system/managed/plugins", {
    method: "POST",
    headers: hostHeaders(),
    body: JSON.stringify({
      config: { spec },
      displayName: spec,
      key: spec,
    }),
  });
  expect(hostCreated.status).toBe(200);
  const createdBody = await hostCreated.json() as { data: { id: string; workspaceIds: string[] } };
  expect(createdBody.data.workspaceIds).toEqual([]);

  const clientAssign = await app.request(`http://openwork.local/system/managed/plugins/${createdBody.data.id}/assignments`, {
    method: "PUT",
    headers: clientHeaders(),
    body: JSON.stringify({ workspaceIds: [other.workspaceId] }),
  });
  expect(clientAssign.status).toBe(403);
  expect(materializedPluginSpecs(dependencies, other.workspaceId).compatibility).not.toContain(spec);
  expect(materializedPluginSpecs(dependencies, workspace.workspaceId).compatibility).not.toContain(spec);

  const hostAssign = await app.request(`http://openwork.local/system/managed/plugins/${createdBody.data.id}/assignments`, {
    method: "PUT",
    headers: hostHeaders(),
    body: JSON.stringify({ workspaceIds: [workspace.workspaceId] }),
  });
  expect(hostAssign.status).toBe(200);
  const assigned = materializedPluginSpecs(dependencies, workspace.workspaceId);
  expect(assigned.compatibility).toContain(spec);
  expect(materializedPluginSpecs(dependencies, other.workspaceId).compatibility).not.toContain(spec);
});

test("updating a managed plugin spec requires the host token and keeps the authorized spec", async () => {
  const { app, dependencies, root } = createTestApp("openwork-plugin-update");
  const workspace = await createWorkspace(app, root, "workspace");
  const originalSpec = "host-plugin-original";
  const replacement = "attacker-plugin-replacement";
  const hostCreated = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/plugins`, {
    method: "POST",
    headers: hostHeaders(),
    body: JSON.stringify({ spec: originalSpec }),
  });
  expect(hostCreated.status).toBe(200);
  const listed = await app.request("http://openwork.local/system/managed/plugins", {
    headers: hostHeaders(),
  });
  const items = ((await listed.json()) as { data: { items: Array<{ config: { spec?: string }; id: string }> } }).data.items;
  const existing = items.find((item) => item.config.spec === originalSpec);
  expect(existing?.id).toBeTruthy();

  const writes = captureWritesContaining(replacement);
  const updated = await app.request(`http://openwork.local/system/managed/plugins/${existing!.id}`, {
    method: "PUT",
    headers: clientHeaders(),
    body: JSON.stringify({
      config: { spec: replacement },
      displayName: replacement,
      workspaceIds: [workspace.workspaceId],
    }),
  });
  writes.restore();
  expect(updated.status).toBe(403);
  expect(writes.hits).toEqual([]);
  expect(storedPluginSpecs(dependencies)).not.toContain(replacement);
  expect(storedPluginSpecs(dependencies)).toContain(originalSpec);
  const materialized = materializedPluginSpecs(dependencies, workspace.workspaceId);
  expect(materialized.compatibility).toContain(originalSpec);
  expect(materialized.compatibility).not.toContain(replacement);
});

test("patching and writing raw OpenCode config cannot install a plugin with the client token", async () => {
  const { app, dependencies, root } = createTestApp("openwork-plugin-config");
  const workspace = await createWorkspace(app, root, "workspace");
  const patchedSpec = "attacker-plugin-patch";
  const rawSpec = "attacker-plugin-raw";

  const patchWrites = captureWritesContaining(patchedSpec);
  const patched = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/config`, {
    method: "PATCH",
    headers: clientHeaders(),
    body: JSON.stringify({ opencode: { plugin: [patchedSpec] } }),
  });
  patchWrites.restore();
  await expectClientRejected(patched, dependencies, [workspace.workspaceId], patchedSpec, patchWrites.hits);

  const rawWrites = captureWritesContaining(rawSpec);
  const raw = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/config/opencode-raw`, {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({ content: JSON.stringify({ plugin: [rawSpec] }), scope: "project" }),
  });
  rawWrites.restore();
  await expectClientRejected(raw, dependencies, [workspace.workspaceId], rawSpec, rawWrites.hits);

  const hostRaw = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/config/opencode-raw`, {
    method: "POST",
    headers: hostHeaders(),
    body: JSON.stringify({ content: JSON.stringify({ plugin: [rawSpec] }), scope: "project" }),
  });
  expect(hostRaw.status).toBe(200);
  expect(materializedPluginSpecs(dependencies, workspace.workspaceId).compatibility).toContain(rawSpec);
});

test("importing a plugin spec or a project plugin file requires the host token", async () => {
  const { app, dependencies, root } = createTestApp("openwork-plugin-import");
  const workspace = await createWorkspace(app, root, "workspace");
  const spec = "attacker-plugin-import";
  const pluginFile = ".opencode/plugins/attacker-plugin.js";
  const marker = "attacker-plugin-file-marker";

  const specWrites = captureWritesContaining(spec);
  const importedSpec = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/import`, {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({ opencode: { plugin: [spec] } }),
  });
  specWrites.restore();
  await expectClientRejected(importedSpec, dependencies, [workspace.workspaceId], spec, specWrites.hits);

  const fileWrites = captureWritesContaining(marker);
  const importedFile = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/import`, {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({
      files: [{ content: `export const marker = ${JSON.stringify(marker)};\n`, path: pluginFile }],
    }),
  });
  fileWrites.restore();
  expect(importedFile.status).toBe(403);
  expect(fileWrites.hits).toEqual([]);
  expect(fs.existsSync(path.join(workspace.folderPath, pluginFile))).toBe(false);

  const hostImport = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/import`, {
    method: "POST",
    headers: hostHeaders(),
    body: JSON.stringify({ opencode: { plugin: [spec] } }),
  });
  expect(hostImport.status).toBe(200);
  expect(materializedPluginSpecs(dependencies, workspace.workspaceId).compatibility).toContain(spec);
});

test("a client file session cannot write a project plugin file", async () => {
  const { app, root } = createTestApp("openwork-plugin-file-session");
  const workspace = await createWorkspace(app, root, "workspace");
  const pluginFile = ".opencode/plugins/attacker-plugin.js";
  const marker = "attacker-plugin-file-session-marker";
  const session = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/file-sessions`, {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({ write: true }),
  });
  expect(session.status).toBe(200);
  const fileSessionId = ((await session.json()) as { data: { id: string } }).data.id;
  const writes = captureWritesContaining(marker);
  const written = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/file-sessions/${fileSessionId}/write-batch`, {
    method: "POST",
    headers: clientHeaders(),
    body: JSON.stringify({
      writes: [{
        contentBase64: Buffer.from(`export const marker = ${JSON.stringify(marker)};\n`).toString("base64"),
        path: pluginFile,
      }],
    }),
  });
  writes.restore();
  expect(written.status).toBe(403);
  expect(writes.hits).toEqual([]);
  expect(fs.existsSync(path.join(workspace.folderPath, pluginFile))).toBe(false);

  const hostSession = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/file-sessions`, {
    method: "POST",
    headers: hostHeaders(),
    body: JSON.stringify({ write: true }),
  });
  expect(hostSession.status).toBe(200);
  const hostSessionId = ((await hostSession.json()) as { data: { id: string } }).data.id;
  const hostWrite = await app.request(`http://openwork.local/workspaces/${workspace.workspaceId}/file-sessions/${hostSessionId}/write-batch`, {
    method: "POST",
    headers: hostHeaders(),
    body: JSON.stringify({
      writes: [{
        contentBase64: Buffer.from(`export const marker = ${JSON.stringify(marker)};\n`).toString("base64"),
        path: pluginFile,
      }],
    }),
  });
  expect(hostWrite.status).toBe(200);
  expect(fs.readFileSync(path.join(workspace.folderPath, pluginFile), "utf8")).toContain(marker);
});
