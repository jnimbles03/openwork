import { open, readdir, readlink, realpath, stat, writeFile, mkdir, rm } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join, resolve, sep } from "node:path";
import { homedir } from "node:os";
import type { SkillItem } from "./types.js";
import { parseFrontmatter, buildFrontmatter } from "./frontmatter.js";
import { exists } from "./utils.js";
import { validateDescription, validateSkillName } from "./validators.js";
import { ApiError } from "./errors.js";
import { projectSkillsDir } from "./workspace-files.js";

export type SkillWithContent = { item: SkillItem; content: string };

function isWithinRoot(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root.endsWith(sep) ? root : root + sep);
}

async function openedFilePath(fd: number, path: string): Promise<string> {
  if (process.platform === "linux") {
    try {
      return await readlink(`/proc/self/fd/${fd}`);
    } catch {
      // fall back to resolving the path below
    }
  }
  return realpath(path);
}

/**
 * Reads a skill file through a single open handle. When `containRoot` is set,
 * the opened file must live inside that (real) directory; the check is made
 * against the handle itself, so a symlink swapped after the check cannot
 * redirect the read.
 */
async function readSkillFile(path: string, containRoot: string | null): Promise<string | null> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch {
    return null;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile()) return null;
    if (containRoot) {
      const openedPath = await openedFilePath(handle.fd, path);
      if (!isWithinRoot(containRoot, openedPath)) return null;
      const current = await stat(openedPath);
      if (current.dev !== opened.dev || current.ino !== opened.ino) return null;
    }
    return await handle.readFile("utf8");
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

const extractTriggerFromBody = (body: string) => {
  const lines = body.split(/\r?\n/);
  let inWhenSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (/^#{1,6}\s+/.test(trimmed)) {
      const heading = trimmed.replace(/^#{1,6}\s+/, "").trim();
      inWhenSection = /^when to use$/i.test(heading);
      continue;
    }

    if (!inWhenSection) continue;

    const cleaned = trimmed
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+[.)]\s+/, "")
      .trim();

    if (cleaned) return cleaned;
  }

  return "";
};

async function parseSkillEntry(
  skillPath: string,
  entryName: string,
  scope: "project" | "global",
  containRoot: string | null,
): Promise<SkillWithContent | null> {
  const content = await readSkillFile(skillPath, containRoot);
  if (content === null) return null;
  const { data, body } = parseFrontmatter(content);
  const name = typeof data.name === "string" ? data.name : entryName;
  const description = typeof data.description === "string" ? data.description : "";
  const trigger =
    typeof data.trigger === "string"
      ? data.trigger
      : typeof data.when === "string"
        ? data.when
        : extractTriggerFromBody(body);
  try {
    validateSkillName(name);
    validateDescription(description);
  } catch {
    return null;
  }
  if (name !== entryName) return null;
  return {
    item: {
      name,
      description,
      path: skillPath,
      scope,
      trigger: trigger.trim() || undefined,
    },
    content,
  };
}

async function listSkillsInDir(
  dir: string,
  scope: "project" | "global",
  containRoot: string | null,
): Promise<SkillWithContent[]> {
  if (!(await exists(dir))) return [];
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const items: SkillWithContent[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillPath = join(dir, entry.name, "SKILL.md");
    if (await exists(skillPath)) {
      // Direct skill: <dir>/<name>/SKILL.md
      const item = await parseSkillEntry(skillPath, entry.name, scope, containRoot);
      if (item) items.push(item);
    } else {
      // Domain/category folder: <dir>/<domain>/<name>/SKILL.md – scan one level deeper.
      // This supports the convention where global skills are organised as
      //   skills/<domain>/<skill-name>/SKILL.md
      // in addition to the flat   skills/<skill-name>/SKILL.md  layout.
      const domainDir = join(dir, entry.name);
      let subEntries: Dirent[];
      try {
        subEntries = await readdir(domainDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const subEntry of subEntries) {
        if (!subEntry.isDirectory()) continue;
        const subSkillPath = join(domainDir, subEntry.name, "SKILL.md");
        if (!(await exists(subSkillPath))) continue;
        const item = await parseSkillEntry(subSkillPath, subEntry.name, scope, containRoot);
        if (item) items.push(item);
      }
    }
  }
  return items;
}

/**
 * Project skills come only from the workspace directory itself (never its
 * parents), and each file's real location must stay inside that directory.
 * Global skills are read from the host's skill folders only on request.
 */
export async function listSkillsWithContent(
  workspaceRoot: string,
  includeGlobal: boolean,
): Promise<SkillWithContent[]> {
  const items: SkillWithContent[] = [];
  const root = resolve(workspaceRoot);
  const realRoot = await realpath(root).catch(() => null);
  if (realRoot) {
    items.push(...(await listSkillsInDir(join(root, ".opencode", "skills"), "project", realRoot)));
    items.push(...(await listSkillsInDir(join(root, ".claude", "skills"), "project", realRoot)));
  }

  if (includeGlobal) {
    const globalOpenWork = join(homedir(), ".config", "opencode", "skills");
    const globalClaude = join(homedir(), ".claude", "skills");
    const globalAgents = join(homedir(), ".agents", "skills");
    const globalAgentLegacy = join(homedir(), ".agent", "skills");
    items.push(...(await listSkillsInDir(globalOpenWork, "global", null)));
    items.push(...(await listSkillsInDir(globalClaude, "global", null)));
    items.push(...(await listSkillsInDir(globalAgents, "global", null)));
    items.push(...(await listSkillsInDir(globalAgentLegacy, "global", null)));
  }

  const seen = new Set<string>();
  return items.filter(({ item }) => {
    if (seen.has(item.name)) return false;
    seen.add(item.name);
    return true;
  });
}

export async function listSkills(workspaceRoot: string, includeGlobal: boolean): Promise<SkillItem[]> {
  return (await listSkillsWithContent(workspaceRoot, includeGlobal)).map(({ item }) => item);
}

export async function readSkill(
  workspaceRoot: string,
  name: string,
  includeGlobal: boolean,
): Promise<SkillWithContent | null> {
  const items = await listSkillsWithContent(workspaceRoot, includeGlobal);
  return items.find(({ item }) => item.name === name) ?? null;
}

export async function upsertSkill(
  workspaceRoot: string,
  payload: { name: string; content: string; description?: string },
): Promise<{ path: string; action: "added" | "updated" }> {
  const name = payload.name.trim();
  validateSkillName(name);
  if (!payload.content) {
    throw new ApiError(400, "invalid_skill_content", "Skill content is required");
  }

  let content = payload.content;
  const { data, body } = parseFrontmatter(payload.content);
  if (Object.keys(data).length > 0) {
    const frontmatterName = typeof data.name === "string" ? data.name : "";
    const frontmatterDescription = typeof data.description === "string" ? data.description : "";
    if (frontmatterName && frontmatterName !== name) {
      throw new ApiError(400, "invalid_skill_name", "Skill frontmatter name must match payload name");
    }
    validateDescription(frontmatterDescription || payload.description);
    const nextDescription = frontmatterDescription || payload.description || "";
    const frontmatter = buildFrontmatter({
      ...data,
      name,
      description: nextDescription,
    });
    content = frontmatter + body.replace(/^\n/, "");
  } else {
    validateDescription(payload.description);
    const frontmatter = buildFrontmatter({ name, description: payload.description });
    content = frontmatter + payload.content.replace(/^\n/, "");
  }

  const baseDir = projectSkillsDir(workspaceRoot);
  const skillDir = join(baseDir, name);
  await mkdir(skillDir, { recursive: true });
  const skillPath = join(skillDir, "SKILL.md");
  const existed = await exists(skillPath);
  await writeFile(skillPath, content.endsWith("\n") ? content : content + "\n", "utf8");
  return { path: skillPath, action: existed ? "updated" : "added" };
}

export async function deleteSkill(workspaceRoot: string, name: string): Promise<{ path: string }> {
  const trimmed = name.trim();
  validateSkillName(trimmed);
  const baseDir = projectSkillsDir(workspaceRoot);
  const skillDir = join(baseDir, trimmed);
  const skillPath = join(skillDir, "SKILL.md");
  if (!(await exists(skillPath))) {
    throw new ApiError(404, "skill_not_found", `Skill not found: ${trimmed}`);
  }
  await rm(skillDir, { recursive: true, force: true });
  return { path: skillDir };
}
