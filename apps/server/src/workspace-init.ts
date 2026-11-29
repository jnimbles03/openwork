import { basename, join } from "node:path";
import { readFile } from "node:fs/promises";

import { ensureDir, exists } from "./utils.js";
import { ApiError } from "./errors.js";
import { openworkConfigPath, opencodeConfigPath } from "./workspace-files.js";
import { readJsoncFile, writeJsoncFile } from "./jsonc.js";
import { readWorkspaceText, workspaceEntryStats, writeWorkspaceFile } from "./workspace-fs.js";

const OPENWORK_AGENT = `---
description: OpenWork default agent
mode: primary
temperature: 0.2
---

You are OpenWork.

Help the user work on files safely from this workspace. Prefer clear, practical steps. If required setup or credentials are missing, ask one targeted question and continue once provided.
`;

type WorkspaceOpenworkConfig = {
  version: number;
  workspace?: {
    name?: string | null;
    createdAt?: number | null;
    preset?: string | null;
  } | null;
  authorizedRoots: string[];
  reload?: {
    auto?: boolean;
    resume?: boolean;
  } | null;
};

function normalizePreset(preset: string | null | undefined): string {
  const trimmed = preset?.trim() ?? "";
  if (!trimmed) return "starter";
  return trimmed;
}

async function ensureWorkspaceOpenworkConfig(workspaceRoot: string, preset: string): Promise<void> {
  const path = openworkConfigPath(workspaceRoot);
  if (await workspaceEntryStats(workspaceRoot, path)) return;
  const now = Date.now();
  const config: WorkspaceOpenworkConfig = {
    version: 1,
    workspace: {
      name: basename(workspaceRoot) || "Workspace",
      createdAt: now,
      preset,
    },
    authorizedRoots: [workspaceRoot],
    reload: null,
  };
  await writeWorkspaceFile(workspaceRoot, path, JSON.stringify(config, null, 2) + "\n");
}

async function ensureOpencodeConfig(workspaceRoot: string): Promise<void> {
  const path = opencodeConfigPath(workspaceRoot);
  const { data } = await readJsoncFile<Record<string, unknown>>(
    path,
    { $schema: "https://opencode.ai/config.json" },
    { root: workspaceRoot },
  );
  const next: Record<string, unknown> = data && typeof data === "object" && !Array.isArray(data)
    ? { ...data }
    : { $schema: "https://opencode.ai/config.json" };

  if (typeof next.default_agent !== "string" || !next.default_agent.trim()) {
    next.default_agent = "openwork";
  }

  await writeJsoncFile(path, next, { root: workspaceRoot });
}

async function ensureOpenworkAgent(workspaceRoot: string): Promise<void> {
  const agentPath = join(workspaceRoot, ".opencode", "agents", "openwork.md");
  if (await workspaceEntryStats(workspaceRoot, agentPath)) return;
  await writeWorkspaceFile(workspaceRoot, agentPath, OPENWORK_AGENT.endsWith("\n") ? OPENWORK_AGENT : `${OPENWORK_AGENT}\n`);
}

export async function ensureWorkspaceFiles(workspaceRoot: string, presetInput: string): Promise<void> {
  const preset = normalizePreset(presetInput);
  if (!workspaceRoot.trim()) {
    throw new ApiError(400, "invalid_workspace_path", "workspace path is required");
  }
  await ensureDir(workspaceRoot);
  await ensureOpencodeConfig(workspaceRoot);
  await ensureOpenworkAgent(workspaceRoot);
  await ensureWorkspaceOpenworkConfig(workspaceRoot, preset);
}

export async function readRawOpencodeConfig(
  path: string,
  workspaceRoot?: string,
): Promise<{ exists: boolean; content: string | null }> {
  if (workspaceRoot) {
    const content = await readWorkspaceText(workspaceRoot, path);
    return content === null ? { exists: false, content: null } : { exists: true, content };
  }
  const hasFile = await exists(path);
  if (!hasFile) {
    return { exists: false, content: null };
  }
  const content = await readFile(path, "utf8");
  return { exists: true, content };
}
