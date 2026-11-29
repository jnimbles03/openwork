import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "./app.js";
import { createAppDependencies, type AppDependencies } from "./context/app-dependencies.js";

const CLIENT_TOKEN = "client-token";
const HOST_TOKEN = "host-token";

type Harness = {
  app: ReturnType<typeof createApp>;
  dependencies: AppDependencies;
  root: string;
};

describe.serial("workspace administration requires the host token", () => {
  const tempRoots: string[] = [];
  let openDependencies: AppDependencies | null = null;

  beforeEach(() => {
    process.env.OPENWORK_TOKEN = CLIENT_TOKEN;
    process.env.OPENWORK_HOST_TOKEN = HOST_TOKEN;
    delete process.env.OPENWORK_CLIENT_TOKEN;
    delete process.env.OPENWORK_SERVER_V2_CLIENT_TOKEN;
    delete process.env.OPENWORK_SERVER_V2_HOST_TOKEN;
  });

  afterEach(async () => {
    if (openDependencies) {
      await openDependencies.close();
      openDependencies = null;
    }
    delete process.env.OPENWORK_TOKEN;
    delete process.env.OPENWORK_HOST_TOKEN;
    while (tempRoots.length) {
      const next = tempRoots.pop();
      if (next) {
        fs.rmSync(next, { force: true, recursive: true });
      }
    }
  });

  function createHarness(): Harness {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "openwork-server-v2-admin-auth-"));
    tempRoots.push(root);
    const dependencies = createAppDependencies({
      environment: "test",
      inMemory: true,
      runtime: { bootstrapPolicy: "disabled" },
      startedAt: new Date("2026-04-14T00:00:00.000Z"),
      version: "0.0.0-test",
      workingDirectory: path.join(root, "server-v2"),
    });
    openDependencies = dependencies;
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

  function phase7(dependencies: AppDependencies) {
    const state = dependencies.persistence.repositories.serverRuntimeState.getByServerId(
      dependencies.persistence.registry.localServerId,
    );
    const health = state?.health;
    const runtime = health && typeof health === "object" && "runtime" in health
      ? (health as { runtime?: unknown }).runtime
      : null;
    const details = runtime && typeof runtime === "object" && "phase7" in runtime
      ? (runtime as { phase7?: unknown }).phase7
      : null;
    return details && typeof details === "object" ? details as Record<string, unknown> : {};
  }

  function auditText(folderPath: string) {
    const filePath = path.join(folderPath, ".opencode", "openwork", "audit.jsonl");
    return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  }

  async function createLocalWorkspace(harness: Harness, name: string) {
    const folderPath = path.join(harness.root, name);
    const response = await harness.app.request("http://openwork.local/workspaces/local", {
      method: "POST",
      headers: hostHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ folderPath, name, preset: "starter" }),
    });
    const body = await response.json();
    expect(response.status).toBe(200);
    const sentinel = path.join(folderPath, "keep.txt");
    fs.writeFileSync(sentinel, `${name}-keep`, "utf8");
    return {
      displayName: body.data.displayName as string,
      folderPath,
      id: body.data.id as string,
      sentinel,
    };
  }

  test("a client token cannot delete a workspace registry row or its files", async () => {
    const harness = createHarness();
    const target = await createLocalWorkspace(harness, "alpha");
    const sibling = await createLocalWorkspace(harness, "beta");

    const response = await harness.app.request(`http://openwork.local/workspaces/${target.id}`, {
      method: "DELETE",
      headers: clientHeaders(),
    });

    expect(harness.dependencies.persistence.repositories.workspaces.getById(target.id)?.id).toBe(target.id);
    expect(harness.dependencies.persistence.repositories.workspaces.getById(sibling.id)?.id).toBe(sibling.id);
    expect(fs.readFileSync(target.sentinel, "utf8")).toBe("alpha-keep");
    expect(fs.readFileSync(sibling.sentinel, "utf8")).toBe("beta-keep");
    expect(phase7(harness.dependencies).activeWorkspaceId).toBe(sibling.id);

    const listed = await harness.app.request("http://openwork.local/workspaces", {
      headers: clientHeaders(),
    });
    const listedBody = await listed.json();
    expect(listed.status).toBe(200);
    expect(listedBody.data.items.map((item: { id: string }) => item.id)).toContain(target.id);

    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe("forbidden");
  });

  test("a client token copied into the host header still cannot delete the named workspace", async () => {
    const harness = createHarness();
    const target = await createLocalWorkspace(harness, "alpha");
    const sibling = await createLocalWorkspace(harness, "beta");

    const response = await harness.app.request(`http://openwork.local/workspaces/${target.id}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${CLIENT_TOKEN}`,
        "X-OpenWork-Host-Token": CLIENT_TOKEN,
      },
    });

    expect(harness.dependencies.persistence.repositories.workspaces.getById(target.id)?.id).toBe(target.id);
    expect(harness.dependencies.persistence.repositories.workspaces.getById(sibling.id)?.id).toBe(sibling.id);
    expect(fs.existsSync(target.sentinel)).toBe(true);
    expect(response.status).toBe(403);
  });

  test("a client token cannot delete a hidden workspace it is not allowed to read", async () => {
    const harness = createHarness();
    const hiddenId = harness.dependencies.persistence.registry.ensureHiddenWorkspace("control").id;

    const read = await harness.app.request(`http://openwork.local/workspaces/${hiddenId}`, {
      headers: clientHeaders(),
    });
    expect(read.status).toBe(404);

    const response = await harness.app.request(`http://openwork.local/workspaces/${hiddenId}`, {
      method: "DELETE",
      headers: clientHeaders(),
    });

    expect(harness.dependencies.persistence.repositories.workspaces.getById(hiddenId)?.id).toBe(hiddenId);
    expect(response.status).toBe(403);
  });

  test("an anonymous caller cannot delete a workspace", async () => {
    const harness = createHarness();
    const target = await createLocalWorkspace(harness, "alpha");

    const response = await harness.app.request(`http://openwork.local/workspaces/${target.id}`, {
      method: "DELETE",
    });

    expect(harness.dependencies.persistence.repositories.workspaces.getById(target.id)?.id).toBe(target.id);
    expect(fs.existsSync(target.sentinel)).toBe(true);
    expect(response.status).toBe(401);
  });

  test("a client token cannot activate a different workspace", async () => {
    const harness = createHarness();
    const first = await createLocalWorkspace(harness, "alpha");
    const second = await createLocalWorkspace(harness, "beta");
    expect(phase7(harness.dependencies).activeWorkspaceId).toBe(second.id);

    const response = await harness.app.request(`http://openwork.local/workspaces/${first.id}/activate`, {
      method: "POST",
      headers: clientHeaders(),
    });

    expect(phase7(harness.dependencies).activeWorkspaceId).toBe(second.id);
    expect(harness.dependencies.persistence.repositories.workspaces.getById(first.id)?.id).toBe(first.id);
    expect(harness.dependencies.persistence.repositories.workspaces.getById(second.id)?.id).toBe(second.id);
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.error.code).toBe("forbidden");
  });

  test("a client token cannot dispose the local runtime", async () => {
    const harness = createHarness();
    const workspace = await createLocalWorkspace(harness, "alpha");
    const beforeAudit = auditText(workspace.folderPath);
    const beforeActive = phase7(harness.dependencies).activeWorkspaceId;

    const response = await harness.app.request(`http://openwork.local/workspaces/${workspace.id}/dispose`, {
      method: "POST",
      headers: clientHeaders(),
    });

    expect(auditText(workspace.folderPath)).toBe(beforeAudit);
    expect(phase7(harness.dependencies).activeWorkspaceId).toBe(beforeActive);
    expect(harness.dependencies.persistence.repositories.workspaces.getById(workspace.id)?.id).toBe(workspace.id);
    expect(fs.readFileSync(workspace.sentinel, "utf8")).toBe("alpha-keep");

    const reloads = await harness.app.request(`http://openwork.local/workspaces/${workspace.id}/reload-events`, {
      headers: clientHeaders(),
    });
    const reloadBody = await reloads.json();
    expect(reloads.status).toBe(200);
    expect(reloadBody.data.items.some((item: { trigger?: { name?: string } }) => item.trigger?.name === "engine")).toBe(false);

    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.error.code).toBe("forbidden");
  });

  test("a client token cannot dispose a remote workspace runtime", async () => {
    const hits: Array<{ method: string; pathname: string }> = [];
    const remote = Bun.serve({
      fetch(request) {
        hits.push({ method: request.method, pathname: new URL(request.url).pathname });
        return Response.json({
          ok: true,
          data: { reloadedAt: 1 },
          meta: { requestId: "remote-dispose", timestamp: new Date().toISOString() },
        });
      },
      hostname: "127.0.0.1",
      port: 0,
    });

    try {
      const harness = createHarness();
      const local = await createLocalWorkspace(harness, "alpha");
      const beforeActive = phase7(harness.dependencies).activeWorkspaceId;
      const imported = harness.dependencies.persistence.registry.importRemoteWorkspace({
        baseUrl: remote.url.toString(),
        displayName: "Remote Alpha",
        legacyNotes: {},
        remoteType: "openwork",
        remoteWorkspaceId: "remote-alpha",
        serverAuth: { openworkToken: "remote-placeholder-token" },
        serverBaseUrl: remote.url.toString(),
        serverHostingKind: "self_hosted",
        serverLabel: "remote.test",
        workspaceStatus: "ready",
      });

      const response = await harness.app.request(`http://openwork.local/workspaces/${imported.id}/dispose`, {
        method: "POST",
        headers: clientHeaders(),
      });

      expect(hits).toEqual([]);
      expect(harness.dependencies.persistence.repositories.workspaces.getById(imported.id)?.id).toBe(imported.id);
      expect(harness.dependencies.persistence.repositories.workspaces.getById(local.id)?.id).toBe(local.id);
      expect(phase7(harness.dependencies).activeWorkspaceId).toBe(beforeActive);
      expect(response.status).toBe(403);
    } finally {
      remote.stop(true);
    }
  });

  test("a client token cannot rename a workspace", async () => {
    const harness = createHarness();
    const workspace = await createLocalWorkspace(harness, "alpha");

    const response = await harness.app.request(`http://openwork.local/workspaces/${workspace.id}/display-name`, {
      method: "PATCH",
      headers: clientHeaders({ "Content-Type": "application/json" }),
      body: JSON.stringify({ displayName: "Renamed by collaborator" }),
    });

    expect(harness.dependencies.persistence.repositories.workspaces.getById(workspace.id)?.displayName).toBe(workspace.displayName);
    const detail = await harness.app.request(`http://openwork.local/workspaces/${workspace.id}`, {
      headers: clientHeaders(),
    });
    const detailBody = await detail.json();
    expect(detail.status).toBe(200);
    expect(detailBody.data.displayName).toBe(workspace.displayName);
    expect(response.status).toBe(403);
  });

  test("a client token can still read ordinary workspace routes", async () => {
    const harness = createHarness();
    const workspace = await createLocalWorkspace(harness, "alpha");

    const detail = await harness.app.request(`http://openwork.local/workspaces/${workspace.id}/config`, {
      headers: clientHeaders(),
    });
    expect(detail.status).toBe(200);
    expect(harness.dependencies.persistence.repositories.workspaces.getById(workspace.id)?.id).toBe(workspace.id);
  });

  test("the host token deletes only the workspace named in the route", async () => {
    const harness = createHarness();
    const target = await createLocalWorkspace(harness, "alpha");
    const sibling = await createLocalWorkspace(harness, "beta");

    const response = await harness.app.request(`http://openwork.local/workspaces/${target.id}`, {
      method: "DELETE",
      headers: hostHeaders(),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.deleted).toBe(true);
    expect(body.data.workspaceId).toBe(target.id);
    expect(harness.dependencies.persistence.repositories.workspaces.getById(target.id)).toBeNull();
    expect(harness.dependencies.persistence.repositories.workspaces.getById(sibling.id)?.id).toBe(sibling.id);
    expect(fs.readFileSync(target.sentinel, "utf8")).toBe("alpha-keep");
    expect(fs.readFileSync(sibling.sentinel, "utf8")).toBe("beta-keep");
  });

  test("the host token activates only the workspace named in the route", async () => {
    const harness = createHarness();
    const first = await createLocalWorkspace(harness, "alpha");
    const second = await createLocalWorkspace(harness, "beta");

    const response = await harness.app.request(`http://openwork.local/workspaces/${first.id}/activate`, {
      method: "POST",
      headers: hostHeaders(),
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.activeWorkspaceId).toBe(first.id);
    expect(phase7(harness.dependencies).activeWorkspaceId).toBe(first.id);
    expect(harness.dependencies.persistence.repositories.workspaces.getById(second.id)?.id).toBe(second.id);
  });

  test("the host bearer token can dispose the named local runtime", async () => {
    const harness = createHarness();
    const workspace = await createLocalWorkspace(harness, "alpha");

    const response = await harness.app.request(`http://openwork.local/workspaces/${workspace.id}/dispose`, {
      method: "POST",
      headers: { Authorization: `Bearer ${HOST_TOKEN}` },
    });
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.data.disposed).toBe(true);
    expect(body.data.workspaceId).toBe(workspace.id);
    expect(auditText(workspace.folderPath)).toContain("engine.dispose");
    expect(phase7(harness.dependencies).activeWorkspaceId).toBeNull();
    expect(harness.dependencies.persistence.repositories.workspaces.getById(workspace.id)?.id).toBe(workspace.id);
    expect(fs.readFileSync(workspace.sentinel, "utf8")).toBe("alpha-keep");
  });
});
