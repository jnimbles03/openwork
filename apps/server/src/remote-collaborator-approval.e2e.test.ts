import { access, chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";

import { createRuntimeManager } from "../../desktop/electron/runtime.mjs";

/**
 * Spec for desktop remote sharing.
 *
 * Share workspace restarts the local server with the collaborator token.
 * While that server is bound for remote access, a collaborator mutation must
 * stay pending until the host allows that same request. The file, skill,
 * command, plugin, MCP, config, import, and inbox changes below must not land
 * earlier. A loopback server may keep automatic approval.
 *
 * These assertions fail while the desktop always passes automatic approval.
 *
 * Not exercised here, same ApprovalService mode once the server is reached:
 * plugin removal, MCP removal, MCP enable, command removal, and hub skill
 * install. MCP auth removal is also untested because it calls OpenCode.
 * OpenCode permission replies are a separate owner-only proxy check.
 */

const BUN_BIN = process.env.BUN_BIN?.trim() || path.join(process.env.HOME ?? "", ".bun", "bin", "bun");
const SERVER_ENTRY = path.resolve(import.meta.dir, "cli.ts");

type Runtime = ReturnType<typeof createRuntimeManager>;

type ServerHandle = {
  runtime: Runtime;
  baseUrl: string;
  collaboratorToken: string;
  hostToken: string;
  workspaceId: string;
  workspaceDir: string;
  root: string;
  argv: string[];
};

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    await cleanups.pop()?.();
  }
});

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function readText(target: string): Promise<string | null> {
  try {
    return await readFile(target, "utf8");
  } catch {
    return null;
  }
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function hostHeaders(hostToken: string): Record<string, string> {
  return {
    "content-type": "application/json",
    "x-openwork-host-token": hostToken,
  };
}

async function startSharedServer(remoteAccessEnabled: boolean): Promise<ServerHandle> {
  const root = path.join(tmpdir(), `openwork-remote-approval-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const workspaceDir = path.join(root, "workspace");
  const userData = path.join(root, "user-data");
  const binDir = path.join(root, "bin");
  const argvFile = path.join(root, "argv.txt");
  const logFile = path.join(root, "server.log");
  const serverConfig = path.join(root, "server.json");
  const envFile = path.join(root, "env.json");
  await mkdir(workspaceDir, { recursive: true });
  await mkdir(path.join(workspaceDir, ".opencode", "skills", "seeded-skill"), { recursive: true });
  await mkdir(userData, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(path.join(workspaceDir, "victim.txt"), "keep-me\n", "utf8");
  await writeFile(
    path.join(workspaceDir, ".opencode", "skills", "seeded-skill", "SKILL.md"),
    "---\nname: seeded-skill\ndescription: seeded skill for deletion\n---\nseeded\n",
    "utf8",
  );
  await writeFile(serverConfig, "{}\n", "utf8");
  await writeFile(envFile, "{\"variables\":[]}\n", "utf8");
  const launcher = path.join(binDir, "openwork-server");
  await writeFile(
    launcher,
    `#!/bin/sh
set -eu
printf '%s\\n' "$@" > "$OPENWORK_TEST_ARGV_FILE"
exec "$OPENWORK_TEST_BUN" "$OPENWORK_TEST_SERVER_ENTRY" "$@" >>"$OPENWORK_TEST_SERVER_LOG" 2>&1
`,
    "utf8",
  );
  await chmod(launcher, 0o755);

  const previousEnv = {
    PATH: process.env.PATH,
    OPENWORK_SERVER_CONFIG: process.env.OPENWORK_SERVER_CONFIG,
    OPENWORK_TOKEN_STORE: process.env.OPENWORK_TOKEN_STORE,
    OPENWORK_ENV_STORE: process.env.OPENWORK_ENV_STORE,
    OPENWORK_APPROVAL_MODE: process.env.OPENWORK_APPROVAL_MODE,
    OPENWORK_DEV_MODE: process.env.OPENWORK_DEV_MODE,
    OPENWORK_TEST_ARGV_FILE: process.env.OPENWORK_TEST_ARGV_FILE,
    OPENWORK_TEST_SERVER_LOG: process.env.OPENWORK_TEST_SERVER_LOG,
    OPENWORK_TEST_BUN: process.env.OPENWORK_TEST_BUN,
    OPENWORK_TEST_SERVER_ENTRY: process.env.OPENWORK_TEST_SERVER_ENTRY,
  };

  process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ""}`;
  process.env.OPENWORK_SERVER_CONFIG = serverConfig;
  process.env.OPENWORK_TOKEN_STORE = path.join(root, "tokens.json");
  process.env.OPENWORK_ENV_STORE = envFile;
  delete process.env.OPENWORK_APPROVAL_MODE;
  delete process.env.OPENWORK_DEV_MODE;
  process.env.OPENWORK_TEST_ARGV_FILE = argvFile;
  process.env.OPENWORK_TEST_SERVER_LOG = logFile;
  process.env.OPENWORK_TEST_BUN = BUN_BIN;
  process.env.OPENWORK_TEST_SERVER_ENTRY = SERVER_ENTRY;

  const runtime = createRuntimeManager({
    app: {
      isPackaged: false,
      getPath(name: string) {
        if (name === "userData") return userData;
        if (name === "home") return path.join(root, "home");
        if (name === "exe") return path.join(root, "OpenWork");
        return root;
      },
    },
    desktopRoot: path.join(root, "desktop"),
    listLocalWorkspacePaths: async () => [workspaceDir],
  });

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    await runtime.dispose().catch(() => undefined);
    restoreEnv(previousEnv);
    await rm(root, { recursive: true, force: true });
  };
  cleanups.push(dispose);

  let snapshot: {
    baseUrl?: string | null;
    clientToken?: string | null;
    hostToken?: string | null;
    remoteAccessEnabled?: boolean;
  };
  try {
    snapshot = await runtime.openworkServerRestart({ remoteAccessEnabled });
  } catch (error) {
    const log = await readText(logFile);
    const argv = await readText(argvFile);
    const detail = [argv ? `argv:\n${argv}` : null, log ? `log:\n${redactLog(log)}` : null]
      .filter(Boolean)
      .join("\n");
    throw new Error(`${error instanceof Error ? error.message : String(error)}${detail ? `\n${detail}` : ""}`);
  }

  const baseUrl = snapshot.baseUrl?.trim() ?? "";
  const collaboratorToken = snapshot.clientToken?.trim() ?? "";
  const hostToken = snapshot.hostToken?.trim() ?? "";
  if (!baseUrl || !collaboratorToken || !hostToken) {
    throw new Error("Desktop server restart did not return a base URL and collaborator credentials");
  }
  expect(snapshot.remoteAccessEnabled).toBe(remoteAccessEnabled);

  const argv = (await readText(argvFile))?.split("\n").filter((line) => line.length > 0) ?? [];
  const listed = await fetch(`${baseUrl}/workspaces`, { headers: bearer(collaboratorToken) });
  expect(listed.status).toBe(200);
  const body = (await listed.json()) as { items?: Array<{ id?: string }> };
  const workspaceId = body.items?.[0]?.id?.trim() ?? "";
  expect(workspaceId).not.toBe("");

  return { runtime, baseUrl, collaboratorToken, hostToken, workspaceId, workspaceDir, root, argv };
}

function restoreEnv(previous: Record<string, string | undefined>) {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function redactLog(log: string): string {
  return log
    .split("\n")
    .filter((line) => !/token/i.test(line))
    .slice(-40)
    .join("\n");
}

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

type Mutation = {
  approvalAction: string;
  send: () => Promise<Response>;
  untouched: () => Promise<boolean>;
  applied: () => Promise<boolean>;
};

function jsonRequest(url: string, token: string, method: string, payload: unknown): Promise<Response> {
  return fetch(url, {
    method,
    headers: { ...bearer(token), "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function settleSoon<T>(pending: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  const result = await Promise.race([pending.then((value) => value), timeout]);
  if (timer) clearTimeout(timer);
  return result;
}

test("remote share keeps collaborator mutations pending until the host allows that request", async () => {
  const server = await startSharedServer(true);
  const spawnedHost = argValue(server.argv, "--host");
  const spawnedApproval = argValue(server.argv, "--approval");

  const statusResponse = await fetch(`${server.baseUrl}/status`, { headers: bearer(server.collaboratorToken) });
  expect(statusResponse.status).toBe(200);
  const status = (await statusResponse.json()) as {
    approval?: { mode?: string };
    server?: { host?: string };
  };

  const viewerIssued = await fetch(`${server.baseUrl}/tokens`, {
    method: "POST",
    headers: hostHeaders(server.hostToken),
    body: JSON.stringify({ scope: "viewer", label: "viewer" }),
  });
  expect(viewerIssued.status).toBe(201);
  const viewerBody = (await viewerIssued.json()) as { token?: string };
  const viewerToken = viewerBody.token?.trim() ?? "";
  expect(viewerToken).not.toBe("");
  const viewerWrite = await jsonRequest(
    `${server.baseUrl}/workspace/${server.workspaceId}/files/content`,
    viewerToken,
    "POST",
    { path: "notes/viewer-note.md", content: "viewer-marker\n" },
  );
  expect(viewerWrite.status).toBe(403);
  expect(await pathExists(path.join(server.workspaceDir, "notes", "viewer-note.md"))).toBe(false);

  const notePath = path.join(server.workspaceDir, "notes", "remote-note.md");
  const batchPath = path.join(server.workspaceDir, "batch", "from-session.txt");
  const victimPath = path.join(server.workspaceDir, "victim.txt");
  const skillPath = path.join(server.workspaceDir, ".opencode", "skills", "remote-skill", "SKILL.md");
  const seededSkillPath = path.join(server.workspaceDir, ".opencode", "skills", "seeded-skill", "SKILL.md");
  const commandPath = path.join(server.workspaceDir, ".opencode", "commands", "remote-command.md");
  const opencodePath = path.join(server.workspaceDir, "opencode.jsonc");
  const openworkPath = path.join(server.workspaceDir, ".opencode", "openwork.json");
  const inboxPath = path.join(server.workspaceDir, ".opencode", "openwork", "inbox", "drop.bin");

  const sessionResponse = await jsonRequest(
    `${server.baseUrl}/workspace/${server.workspaceId}/files/sessions`,
    server.collaboratorToken,
    "POST",
    { write: true },
  );
  expect(sessionResponse.status).toBe(200);
  const sessionBody = (await sessionResponse.json()) as { session?: { id?: string } };
  const sessionId = sessionBody.session?.id?.trim() ?? "";
  expect(sessionId).not.toBe("");

  const mutations: Mutation[] = [
    {
      approvalAction: "workspace.file.write",
      send: () =>
        jsonRequest(`${server.baseUrl}/workspace/${server.workspaceId}/files/content`, server.collaboratorToken, "POST", {
          path: "notes/remote-note.md",
          content: "note-marker\n",
        }),
      untouched: async () => !(await pathExists(notePath)),
      applied: async () => (await readText(notePath)) === "note-marker\n",
    },
    {
      approvalAction: "workspace.files.session.write",
      send: () =>
        jsonRequest(`${server.baseUrl}/files/sessions/${sessionId}/write-batch`, server.collaboratorToken, "POST", {
          writes: [{ path: "batch/from-session.txt", contentBase64: Buffer.from("batch-marker\n", "utf8").toString("base64") }],
        }),
      untouched: async () => !(await pathExists(batchPath)),
      applied: async () => (await readText(batchPath)) === "batch-marker\n",
    },
    {
      approvalAction: "workspace.files.session.ops",
      send: () =>
        jsonRequest(`${server.baseUrl}/files/sessions/${sessionId}/ops`, server.collaboratorToken, "POST", {
          operations: [{ type: "delete", path: "victim.txt" }],
        }),
      untouched: async () => (await readText(victimPath)) === "keep-me\n",
      applied: async () => !(await pathExists(victimPath)),
    },
    {
      approvalAction: "skills.upsert",
      send: () =>
        jsonRequest(`${server.baseUrl}/workspace/${server.workspaceId}/skills`, server.collaboratorToken, "POST", {
          name: "remote-skill",
          description: "skill created by a collaborator",
          content: "skill-marker\n",
        }),
      untouched: async () => !(await pathExists(skillPath)),
      applied: async () => (await readText(skillPath))?.includes("skill-marker") === true,
    },
    {
      approvalAction: "skills.delete",
      send: () =>
        fetch(`${server.baseUrl}/workspace/${server.workspaceId}/skills/seeded-skill`, {
          method: "DELETE",
          headers: bearer(server.collaboratorToken),
        }),
      untouched: async () => (await pathExists(seededSkillPath)) === true,
      applied: async () => !(await pathExists(seededSkillPath)),
    },
    {
      approvalAction: "commands.upsert",
      send: () =>
        jsonRequest(`${server.baseUrl}/workspace/${server.workspaceId}/commands`, server.collaboratorToken, "POST", {
          name: "remote-command",
          description: "command created by a collaborator",
          template: "command-marker",
        }),
      untouched: async () => !(await pathExists(commandPath)),
      applied: async () => (await readText(commandPath))?.includes("command-marker") === true,
    },
    {
      approvalAction: "plugins.add",
      send: () =>
        jsonRequest(`${server.baseUrl}/workspace/${server.workspaceId}/plugins`, server.collaboratorToken, "POST", {
          spec: "remote-plugin",
        }),
      untouched: async () => !(await pathExists(opencodePath)) && !(await pathExists(path.join(server.workspaceDir, "opencode.json"))),
      applied: async () => (await readText(opencodePath))?.includes("remote-plugin") === true,
    },
    {
      approvalAction: "mcp.add",
      send: () =>
        jsonRequest(`${server.baseUrl}/workspace/${server.workspaceId}/mcp`, server.collaboratorToken, "POST", {
          name: "remote-mcp",
          config: { type: "remote", url: "http://127.0.0.1/mcp" },
        }),
      untouched: async () => (await readText(opencodePath))?.includes("remote-mcp") !== true,
      applied: async () => (await readText(opencodePath))?.includes("remote-mcp") === true,
    },
    {
      approvalAction: "config.patch",
      send: () =>
        jsonRequest(`${server.baseUrl}/workspace/${server.workspaceId}/config`, server.collaboratorToken, "PATCH", {
          opencode: { model: "remote-model-marker" },
        }),
      untouched: async () => (await readText(opencodePath))?.includes("remote-model-marker") !== true,
      applied: async () => (await readText(opencodePath))?.includes("remote-model-marker") === true,
    },
    {
      approvalAction: "config.import",
      send: () =>
        jsonRequest(`${server.baseUrl}/workspace/${server.workspaceId}/import`, server.collaboratorToken, "POST", {
          openwork: { label: "import-marker" },
        }),
      untouched: async () => !(await pathExists(openworkPath)),
      applied: async () => (await readText(openworkPath))?.includes("import-marker") === true,
    },
    {
      approvalAction: "config.write",
      send: () =>
        jsonRequest(
          `${server.baseUrl}/workspace/${server.workspaceId}/opencode-config`,
          server.collaboratorToken,
          "POST",
          { scope: "project", content: "{\n  \"model\": \"remote-config-marker\"\n}\n" },
        ),
      untouched: async () => (await readText(opencodePath))?.includes("remote-config-marker") !== true,
      applied: async () => (await readText(opencodePath))?.includes("remote-config-marker") === true,
    },
    {
      approvalAction: "workspace.inbox.upload",
      send: () => {
        const form = new FormData();
        form.set("path", "drop.bin");
        form.set("file", new File([new TextEncoder().encode("inbox-marker\n")], "drop.bin", { type: "application/octet-stream" }));
        return fetch(`${server.baseUrl}/workspace/${server.workspaceId}/inbox?path=drop.bin`, {
          method: "POST",
          headers: bearer(server.collaboratorToken),
          body: form,
        });
      },
      untouched: async () => !(await pathExists(inboxPath)),
      applied: async () => (await readText(inboxPath)) === "inbox-marker\n",
    },
  ];

  const inflight = new Map<string, Promise<{ status: number; body: string }>>();
  for (const mutation of mutations) {
    inflight.set(
      mutation.approvalAction,
      mutation.send().then(async (response) => ({ status: response.status, body: await response.text() })),
    );
  }

  await Promise.race([
    Promise.all(inflight.values()),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]);

  const problems: string[] = [];
  for (const mutation of mutations) {
    const finished = await settleSoon(inflight.get(mutation.approvalAction)!, 20);
    if (!(await mutation.untouched())) {
      problems.push(`${mutation.approvalAction} changed a file before host approval`);
    }
    if (finished) {
      problems.push(`${mutation.approvalAction} finished before host approval with status ${finished.status}`);
    }
  }
  expect(problems, `spawned --approval ${spawnedApproval ?? "missing"}, mode ${status.approval?.mode ?? "missing"}`).toEqual(
    [],
  );

  expect(spawnedHost).toBe("0.0.0.0");
  expect(status.server?.host).toBe("0.0.0.0");
  expect(spawnedApproval).toBe("manual");
  expect(status.approval?.mode).toBe("manual");

  const listed = await fetch(`${server.baseUrl}/approvals`, { headers: hostHeaders(server.hostToken) });
  expect(listed.status).toBe(200);
  const pending = (await listed.json()) as { items?: Array<{ id?: string; action?: string; paths?: string[] }> };
  const items = pending.items ?? [];
  expect(items.map((item) => item.action).sort()).toEqual(mutations.map((mutation) => mutation.approvalAction).sort());

  const released = new Set<string>();
  for (const mutation of mutations) {
    const match = items.find((item) => item.action === mutation.approvalAction);
    expect(match?.id, mutation.approvalAction).toBeTruthy();
    const allow = await fetch(`${server.baseUrl}/approvals/${match?.id}`, {
      method: "POST",
      headers: hostHeaders(server.hostToken),
      body: JSON.stringify({ reply: "allow" }),
    });
    expect(allow.status).toBe(200);
    const result = await settleSoon(inflight.get(mutation.approvalAction)!, 5000);
    expect(result?.status, `${mutation.approvalAction} ${result?.body ?? ""}`).toBe(200);
    expect(await mutation.applied(), mutation.approvalAction).toBe(true);
    released.add(mutation.approvalAction);
    for (const other of mutations) {
      if (released.has(other.approvalAction)) continue;
      const otherDone = await settleSoon(inflight.get(other.approvalAction)!, 30);
      expect(otherDone, `${mutation.approvalAction} also released ${other.approvalAction}`).toBeUndefined();
      expect(await other.untouched(), `${mutation.approvalAction} also changed ${other.approvalAction}`).toBe(true);
    }
  }
}, 30000);

test("loopback desktop server still auto-approves collaborator file writes", async () => {
  const server = await startSharedServer(false);
  expect(argValue(server.argv, "--host")).toBe("127.0.0.1");
  expect(argValue(server.argv, "--approval")).toBe("auto");

  const statusResponse = await fetch(`${server.baseUrl}/status`, { headers: bearer(server.collaboratorToken) });
  expect(statusResponse.status).toBe(200);
  const status = (await statusResponse.json()) as {
    approval?: { mode?: string };
    server?: { host?: string };
  };
  expect(status.server?.host).toBe("127.0.0.1");
  expect(status.approval?.mode).toBe("auto");

  const notePath = path.join(server.workspaceDir, "notes", "local-note.md");
  const write = jsonRequest(
    `${server.baseUrl}/workspace/${server.workspaceId}/files/content`,
    server.collaboratorToken,
    "POST",
    { path: "notes/local-note.md", content: "local-marker\n" },
  );
  const result = await settleSoon(write.then(async (response) => ({ status: response.status, body: await response.text() })), 5000);
  expect(result?.status, result?.body).toBe(200);
  expect(await readText(notePath)).toBe("local-marker\n");

  const listed = await fetch(`${server.baseUrl}/approvals`, { headers: hostHeaders(server.hostToken) });
  expect(listed.status).toBe(200);
  const pending = (await listed.json()) as { items?: unknown[] };
  expect(pending.items ?? []).toEqual([]);
}, 30000);
