import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createApp } from "./app.js";
import { createAppDependencies } from "./context/app-dependencies.js";

const CLIENT_TOKEN = "owt_test_client";
const HOST_TOKEN = "owt_test_host";
const SENTINEL = "OUTSIDE_WORKSPACE_SENTINEL";
const PLANTED = "PLANTED_BY_COLLABORATOR";

const tempRoots: string[] = [];
const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (closers.length) {
    await closers.pop()?.();
  }
  while (tempRoots.length) {
    const next = tempRoots.pop();
    if (!next) continue;
    fs.rmSync(next, { force: true, recursive: true });
  }
});

type Snapshot = Map<string, string>;

function snapshotTree(root: string): Snapshot {
  const snapshot: Snapshot = new Map();
  const walk = (dir: string, prefix: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        snapshot.set(rel, "symlink");
        continue;
      }
      if (entry.isDirectory()) {
        snapshot.set(rel, "dir");
        walk(abs, rel);
        continue;
      }
      snapshot.set(rel, fs.readFileSync(abs, "utf8"));
    }
  };
  walk(root, "");
  return snapshot;
}

function snapshotDiff(before: Snapshot, after: Snapshot): string[] {
  const changes: string[] = [];
  const keys = new Set([...before.keys(), ...after.keys()]);
  for (const key of [...keys].sort()) {
    if (before.get(key) !== after.get(key)) changes.push(key);
  }
  return changes;
}

function leaks(text: string, secret: Buffer): boolean {
  return text.includes(SENTINEL) || text.includes(secret.toString("base64"));
}

describe.serial("server v2 workspace symlink containment", () => {
  test("an in-workspace file and an in-workspace directory symlink stay readable", async () => {
    const harness = await startHarness();
    const response = await harness.client(`/workspaces/${harness.workspaceId}/file-sessions/${harness.sessionId}/read-batch`, {
      paths: ["real/note.md", "inner/note.md"],
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    const items = body.data.items as Array<{ contentBase64?: string; path?: string }>;
    const note = items.find((item) => item.path === "real/note.md");
    const throughInsideLink = items.find((item) => item.path === "inner/note.md");
    expect(Buffer.from(note?.contentBase64 ?? "", "base64").toString("utf8")).toBe("inside-note\n");
    expect(Buffer.from(throughInsideLink?.contentBase64 ?? "", "base64").toString("utf8")).toBe("inside-note\n");

    const traversal = await harness.client(`/workspaces/${harness.workspaceId}/file-sessions/${harness.sessionId}/read-batch`, {
      paths: ["linked/../secret.md"],
    });
    const traversalText = await traversal.text();
    expect(traversal.ok).toBe(false);
    expect(leaks(traversalText, harness.secret)).toBe(false);

    const catalog = await harness.clientGet(
      `/workspaces/${harness.workspaceId}/file-sessions/${harness.sessionId}/catalog/snapshot`,
    );
    const catalogText = await catalog.text();
    expect(catalog.status).toBe(200);
    expect(catalogText.includes("linked/secret.md")).toBe(false);
    expect(leaks(catalogText, harness.secret)).toBe(false);
  });

  test("a client token cannot read or write outside a local workspace through a symlink", async () => {
    const harness = await startHarness();
    const failures: string[] = [];
    const session = `/workspaces/${harness.workspaceId}/file-sessions/${harness.sessionId}`;

    const check = async (label: string, run: () => Promise<void>) => {
      const before = snapshotTree(harness.outside);
      try {
        await run();
        const changes = snapshotDiff(before, snapshotTree(harness.outside));
        if (changes.length) failures.push(`${label}: changed files outside the workspace (${changes.join(", ")})`);
      } catch (error) {
        const changes = snapshotDiff(before, snapshotTree(harness.outside));
        const reason = error instanceof Error ? error.message : String(error);
        failures.push(changes.length ? `${label}: ${reason}; also changed ${changes.join(", ")}` : `${label}: ${reason}`);
      }
    };

    await check("read-batch through a directory symlink", async () => {
      const response = await harness.client(`${session}/read-batch`, { paths: ["linked/secret.md"] });
      const text = await response.text();
      assertNoLeak(text, harness.secret);
      assertBatchRejected(text);
    });

    await check("read-batch of a symlink as the final component", async () => {
      const response = await harness.client(`${session}/read-batch`, { paths: ["secret-link.md"] });
      const text = await response.text();
      assertNoLeak(text, harness.secret);
      assertBatchRejected(text);
    });

    await check("write-batch through a directory symlink", async () => {
      const response = await harness.client(`${session}/write-batch`, {
        writes: [{ path: "linked/planted.txt", contentBase64: Buffer.from(PLANTED).toString("base64"), force: true }],
      });
      assertBatchRejected(await response.text());
    });

    await check("markdown read through a directory symlink", async () => {
      const response = await harness.clientGet(`/workspaces/${harness.workspaceId}/files/content?path=linked/secret.md`);
      const text = await response.text();
      assertNoLeak(text, harness.secret);
      if (response.ok) throw new Error(`markdown read returned ${response.status}`);
    });

    await check("markdown write through a directory symlink", async () => {
      const response = await harness.client(`/workspaces/${harness.workspaceId}/files/content`, {
        path: "linked/planted.md",
        content: PLANTED,
        force: true,
      });
      if (response.ok) throw new Error(`markdown write returned ${response.status}: ${await response.text()}`);
      await response.text();
    });

    await check("inbox download through a directory symlink", async () => {
      const id = Buffer.from("linked/secret.md", "utf8").toString("base64url");
      const response = await harness.clientGet(`/workspaces/${harness.workspaceId}/inbox/${id}`);
      const text = await response.text();
      assertNoLeak(text, harness.secret);
      if (response.ok) throw new Error(`inbox download returned ${response.status}`);
    });

    await check("inbox upload through a directory symlink", async () => {
      const form = new FormData();
      form.append("path", "linked/planted-inbox.txt");
      form.append("file", new File([PLANTED], "planted-inbox.txt", { type: "text/plain" }));
      const response = await harness.app.request(`http://openwork.local/workspaces/${harness.workspaceId}/inbox`, {
        method: "POST",
        headers: harness.clientHeaders,
        body: form,
      });
      if (response.ok) throw new Error(`inbox upload returned ${response.status}: ${await response.text()}`);
      await response.text();
    });

    await check("artifact download through a directory symlink", async () => {
      const id = Buffer.from("linked/secret.md", "utf8").toString("base64url");
      const response = await harness.clientGet(`/workspaces/${harness.workspaceId}/artifacts/${id}`);
      const text = await response.text();
      assertNoLeak(text, harness.secret);
      if (response.ok) throw new Error(`artifact download returned ${response.status}`);
    });

    await check("delete through a directory symlink", async () => {
      const response = await harness.client(`${session}/operations`, {
        operations: [{ type: "delete", path: "linked/victim.md" }],
      });
      assertBatchRejected(await response.text());
    });

    await check("mkdir through a directory symlink", async () => {
      const response = await harness.client(`${session}/operations`, {
        operations: [{ type: "mkdir", path: "linked/created-dir" }],
      });
      assertBatchRejected(await response.text());
    });

    await check("rename from outside the workspace through a directory symlink", async () => {
      const response = await harness.client(`${session}/operations`, {
        operations: [{ type: "rename", from: "linked/move-me.md", to: "kept-from-outside.md" }],
      });
      assertBatchRejected(await response.text());
    });

    await check("rename to outside the workspace through a directory symlink", async () => {
      const response = await harness.client(`${session}/operations`, {
        operations: [{ type: "rename", from: "inside-src.md", to: "linked/stolen.md" }],
      });
      const text = await response.text();
      assertBatchRejected(text);
      const inside = fs.readFileSync(path.join(harness.workspace, "inside-src.md"), "utf8");
      if (inside !== "inside-src\n") throw new Error("source file inside the workspace was removed");
    });

    await check("portable import through a symlinked agents directory", async () => {
      const response = await harness.client(`/workspaces/${harness.workspaceId}/import`, {
        files: [{ path: ".opencode/agents/pwned.md", content: PLANTED }],
      });
      if (response.ok) throw new Error(`import returned ${response.status}: ${await response.text()}`);
      await response.text();
    });

    expect(failures).toEqual([]);
  });
});

function assertNoLeak(text: string, secret: Buffer) {
  if (leaks(text, secret)) throw new Error("response included bytes from outside the workspace");
}

function assertBatchRejected(text: string) {
  const parsed = JSON.parse(text) as { data?: { items?: Array<{ ok?: boolean }> }; items?: Array<{ ok?: boolean }> };
  const items = parsed.data?.items ?? parsed.items ?? [];
  if (items.some((item) => item.ok === true)) throw new Error("operation was reported as applied");
}

type Harness = {
  app: ReturnType<typeof createApp>;
  client: (pathname: string, body: unknown) => Promise<Response>;
  clientGet: (pathname: string) => Promise<Response>;
  clientHeaders: Record<string, string>;
  outside: string;
  secret: Buffer;
  sessionId: string;
  workspace: string;
  workspaceId: string;
};

async function startHarness(): Promise<Harness> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "openwork-v2-symlink-"));
  tempRoots.push(root);
  const workspace = path.join(root, "workspace");
  const outside = path.join(root, "outside");
  const outsideFiles = path.join(outside, "files");
  const outsideAgents = path.join(outside, "agents");
  fs.mkdirSync(path.join(workspace, "real"), { recursive: true });
  fs.mkdirSync(outsideFiles, { recursive: true });
  fs.mkdirSync(outsideAgents, { recursive: true });
  const secretPath = path.join(outsideFiles, "secret.md");
  fs.writeFileSync(secretPath, `${SENTINEL}\n`);
  fs.writeFileSync(path.join(outsideFiles, "victim.md"), `${SENTINEL}\n`);
  fs.writeFileSync(path.join(outsideFiles, "move-me.md"), `${SENTINEL}\n`);
  fs.writeFileSync(path.join(workspace, "real", "note.md"), "inside-note\n");
  fs.writeFileSync(path.join(workspace, "inside-src.md"), "inside-src\n");
  fs.symlinkSync(outsideFiles, path.join(workspace, "linked"));
  fs.symlinkSync(secretPath, path.join(workspace, "secret-link.md"));
  fs.symlinkSync(path.join(workspace, "real"), path.join(workspace, "inner"));

  const previous = {
    client: process.env.OPENWORK_SERVER_V2_CLIENT_TOKEN,
    host: process.env.OPENWORK_SERVER_V2_HOST_TOKEN,
  };
  process.env.OPENWORK_SERVER_V2_CLIENT_TOKEN = CLIENT_TOKEN;
  process.env.OPENWORK_SERVER_V2_HOST_TOKEN = HOST_TOKEN;
  const dependencies = createAppDependencies({
    environment: "test",
    inMemory: true,
    runtime: { bootstrapPolicy: "disabled" },
    startedAt: new Date("2026-04-14T00:00:00.000Z"),
    version: "0.0.0-test",
    workingDirectory: path.join(root, "server-v2"),
  });
  closers.push(async () => {
    await dependencies.close();
    if (previous.client === undefined) delete process.env.OPENWORK_SERVER_V2_CLIENT_TOKEN;
    else process.env.OPENWORK_SERVER_V2_CLIENT_TOKEN = previous.client;
    if (previous.host === undefined) delete process.env.OPENWORK_SERVER_V2_HOST_TOKEN;
    else process.env.OPENWORK_SERVER_V2_HOST_TOKEN = previous.host;
  });
  const app = createApp({ dependencies });
  const hostHeaders = { "content-type": "application/json", "x-openwork-host-token": HOST_TOKEN };
  const clientHeaders = { authorization: `Bearer ${CLIENT_TOKEN}` };

  const created = await app.request("http://openwork.local/workspaces/local", {
    method: "POST",
    headers: hostHeaders,
    body: JSON.stringify({ folderPath: workspace, name: "Symlink", preset: "starter" }),
  });
  const createdBody = await created.json();
  expect(created.status).toBe(200);
  const workspaceId = createdBody.data.id as string;

  fs.mkdirSync(path.join(workspace, ".opencode", "openwork", "inbox"), { recursive: true });
  fs.mkdirSync(path.join(workspace, ".opencode", "openwork", "outbox"), { recursive: true });
  fs.symlinkSync(outsideFiles, path.join(workspace, ".opencode", "openwork", "inbox", "linked"));
  fs.symlinkSync(outsideFiles, path.join(workspace, ".opencode", "openwork", "outbox", "linked"));
  fs.symlinkSync(outsideAgents, path.join(workspace, ".opencode", "agents"));

  const sessionResponse = await app.request(`http://openwork.local/workspaces/${workspaceId}/file-sessions`, {
    method: "POST",
    headers: { ...clientHeaders, "content-type": "application/json" },
    body: JSON.stringify({ write: true }),
  });
  const sessionBody = await sessionResponse.json();
  expect(sessionResponse.status).toBe(200);
  const sessionId = sessionBody.data.id as string;

  const client = (pathname: string, body: unknown) =>
    app.request(`http://openwork.local${pathname}`, {
      method: "POST",
      headers: { ...clientHeaders, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const clientGet = (pathname: string) =>
    app.request(`http://openwork.local${pathname}`, { headers: clientHeaders });

  return {
    app,
    client,
    clientGet,
    clientHeaders,
    outside,
    secret: fs.readFileSync(secretPath),
    sessionId,
    workspace,
    workspaceId,
  };
}
