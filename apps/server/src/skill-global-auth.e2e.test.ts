import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

/**
 * Re-exec under a private HOME. Bun 1.3.9 snapshots HOME at process start
 * (src/bun.js/node/node_os.zig homedir), and the server resolves global skill
 * directories from os.homedir(). The child process is the one that runs tests.
 */
if (process.env.OPENWORK_SKILL_GLOBAL_AUTH_HOME !== "1") {
  const home = mkdtempSync(join(tmpdir(), "ow-skill-home-"));
  let status = 1;
  try {
    const result = spawnSync(process.execPath, ["test", import.meta.path], {
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        OPENWORK_SKILL_GLOBAL_AUTH_HOME: "1",
      },
      stdio: "inherit",
    });
    status = result.status ?? 1;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  process.exit(status);
}

import { startServer } from "./server.js";
import type { ServerConfig } from "./types.js";

type Served = {
  port: number;
  stop: (closeActiveConnections?: boolean) => void | Promise<void>;
};

const HOST_TOKEN = "owt_skill_auth_host_placeholder";
const CLIENT_TOKEN = "owt_skill_auth_client_placeholder";
const WRONG_HOST_TOKEN = "owt_skill_auth_wrong_host_placeholder";

type GlobalSkill = {
  name: string;
  marker: string;
  path: string;
};

const workspaceRoot = mkdtempSync(join(tmpdir(), "ow-skill-ws-"));
const workspaceId = "ws-skill-auth";
const workspaceSkillName = "ow-workspace-skill";
const workspaceSkillMarker = "OPENWORK_WORKSPACE_SKILL_BODY";
const shadowedName = "ow-shadowed-skill";
const workspaceShadowMarker = "OPENWORK_WORKSPACE_SHADOW_BODY";
const globalShadowMarker = "OPENWORK_GLOBAL_SHADOW_BODY";

const globalSkills: GlobalSkill[] = [
  {
    name: "ow-global-opencode",
    marker: "OPENWORK_GLOBAL_SKILL_BODY_OPENCODE",
    path: join(homedir(), ".config", "opencode", "skills", "ow-global-opencode", "SKILL.md"),
  },
  {
    name: "ow-global-claude",
    marker: "OPENWORK_GLOBAL_SKILL_BODY_CLAUDE",
    path: join(homedir(), ".claude", "skills", "ow-global-claude", "SKILL.md"),
  },
  {
    name: "ow-global-agents",
    marker: "OPENWORK_GLOBAL_SKILL_BODY_AGENTS",
    path: join(homedir(), ".agents", "skills", "ow-global-agents", "SKILL.md"),
  },
  {
    name: "ow-global-agent-legacy",
    marker: "OPENWORK_GLOBAL_SKILL_BODY_AGENT_LEGACY",
    path: join(homedir(), ".agent", "skills", "ow-global-agent-legacy", "SKILL.md"),
  },
  {
    name: "ow-global-agents-nested",
    marker: "OPENWORK_GLOBAL_SKILL_BODY_AGENTS_NESTED",
    path: join(homedir(), ".agents", "skills", "ow-domain", "ow-global-agents-nested", "SKILL.md"),
  },
  {
    name: shadowedName,
    marker: globalShadowMarker,
    path: join(homedir(), ".config", "opencode", "skills", shadowedName, "SKILL.md"),
  },
];

const pluginPath = join(homedir(), ".config", "opencode", "plugins", "ow-global-plugin.js");
const pluginMarker = "OPENWORK_GLOBAL_PLUGIN_MARKER";
const commandPath = join(homedir(), ".config", "opencode", "commands", "ow-global-command.md");
const commandMarker = "OPENWORK_GLOBAL_COMMAND_BODY";

const originalFiles = new Map<string, string>();

let base = "";
let stopServer: (() => void | Promise<void>) | null = null;
let viewerToken = "";
let collaboratorToken = "";
let ownerToken = "";

function skillDocument(name: string, marker: string): string {
  return `---\nname: ${name}\ndescription: Authorization test skill ${name}\n---\n${marker}\n`;
}

function writeSkill(path: string, name: string, marker: string) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, skillDocument(name, marker), "utf8");
  originalFiles.set(path, readFileSync(path, "utf8"));
}

function baseConfig(): ServerConfig {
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
        name: "skill-auth",
        path: workspaceRoot,
        preset: "blank",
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

function bearer(token: string, extra?: Record<string, string>): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...(extra ?? {}) };
}

function assertFilesUntouched() {
  for (const [path, content] of originalFiles) {
    let current: string;
    try {
      current = readFileSync(path, "utf8");
    } catch {
      throw new Error(`global file missing after request: ${path}`);
    }
    if (current !== content) {
      throw new Error(`global file changed during request: ${path}`);
    }
  }
}

async function assertHostRequired(response: Response, forbidden: string[]) {
  const text = await response.text();
  const leaked = forbidden.some((part) => part.length > 0 && text.includes(part));
  assertFilesUntouched();
  if (response.status !== 401 || leaked) {
    throw new Error(
      `expected host authorization failure with no global file data, status=${response.status}, leaked=${leaked}`,
    );
  }
  const body = JSON.parse(text) as { code?: string };
  if (body.code !== "unauthorized") {
    throw new Error(`expected unauthorized code, status=${response.status}`);
  }
}

async function issueToken(scope: "viewer" | "collaborator" | "owner"): Promise<string> {
  const response = await fetch(`${base}/tokens`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-openwork-host-token": HOST_TOKEN,
    },
    body: JSON.stringify({ scope, label: scope }),
  });
  if (response.status !== 201) {
    throw new Error(`failed to issue ${scope} token, status=${response.status}`);
  }
  const body = (await response.json()) as { token?: string; scope?: string };
  if (!body.token || body.scope !== scope) {
    throw new Error(`issued ${scope} token was not returned`);
  }
  return body.token;
}

beforeAll(async () => {
  mkdirSync(join(workspaceRoot, ".opencode", "skills", workspaceSkillName), { recursive: true });
  writeFileSync(
    join(workspaceRoot, ".opencode", "skills", workspaceSkillName, "SKILL.md"),
    skillDocument(workspaceSkillName, workspaceSkillMarker),
    "utf8",
  );
  writeSkill(
    join(workspaceRoot, ".opencode", "skills", shadowedName, "SKILL.md"),
    shadowedName,
    workspaceShadowMarker,
  );
  for (const skill of globalSkills) {
    writeSkill(skill.path, skill.name, skill.marker);
  }
  mkdirSync(join(pluginPath, ".."), { recursive: true });
  writeFileSync(pluginPath, `export const marker = "${pluginMarker}";\n`, "utf8");
  originalFiles.set(pluginPath, readFileSync(pluginPath, "utf8"));
  mkdirSync(join(commandPath, ".."), { recursive: true });
  writeFileSync(
    commandPath,
    `---\nname: ow-global-command\ndescription: Authorization test command\n---\n${commandMarker}\n`,
    "utf8",
  );
  originalFiles.set(commandPath, readFileSync(commandPath, "utf8"));

  process.env.OPENWORK_TOKEN_STORE = join(homedir(), "openwork-tokens.json");
  process.env.OPENWORK_ENV_STORE = join(homedir(), "openwork-env.json");

  const server = startServer(baseConfig()) as Served;
  stopServer = () => server.stop(true);
  base = `http://127.0.0.1:${server.port}`;
  viewerToken = await issueToken("viewer");
  collaboratorToken = await issueToken("collaborator");
  ownerToken = await issueToken("owner");
});

afterAll(async () => {
  if (stopServer) await stopServer();
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("global skill authorization", () => {
  const listUrl = () => `${base}/workspace/${workspaceId}/skills?includeGlobal=true`;
  const readUrl = (name: string) =>
    `${base}/workspace/${workspaceId}/skills/${encodeURIComponent(name)}?includeGlobal=true`;
  const forbiddenBits = () => [
    ...globalSkills.flatMap((skill) => [skill.marker, skill.path]),
    pluginMarker,
    pluginPath,
    commandMarker,
  ];

  test("viewer token cannot list host global skills", async () => {
    const response = await fetch(listUrl(), { headers: bearer(viewerToken) });
    await assertHostRequired(response, forbiddenBits());
  });

  test("collaborator token cannot list host global skills", async () => {
    const response = await fetch(listUrl(), { headers: bearer(collaboratorToken) });
    await assertHostRequired(response, forbiddenBits());
  });

  test("configured client token cannot list host global skills", async () => {
    const response = await fetch(listUrl(), { headers: bearer(CLIENT_TOKEN) });
    await assertHostRequired(response, forbiddenBits());
  });

  test("viewer token with a non-matching host header cannot list host global skills", async () => {
    const response = await fetch(listUrl(), {
      headers: bearer(viewerToken, { "x-openwork-host-token": WRONG_HOST_TOKEN }),
    });
    await assertHostRequired(response, forbiddenBits());
  });

  for (const skill of globalSkills.filter((item) => item.name !== shadowedName)) {
    test(`viewer token cannot read host global skill ${skill.name}`, async () => {
      const response = await fetch(readUrl(skill.name), { headers: bearer(viewerToken) });
      await assertHostRequired(response, [skill.marker, skill.path, ...forbiddenBits()]);
    });

    test(`collaborator token cannot read host global skill ${skill.name}`, async () => {
      const response = await fetch(readUrl(skill.name), { headers: bearer(collaboratorToken) });
      await assertHostRequired(response, [skill.marker, skill.path]);
    });
  }

  test("viewer token cannot read a host global skill through the workspace mount", async () => {
    const skill = globalSkills[0]!;
    const response = await fetch(
      `${base}/w/${workspaceId}/workspace/${workspaceId}/skills/${skill.name}?includeGlobal=true`,
      { headers: bearer(viewerToken) },
    );
    await assertHostRequired(response, [skill.marker, skill.path]);
  });

  test("viewer token still reads a workspace skill and does not receive host global skills without includeGlobal", async () => {
    const listed = await fetch(`${base}/workspace/${workspaceId}/skills`, { headers: bearer(viewerToken) });
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as { items: Array<{ name: string; scope: string; path: string }> };
    expect(listBody.items.map((item) => item.name).sort()).toEqual([shadowedName, workspaceSkillName].sort());
    expect(listBody.items.every((item) => item.scope === "project")).toBe(true);
    expect(listBody.items.some((item) => item.path.startsWith(homedir()))).toBe(false);

    const workspaceRead = await fetch(`${base}/workspace/${workspaceId}/skills/${workspaceSkillName}`, {
      headers: bearer(viewerToken),
    });
    expect(workspaceRead.status).toBe(200);
    const workspaceBody = (await workspaceRead.json()) as { content: string; item: { path: string; scope: string } };
    expect(workspaceBody.content).toContain(workspaceSkillMarker);
    expect(workspaceBody.item.scope).toBe("project");
    expect(workspaceBody.item.path.startsWith(workspaceRoot)).toBe(true);

    const globalRead = await fetch(`${base}/workspace/${workspaceId}/skills/${globalSkills[0]!.name}`, {
      headers: bearer(viewerToken),
    });
    const globalText = await globalRead.text();
    assertFilesUntouched();
    if (
      globalRead.status !== 404 ||
      globalText.includes(globalSkills[0]!.marker) ||
      globalText.includes(globalSkills[0]!.path)
    ) {
      throw new Error(
        `expected a workspace-only miss for a host global skill, status=${globalRead.status}, leaked=${
          globalText.includes(globalSkills[0]!.marker) || globalText.includes(globalSkills[0]!.path)
        }`,
      );
    }
  });

  test("viewer token cannot pass includeGlobal when the skill name also exists in the workspace", async () => {
    const response = await fetch(readUrl(shadowedName), { headers: bearer(viewerToken) });
    await assertHostRequired(response, [globalShadowMarker, workspaceShadowMarker]);
  });

  test("owner token can list and read host global skills", async () => {
    const listed = await fetch(listUrl(), { headers: bearer(ownerToken) });
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as { items: Array<{ name: string; path: string; scope: string }> };
    for (const skill of globalSkills) {
      if (skill.name === shadowedName) continue;
      const item = listBody.items.find((entry) => entry.name === skill.name);
      expect(item?.scope).toBe("global");
      expect(item?.path).toBe(skill.path);
    }

    const skill = globalSkills[0]!;
    const read = await fetch(readUrl(skill.name), { headers: bearer(ownerToken) });
    expect(read.status).toBe(200);
    const body = (await read.json()) as { content: string; item: { path: string; scope: string; name: string } };
    expect(body.item.name).toBe(skill.name);
    expect(body.item.scope).toBe("global");
    expect(body.item.path).toBe(skill.path);
    expect(body.content).toContain(skill.marker);
  });

  test("matching host header can read host global skills for a viewer bearer", async () => {
    const skill = globalSkills[1]!;
    const read = await fetch(readUrl(skill.name), {
      headers: bearer(viewerToken, { "x-openwork-host-token": HOST_TOKEN }),
    });
    expect(read.status).toBe(200);
    const body = (await read.json()) as { content: string; item: { path: string; scope: string } };
    expect(body.item.scope).toBe("global");
    expect(body.item.path).toBe(skill.path);
    expect(body.content).toContain(skill.marker);
  });

  test("owner token reads the workspace skill when a host global skill has the same name", async () => {
    const read = await fetch(readUrl(shadowedName), { headers: bearer(ownerToken) });
    expect(read.status).toBe(200);
    const body = (await read.json()) as { content: string; item: { path: string; scope: string } };
    expect(body.item.scope).toBe("project");
    expect(body.item.path.startsWith(workspaceRoot)).toBe(true);
    expect(body.content).toContain(workspaceShadowMarker);
    expect(body.content).not.toContain(globalShadowMarker);
  });

  test("viewer token cannot list host global plugins", async () => {
    const response = await fetch(`${base}/workspace/${workspaceId}/plugins?includeGlobal=true`, {
      headers: bearer(viewerToken),
    });
    await assertHostRequired(response, [pluginPath, pluginMarker, `file://${pluginPath}`]);
  });

  test("collaborator token cannot list host global plugins", async () => {
    const response = await fetch(`${base}/workspace/${workspaceId}/plugins?includeGlobal=true`, {
      headers: bearer(collaboratorToken),
    });
    await assertHostRequired(response, [pluginPath, `file://${pluginPath}`]);
  });

  test("owner token can list host global plugins", async () => {
    const response = await fetch(`${base}/workspace/${workspaceId}/plugins?includeGlobal=true`, {
      headers: bearer(ownerToken),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { items: Array<{ spec: string; path?: string; scope: string }> };
    const item = body.items.find((entry) => entry.scope === "global");
    expect(item?.spec).toBe(`file://${pluginPath}`);
    expect(item?.path).toBe(pluginPath);
  });

  test("viewer token cannot list host global commands and the command file stays unchanged", async () => {
    const response = await fetch(`${base}/workspace/${workspaceId}/commands?scope=global`, {
      headers: bearer(viewerToken),
    });
    await assertHostRequired(response, [commandMarker, commandPath]);
  });
});
