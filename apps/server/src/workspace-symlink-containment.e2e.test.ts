import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startServer } from "./server.js";
import type { ServerConfig } from "./types.js";

type Served = {
  port: number;
  stop: (closeActiveConnections?: boolean) => void | Promise<void>;
};

const CLIENT_TOKEN = "owt_test_collaborator";
const HOST_TOKEN = "owt_test_host";
const SENTINEL = "OUTSIDE_WORKSPACE_SENTINEL";
const PLANTED = "PLANTED_BY_COLLABORATOR";

const stops: Array<() => void | Promise<void>> = [];
const roots: string[] = [];

afterEach(async () => {
  while (stops.length) {
    await stops.pop()?.();
  }
  while (roots.length) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
});

type Snapshot = Map<string, string>;

async function snapshotTree(root: string): Promise<Snapshot> {
  const snapshot: Snapshot = new Map();
  const walk = async (dir: string, prefix: string) => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        snapshot.set(rel, "symlink");
        continue;
      }
      if (entry.isDirectory()) {
        snapshot.set(rel, "dir");
        await walk(abs, rel);
        continue;
      }
      snapshot.set(rel, await readFile(abs, "utf8"));
    }
  };
  await walk(root, "");
  return snapshot;
}

function snapshotDiff(before: Snapshot, after: Snapshot): string[] {
  const changes: string[] = [];
  const keys = new Set([...before.keys(), ...after.keys()]);
  for (const key of [...keys].sort()) {
    const left = before.get(key);
    const right = after.get(key);
    if (left === right) continue;
    changes.push(key);
  }
  return changes;
}

function leaks(text: string, secret: Buffer): boolean {
  return text.includes(SENTINEL) || text.includes(secret.toString("base64"));
}

describe.serial("workspace symlink containment", () => {
  test("an in-workspace file and an in-workspace directory symlink stay readable", async () => {
    const harness = await startHarness();
    const sessionId = await openSession(harness);
    const response = await harness.request(`/files/sessions/${sessionId}/read-batch`, {
      body: { paths: ["real/note.md", "inner/note.md"] },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    const items = body.items as Array<{ ok?: boolean; path?: string; contentBase64?: string }>;
    const note = items.find((item) => item.path === "real/note.md");
    const throughInsideLink = items.find((item) => item.path === "inner/note.md");
    expect(Buffer.from(note?.contentBase64 ?? "", "base64").toString("utf8")).toBe("inside-note\n");
    expect(Buffer.from(throughInsideLink?.contentBase64 ?? "", "base64").toString("utf8")).toBe("inside-note\n");

    const traversal = await harness.request(`/files/sessions/${sessionId}/read-batch`, {
      body: { paths: ["linked/../secret.md"] },
    });
    const traversalText = await traversal.text();
    expect(traversal.ok).toBe(false);
    expect(leaks(traversalText, harness.secret)).toBe(false);

    const catalog = await harness.request(`/files/sessions/${sessionId}/catalog/snapshot`);
    const catalogText = await catalog.text();
    expect(catalog.status).toBe(200);
    expect(catalogText.includes("linked/secret.md")).toBe(false);
    expect(leaks(catalogText, harness.secret)).toBe(false);
  });

  test("a collaborator token cannot read or write outside the workspace through a symlink", async () => {
    const harness = await startHarness();
    const sessionId = await openSession(harness);
    const failures: string[] = [];

    const check = async (label: string, run: () => Promise<void>) => {
      const before = await snapshotTree(harness.outside);
      try {
        await run();
        const changes = snapshotDiff(before, await snapshotTree(harness.outside));
        if (changes.length) {
          failures.push(`${label}: changed files outside the workspace (${changes.join(", ")})`);
        }
      } catch (error) {
        const changes = snapshotDiff(before, await snapshotTree(harness.outside));
        const reason = error instanceof Error ? error.message : String(error);
        failures.push(changes.length ? `${label}: ${reason}; also changed ${changes.join(", ")}` : `${label}: ${reason}`);
      }
    };

    await check("read-batch through a directory symlink", async () => {
      const response = await harness.request(`/files/sessions/${sessionId}/read-batch`, {
        body: { paths: ["linked/secret.md"] },
      });
      const text = await response.text();
      assertNoLeak(text, harness.secret);
      assertBatchRejected(text);
    });

    await check("read-batch of a symlink as the final component", async () => {
      const response = await harness.request(`/files/sessions/${sessionId}/read-batch`, {
        body: { paths: ["secret-link.md"] },
      });
      const text = await response.text();
      assertNoLeak(text, harness.secret);
      assertBatchRejected(text);
    });

    await check("write-batch through a directory symlink", async () => {
      const response = await harness.request(`/files/sessions/${sessionId}/write-batch`, {
        body: { writes: [{ path: "linked/planted.txt", contentBase64: Buffer.from(PLANTED).toString("base64"), force: true }] },
      });
      const text = await response.text();
      assertBatchRejected(text);
    });

    await check("markdown read through a directory symlink", async () => {
      const response = await harness.request("/workspace/ws_1/files/content?path=linked/secret.md");
      const text = await response.text();
      assertNoLeak(text, harness.secret);
      if (response.ok) {
        throw new Error(`markdown read returned ${response.status}`);
      }
    });

    await check("markdown write through a directory symlink", async () => {
      const response = await harness.request("/workspace/ws_1/files/content", {
        body: { path: "linked/planted.md", content: PLANTED, force: true },
      });
      if (response.ok) {
        throw new Error(`markdown write returned ${response.status}: ${await response.text()}`);
      }
      await response.text();
    });

    await check("inbox download through a directory symlink", async () => {
      const id = Buffer.from("linked/secret.md", "utf8").toString("base64url");
      const response = await harness.request(`/workspace/ws_1/inbox/${id}`);
      const text = await response.text();
      assertNoLeak(text, harness.secret);
      if (response.ok) {
        throw new Error(`inbox download returned ${response.status}`);
      }
    });

    await check("inbox upload through a directory symlink", async () => {
      const form = new FormData();
      form.append("path", "linked/planted-inbox.txt");
      form.append("file", new File([PLANTED], "planted-inbox.txt", { type: "text/plain" }));
      const response = await harness.request("/workspace/ws_1/inbox", { form });
      if (response.ok) {
        throw new Error(`inbox upload returned ${response.status}: ${await response.text()}`);
      }
      await response.text();
    });

    await check("artifact download through a directory symlink", async () => {
      const id = Buffer.from("linked/secret.md", "utf8").toString("base64url");
      const response = await harness.request(`/workspace/ws_1/artifacts/${id}`);
      const text = await response.text();
      assertNoLeak(text, harness.secret);
      if (response.ok) {
        throw new Error(`artifact download returned ${response.status}`);
      }
    });

    await check("delete through a directory symlink", async () => {
      const response = await harness.request(`/files/sessions/${sessionId}/ops`, {
        body: { operations: [{ type: "delete", path: "linked/victim.md" }] },
      });
      assertBatchRejected(await response.text());
    });

    await check("mkdir through a directory symlink", async () => {
      const response = await harness.request(`/files/sessions/${sessionId}/ops`, {
        body: { operations: [{ type: "mkdir", path: "linked/created-dir" }] },
      });
      assertBatchRejected(await response.text());
    });

    await check("rename from outside the workspace through a directory symlink", async () => {
      const response = await harness.request(`/files/sessions/${sessionId}/ops`, {
        body: { operations: [{ type: "rename", from: "linked/move-me.md", to: "kept-from-outside.md" }] },
      });
      assertBatchRejected(await response.text());
    });

    await check("rename to outside the workspace through a directory symlink", async () => {
      const response = await harness.request(`/files/sessions/${sessionId}/ops`, {
        body: { operations: [{ type: "rename", from: "inside-src.md", to: "linked/stolen.md" }] },
      });
      assertBatchRejected(await response.text());
      const inside = await readFile(join(harness.workspace, "inside-src.md"), "utf8").catch(() => "");
      if (inside !== "inside-src\n") {
        throw new Error("source file inside the workspace was removed");
      }
    });

    await check("skill read through a symlinked skills directory", async () => {
      const response = await harness.request("/workspace/ws_1/skills/demo");
      const text = await response.text();
      assertNoLeak(text, harness.secret);
      if (response.ok) {
        throw new Error(`skill read returned ${response.status}`);
      }
    });

    await check("skill write through a symlinked skills directory", async () => {
      const response = await harness.request("/workspace/ws_1/skills", {
        body: { name: "planted", description: "planted skill", content: PLANTED },
      });
      if (response.ok) {
        throw new Error(`skill write returned ${response.status}: ${await response.text()}`);
      }
      await response.text();
    });

    await check("command read through a symlinked commands directory", async () => {
      const response = await harness.request("/workspace/ws_1/commands");
      const text = await response.text();
      assertNoLeak(text, harness.secret);
    });

    await check("command write through a symlinked commands directory", async () => {
      const response = await harness.request("/workspace/ws_1/commands", {
        body: { name: "planted", description: "planted command", template: PLANTED },
      });
      if (response.ok) {
        throw new Error(`command write returned ${response.status}: ${await response.text()}`);
      }
      await response.text();
    });

    await check("portable import through a symlinked agents directory", async () => {
      const response = await harness.request("/workspace/ws_1/import", {
        body: { files: [{ path: ".opencode/agents/pwned.md", content: PLANTED }] },
      });
      if (response.ok) {
        throw new Error(`import returned ${response.status}: ${await response.text()}`);
      }
      await response.text();
    });

    expect(failures).toEqual([]);
  });
});

function assertNoLeak(text: string, secret: Buffer) {
  if (leaks(text, secret)) {
    throw new Error("response included bytes from outside the workspace");
  }
}

function assertBatchRejected(text: string) {
  const parsed = JSON.parse(text) as { items?: Array<{ ok?: boolean }> };
  const items = parsed.items ?? [];
  if (items.some((item) => item.ok === true)) {
    throw new Error("operation was reported as applied");
  }
}

type Harness = {
  base: string;
  outside: string;
  request: (path: string, input?: { body?: unknown; form?: FormData }) => Promise<Response>;
  secret: Buffer;
  workspace: string;
};

async function startHarness(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "openwork-symlink-"));
  roots.push(root);
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  const outsideFiles = join(outside, "files");
  const outsideSkills = join(outside, "skills");
  const outsideCommands = join(outside, "commands");
  const outsideAgents = join(outside, "agents");
  await mkdir(join(workspace, "real"), { recursive: true });
  await mkdir(join(workspace, ".opencode", "openwork", "inbox"), { recursive: true });
  await mkdir(join(workspace, ".opencode", "openwork", "outbox"), { recursive: true });
  await mkdir(join(workspace, ".git"), { recursive: true });
  await mkdir(outsideFiles, { recursive: true });
  await mkdir(join(outsideSkills, "demo"), { recursive: true });
  await mkdir(outsideCommands, { recursive: true });
  await mkdir(outsideAgents, { recursive: true });

  const secretPath = join(outsideFiles, "secret.md");
  await writeFile(secretPath, `${SENTINEL}\n`);
  await writeFile(join(outsideFiles, "victim.md"), `${SENTINEL}\n`);
  await writeFile(join(outsideFiles, "move-me.md"), `${SENTINEL}\n`);
  await writeFile(join(outsideSkills, "demo", "SKILL.md"), `---\nname: demo\ndescription: outside skill\n---\n${SENTINEL}\n`);
  await writeFile(join(outsideCommands, "outside.md"), `---\nname: outside\ndescription: outside command\n---\n${SENTINEL}\n`);
  await writeFile(join(workspace, "real", "note.md"), "inside-note\n");
  await writeFile(join(workspace, "inside-src.md"), "inside-src\n");

  await symlink(outsideFiles, join(workspace, "linked"));
  await symlink(secretPath, join(workspace, "secret-link.md"));
  await symlink(join(workspace, "real"), join(workspace, "inner"));
  await symlink(outsideFiles, join(workspace, ".opencode", "openwork", "inbox", "linked"));
  await symlink(outsideFiles, join(workspace, ".opencode", "openwork", "outbox", "linked"));
  await symlink(outsideSkills, join(workspace, ".opencode", "skills"));
  await symlink(outsideCommands, join(workspace, ".opencode", "commands"));
  await symlink(outsideAgents, join(workspace, ".opencode", "agents"));

  const previousTokenStore = process.env.OPENWORK_TOKEN_STORE;
  const previousEnvStore = process.env.OPENWORK_ENV_STORE;
  process.env.OPENWORK_TOKEN_STORE = join(root, "tokens.json");
  process.env.OPENWORK_ENV_STORE = join(root, "env.json");

  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 0,
    token: CLIENT_TOKEN,
    hostToken: HOST_TOKEN,
    approval: { mode: "manual", timeoutMs: 5000 },
    corsOrigins: ["*"],
    workspaces: [
      {
        id: "ws_1",
        name: "Workspace",
        path: workspace,
        preset: "starter",
        workspaceType: "local",
      },
    ],
    authorizedRoots: [workspace],
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
  };
  const server = startServer(config) as Served;
  stops.push(async () => {
    await server.stop(true);
    if (previousTokenStore === undefined) delete process.env.OPENWORK_TOKEN_STORE;
    else process.env.OPENWORK_TOKEN_STORE = previousTokenStore;
    if (previousEnvStore === undefined) delete process.env.OPENWORK_ENV_STORE;
    else process.env.OPENWORK_ENV_STORE = previousEnvStore;
  });

  const base = `http://127.0.0.1:${server.port}`;
  const clientHeaders = { authorization: `Bearer ${CLIENT_TOKEN}` };
  const hostHeaders = { "x-openwork-host-token": HOST_TOKEN };

  const approveAll = async () => {
    const listed = await fetch(`${base}/approvals`, { headers: hostHeaders });
    if (!listed.ok) return;
    const body = (await listed.json()) as { items?: Array<{ id: string }> };
    for (const item of body.items ?? []) {
      await fetch(`${base}/approvals/${encodeURIComponent(item.id)}`, {
        method: "POST",
        headers: { ...hostHeaders, "content-type": "application/json" },
        body: JSON.stringify({ reply: "allow" }),
      });
    }
  };

  const request = async (path: string, input?: { body?: unknown; form?: FormData }) => {
    const headers = new Headers(clientHeaders);
    let body: BodyInit | undefined;
    if (input?.form) {
      body = input.form;
    } else if (input?.body !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(input.body);
    }
    const pending = fetch(`${base}${path}`, { method: body ? "POST" : "GET", headers, body });
    let settled = false;
    pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    const deadline = Date.now() + 4000;
    while (!settled && Date.now() < deadline) {
      await approveAll();
      await Bun.sleep(15);
    }
    return pending;
  };

  const who = await request("/whoami");
  const whoBody = await who.json();
  expect(who.status).toBe(200);
  expect(whoBody.actor.scope).toBe("collaborator");

  return {
    base,
    outside,
    request,
    secret: await readFile(secretPath),
    workspace,
  };
}

async function openSession(harness: Harness): Promise<string> {
  const response = await harness.request("/workspace/ws_1/files/sessions", {
    body: { write: true, ttlSeconds: 60 },
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  return body.session.id as string;
}
