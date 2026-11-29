import { readdir, readFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import type { SkillItem } from "./types.js";
import { parseFrontmatter, buildFrontmatter } from "./frontmatter.js";
import { exists } from "./utils.js";
import { validateDescription, validateSkillName } from "./validators.js";
import { ApiError } from "./errors.js";
import { projectSkillsDir } from "./workspace-files.js";
import {
  readWorkspaceDirectory,
  readWorkspaceText,
  removeWorkspaceEntry,
  workspaceEntryStats,
  writeWorkspaceFile,
} from "./workspace-fs.js";

export type SkillEntry = { item: SkillItem; content: string };

async function findWorkspaceRoots(workspaceRoot: string): Promise<string[]> {
  const roots: string[] = [];
  let current = resolve(workspaceRoot);
  while (true) {
    roots.push(current);
    const gitPath = join(current, ".git");
    if (await exists(gitPath)) break;
    const parent = resolve(current, "..");
    if (parent === current) break;
    current = parent;
  }
  return roots;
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

// `root` is set for project skills; their files are read through the workspace
// containment layer so a symlinked skills directory cannot reach outside it.
async function readSkillText(skillPath: string, root: string | undefined): Promise<string | null> {
  if (!root) {
    if (!(await exists(skillPath))) return null;
    return readFile(skillPath, "utf8");
  }
  try {
    return await readWorkspaceText(root, skillPath);
  } catch (error) {
    if (error instanceof ApiError) return null;
    throw error;
  }
}

async function listSkillDir(dir: string, root: string | undefined): Promise<Dirent[]> {
  if (!root) {
    if (!(await exists(dir))) return [];
    return readdir(dir, { withFileTypes: true });
  }
  try {
    return (await readWorkspaceDirectory(root, dir))?.entries ?? [];
  } catch (error) {
    if (error instanceof ApiError) return [];
    throw error;
  }
}

function parseSkillEntry(
  content: string,
  skillPath: string,
  entryName: string,
  scope: "project" | "global",
): SkillEntry | null {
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

async function listSkillsInDir(dir: string, scope: "project" | "global", root?: string): Promise<SkillEntry[]> {
  const entries = await listSkillDir(dir, root);
  const items: SkillEntry[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const skillPath = join(dir, entry.name, "SKILL.md");
    const content = await readSkillText(skillPath, root);
    if (content !== null) {
      // Direct skill: <dir>/<name>/SKILL.md
      const item = parseSkillEntry(content, skillPath, entry.name, scope);
      if (item) items.push(item);
    } else {
      // Domain/category folder: <dir>/<domain>/<name>/SKILL.md – scan one level deeper.
      // This supports the convention where global skills are organised as
      //   skills/<domain>/<skill-name>/SKILL.md
      // in addition to the flat   skills/<skill-name>/SKILL.md  layout.
      const domainDir = join(dir, entry.name);
      let subEntries: Dirent[];
      try {
        subEntries = await listSkillDir(domainDir, root);
      } catch {
        continue;
      }
      for (const subEntry of subEntries) {
        if (!subEntry.isDirectory()) continue;
        const subSkillPath = join(domainDir, subEntry.name, "SKILL.md");
        const subContent = await readSkillText(subSkillPath, root);
        if (subContent === null) continue;
        const item = parseSkillEntry(subContent, subSkillPath, subEntry.name, scope);
        if (item) items.push(item);
      }
    }
  }
  return items;
}

export async function listSkillEntries(workspaceRoot: string, includeGlobal: boolean): Promise<SkillEntry[]> {
  const roots = await findWorkspaceRoots(workspaceRoot);
  const items: SkillEntry[] = [];
  for (const root of roots) {
    const opencodeDir = join(root, ".opencode", "skills");
    const claudeDir = join(root, ".claude", "skills");
    items.push(...(await listSkillsInDir(opencodeDir, "project", root)));
    items.push(...(await listSkillsInDir(claudeDir, "project", root)));
  }

  if (includeGlobal) {
    const globalOpenWork = join(homedir(), ".config", "opencode", "skills");
    const globalClaude = join(homedir(), ".claude", "skills");
    const globalAgents = join(homedir(), ".agents", "skills");
    const globalAgentLegacy = join(homedir(), ".agent", "skills");
    items.push(...(await listSkillsInDir(globalOpenWork, "global")));
    items.push(...(await listSkillsInDir(globalClaude, "global")));
    items.push(...(await listSkillsInDir(globalAgents, "global")));
    items.push(...(await listSkillsInDir(globalAgentLegacy, "global")));
  }

  const seen = new Set<string>();
  return items.filter((entry) => {
    if (seen.has(entry.item.name)) return false;
    seen.add(entry.item.name);
    return true;
  });
}

export async function listSkills(workspaceRoot: string, includeGlobal: boolean): Promise<SkillItem[]> {
  return (await listSkillEntries(workspaceRoot, includeGlobal)).map((entry) => entry.item);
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

  const skillPath = join(projectSkillsDir(workspaceRoot), name, "SKILL.md");
  const written = await writeWorkspaceFile(workspaceRoot, skillPath, content.endsWith("\n") ? content : content + "\n");
  return { path: skillPath, action: written.previous ? "updated" : "added" };
}

export async function deleteSkill(workspaceRoot: string, name: string): Promise<{ path: string }> {
  const trimmed = name.trim();
  validateSkillName(trimmed);
  const baseDir = projectSkillsDir(workspaceRoot);
  const skillDir = join(baseDir, trimmed);
  const skillPath = join(skillDir, "SKILL.md");
  if (!(await workspaceEntryStats(workspaceRoot, skillPath))) {
    throw new ApiError(404, "skill_not_found", `Skill not found: ${trimmed}`);
  }
  await removeWorkspaceEntry(workspaceRoot, skillDir, { recursive: true });
  return { path: skillDir };
}
