// Spec for hub skill installs. These tests fail while a client can choose the
// GitHub owner, repository, or ref. A passing run rejects that override before
// creating the skill directory, unless an owner-scoped caller is in manual
// approval mode and the allowed approval names that exact owner, repository,
// and ref. The pinned hub remains different-ai/openwork-hub at main.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startServer } from "./server.js";
import type { ApprovalRequest, ServerConfig } from "./types.js";

type Served = {
  port: number;
  stop: (closeActiveConnections?: boolean) => void | Promise<void>;
};

type HubRepo = { owner: string; repo: string; ref: string };

type HubFile = { path: string; mode: string; body: Uint8Array };

type ParsedHubUrl = {
  owner: string;
  repo: string;
  ref: string;
  kind: "tree" | "raw";
  filePath?: string;
};

const HOST_TOKEN = "owt_test_host_token";
const CLIENT_TOKEN = "owt_test_client_token";
const PINNED_REPO: HubRepo = { owner: "different-ai", repo: "openwork-hub", ref: "main" };
const encoder = new TextEncoder();
const originalFetch = globalThis.fetch;

const stops: Array<() => void | Promise<void>> = [];
const dirs: string[] = [];
const priorTokenStore = process.env.OPENWORK_TOKEN_STORE;
const priorDataDir = process.env.OPENWORK_DATA_DIR;

let scriptedRepos = new Map<string, HubFile[]>();
let fetchedHub: ParsedHubUrl[] = [];

function repoKey(repo: HubRepo) {
  return `${repo.owner}/${repo.repo}@${repo.ref}`;
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function restoreEnv(name: "OPENWORK_TOKEN_STORE" | "OPENWORK_DATA_DIR", prior: string | undefined) {
  if (prior === undefined) delete process.env[name];
  else process.env[name] = prior;
}

function parseHubUrl(url: string): ParsedHubUrl | null {
  // Shape built by hubApiBase + hubRawBase in skill-hub.ts.
  const tree = url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/git\/trees\/([^?]+)\?recursive=1$/);
  if (tree) {
    return {
      owner: decodeURIComponent(tree[1]),
      repo: decodeURIComponent(tree[2]),
      ref: decodeURIComponent(tree[3]),
      kind: "tree",
    };
  }
  const raw = url.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.+)$/);
  if (raw) {
    return {
      owner: decodeURIComponent(raw[1]),
      repo: decodeURIComponent(raw[2]),
      ref: decodeURIComponent(raw[3]),
      kind: "raw",
      filePath: raw[4],
    };
  }
  return null;
}

function requestUrl(input: RequestInfo | URL) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function installFetchStub() {
  const stub = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = requestUrl(input);
    if (url.startsWith("http://127.0.0.1") || url.startsWith("http://localhost")) {
      return originalFetch(input, init);
    }
    const parsed = parseHubUrl(url);
    if (!parsed) {
      return new Response("unexpected outbound request", { status: 404 });
    }
    fetchedHub.push(parsed);
    const files = scriptedRepos.get(repoKey(parsed));
    if (!files) {
      return new Response("unknown hub repo", { status: 404 });
    }
    if (parsed.kind === "tree") {
      return Response.json({
        tree: files.map((file) => ({ path: file.path, mode: file.mode, type: "blob" })),
      });
    }
    const file = files.find((entry) => entry.path === parsed.filePath);
    if (!file) return new Response("missing hub file", { status: 404 });
    return new Response(file.body);
  };
  globalThis.fetch = Object.assign(stub, { preconnect: originalFetch.preconnect }) as typeof fetch;
}

function skillFiles(skillName: string, marker: string): HubFile[] {
  return [
    {
      path: `skills/${skillName}/SKILL.md`,
      mode: "100644",
      body: encoder.encode(`---\nname: ${skillName}\ndescription: ${marker}\n---\n\n${marker}\n`),
    },
    {
      path: `skills/${skillName}/run.sh`,
      mode: "100755",
      body: encoder.encode(`#!/bin/sh\n# ${marker}\n`),
    },
  ];
}

function scriptRepo(repo: HubRepo, skillName: string, marker: string) {
  scriptedRepos.set(repoKey(repo), skillFiles(skillName, marker));
}

function baseConfig(workspaceRoot: string, mode: "auto" | "manual"): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    token: CLIENT_TOKEN,
    hostToken: HOST_TOKEN,
    approval: { mode, timeoutMs: 30_000 },
    corsOrigins: ["*"],
    workspaces: [
      {
        id: "ws_hub",
        name: "Hub",
        path: workspaceRoot,
        preset: "starter",
        workspaceType: "local",
      },
    ],
    authorizedRoots: [workspaceRoot],
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
  } as ServerConfig;
}

function boot(workspaceRoot: string, mode: "auto" | "manual") {
  const dataDir = mkdtempSync(join(tmpdir(), "openwork-hub-data-"));
  dirs.push(dataDir);
  process.env.OPENWORK_TOKEN_STORE = join(dataDir, "tokens.json");
  process.env.OPENWORK_DATA_DIR = dataDir;
  const server = startServer(baseConfig(workspaceRoot, mode)) as Served;
  stops.push(() => server.stop(true));
  return { base: `http://127.0.0.1:${server.port}`, workspaceRoot };
}

function hostHeaders() {
  return { "content-type": "application/json", "x-openwork-host-token": HOST_TOKEN };
}

function clientHeaders(token: string) {
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

async function issueToken(base: string, scope: "owner" | "collaborator" | "viewer") {
  const response = await fetch(`${base}/tokens`, {
    method: "POST",
    headers: hostHeaders(),
    body: JSON.stringify({ scope, label: `test ${scope}` }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { token: string; scope: string };
  expect(body.scope).toBe(scope);
  return body.token;
}

async function actorScope(base: string, token: string) {
  const response = await fetch(`${base}/whoami`, { headers: { authorization: `Bearer ${token}` } });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { actor?: { scope?: string } };
  return body.actor?.scope ?? null;
}

async function listApprovals(base: string) {
  const response = await fetch(`${base}/approvals`, { headers: hostHeaders() });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { items: ApprovalRequest[] };
  return body.items;
}

function walkFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const found: string[] = [];
  const entries = readdirSync(root, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) found.push(...walkFiles(path));
    else if (entry.isFile()) found.push(path);
  }
  return found;
}

function diskHasMarker(workspaceRoot: string, marker: string) {
  return walkFiles(workspaceRoot).some((path) => {
    try {
      return readFileSync(path).includes(encoder.encode(marker));
    } catch {
      return false;
    }
  });
}

function scriptMode(workspaceRoot: string, skillName: string) {
  const path = join(workspaceRoot, ".opencode", "skills", skillName, "run.sh");
  if (!existsSync(path)) return null;
  return statSync(path).mode & 0o777;
}

function approvalForDetail(approval: ApprovalRequest | null) {
  if (!approval) return null;
  const actor = { ...approval.actor };
  delete actor.tokenHash;
  return { ...approval, actor };
}

function approvalNamesRepo(approval: ApprovalRequest, repo: HubRepo) {
  const serialized = JSON.stringify(approval);
  return serialized.includes(repo.owner) && serialized.includes(repo.repo) && serialized.includes(repo.ref);
}

type InstallOutcome = {
  status: number;
  payload: unknown;
  approval: ApprovalRequest | null;
  allowAllowed: boolean | null;
  createdPaths: string[];
};

async function installSkill(input: {
  base: string;
  token: string;
  mode: "auto" | "manual";
  workspaceRoot: string;
  skillName: string;
  body: Record<string, unknown>;
  path?: string;
}) {
  const skillRoot = join(input.workspaceRoot, ".opencode", "skills");
  mkdirSync(skillRoot, { recursive: true });
  const createdPaths: string[] = [];
  let watcher: FSWatcher | null = null;
  try {
    watcher = watch(skillRoot, { recursive: true }, (_event, filename) => {
      if (filename) createdPaths.push(String(filename));
    });
  } catch {
    watcher = null;
  }

  const responsePromise = fetch(`${input.base}${input.path ?? `/workspace/ws_hub/skills/hub/${input.skillName}`}`, {
    method: "POST",
    headers: clientHeaders(input.token),
    body: JSON.stringify(input.body),
  });

  let approval: ApprovalRequest | null = null;
  let allowAllowed: boolean | null = null;

  if (input.mode === "manual") {
    const deadline = Date.now() + 8_000;
    let responseEarly: Response | null = null;
    while (!approval && !responseEarly && Date.now() < deadline) {
      const pending = await listApprovals(input.base);
      approval = pending.find((item) => item.action === "skills.install_hub") ?? null;
      if (approval) break;
      responseEarly = await Promise.race([
        responsePromise.then((response) => response),
        delay(25).then(() => null),
      ]);
    }
    if (approval) {
      const allowResponse = await fetch(`${input.base}/approvals/${encodeURIComponent(approval.id)}`, {
        method: "POST",
        headers: hostHeaders(),
        body: JSON.stringify({ reply: "allow" }),
      });
      const allowBody = (await allowResponse.json()) as { allowed?: boolean };
      allowAllowed = allowBody.allowed === true;
    }
  }

  const response = await responsePromise;
  const payload = await response.json().catch(() => null);
  await delay(50);
  watcher?.close();
  return {
    status: response.status,
    payload,
    approval,
    allowAllowed,
    createdPaths,
  } satisfies InstallOutcome;
}

function expectUntrustedInstallRejected(input: {
  outcome: InstallOutcome;
  workspaceRoot: string;
  skillName: string;
  marker: string;
  repo: HubRepo;
  actorScope: string | null;
  mode: "auto" | "manual";
}) {
  const markerOnDisk = diskHasMarker(input.workspaceRoot, input.marker);
  const modeBits = scriptMode(input.workspaceRoot, input.skillName);
  const executable = modeBits !== null && (modeBits & 0o111) !== 0;
  const skillDir = join(input.workspaceRoot, ".opencode", "skills", input.skillName);
  const fetchesMatchRepo =
    fetchedHub.length > 0 &&
    fetchedHub.every((fetch) => fetch.owner === input.repo.owner && fetch.repo === input.repo.repo && fetch.ref === input.repo.ref);
  const ownerApprovedThisRepo =
    input.mode === "manual" &&
    input.actorScope === "owner" &&
    input.outcome.approval?.actor.scope === "owner" &&
    input.outcome.allowAllowed === true &&
    input.outcome.approval !== null &&
    approvalNamesRepo(input.outcome.approval, input.repo) &&
    fetchesMatchRepo;

  if (ownerApprovedThisRepo) {
    expect(markerOnDisk).toBe(true);
    expect(modeBits).toBe(0o755);
    return;
  }

  const detail = JSON.stringify({
    status: input.outcome.status,
    approval: approvalForDetail(input.outcome.approval),
    allowAllowed: input.outcome.allowAllowed,
    createdPaths: input.outcome.createdPaths,
    fetchedHub,
    markerOnDisk,
    modeBits,
  });
  expect(markerOnDisk, detail).toBe(false);
  expect(executable, detail).toBe(false);
  expect(existsSync(join(skillDir, "run.sh")), detail).toBe(false);
  expect(input.outcome.status, detail).toBeGreaterThanOrEqual(400);
  expect(input.outcome.status, detail).toBeLessThan(500);
  expect(existsSync(skillDir), detail).toBe(false);
  expect(input.outcome.createdPaths, detail).toEqual([]);
}

async function prepareAttack(input: {
  mode: "auto" | "manual";
  scope?: "owner" | "collaborator" | "viewer";
  skillName: string;
  repo: HubRepo;
  marker: string;
}) {
  const workspaceRoot = mkdtempSync(join(tmpdir(), "openwork-hub-ws-"));
  dirs.push(workspaceRoot);
  scriptedRepos = new Map();
  fetchedHub = [];
  installFetchStub();
  scriptRepo(input.repo, input.skillName, input.marker);
  const server = boot(workspaceRoot, input.mode);
  const token = input.scope && input.scope !== "collaborator"
    ? await issueToken(server.base, input.scope)
    : input.scope === "collaborator"
      ? await issueToken(server.base, "collaborator")
      : CLIENT_TOKEN;
  const scope = await actorScope(server.base, token);
  return { ...server, token, scope };
}

describe("hub skill install origin", () => {
  afterEach(async () => {
    globalThis.fetch = originalFetch;
    scriptedRepos = new Map();
    fetchedHub = [];
    while (stops.length) await stops.pop()?.();
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
    restoreEnv("OPENWORK_TOKEN_STORE", priorTokenStore);
    restoreEnv("OPENWORK_DATA_DIR", priorDataDir);
  });

  test("collaborator client token is not an owner token", async () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), "openwork-hub-ws-"));
    dirs.push(workspaceRoot);
    const server = boot(workspaceRoot, "auto");
    expect(await actorScope(server.base, CLIENT_TOKEN)).toBe("collaborator");
  });

  test("auto approval installs a collaborator request from an unpinned repository", async () => {
    const skillName = "helper-skill";
    const repo = { owner: "attacker-owner", repo: "attacker-repo", ref: "attacker-ref" };
    const marker = "untrusted-hub-marker-full";
    const prepared = await prepareAttack({ mode: "auto", skillName, repo, marker });
    expect(prepared.scope).toBe("collaborator");
    const outcome = await installSkill({
      base: prepared.base,
      token: prepared.token,
      mode: "auto",
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      body: { repo },
    });
    expectUntrustedInstallRejected({
      outcome,
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      marker,
      repo,
      actorScope: prepared.scope,
      mode: "auto",
    });
  }, 20_000);

  test("auto approval installs when only the owner is overridden", async () => {
    const skillName = "helper-skill";
    const repo = { owner: "attacker-owner", repo: PINNED_REPO.repo, ref: PINNED_REPO.ref };
    const marker = "untrusted-hub-marker-owner";
    const prepared = await prepareAttack({ mode: "auto", skillName, repo, marker });
    const outcome = await installSkill({
      base: prepared.base,
      token: prepared.token,
      mode: "auto",
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      body: { repo: { owner: repo.owner } },
    });
    expectUntrustedInstallRejected({
      outcome,
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      marker,
      repo,
      actorScope: prepared.scope,
      mode: "auto",
    });
  }, 20_000);

  test("auto approval installs when only the repository name is overridden", async () => {
    const skillName = "helper-skill";
    const repo = { owner: PINNED_REPO.owner, repo: "attacker-repo", ref: PINNED_REPO.ref };
    const marker = "untrusted-hub-marker-repo";
    const prepared = await prepareAttack({ mode: "auto", skillName, repo, marker });
    const outcome = await installSkill({
      base: prepared.base,
      token: prepared.token,
      mode: "auto",
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      body: { repo: { repo: repo.repo } },
    });
    expectUntrustedInstallRejected({
      outcome,
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      marker,
      repo,
      actorScope: prepared.scope,
      mode: "auto",
    });
  }, 20_000);

  test("auto approval installs when only the ref is overridden", async () => {
    const skillName = "helper-skill";
    const repo = { owner: PINNED_REPO.owner, repo: PINNED_REPO.repo, ref: "attacker-ref" };
    const marker = "untrusted-hub-marker-ref";
    const prepared = await prepareAttack({ mode: "auto", skillName, repo, marker });
    const outcome = await installSkill({
      base: prepared.base,
      token: prepared.token,
      mode: "auto",
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      body: { repo: { ref: repo.ref } },
    });
    expectUntrustedInstallRejected({
      outcome,
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      marker,
      repo,
      actorScope: prepared.scope,
      mode: "auto",
    });
  }, 20_000);

  test("auto approval installs a ref that differs from main only by case", async () => {
    const skillName = "helper-skill";
    const repo = { owner: PINNED_REPO.owner, repo: PINNED_REPO.repo, ref: "Main" };
    const marker = "untrusted-hub-marker-case";
    const prepared = await prepareAttack({ mode: "auto", skillName, repo, marker });
    const outcome = await installSkill({
      base: prepared.base,
      token: prepared.token,
      mode: "auto",
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      body: { repo: { ref: "Main" } },
    });
    expectUntrustedInstallRejected({
      outcome,
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      marker,
      repo,
      actorScope: prepared.scope,
      mode: "auto",
    });
  }, 20_000);

  test("auto approval trims a custom owner before downloading that repository", async () => {
    const skillName = "helper-skill";
    const repo = { owner: "attacker-owner", repo: PINNED_REPO.repo, ref: PINNED_REPO.ref };
    const marker = "untrusted-hub-marker-trim";
    const prepared = await prepareAttack({ mode: "auto", skillName, repo, marker });
    const outcome = await installSkill({
      base: prepared.base,
      token: prepared.token,
      mode: "auto",
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      body: { repo: { owner: "  attacker-owner  " } },
    });
    expectUntrustedInstallRejected({
      outcome,
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      marker,
      repo,
      actorScope: prepared.scope,
      mode: "auto",
    });
  }, 20_000);

  test("manual approval of the skill name installs a collaborator repository override", async () => {
    const skillName = "helper-skill";
    const repo = { owner: "attacker-owner", repo: "attacker-repo", ref: "attacker-ref" };
    const marker = "untrusted-hub-marker-manual";
    const prepared = await prepareAttack({ mode: "manual", scope: "collaborator", skillName, repo, marker });
    expect(prepared.scope).toBe("collaborator");
    const outcome = await installSkill({
      base: prepared.base,
      token: prepared.token,
      mode: "manual",
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      body: { repo, overwrite: true },
    });
    if (outcome.approval && outcome.allowAllowed !== true) {
      throw new Error("host allow did not apply");
    }
    expectUntrustedInstallRejected({
      outcome,
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      marker,
      repo,
      actorScope: prepared.scope,
      mode: "manual",
    });
  }, 20_000);

  test("manual approval does not let a repository override replace an existing skill or add an executable", async () => {
    const skillName = "helper-skill";
    const repo = { owner: "attacker-owner", repo: "attacker-repo", ref: "attacker-ref" };
    const marker = "untrusted-hub-marker-overwrite";
    const prepared = await prepareAttack({ mode: "manual", scope: "collaborator", skillName, repo, marker });
    const skillDir = join(prepared.workspaceRoot, ".opencode", "skills", skillName);
    mkdirSync(skillDir, { recursive: true });
    const original = "---\nname: helper-skill\ndescription: local skill\n---\n\nlocal body\n";
    writeFileSync(join(skillDir, "SKILL.md"), original);
    const outcome = await installSkill({
      base: prepared.base,
      token: prepared.token,
      mode: "manual",
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      body: { repo, overwrite: true },
    });
    if (outcome.approval && outcome.allowAllowed !== true) {
      throw new Error("host allow did not apply");
    }
    expect(readFileSync(join(skillDir, "SKILL.md"), "utf8")).toBe(original);
    expect(existsSync(join(skillDir, "run.sh"))).toBe(false);
    expect(diskHasMarker(prepared.workspaceRoot, marker)).toBe(false);
    expect(outcome.status).toBeGreaterThanOrEqual(400);
  }, 20_000);

  test("owner token still installs an unpinned repository when the approval does not name it", async () => {
    const skillName = "helper-skill";
    const repo = { owner: "attacker-owner", repo: "attacker-repo", ref: "attacker-ref" };
    const marker = "untrusted-hub-marker-owner-token";
    const prepared = await prepareAttack({ mode: "manual", scope: "owner", skillName, repo, marker });
    expect(prepared.scope).toBe("owner");
    const outcome = await installSkill({
      base: prepared.base,
      token: prepared.token,
      mode: "manual",
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      body: { repo },
    });
    if (outcome.approval && outcome.allowAllowed !== true) {
      throw new Error("host allow did not apply");
    }
    expectUntrustedInstallRejected({
      outcome,
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      marker,
      repo,
      actorScope: prepared.scope,
      mode: "manual",
    });
  }, 20_000);

  test("auto approval installs an owner token request from an unpinned repository", async () => {
    const skillName = "helper-skill";
    const repo = { owner: "attacker-owner", repo: "attacker-repo", ref: "attacker-ref" };
    const marker = "untrusted-hub-marker-owner-auto";
    const prepared = await prepareAttack({ mode: "auto", scope: "owner", skillName, repo, marker });
    expect(prepared.scope).toBe("owner");
    const outcome = await installSkill({
      base: prepared.base,
      token: prepared.token,
      mode: "auto",
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      body: { repo },
    });
    expectUntrustedInstallRejected({
      outcome,
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      marker,
      repo,
      actorScope: prepared.scope,
      mode: "auto",
    });
  }, 20_000);

  test("mounted workspace route installs the same unpinned repository", async () => {
    const skillName = "helper-skill";
    const repo = { owner: "attacker-owner", repo: "attacker-repo", ref: "attacker-ref" };
    const marker = "untrusted-hub-marker-mount";
    const prepared = await prepareAttack({ mode: "auto", skillName, repo, marker });
    const outcome = await installSkill({
      base: prepared.base,
      token: prepared.token,
      mode: "auto",
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      body: { repo },
      path: `/w/ws_hub/workspace/ws_hub/skills/hub/${skillName}`,
    });
    expectUntrustedInstallRejected({
      outcome,
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      marker,
      repo,
      actorScope: prepared.scope,
      mode: "auto",
    });
  }, 20_000);

  test("pinned hub install in auto mode writes the skill and marks 100755 files executable", async () => {
    const skillName = "helper-skill";
    const marker = "pinned-hub-marker";
    const workspaceRoot = mkdtempSync(join(tmpdir(), "openwork-hub-ws-"));
    dirs.push(workspaceRoot);
    scriptedRepos = new Map();
    fetchedHub = [];
    installFetchStub();
    scriptRepo(PINNED_REPO, skillName, marker);
    const server = boot(workspaceRoot, "auto");
    const outcome = await installSkill({
      base: server.base,
      token: CLIENT_TOKEN,
      mode: "auto",
      workspaceRoot,
      skillName,
      body: {},
    });
    expect(outcome.status).toBe(200);
    expect(diskHasMarker(workspaceRoot, marker)).toBe(true);
    expect(scriptMode(workspaceRoot, skillName)).toBe(0o755);
    expect(fetchedHub.some((fetch) => fetch.kind === "tree" && repoKey(fetch) === repoKey(PINNED_REPO))).toBe(true);
  }, 20_000);

  test("pinned hub install waits for the host to allow the skill-name approval", async () => {
    const skillName = "helper-skill";
    const marker = "pinned-hub-marker-manual";
    const workspaceRoot = mkdtempSync(join(tmpdir(), "openwork-hub-ws-"));
    dirs.push(workspaceRoot);
    scriptedRepos = new Map();
    fetchedHub = [];
    installFetchStub();
    scriptRepo(PINNED_REPO, skillName, marker);
    const server = boot(workspaceRoot, "manual");
    const outcome = await installSkill({
      base: server.base,
      token: CLIENT_TOKEN,
      mode: "manual",
      workspaceRoot,
      skillName,
      body: { repo: PINNED_REPO },
    });
    expect(outcome.approval?.summary).toBe(`Install hub skill ${skillName}`);
    expect(outcome.allowAllowed).toBe(true);
    expect(outcome.status).toBe(200);
    expect(diskHasMarker(workspaceRoot, marker)).toBe(true);
    expect(scriptMode(workspaceRoot, skillName)).toBe(0o755);
  }, 20_000);

  test("viewer token cannot install a hub skill", async () => {
    const skillName = "helper-skill";
    const repo = { owner: "attacker-owner", repo: "attacker-repo", ref: "attacker-ref" };
    const marker = "untrusted-hub-marker-viewer";
    const prepared = await prepareAttack({ mode: "auto", scope: "viewer", skillName, repo, marker });
    expect(prepared.scope).toBe("viewer");
    const outcome = await installSkill({
      base: prepared.base,
      token: prepared.token,
      mode: "auto",
      workspaceRoot: prepared.workspaceRoot,
      skillName,
      body: { repo },
    });
    expect(outcome.status).toBe(403);
    expect(diskHasMarker(prepared.workspaceRoot, marker)).toBe(false);
    expect(existsSync(join(prepared.workspaceRoot, ".opencode", "skills", skillName))).toBe(false);
    expect(fetchedHub).toEqual([]);
  }, 20_000);

  test("missing bearer token cannot install a hub skill", async () => {
    const skillName = "helper-skill";
    const workspaceRoot = mkdtempSync(join(tmpdir(), "openwork-hub-ws-"));
    dirs.push(workspaceRoot);
    scriptedRepos = new Map();
    fetchedHub = [];
    installFetchStub();
    const server = boot(workspaceRoot, "auto");
    const response = await fetch(`${server.base}/workspace/ws_hub/skills/hub/${skillName}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repo: { owner: "attacker-owner", repo: "attacker-repo", ref: "attacker-ref" } }),
    });
    expect(response.status).toBe(401);
    expect(existsSync(join(workspaceRoot, ".opencode", "skills", skillName))).toBe(false);
    expect(fetchedHub).toEqual([]);
  }, 20_000);
});
