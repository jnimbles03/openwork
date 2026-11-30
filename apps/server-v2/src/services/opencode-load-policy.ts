import fs from "node:fs";
import path from "node:path";
import { HTTPException } from "hono/http-exception";

// Anything OpenCode loads as code or command configuration (plugins, tools, MCP commands,
// provider SDK packages, formatter/LSP commands, `.opencode` package installs) runs as the
// Server V2 user, so only host scope may write it.
export const HOST_ONLY_MANAGED_KINDS: ReadonlySet<string> = new Set(["mcps", "plugins", "providerConfigs"]);

const CLIENT_PATCHABLE_OPENCODE_KEYS = new Set(["$schema", "permission"]);
const OPENCODE_CONFIG_FILENAMES = new Set(["opencode.json", "opencode.jsonc"]);
const CLIENT_WRITABLE_OPENCODE_DIRS = new Set([
  "agent",
  "agents",
  "command",
  "commands",
  "mode",
  "modes",
  "openwork",
  "skill",
  "skills",
]);

function forbidden(message: string): never {
  throw new HTTPException(403, { message });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function opencodePatchRequiresHost(opencode: unknown) {
  if (!isPlainObject(opencode)) {
    return false;
  }
  return Object.keys(opencode).some((key) => !CLIENT_PATCHABLE_OPENCODE_KEYS.has(key));
}

export function workspaceImportRequiresHost(payload: unknown) {
  if (!isPlainObject(payload)) {
    return false;
  }
  if (opencodePatchRequiresHost(payload.opencode)) {
    return true;
  }
  return Array.isArray(payload.files) && payload.files.length > 0;
}

function normalizeSegment(segment: string) {
  // Windows ignores trailing dots/spaces and treats `name:stream` as `name`; most desktop
  // filesystems are case-insensitive.
  return segment.split(":")[0]!.replace(/[. ]+$/, "").toLowerCase();
}

function isOpencodeConfigDir(segments: string[], index: number) {
  const segment = segments[index];
  return segment === ".opencode" || (segment === "opencode" && segments[index - 1] === ".config");
}

export function isHostOnlyWorkspacePath(relativePath: string) {
  const segments = relativePath.split(/[\\/]+/).filter(Boolean).map(normalizeSegment);
  for (let index = 0; index < segments.length; index += 1) {
    if (OPENCODE_CONFIG_FILENAMES.has(segments[index]!)) {
      return true;
    }
    if (!isOpencodeConfigDir(segments, index)) {
      continue;
    }
    const child = segments[index + 1];
    if (child !== undefined && !CLIENT_WRITABLE_OPENCODE_DIRS.has(child)) {
      return true;
    }
  }
  return false;
}

function isMissingPathError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function resolveRealTarget(target: string) {
  const pending: string[] = [];
  let current = path.resolve(target);
  for (;;) {
    let exists = true;
    try {
      fs.lstatSync(current);
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
      exists = false;
    }
    if (exists) {
      try {
        return path.join(fs.realpathSync.native(current), ...pending);
      } catch {
        return forbidden("Client file writes cannot follow a dangling symlink.");
      }
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return forbidden("Client file writes must stay inside the workspace.");
    }
    pending.unshift(path.basename(current));
    current = parent;
  }
}

function relativeInside(realRoot: string, realTarget: string) {
  const relative = path.relative(realRoot, realTarget);
  if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return forbidden("Client file writes must stay inside the workspace.");
  }
  return relative;
}

export function assertClientMayWritePath(relativePath: string) {
  if (isHostOnlyWorkspacePath(relativePath)) {
    forbidden("Host scope is required to write OpenCode config, plugin, or tool files.");
  }
}

/** Lexical-only check for moves whose source tree cannot be inspected (remote workspaces). */
export function assertClientMayMoveToPath(relativeTo: string) {
  assertClientMayWritePath(relativeTo);
  const segments = relativeTo.split(/[\\/]+/).filter(Boolean).map(normalizeSegment);
  if (segments.some((_, index) => isOpencodeConfigDir(segments, index))) {
    forbidden("Host scope is required to move files into an OpenCode config directory.");
  }
}

/**
 * Resolves the real on-disk destination of a client write and refuses it when that
 * destination is an OpenCode load path or leaves the workspace. Callers must write to the
 * returned path, not the lexical one, so the checked file is the file written.
 */
export function resolveClientWriteTarget(workspaceRoot: string, relativePath: string, lexicalTarget: string) {
  assertClientMayWritePath(relativePath);
  const realRoot = fs.realpathSync.native(workspaceRoot);
  const realTarget = resolveRealTarget(lexicalTarget);
  assertClientMayWritePath(relativeInside(realRoot, realTarget));
  return realTarget;
}

/**
 * Like resolveClientWriteTarget, for moving an existing file or directory: every path the
 * moved tree will occupy is checked, and symlinks may not be moved.
 */
export function resolveClientMoveTarget(workspaceRoot: string, relativeTo: string, lexicalTo: string, sourcePath: string) {
  const realRoot = fs.realpathSync.native(workspaceRoot);
  const realTo = resolveClientWriteTarget(workspaceRoot, relativeTo, lexicalTo);
  const visit = (source: string, destination: string) => {
    const stat = fs.lstatSync(source);
    if (stat.isSymbolicLink()) {
      forbidden("Client file sessions cannot move symlinks.");
    }
    assertClientMayWritePath(relativeInside(realRoot, destination));
    if (!stat.isDirectory()) {
      return;
    }
    for (const entry of fs.readdirSync(source)) {
      visit(path.join(source, entry), path.join(destination, entry));
    }
  };
  visit(sourcePath, realTo);
  return realTo;
}
