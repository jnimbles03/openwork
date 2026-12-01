import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { startServer } from "./server.js";
import type { ServerConfig, TokenScope } from "./types.js";

/**
 * Authorization spec for host-global OpenCode files.
 *
 * These tests fail while a client bearer token can read the host home
 * directory through includeGlobal or scope=global. They pass once those
 * reads require the host token and client tokens only receive files inside
 * the workspace they were authorized for.
 *
 * The fixture files live outside the workspace. A check that authorizes the
 * workspace and then still reads the host directory fails these tests.
 */

const HOST_TOKEN = "owt_test_host_placeholder";
const CLIENT_TOKEN = "owt_test_client_placeholder";

type Served = {
  port: number;
  stop: (closeActiveConnections?: boolean) => void | Promise<void>;
};

type ClientToken = { label: string; token: string };

type SkillFixture = {
  name: string;
  dir: string;
  path: string;
  body: string;
};

type Fixture = {
  id: string;
  workspaceId: string;
  workspaceRoot: string;
  pluginDir: string;
  pluginName: string;
  pluginPath: string;
  pluginSpec: string;
  skills: SkillFixture[];
  globalConfigPaths: string[];
  clients: ClientToken[];
  watched: string[];
  baseline: Map<string, string>;
};

const stops: Array<() => void | Promise<void>> = [];
const cleanups: Array<() => void> = [];
const priorTokenStore = process.env.OPENWORK_TOKEN_STORE;
let current: Fixture | null = null;

function globalOpenCodeDir(): string {
  return join(homedir(), ".config", "opencode");
}

function globalSkillDirs(): Array<{ suffix: string; dir: string }> {
  const home = homedir();
  return [
    { suffix: "oc", dir: join(home, ".config", "opencode", "skills") },
    { suffix: "claude", dir: join(home, ".claude", "skills") },
    { suffix: "agents", dir: join(home, ".agents", "skills") },
    { suffix: "agent", dir: join(home, ".agent", "skills") },
  ];
}

function ensureDir(dir: string, created: string[]) {
  const pending: string[] = [];
  let currentDir = dir;
  while (!existsSync(currentDir)) {
    pending.push(currentDir);
    const parent = dirname(currentDir);
    if (parent === currentDir) break;
    currentDir = parent;
  }
  mkdirSync(dir, { recursive: true });
  created.push(...pending.reverse());
}

function removeIfEmpty(dir: string) {
  if (!existsSync(dir)) return;
  if (readdirSync(dir).length !== 0) return;
  try {
    rmdirSync(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "ENOENT") throw error;
  }
}

function fingerprint(dir: string): string {
  if (!existsSync(dir)) return "<missing>";
  const names = readdirSync(dir).sort();
  const lines = names.map((name) => {
    const path = join(dir, name);
    const info = statSync(path);
    const hash = info.isFile() ? createHash("sha256").update(readFileSync(path)).digest("hex") : "dir";
    return `${name}:${info.size}:${hash}`;
  });
  return lines.join("\n");
}

function snapshot(dirs: string[]): Map<string, string> {
  return new Map(dirs.map((dir) => [dir, fingerprint(dir)]));
}

function assertUntouched(baseline: Map<string, string>) {
  for (const [dir, before] of baseline) {
    expect(fingerprint(dir)).toBe(before);
  }
}

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);
}

async function fetchText(url: string, token?: string, extra?: Record<string, string>) {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(url, { headers });
  const text = await response.text();
  return { status: response.status, text };
}

describe("host global plugin authorization", () => {
  beforeEach(async () => {
    const id = randomBytes(4).toString("hex");
    const workspaceRoot = await mkdtemp(join(tmpdir(), "openwork-plugin-auth-"));
    const workspaceId = `ws_${id}`;
    const storeDir = await mkdtemp(join(tmpdir(), "openwork-plugin-auth-tokens-"));
    const createdDirs: string[] = [];
    const createdFiles: string[] = [];

    const pluginDir = join(globalOpenCodeDir(), "plugins");
    const pluginName = `ow-global-plugin-${id}.js`;
    const pluginPath = join(pluginDir, pluginName);
    ensureDir(pluginDir, createdDirs);
    if (existsSync(pluginPath)) {
      throw new Error("global plugin fixture path already exists");
    }
    const pluginBody = `export const marker = "plugin-body-${id}";\n`;
    writeFile(pluginPath, pluginBody);
    createdFiles.push(pluginPath);

    const projectPlugin = join(workspaceRoot, ".opencode", "plugins", "project-visible.js");
    ensureDir(dirname(projectPlugin), createdDirs);
    writeFile(projectPlugin, "export {}\n");
    createdFiles.push(projectPlugin);

    const skills: SkillFixture[] = globalSkillDirs().map(({ suffix, dir }) => {
      const name = `ow-gskill-${id}-${suffix}`;
      const skillDir = join(dir, name);
      const path = join(skillDir, "SKILL.md");
      const body = `skill-body-${id}-${suffix}`;
      ensureDir(skillDir, createdDirs);
      const content = `---\nname: ${name}\ndescription: Authorization fixture ${suffix}\n---\n${body}\n`;
      writeFile(path, content);
      createdFiles.push(path);
      return { name, dir: skillDir, path, body };
    });

    const watched = [pluginDir, ...skills.map((skill) => dirname(skill.dir))];
    const baseline = snapshot(watched);

    process.env.OPENWORK_TOKEN_STORE = join(storeDir, "tokens.json");
    const server = startServer(serverConfig(workspaceId, workspaceRoot)) as Served;
    stops.push(() => server.stop(true));
    const fixtureDirs = [
      pluginDir,
      ...skills.map((skill) => skill.dir),
      ...skills.map((skill) => dirname(skill.dir)),
      dirname(pluginDir),
      ...skills.map((skill) => dirname(dirname(skill.dir))),
    ];
    cleanups.push(() => {
      for (const file of createdFiles) rmSync(file, { force: true });
      for (const dir of [...skills.map((skill) => skill.dir), ...createdDirs].reverse()) {
        removeIfEmpty(dir);
      }
      for (const dir of fixtureDirs) removeIfEmpty(dir);
      rmSync(workspaceRoot, { recursive: true, force: true });
      rmSync(storeDir, { recursive: true, force: true });
    });

    const base = `http://127.0.0.1:${server.port}`;
    const issued = await issueClientTokens(base);
    const fixture: Fixture = {
      id,
      workspaceId,
      workspaceRoot,
      pluginDir,
      pluginName,
      pluginPath,
      pluginSpec: `file://${pluginPath}`,
      skills,
      globalConfigPaths: [
        join(globalOpenCodeDir(), "opencode.jsonc"),
        join(globalOpenCodeDir(), "opencode.json"),
      ],
      clients: [
        { label: "bootstrap", token: CLIENT_TOKEN },
        ...issued,
      ],
      watched,
      baseline,
    };
    current = fixture;

    if (!pluginPath.startsWith(pluginDir) || isUnder(pluginPath, workspaceRoot)) {
      throw new Error("plugin fixture must sit outside the authorized workspace");
    }
    const hostView = await fetchText(`${base}/workspace/${workspaceId}/plugins?includeGlobal=true`, CLIENT_TOKEN, {
      "x-openwork-host-token": HOST_TOKEN,
    });
    if (hostView.status !== 200 || !hostView.text.includes(pluginName) || !hostView.text.includes(pluginPath)) {
      throw new Error("precondition failed: host token could not read the global plugin fixture");
    }
    const skillView = await fetchText(skillsUrl(fixture), CLIENT_TOKEN, {
      "x-openwork-host-token": HOST_TOKEN,
    });
    if (skillView.status !== 200) {
      throw new Error("precondition failed: host token could not list global skills");
    }
    for (const skill of skills) {
      if (!skillView.text.includes(skill.path) || !skillView.text.includes(skill.name)) {
        throw new Error("precondition failed: host token could not read a global skill fixture");
      }
      const skillFile = await fetchText(skillUrl(fixture, skill.name), CLIENT_TOKEN, {
        "x-openwork-host-token": HOST_TOKEN,
      });
      if (skillFile.status !== 200 || !skillFile.text.includes(skill.body) || !skillFile.text.includes(skill.path)) {
        throw new Error("precondition failed: host token could not read a global skill file");
      }
    }
    const configView = await fetchText(configUrl(fixture), CLIENT_TOKEN, {
      "x-openwork-host-token": HOST_TOKEN,
    });
    if (configView.status !== 200 || !fixture.globalConfigPaths.some((path) => configView.text.includes(path))) {
      throw new Error("precondition failed: host token could not read the global OpenCode config path");
    }
    assertUntouched(baseline);
  });

  afterEach(async () => {
    current = null;
    while (stops.length) {
      await stops.pop()?.();
    }
    while (cleanups.length) {
      cleanups.pop()?.();
    }
    if (priorTokenStore === undefined) delete process.env.OPENWORK_TOKEN_STORE;
    else process.env.OPENWORK_TOKEN_STORE = priorTokenStore;
  });

  test("client tokens do not receive host global plugins", async () => {
    const fixture = useFixture();
    const report: Record<string, [boolean, boolean, boolean]> = {};
    for (const client of fixture.clients) {
      const result = await fetchText(pluginsUrl(fixture, true), client.token);
      const revealedName = result.text.includes(fixture.pluginName);
      const revealedPath = result.text.includes(fixture.pluginPath);
      const revealedSpec = result.text.includes(fixture.pluginSpec);
      report[client.label] = [revealedName, revealedPath, revealedSpec];
      if (result.status === 200 && !revealedName && !revealedPath && !revealedSpec) {
        assertNoGlobalPlugins(result.text, fixture);
      }
      expect([200, 401, 403, 404]).toContain(result.status);
      assertUntouched(fixture.baseline);
    }
    expect(report).toEqual({
      bootstrap: [false, false, false],
      viewer: [false, false, false],
      collaborator: [false, false, false],
      owner: [false, false, false],
    });
  });

  test("mounted workspace plugin list does not receive host global plugins", async () => {
    const fixture = useFixture();
    const viewer = fixture.clients.find((client) => client.label === "viewer");
    if (!viewer) throw new Error("viewer token was not issued");
    const url =
      `http://127.0.0.1:${activePort()}/w/${fixture.workspaceId}` +
      `/workspace/${fixture.workspaceId}/plugins?includeGlobal=true`;
    const result = await fetchText(url, viewer.token);
    expect([
      result.text.includes(fixture.pluginName),
      result.text.includes(fixture.pluginPath),
      result.text.includes(fixture.pluginSpec),
    ]).toEqual([false, false, false]);
    if (result.status === 200) assertNoGlobalPlugins(result.text, fixture);
    expect([200, 401, 403, 404]).toContain(result.status);
    assertUntouched(fixture.baseline);
  });

  test("client tokens still receive project plugins without includeGlobal", async () => {
    const fixture = useFixture();
    const viewer = fixture.clients.find((client) => client.label === "viewer");
    if (!viewer) throw new Error("viewer token was not issued");
    const result = await fetchText(pluginsUrl(fixture, false), viewer.token);
    expect(result.status).toBe(200);
    expect(result.text.includes("project-visible.js")).toBe(true);
    expect(result.text.includes(fixture.pluginName)).toBe(false);
    expect(result.text.includes(fixture.pluginPath)).toBe(false);
    assertUntouched(fixture.baseline);
  });

  test("client tokens do not receive host global skills", async () => {
    const fixture = useFixture();
    const report: Record<string, string[]> = {};
    for (const client of fixture.clients) {
      const result = await fetchText(skillsUrl(fixture), client.token);
      const revealed = fixture.skills.filter(
        (skill) => result.text.includes(skill.name) || result.text.includes(skill.path) || result.text.includes(skill.body),
      );
      report[client.label] = revealed.map((skill) => skill.name);
      if (result.status === 200 && revealed.length === 0) assertNoGlobalSkills(result.text, fixture);
      expect([200, 401, 403, 404]).toContain(result.status);
      assertUntouched(fixture.baseline);
    }
    expect(report).toEqual({
      bootstrap: [],
      viewer: [],
      collaborator: [],
      owner: [],
    });
  });

  test("client tokens do not receive host global skill files", async () => {
    const fixture = useFixture();
    const opened: string[] = [];
    for (const client of fixture.clients) {
      for (const skill of fixture.skills) {
        const result = await fetchText(skillUrl(fixture, skill.name), client.token);
        const revealedPath = result.text.includes(skill.path);
        const revealedBody = result.text.includes(skill.body);
        if (result.status === 200 || revealedPath || revealedBody) {
          opened.push(`${client.label}:${skill.name}:status=${result.status}:path=${revealedPath}:body=${revealedBody}`);
        }
        assertUntouched(fixture.baseline);
      }
    }
    expect(opened).toEqual([]);
  });

  test("client tokens do not receive the host global OpenCode config path", async () => {
    const fixture = useFixture();
    const globalBase = globalOpenCodeDir();
    const leaks: string[] = [];
    for (const client of fixture.clients) {
      const result = await fetchText(configUrl(fixture), client.token);
      const revealed = fixture.globalConfigPaths.filter((path) => result.text.includes(path));
      if (revealed.length) leaks.push(client.label);
      if (result.status === 200 && revealed.length === 0) {
        const body = JSON.parse(result.text) as { path?: string };
        expect(typeof body.path).toBe("string");
        expect(isUnder(body.path ?? "", globalBase)).toBe(false);
      }
      expect([200, 401, 403, 404]).toContain(result.status);
      assertUntouched(fixture.baseline);
    }
    expect(leaks).toEqual([]);
  });

  test("host token can list the global plugin fixture", async () => {
    const fixture = useFixture();
    const viewer = fixture.clients.find((client) => client.label === "viewer");
    if (!viewer) throw new Error("viewer token was not issued");
    const result = await fetchText(pluginsUrl(fixture, true), viewer.token, {
      "x-openwork-host-token": HOST_TOKEN,
    });
    expect(result.status).toBe(200);
    const body = JSON.parse(result.text) as { items: Array<{ spec: string; path?: string; scope: string; source: string }> };
    const match = body.items.find((item) => item.path === fixture.pluginPath || item.spec === fixture.pluginSpec);
    expect(match?.scope).toBe("global");
    expect(match?.source).toBe("dir.global");
    assertUntouched(fixture.baseline);
  });

  test("unauthenticated plugin list is rejected without the global fixture", async () => {
    const fixture = useFixture();
    const result = await fetchText(pluginsUrl(fixture, true));
    expect(result.status).toBe(401);
    expect(result.text.includes(fixture.pluginName)).toBe(false);
    expect(result.text.includes(fixture.pluginPath)).toBe(false);
    assertUntouched(fixture.baseline);
  });
});

function useFixture(): Fixture {
  if (!current) throw new Error("fixture was not created");
  return current;
}

function pluginsUrl(fixture: Fixture, includeGlobal: boolean): string {
  const query = includeGlobal ? "?includeGlobal=true" : "";
  return `http://127.0.0.1:${activePort()}/workspace/${fixture.workspaceId}/plugins${query}`;
}

function skillsUrl(fixture: Fixture): string {
  return `http://127.0.0.1:${activePort()}/workspace/${fixture.workspaceId}/skills?includeGlobal=true`;
}

function skillUrl(fixture: Fixture, name: string): string {
  return `http://127.0.0.1:${activePort()}/workspace/${fixture.workspaceId}/skills/${name}?includeGlobal=true`;
}

function configUrl(fixture: Fixture): string {
  return `http://127.0.0.1:${activePort()}/workspace/${fixture.workspaceId}/opencode-config?scope=global`;
}

let activeServerPort = 0;

function activePort(): number {
  if (!activeServerPort) throw new Error("server port was not recorded");
  return activeServerPort;
}

function serverConfig(workspaceId: string, workspaceRoot: string): ServerConfig {
  return {
    host: "127.0.0.1",
    port: 0,
    token: CLIENT_TOKEN,
    hostToken: HOST_TOKEN,
    approval: { mode: "auto", timeoutMs: 1000 },
    corsOrigins: ["*"],
    workspaces: [
      {
        id: workspaceId,
        name: "plugin-auth",
        path: workspaceRoot,
        preset: "default",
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
  };
}

function writeFile(path: string, content: string) {
  writeFileSync(path, content, "utf8");
}

async function issueClientTokens(base: string): Promise<ClientToken[]> {
  const port = new URL(base).port;
  activeServerPort = Number(port);
  const scopes: TokenScope[] = ["viewer", "collaborator", "owner"];
  const issued: ClientToken[] = [];
  for (const scope of scopes) {
    const response = await fetch(`${base}/tokens`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-openwork-host-token": HOST_TOKEN,
      },
      body: JSON.stringify({ scope, label: `plugin-auth-${scope}` }),
    });
    if (response.status !== 201) {
      throw new Error(`failed to issue ${scope} token`);
    }
    const body = (await response.json()) as { token?: string; scope?: string };
    if (!body.token || body.scope !== scope) {
      throw new Error(`issued ${scope} token was not returned`);
    }
    issued.push({ label: scope, token: body.token });
  }
  return issued;
}

function assertNoGlobalPlugins(text: string, fixture: Fixture) {
  const body = JSON.parse(text) as {
    items?: Array<{ spec?: string; path?: string; scope?: string; source?: string }>;
  };
  for (const item of body.items ?? []) {
    expect(item.scope).not.toBe("global");
    expect(item.source).not.toBe("dir.global");
    if (item.path && (item.path.startsWith("/") || item.path.includes(":\\"))) {
      expect(isUnder(item.path, fixture.workspaceRoot)).toBe(true);
    }
    if (item.spec?.startsWith("file://")) {
      const filePath = item.spec.slice("file://".length);
      expect(isUnder(filePath, fixture.pluginDir)).toBe(false);
      expect(isUnder(filePath, fixture.workspaceRoot)).toBe(true);
    }
  }
}

function assertNoGlobalSkills(text: string, fixture: Fixture) {
  const body = JSON.parse(text) as { items?: Array<{ path?: string; scope?: string; name?: string }> };
  const globalRoots = globalSkillDirs().map((entry) => entry.dir);
  for (const item of body.items ?? []) {
    expect(item.scope).not.toBe("global");
    expect(fixture.skills.some((skill) => skill.name === item.name)).toBe(false);
    if (item.path) {
      for (const root of globalRoots) {
        expect(isUnder(item.path, root)).toBe(false);
      }
    }
  }
}
