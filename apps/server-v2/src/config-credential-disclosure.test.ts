import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { createAppDependencies } from "./context/app-dependencies.js";

const CLIENT_TOKEN = "client-token";
const HOST_TOKEN = "host-token";
const PROVIDER_CREDENTIAL = "placeholder-provider-credential";
const PROVIDER_BASE_URL = "https://example.invalid/v1";

const tempRoots: string[] = [];
const previousEnv = {
  OPENWORK_CLIENT_TOKEN: process.env.OPENWORK_CLIENT_TOKEN,
  OPENWORK_HOST_TOKEN: process.env.OPENWORK_HOST_TOKEN,
  OPENWORK_SERVER_V2_CLIENT_TOKEN: process.env.OPENWORK_SERVER_V2_CLIENT_TOKEN,
  OPENWORK_SERVER_V2_HOST_TOKEN: process.env.OPENWORK_SERVER_V2_HOST_TOKEN,
  OPENWORK_TOKEN: process.env.OPENWORK_TOKEN,
};

afterEach(() => {
  restoreEnv();
  while (tempRoots.length) {
    const next = tempRoots.pop();
    if (!next) continue;
    fs.rmSync(next, { force: true, recursive: true });
  }
});

function restoreEnv() {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

function enableScopedTokens() {
  delete process.env.OPENWORK_CLIENT_TOKEN;
  delete process.env.OPENWORK_SERVER_V2_CLIENT_TOKEN;
  delete process.env.OPENWORK_SERVER_V2_HOST_TOKEN;
  process.env.OPENWORK_TOKEN = CLIENT_TOKEN;
  process.env.OPENWORK_HOST_TOKEN = HOST_TOKEN;
}

function createTempRoot(label: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-`));
  tempRoots.push(root);
  return root;
}

function createTestApp() {
  enableScopedTokens();
  const root = createTempRoot("openwork-server-v2-config-disclosure");
  const dependencies = createAppDependencies({
    environment: "test",
    inMemory: true,
    runtime: {
      bootstrapPolicy: "disabled",
    },
    startedAt: new Date("2026-04-14T00:00:00.000Z"),
    version: "0.0.0-test",
    workingDirectory: path.join(root, "server-v2"),
  });
  return {
    app: createApp({ dependencies }),
    dependencies,
    root,
  };
}

function clientHeaders(extra?: Record<string, string>) {
  return {
    Authorization: `Bearer ${CLIENT_TOKEN}`,
    ...extra,
  };
}

function hostHeaders(extra?: Record<string, string>) {
  return {
    "X-OpenWork-Host-Token": HOST_TOKEN,
    ...extra,
  };
}

function providerPatch() {
  return {
    opencode: {
      provider: {
        openai: {
          npm: "@ai-sdk/openai",
          options: {
            apiKey: PROVIDER_CREDENTIAL,
            baseURL: PROVIDER_BASE_URL,
          },
        },
      },
    },
  };
}

async function seedLocalWorkspace() {
  const context = createTestApp();
  const workspaceRoot = path.join(context.root, "workspace");
  const createdResponse = await context.app.request("http://openwork.local/workspaces/local", {
    method: "POST",
    headers: hostHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ folderPath: workspaceRoot, name: "Disclosure", preset: "starter" }),
  });
  const created = await createdResponse.json();
  expect(createdResponse.status).toBe(200);
  const workspaceId = created.data.id as string;

  const patchedResponse = await context.app.request(`http://openwork.local/workspaces/${workspaceId}/config`, {
    method: "PATCH",
    headers: hostHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify(providerPatch()),
  });
  const patched = await patchedResponse.json();
  expect(patchedResponse.status).toBe(200);
  expect(JSON.stringify(patched)).toContain(PROVIDER_CREDENTIAL);

  return { ...context, workspaceId, workspaceRoot };
}

function assertClientConfigHidesCredential(body: unknown) {
  const serialized = JSON.stringify(body);
  expect(serialized).not.toContain(PROVIDER_CREDENTIAL);
  expect(serialized).toContain(PROVIDER_BASE_URL);
}

test("a client token cannot read provider credentials from the workspace config snapshot", async () => {
  const { app, workspaceId } = await seedLocalWorkspace();

  const anonymous = await app.request(`http://openwork.local/workspaces/${workspaceId}/config`);
  expect(anonymous.status).toBe(401);

  const client = await app.request(`http://openwork.local/workspaces/${workspaceId}/config`, {
    headers: clientHeaders(),
  });
  const clientBody = await client.json();
  expect(client.status).toBe(200);
  assertClientConfigHidesCredential(clientBody);
  expect(clientBody.data.effective.opencode.provider.openai.options.baseURL).toBe(PROVIDER_BASE_URL);
  expect(clientBody.data.effective.opencode.provider.openai.options.apiKey).toBeUndefined();

  const host = await app.request(`http://openwork.local/workspaces/${workspaceId}/config`, {
    headers: hostHeaders(),
  });
  const hostBody = await host.json();
  expect(host.status).toBe(200);
  expect(hostBody.data.effective.opencode.provider.openai.options.apiKey).toBe(PROVIDER_CREDENTIAL);
});

test("a client token cannot read provider credentials from the raw project opencode config", async () => {
  const { app, workspaceId } = await seedLocalWorkspace();

  const globalRead = await app.request(`http://openwork.local/workspaces/${workspaceId}/config/opencode-raw?scope=global`, {
    headers: clientHeaders(),
  });
  const globalBody = await globalRead.json();
  expect(globalRead.status).toBe(200);
  expect(globalBody.data.content).not.toContain(PROVIDER_CREDENTIAL);

  for (const suffix of ["?scope=project", ""]) {
    const client = await app.request(`http://openwork.local/workspaces/${workspaceId}/config/opencode-raw${suffix}`, {
      headers: clientHeaders(),
    });
    const clientBody = await client.json();
    expect(client.status).toBe(200);
    expect(clientBody.data.content).not.toContain(PROVIDER_CREDENTIAL);
    expect(clientBody.data.content).toContain(PROVIDER_BASE_URL);
  }

  const host = await app.request(`http://openwork.local/workspaces/${workspaceId}/config/opencode-raw?scope=project`, {
    headers: hostHeaders(),
  });
  const hostBody = await host.json();
  expect(host.status).toBe(200);
  expect(hostBody.data.content).toContain(PROVIDER_CREDENTIAL);
});

test("a client token config patch response does not include an existing provider credential", async () => {
  const { app, workspaceId } = await seedLocalWorkspace();

  const client = await app.request(`http://openwork.local/workspaces/${workspaceId}/config`, {
    method: "PATCH",
    headers: clientHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ openwork: { reload: { auto: true } } }),
  });
  const clientBody = await client.json();
  expect(client.status).toBe(200);
  assertClientConfigHidesCredential(clientBody);
  expect(clientBody.data.stored.openwork.reload.auto).toBe(true);

  const host = await app.request(`http://openwork.local/workspaces/${workspaceId}/config`, {
    headers: hostHeaders(),
  });
  const hostBody = await host.json();
  expect(host.status).toBe(200);
  expect(hostBody.data.effective.opencode.provider.openai.options.apiKey).toBe(PROVIDER_CREDENTIAL);
});

test("a client token cannot read provider credentials from managed provider records", async () => {
  const { app, workspaceId } = await seedLocalWorkspace();

  const clientList = await app.request("http://openwork.local/system/managed/providerConfigs", {
    headers: clientHeaders(),
  });
  const clientListBody = await clientList.json();
  expect(clientList.status).toBe(200);
  assertClientConfigHidesCredential(clientListBody);
  const listed = clientListBody.data.items.find((item: { key?: string }) => item.key === "openai");
  expect(listed?.config?.options?.baseURL).toBe(PROVIDER_BASE_URL);
  expect(listed?.config?.options?.apiKey).toBeUndefined();

  const hostList = await app.request("http://openwork.local/system/managed/providerConfigs", {
    headers: hostHeaders(),
  });
  const hostListBody = await hostList.json();
  expect(hostList.status).toBe(200);
  const stored = hostListBody.data.items.find((item: { key?: string }) => item.key === "openai");
  expect(stored.config.options.apiKey).toBe(PROVIDER_CREDENTIAL);

  const renamed = await app.request(`http://openwork.local/system/managed/providerConfigs/${stored.id}`, {
    method: "PUT",
    headers: clientHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ displayName: "openai" }),
  });
  const renamedText = await renamed.text();
  expect(renamed.status).toBe(200);
  expect(renamedText).not.toContain(PROVIDER_CREDENTIAL);

  const reassigned = await app.request(`http://openwork.local/system/managed/providerConfigs/${stored.id}/assignments`, {
    method: "PUT",
    headers: clientHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ workspaceIds: [workspaceId] }),
  });
  const reassignedText = await reassigned.text();
  expect(reassigned.status).toBe(200);
  expect(reassignedText).not.toContain(PROVIDER_CREDENTIAL);

  const hostAfter = await app.request("http://openwork.local/system/managed/providerConfigs", {
    headers: hostHeaders(),
  });
  const hostAfterBody = await hostAfter.json();
  const stillStored = hostAfterBody.data.items.find((item: { id?: string }) => item.id === stored.id);
  expect(stillStored.config.options.apiKey).toBe(PROVIDER_CREDENTIAL);
});

test("a client file session cannot read the provider credential from the materialized project config", async () => {
  const { app, workspaceId } = await seedLocalWorkspace();

  async function readProjectConfig(headers: Record<string, string>) {
    const session = await app.request(`http://openwork.local/workspaces/${workspaceId}/file-sessions`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ write: false }),
    });
    const sessionBody = await session.json();
    expect(session.status).toBe(200);
    const read = await app.request(`http://openwork.local/workspaces/${workspaceId}/file-sessions/${sessionBody.data.id}/read-batch`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ paths: ["opencode.jsonc"] }),
    });
    const readBody = await read.json();
    expect(read.status).toBe(200);
    return readBody.data.items[0] as { contentBase64?: string; ok: boolean };
  }

  const clientItem = await readProjectConfig(clientHeaders());
  if (clientItem.ok) {
    const decoded = Buffer.from(clientItem.contentBase64 ?? "", "base64").toString("utf8");
    expect(decoded).not.toContain(PROVIDER_CREDENTIAL);
    expect(decoded).toContain(PROVIDER_BASE_URL);
  } else {
    expect(clientItem.ok).toBe(false);
  }

  const hostItem = await readProjectConfig(hostHeaders());
  expect(hostItem.ok).toBe(true);
  expect(Buffer.from(hostItem.contentBase64 ?? "", "base64").toString("utf8")).toContain(PROVIDER_CREDENTIAL);
});

test("a client token cannot read provider credentials proxied from a remote workspace config", async () => {
  const remote = Bun.serve({
    fetch(request) {
      const url = new URL(request.url);
      const provider = {
        openai: {
          npm: "@ai-sdk/openai",
          options: {
            apiKey: PROVIDER_CREDENTIAL,
            baseURL: PROVIDER_BASE_URL,
          },
        },
      };
      if (url.pathname === "/workspaces/remote-alpha/config" && request.method === "GET") {
        return Response.json({
          ok: true,
          data: {
            effective: { opencode: { provider }, openwork: {} },
            materialized: {
              compatibilityOpencodePath: null,
              compatibilityOpenworkPath: null,
              configDir: "/srv/config",
              configOpenworkPath: "/srv/config/.opencode/openwork.json",
              configOpencodePath: "/srv/config/opencode.jsonc",
            },
            stored: { opencode: {}, openwork: {} },
            updatedAt: new Date().toISOString(),
            workspaceId: "remote-alpha",
          },
          meta: { requestId: "owreq_remote_cfg", timestamp: new Date().toISOString() },
        });
      }
      if (url.pathname === "/workspaces/remote-alpha/config" && request.method === "PATCH") {
        return Response.json({
          ok: true,
          data: {
            effective: { opencode: { provider }, openwork: { reload: { auto: true } } },
            materialized: {
              compatibilityOpencodePath: null,
              compatibilityOpenworkPath: null,
              configDir: "/srv/config",
              configOpenworkPath: "/srv/config/.opencode/openwork.json",
              configOpencodePath: "/srv/config/opencode.jsonc",
            },
            stored: { opencode: {}, openwork: { reload: { auto: true } } },
            updatedAt: new Date().toISOString(),
            workspaceId: "remote-alpha",
          },
          meta: { requestId: "owreq_remote_patch", timestamp: new Date().toISOString() },
        });
      }
      if (url.pathname === "/workspaces/remote-alpha/config/opencode-raw" && request.method === "GET") {
        return Response.json({
          ok: true,
          data: {
            content: `${JSON.stringify({ $schema: "https://opencode.ai/config.json", provider }, null, 2)}\n`,
            exists: true,
            path: "/srv/config/opencode.jsonc",
            updatedAt: new Date().toISOString(),
          },
          meta: { requestId: "owreq_remote_raw", timestamp: new Date().toISOString() },
        });
      }
      return new Response("not found", { status: 404 });
    },
    hostname: "127.0.0.1",
    port: 0,
  });

  try {
    const { app, dependencies } = createTestApp();
    const workspace = dependencies.persistence.registry.importRemoteWorkspace({
      baseUrl: `http://127.0.0.1:${remote.port}`,
      displayName: "Remote Disclosure",
      legacyNotes: {},
      remoteType: "openwork",
      remoteWorkspaceId: "remote-alpha",
      serverAuth: { openworkToken: "placeholder-remote-access" },
      serverBaseUrl: `http://127.0.0.1:${remote.port}`,
      serverHostingKind: "self_hosted",
      serverLabel: `127.0.0.1:${remote.port}`,
      workspaceStatus: "ready",
    });

    const clientConfig = await app.request(`http://openwork.local/workspaces/${workspace.id}/config`, {
      headers: clientHeaders(),
    });
    const clientConfigBody = await clientConfig.json();
    expect(clientConfig.status).toBe(200);
    assertClientConfigHidesCredential(clientConfigBody);

    const clientPatch = await app.request(`http://openwork.local/workspaces/${workspace.id}/config`, {
      method: "PATCH",
      headers: clientHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ openwork: { reload: { auto: true } } }),
    });
    const clientPatchBody = await clientPatch.json();
    expect(clientPatch.status).toBe(200);
    assertClientConfigHidesCredential(clientPatchBody);

    const hostConfig = await app.request(`http://openwork.local/workspaces/${workspace.id}/config`, {
      headers: hostHeaders(),
    });
    const hostConfigBody = await hostConfig.json();
    expect(hostConfig.status).toBe(200);
    expect(hostConfigBody.data.effective.opencode.provider.openai.options.apiKey).toBe(PROVIDER_CREDENTIAL);

    const clientRaw = await app.request(`http://openwork.local/workspaces/${workspace.id}/config/opencode-raw?scope=project`, {
      headers: clientHeaders(),
    });
    const clientRawBody = await clientRaw.json();
    expect(clientRaw.status).toBe(200);
    expect(clientRawBody.data.content).not.toContain(PROVIDER_CREDENTIAL);
    expect(clientRawBody.data.content).toContain(PROVIDER_BASE_URL);

    const hostRaw = await app.request(`http://openwork.local/workspaces/${workspace.id}/config/opencode-raw?scope=project`, {
      headers: hostHeaders(),
    });
    const hostRawBody = await hostRaw.json();
    expect(hostRaw.status).toBe(200);
    expect(hostRawBody.data.content).toContain(PROVIDER_CREDENTIAL);
  } finally {
    remote.stop(true);
  }
});
