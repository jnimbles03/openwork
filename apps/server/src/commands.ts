import { readdir, readFile, writeFile } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { CommandItem } from "./types.js";
import { parseFrontmatter, buildFrontmatter } from "./frontmatter.js";
import { exists } from "./utils.js";
import { projectCommandsDir } from "./workspace-files.js";
import { validateCommandName, sanitizeCommandName } from "./validators.js";
import { ApiError } from "./errors.js";
import { readWorkspaceDirectory, readWorkspaceText, removeWorkspaceEntry, writeWorkspaceFile } from "./workspace-fs.js";

function normalizeCommandFrontmatter(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(data).filter(([, value]) => value !== null && value !== undefined),
  );
}

// `root` is set for workspace commands so reads and repairs stay inside it.
async function readCommandText(filePath: string, root: string | undefined): Promise<string | null> {
  if (!root) return readFile(filePath, "utf8");
  try {
    return await readWorkspaceText(root, filePath);
  } catch (error) {
    if (error instanceof ApiError) return null;
    throw error;
  }
}

async function repairLegacyCommandFile(
  filePath: string,
  content: string,
  root: string | undefined,
): Promise<{ data: Record<string, unknown>; body: string }> {
  const parsed = parseFrontmatter(content);
  if (parsed.data.model !== null) {
    return parsed;
  }

  const nextContent = buildFrontmatter(normalizeCommandFrontmatter(parsed.data)) + parsed.body.replace(/^\n?/, "\n");
  if (root) {
    await writeWorkspaceFile(root, filePath, nextContent);
  } else {
    await writeFile(filePath, nextContent, "utf8");
  }
  return {
    data: normalizeCommandFrontmatter(parsed.data),
    body: parsed.body,
  };
}

async function listCommandsInDir(dir: string, scope: "workspace" | "global", root?: string): Promise<CommandItem[]> {
  let entries: Dirent[];
  if (root) {
    try {
      entries = (await readWorkspaceDirectory(root, dir))?.entries ?? [];
    } catch (error) {
      if (error instanceof ApiError) return [];
      throw error;
    }
  } else {
    if (!(await exists(dir))) return [];
    entries = await readdir(dir, { withFileTypes: true });
  }
  const items: CommandItem[] = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".md")) continue;
    const filePath = join(dir, entry.name);
    const content = await readCommandText(filePath, root);
    if (content === null) continue;
    const { data, body } = await repairLegacyCommandFile(filePath, content, root);
    const name = typeof data.name === "string" ? data.name : entry.name.replace(/\.md$/, "");
    try {
      validateCommandName(name);
    } catch {
      continue;
    }
    items.push({
      name,
      description: typeof data.description === "string" ? data.description : undefined,
      template: body.trim(),
      agent: typeof data.agent === "string" ? data.agent : undefined,
      model: typeof data.model === "string" ? data.model : null,
      subtask: typeof data.subtask === "boolean" ? data.subtask : undefined,
      scope,
    });
  }
  return items;
}

export async function listCommands(workspaceRoot: string, scope: "workspace" | "global"): Promise<CommandItem[]> {
  if (scope === "global") {
    const dir = join(homedir(), ".config", "opencode", "commands");
    return listCommandsInDir(dir, "global");
  }
  return listCommandsInDir(projectCommandsDir(workspaceRoot), "workspace", workspaceRoot);
}

export async function upsertCommand(
  workspaceRoot: string,
  payload: { name: string; description?: string; template: string; agent?: string; model?: string | null; subtask?: boolean },
): Promise<string> {
  if (!payload.template || payload.template.trim().length === 0) {
    throw new ApiError(400, "invalid_command_template", "Command template is required");
  }
  const sanitized = sanitizeCommandName(payload.name);
  validateCommandName(sanitized);
  const frontmatter = buildFrontmatter(normalizeCommandFrontmatter({
    name: sanitized,
    description: payload.description,
    agent: payload.agent,
    model: payload.model,
    subtask: payload.subtask ?? false,
  }));
  const content = frontmatter + "\n" + payload.template.trim() + "\n";
  const path = join(projectCommandsDir(workspaceRoot), `${sanitized}.md`);
  await writeWorkspaceFile(workspaceRoot, path, content);
  return path;
}

export async function repairCommands(workspaceRoot: string): Promise<void> {
  await listCommandsInDir(projectCommandsDir(workspaceRoot), "workspace", workspaceRoot);
}

export async function deleteCommand(workspaceRoot: string, name: string): Promise<void> {
  const sanitized = sanitizeCommandName(name);
  validateCommandName(sanitized);
  const path = join(projectCommandsDir(workspaceRoot), `${sanitized}.md`);
  await removeWorkspaceEntry(workspaceRoot, path);
}
