import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import { startServer } from "./server.js";
import type { ServerConfig, SkillItem } from "./types.js";

/**
 * Spec for workspace skill reads:
 * a client token, including a viewer token, may read skill files whose real
 * path stays inside the shared workspace directory. Skill files in parent
 * directories, and skill files reached through a symlink that leaves that
 * directory, stay unread. These tests fail while parent walks are returned.
 */

type Served = {
  port: number;
  stop: (closeActiveConnections?: boolean) => void | Promise<void>;
};

type SkillResponse = {
  item: SkillItem;
  content: string;
};

type SkillListResponse = {
  items: SkillItem[];
};

type ExportResponse = {
  skills: Array<{ name: string; description: string; content: string }>;
};

const HOST_TOKEN = "owt_skills_host_placeholder";
const stops: Array<() => void | Promise<void>> = [];
const roots: string[] = [];

const priorTokenStore = process.env.OPENWORK_TOKEN_STORE;

const sharedMarker = "OPENWORK_SHARED_SKILL_BODY";
const midMarker = "OPENWORK_MID_PARENT_SKILL_BODY";
const ancestorOpenCodeMarker = "OPENWORK_ANCESTOR_OPENCODE_SKILL_BODY";
const ancestorClaudeMarker = "OPENWORK_ANCESTOR_CLAUDE_SKILL_BODY";
const ancestorNestedMarker = "OPENWORK_ANCESTOR_NESTED_SKILL_BODY";
const linkedMarker = "OPENWORK_LINKED_SKILL_BODY";
const repoMarker = "OPENWORK_REPO_PARENT_SKILL_BODY";
const repoClaudeMarker = "OPENWORK_REPO_CLAUDE_SKILL_BODY";
const repoNestedMarker = "OPENWORK_REPO_NESTED_SKILL_BODY";
const aboveGitMarker = "OPENWORK_ABOVE_GIT_SKILL_BODY";
const sharedInRepoMarker = "OPENWORK_SHARED_IN_REPO_SKILL_BODY";

const outsideMarkers = [
  midMarker,
  ancestorOpenCodeMarker,
  ancestorClaudeMarker,
  ancestorNestedMarker,
  linkedMarker,
  repoMarker,
  repoClaudeMarker,
  repoNestedMarker,
  aboveGitMarker,
];

let base = "";
let viewerToken = "";
let sharedRoot = "";
let repoSharedRoot = "";
let outsideFiles: Array<{ path: string; content: string }> = [];

function skillDocument(name: string, marker: string): string {
  return `---\nname: ${name}\ndescription: Procedure stored with this skill directory\n---\n${marker}\n`;
}

async function writeSkill(skillsDir: string, name: string, marker: string): Promise<string> {
  const dir = join(skillsDir, name);
  await mkdir(dir, { recursive: true });
  const content = skillDocument(name, marker);
  const path = join(dir, "SKILL.md");
  await writeFile(path, content, "utf8");
  outsideFiles.push({ path, content });
  return content;
}

async function writeNestedSkill(skillsDir: string, domain: string, name: string, marker: string): Promise<void> {
  await writeSkill(join(skillsDir, domain), name, marker);
}

function clientAuth(): Record<string, string> {
  return { authorization: `Bearer ${viewerToken}` };
}

async function isInside(root: string, candidate: string): Promise<boolean> {
  const realRoot = await realpath(root);
  const realCandidate = await realpath(candidate);
  return realCandidate === realRoot || realCandidate.startsWith(realRoot + sep);
}

beforeAll(async () => {
  const tokenDir = await mkdtemp(join(tmpdir(), "openwork-skill-tokens-"));
  roots.push(tokenDir);
  process.env.OPENWORK_TOKEN_STORE = join(tokenDir, "tokens.json");

  const sandbox = await mkdtemp(join(tmpdir(), "openwork-skill-walk-"));
  roots.push(sandbox);

  sharedRoot = join(sandbox, "mid", "shared");
  const sharedSkillDir = join(sharedRoot, ".opencode", "skills", "ow-shared-skill");
  await mkdir(sharedSkillDir, { recursive: true });
  await writeFile(join(sharedSkillDir, "SKILL.md"), skillDocument("ow-shared-skill", sharedMarker), "utf8");

  await writeSkill(join(sandbox, "mid", ".opencode", "skills"), "ow-mid-opencode", midMarker);
  await writeSkill(join(sandbox, ".opencode", "skills"), "ow-ancestor-opencode", ancestorOpenCodeMarker);
  await writeSkill(join(sandbox, ".claude", "skills"), "ow-ancestor-claude", ancestorClaudeMarker);
  await writeNestedSkill(join(sandbox, ".opencode", "skills"), "ops", "ow-ancestor-nested", ancestorNestedMarker);

  const outsideDir = join(sandbox, "outside-target");
  await mkdir(outsideDir, { recursive: true });
  const linkedTarget = join(outsideDir, "linked.md");
  const linkedContent = skillDocument("ow-linked-skill", linkedMarker);
  await writeFile(linkedTarget, linkedContent, "utf8");
  outsideFiles.push({ path: linkedTarget, content: linkedContent });
  const linkedDir = join(sharedRoot, ".opencode", "skills", "ow-linked-skill");
  await mkdir(linkedDir, { recursive: true });
  await symlink(linkedTarget, join(linkedDir, "SKILL.md"));

  const repo = join(sandbox, "repo");
  repoSharedRoot = join(repo, "shared");
  await mkdir(join(repo, ".git"), { recursive: true });
  await mkdir(join(repoSharedRoot, ".opencode", "skills", "ow-shared-in-repo"), { recursive: true });
  await writeFile(
    join(repoSharedRoot, ".opencode", "skills", "ow-shared-in-repo", "SKILL.md"),
    skillDocument("ow-shared-in-repo", sharedInRepoMarker),
    "utf8",
  );
  await writeSkill(join(repo, ".opencode", "skills"), "ow-repo-opencode", repoMarker);
  await writeSkill(join(repo, ".claude", "skills"), "ow-repo-claude", repoClaudeMarker);
  await writeNestedSkill(join(repo, ".opencode", "skills"), "ops", "ow-repo-nested", repoNestedMarker);
  await writeSkill(join(sandbox, "above", ".opencode", "skills"), "ow-above-git", aboveGitMarker);

  const config: ServerConfig = {
    host: "127.0.0.1",
    port: 0,
    token: "owt_skills_client_placeholder",
    hostToken: HOST_TOKEN,
    approval: { mode: "auto", timeoutMs: 1000 },
    corsOrigins: ["*"],
    workspaces: [
      {
        id: "ws_shared",
        name: "Shared folder",
        path: sharedRoot,
        preset: "starter",
        workspaceType: "local",
      },
      {
        id: "ws_repo",
        name: "Repo shared folder",
        path: repoSharedRoot,
        preset: "starter",
        workspaceType: "local",
      },
    ],
    authorizedRoots: [sharedRoot, repoSharedRoot],
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
  };
  const server = startServer(config) as Served;
  stops.push(() => server.stop(true));
  base = `http://127.0.0.1:${server.port}`;

  const issued = await fetch(`${base}/tokens`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-openwork-host-token": HOST_TOKEN,
    },
    body: JSON.stringify({ scope: "viewer", label: "share viewer" }),
  });
  expect(issued.status).toBe(201);
  const issuedBody = (await issued.json()) as { token: string; scope: string };
  expect(issuedBody.scope).toBe("viewer");
  viewerToken = issuedBody.token;

  const whoami = await fetch(`${base}/whoami`, { headers: clientAuth() });
  expect(whoami.status).toBe(200);
  const actor = (await whoami.json()) as { actor: { scope?: string } };
  expect(actor.actor.scope).toBe("viewer");
});

afterAll(async () => {
  while (stops.length) {
    await stops.pop()?.();
  }
  while (roots.length) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
  if (priorTokenStore === undefined) {
    delete process.env.OPENWORK_TOKEN_STORE;
  } else {
    process.env.OPENWORK_TOKEN_STORE = priorTokenStore;
  }
});

async function listSkills(workspaceId: string): Promise<SkillListResponse> {
  const response = await fetch(`${base}/workspace/${workspaceId}/skills`, { headers: clientAuth() });
  expect(response.status).toBe(200);
  return (await response.json()) as SkillListResponse;
}

async function readSkill(workspaceId: string, name: string): Promise<Response> {
  return fetch(`${base}/workspace/${workspaceId}/skills/${name}`, { headers: clientAuth() });
}

describe.serial("workspace skill reads stay inside the shared folder", () => {
  test("viewer token cannot read a parent skill file by name", async () => {
    const response = await readSkill("ws_shared", "ow-ancestor-opencode");
    const text = await response.text();
    expect(text).not.toContain(ancestorOpenCodeMarker);
    expect(response.status).toBe(404);
  });

  test("viewer token does not receive ancestor skill names, paths, or file text", async () => {
    const unauthenticated = await fetch(`${base}/workspace/ws_shared/skills`);
    expect(unauthenticated.status).toBe(401);

    const listed = await listSkills("ws_shared");
    const names = listed.items.map((item) => item.name);
    expect(names).toContain("ow-shared-skill");
    expect(names).not.toContain("ow-mid-opencode");
    expect(names).not.toContain("ow-ancestor-opencode");
    expect(names).not.toContain("ow-ancestor-claude");
    expect(names).not.toContain("ow-ancestor-nested");

    for (const item of listed.items) {
      expect(await isInside(sharedRoot, item.path)).toBe(true);
    }

    const shared = await readSkill("ws_shared", "ow-shared-skill");
    expect(shared.status).toBe(200);
    const sharedBody = (await shared.json()) as SkillResponse;
    expect(sharedBody.content).toContain(sharedMarker);
    expect(await isInside(sharedRoot, sharedBody.item.path)).toBe(true);

    for (const name of ["ow-mid-opencode", "ow-ancestor-opencode", "ow-ancestor-claude", "ow-ancestor-nested"]) {
      const response = await readSkill("ws_shared", name);
      expect(response.status).toBe(404);
      const text = await response.text();
      for (const marker of outsideMarkers) {
        expect(text).not.toContain(marker);
      }
    }
  });

  test("viewer token does not receive skill files that sit between the shared folder and a parent .git", async () => {
    const listed = await listSkills("ws_repo");
    const names = listed.items.map((item) => item.name);
    expect(names).toContain("ow-shared-in-repo");
    expect(names).not.toContain("ow-repo-opencode");
    expect(names).not.toContain("ow-repo-claude");
    expect(names).not.toContain("ow-repo-nested");
    expect(names).not.toContain("ow-above-git");

    for (const item of listed.items) {
      expect(await isInside(repoSharedRoot, item.path)).toBe(true);
    }

    const shared = await readSkill("ws_repo", "ow-shared-in-repo");
    expect(shared.status).toBe(200);
    const sharedBody = (await shared.json()) as SkillResponse;
    expect(sharedBody.content).toContain(sharedInRepoMarker);

    for (const name of ["ow-repo-opencode", "ow-repo-claude", "ow-repo-nested", "ow-above-git"]) {
      const response = await readSkill("ws_repo", name);
      expect(response.status).toBe(404);
      const text = await response.text();
      for (const marker of outsideMarkers) {
        expect(text).not.toContain(marker);
      }
    }
  });

  test("viewer token does not follow a skill file symlink out of the shared folder", async () => {
    const response = await readSkill("ws_shared", "ow-linked-skill");
    const text = await response.text();
    expect(text).not.toContain(linkedMarker);

    const listed = await listSkills("ws_shared");
    for (const item of listed.items) {
      expect(await isInside(sharedRoot, item.path)).toBe(true);
    }

    if (response.status === 200) {
      const body = JSON.parse(text) as SkillResponse;
      expect(await isInside(sharedRoot, body.item.path)).toBe(true);
      expect(body.content).not.toContain(linkedMarker);
    } else {
      expect(response.status).toBe(404);
    }
  });

  test("workspace export does not include skill files from outside the shared folder", async () => {
    const sharedExport = await fetch(`${base}/workspace/ws_shared/export?sensitive=include`, {
      headers: clientAuth(),
    });
    expect(sharedExport.status).toBe(200);
    const sharedBody = (await sharedExport.json()) as ExportResponse;
    const sharedText = JSON.stringify(sharedBody);
    expect(sharedBody.skills.map((skill) => skill.name)).toContain("ow-shared-skill");
    expect(sharedText).toContain(sharedMarker);
    for (const marker of outsideMarkers) {
      expect(sharedText).not.toContain(marker);
    }
    for (const skill of sharedBody.skills) {
      expect(skill.content.length).toBeGreaterThan(0);
    }

    const repoExport = await fetch(`${base}/workspace/ws_repo/export?sensitive=include`, {
      headers: clientAuth(),
    });
    expect(repoExport.status).toBe(200);
    const repoBody = (await repoExport.json()) as ExportResponse;
    const repoText = JSON.stringify(repoBody);
    expect(repoBody.skills.map((skill) => skill.name)).toContain("ow-shared-in-repo");
    expect(repoText).toContain(sharedInRepoMarker);
    for (const marker of outsideMarkers) {
      expect(repoText).not.toContain(marker);
    }
  });

  test("outside skill files are still on disk after the reads are refused", async () => {
    for (const file of outsideFiles) {
      expect(await readFile(file.path, "utf8")).toBe(file.content);
    }
  });
});
