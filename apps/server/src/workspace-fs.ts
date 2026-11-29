import { constants, type Dirent, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { ApiError } from "./errors.js";
import { shortId } from "./utils.js";

// Every workspace-relative filesystem access goes through this module.
//
// - Paths are resolved against the real path of the workspace root. Symlinks in
//   parent components are followed only when their real target stays inside the
//   root; the final component is never followed.
// - Each operation resolves and acts while holding a process-wide queue, so the
//   server's own rename/delete/write operations cannot swap a path component
//   between resolution and use.
// - Reads open the resolved path with O_NOFOLLOW and refuse if the opened object
//   is not the one that was resolved.
// - Callers that resolve before an approval prompt pass that target back as
//   `expected`; the operation refuses if the path now resolves elsewhere.

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

type FileIdentity = { dev: number; ino: number };

export type WorkspaceTarget = {
  root: string;
  relativePath: string;
  name: string;
  path: string;
  parentPath: string;
  parentIdentity: FileIdentity | null;
  existing: Stats | null;
  existingAncestor: string;
  missingParents: string[];
};

let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  queue = run.catch(() => undefined);
  return run;
}

function traversalError(): ApiError {
  return new ApiError(400, "invalid_path", "Path traversal is not allowed");
}

function symlinkError(): ApiError {
  return new ApiError(400, "invalid_path", "Symbolic links are not supported for this operation");
}

function changedError(): ApiError {
  return new ApiError(409, "path_changed", "Path changed while the request was being processed");
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined;
}

function identityOf(info: Stats): FileIdentity {
  return { dev: info.dev, ino: info.ino };
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function isInside(root: string, candidate: string): boolean {
  if (candidate === root) return true;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return candidate.startsWith(prefix);
}

async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

function toRelativeParts(rootInput: string, input: string): string[] {
  let raw = String(input ?? "");
  if (raw.includes("\u0000")) {
    throw new ApiError(400, "invalid_path", "Path contains null byte");
  }
  if (isAbsolute(raw)) {
    raw = relative(resolve(rootInput), resolve(raw));
    if (isAbsolute(raw)) throw traversalError();
  }
  const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
  if (!parts.length) {
    throw new ApiError(400, "invalid_path", "Path must point to an entry inside the workspace");
  }
  for (const part of parts) {
    if (part === "." || part === "..") throw traversalError();
  }
  return parts;
}

async function resolveRoot(rootInput: string): Promise<string> {
  try {
    return await realpath(resolve(rootInput));
  } catch {
    throw new ApiError(404, "workspace_not_found", "Workspace directory not found");
  }
}

async function resolveTargetUnlocked(rootInput: string, input: string): Promise<WorkspaceTarget> {
  const parts = toRelativeParts(rootInput, input);
  const root = await resolveRoot(rootInput);
  let current = root;
  let currentIdentity: FileIdentity | null = identityOf(await stat(root));
  const missingParents: string[] = [];
  let existingAncestor = root;

  for (const part of parts.slice(0, -1)) {
    if (missingParents.length) {
      missingParents.push(part);
      current = join(current, part);
      continue;
    }
    const next = join(current, part);
    const info = await lstatOrNull(next);
    if (!info) {
      missingParents.push(part);
      currentIdentity = null;
      current = next;
      continue;
    }
    let directory = next;
    let directoryInfo = info;
    if (info.isSymbolicLink()) {
      try {
        directory = await realpath(next);
      } catch {
        throw traversalError();
      }
      if (!isInside(root, directory)) throw traversalError();
      directoryInfo = await stat(directory);
    }
    if (!directoryInfo.isDirectory()) {
      throw new ApiError(400, "invalid_path", "Path parent is not a directory");
    }
    current = directory;
    currentIdentity = identityOf(directoryInfo);
    existingAncestor = directory;
  }

  const name = parts[parts.length - 1]!;
  const path = join(current, name);
  return {
    root,
    relativePath: parts.join("/"),
    name,
    path,
    parentPath: current,
    parentIdentity: currentIdentity,
    existing: missingParents.length ? null : await lstatOrNull(path),
    existingAncestor,
    missingParents,
  };
}

function assertUnchanged(target: WorkspaceTarget, expected: WorkspaceTarget | undefined) {
  if (!expected) return;
  if (target.path !== expected.path) throw changedError();
  if (expected.parentIdentity) {
    if (!target.parentIdentity || !sameIdentity(target.parentIdentity, expected.parentIdentity)) {
      throw changedError();
    }
  }
}

async function ensureParentUnlocked(target: WorkspaceTarget): Promise<string> {
  let current = target.existingAncestor;
  for (const part of target.missingParents) {
    const next = join(current, part);
    try {
      await mkdir(next);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    const info = await lstat(next);
    if (!info.isDirectory()) {
      throw new ApiError(400, "invalid_path", "Path parent is not a directory");
    }
    current = next;
  }
  if (current !== target.parentPath) throw changedError();
  return current;
}

async function openResolvedFile(target: WorkspaceTarget, flags: number): Promise<FileHandle | null> {
  let handle: FileHandle;
  try {
    handle = await open(target.path, flags | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return null;
    if (code === "ELOOP" || code === "EMLINK") throw symlinkError();
    throw error;
  }
  const opened = await handle.stat();
  if (!target.existing || !sameIdentity(identityOf(opened), identityOf(target.existing))) {
    await handle.close();
    throw changedError();
  }
  return handle;
}

export async function resolveWorkspaceTarget(root: string, path: string): Promise<WorkspaceTarget> {
  return serialized(() => resolveTargetUnlocked(root, path));
}

export async function workspaceEntryStats(root: string, path: string): Promise<Stats | null> {
  return (await resolveWorkspaceTarget(root, path)).existing;
}

export type WorkspaceFileRead = {
  path: string;
  stats: Stats;
  bytes: Buffer | null;
};

// Opens a regular file for reading. The caller owns the returned handle.
export async function openWorkspaceFile(
  root: string,
  path: string,
): Promise<{ path: string; stats: Stats; handle: FileHandle } | null> {
  return serialized(async () => {
    const target = await resolveTargetUnlocked(root, path);
    if (!target.existing) return null;
    if (target.existing.isSymbolicLink()) throw symlinkError();
    if (!target.existing.isFile()) return null;
    const handle = await openResolvedFile(target, constants.O_RDONLY);
    if (!handle) return null;
    try {
      return { path: target.path, stats: await handle.stat(), handle };
    } catch (error) {
      await handle.close();
      throw error;
    }
  });
}

export async function readWorkspaceFile(
  root: string,
  path: string,
  options?: { maxBytes?: number },
): Promise<WorkspaceFileRead | null> {
  const opened = await openWorkspaceFile(root, path);
  if (!opened) return null;
  try {
    if (options?.maxBytes !== undefined && opened.stats.size > options.maxBytes) {
      return { path: opened.path, stats: opened.stats, bytes: null };
    }
    return { path: opened.path, stats: opened.stats, bytes: await opened.handle.readFile() };
  } finally {
    await opened.handle.close();
  }
}

export async function readWorkspaceText(root: string, path: string): Promise<string | null> {
  const result = await readWorkspaceFile(root, path);
  return result?.bytes ? result.bytes.toString("utf8") : null;
}

export async function writeWorkspaceFile(
  root: string,
  path: string,
  data: string | Uint8Array,
  options?: { expected?: WorkspaceTarget; mode?: number; precondition?: (existing: Stats | null) => void },
): Promise<{ path: string; stats: Stats; previous: Stats | null }> {
  return serialized(async () => {
    const target = await resolveTargetUnlocked(root, path);
    assertUnchanged(target, options?.expected);
    if (target.existing?.isSymbolicLink()) throw symlinkError();
    if (target.existing && !target.existing.isFile()) {
      throw new ApiError(400, "invalid_path", "Path must point to a file");
    }
    options?.precondition?.(target.existing);
    const parent = await ensureParentUnlocked(target);
    const destination = join(parent, target.name);
    const tmp = `${destination}.tmp-${shortId()}`;
    const mode = options?.mode ?? (target.existing ? target.existing.mode & 0o777 : 0o666);
    const handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, mode);
    try {
      await handle.writeFile(data);
    } catch (error) {
      await handle.close();
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
    await handle.close();
    try {
      await rename(tmp, destination);
    } catch (error) {
      await unlink(tmp).catch(() => undefined);
      throw error;
    }
    return { path: destination, stats: await lstat(destination), previous: target.existing };
  });
}

export async function appendWorkspaceFile(root: string, path: string, data: string): Promise<void> {
  await serialized(async () => {
    const target = await resolveTargetUnlocked(root, path);
    if (target.existing?.isSymbolicLink()) throw symlinkError();
    if (target.existing && !target.existing.isFile()) {
      throw new ApiError(400, "invalid_path", "Path must point to a file");
    }
    await ensureParentUnlocked(target);
    let handle: FileHandle;
    if (target.existing) {
      const opened = await openResolvedFile(target, constants.O_WRONLY | constants.O_APPEND);
      if (!opened) throw changedError();
      handle = opened;
    } else {
      handle = await open(
        target.path,
        constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
        0o666,
      );
    }
    try {
      await handle.appendFile(data, "utf8");
    } finally {
      await handle.close();
    }
  });
}

export async function makeWorkspaceDirectory(
  root: string,
  path: string,
  options?: { expected?: WorkspaceTarget },
): Promise<string> {
  return serialized(async () => {
    const target = await resolveTargetUnlocked(root, path);
    assertUnchanged(target, options?.expected);
    if (target.existing) {
      if (target.existing.isSymbolicLink()) throw symlinkError();
      if (!target.existing.isDirectory()) {
        throw new ApiError(400, "invalid_path", "Path exists and is not a directory");
      }
      return target.path;
    }
    const parent = await ensureParentUnlocked(target);
    const destination = join(parent, target.name);
    try {
      await mkdir(destination);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    if (!(await lstat(destination)).isDirectory()) {
      throw new ApiError(400, "invalid_path", "Path exists and is not a directory");
    }
    return destination;
  });
}

// Removes the entry itself; a symlink is unlinked, never followed.
export async function removeWorkspaceEntry(
  root: string,
  path: string,
  options?: { recursive?: boolean; expected?: WorkspaceTarget },
): Promise<boolean> {
  return serialized(async () => {
    const target = await resolveTargetUnlocked(root, path);
    assertUnchanged(target, options?.expected);
    if (!target.existing) return false;
    await rm(target.path, { recursive: options?.recursive === true, force: false });
    return true;
  });
}

export async function renameWorkspaceEntry(
  root: string,
  from: string,
  to: string,
  options?: { expectedFrom?: WorkspaceTarget; expectedTo?: WorkspaceTarget },
): Promise<boolean> {
  return serialized(async () => {
    const source = await resolveTargetUnlocked(root, from);
    const destination = await resolveTargetUnlocked(root, to);
    assertUnchanged(source, options?.expectedFrom);
    assertUnchanged(destination, options?.expectedTo);
    if (!source.existing) return false;
    if (source.existing.isSymbolicLink() || destination.existing?.isSymbolicLink()) throw symlinkError();
    const parent = await ensureParentUnlocked(destination);
    await rename(source.path, join(parent, destination.name));
    return true;
  });
}

// Lists a directory inside the workspace. A symlinked directory is listed only
// when its real target stays inside the workspace root.
export async function readWorkspaceDirectory(
  root: string,
  path: string,
): Promise<{ path: string; entries: Dirent[] } | null> {
  return serialized(async () => {
    const target = await resolveTargetUnlocked(root, path);
    if (!target.existing) return null;
    let directory = target.path;
    if (target.existing.isSymbolicLink()) {
      try {
        directory = await realpath(target.path);
      } catch {
        return null;
      }
      if (!isInside(target.root, directory)) throw traversalError();
      if (!(await stat(directory)).isDirectory()) return null;
    } else if (!target.existing.isDirectory()) {
      return null;
    }
    return { path: directory, entries: await readdir(directory, { withFileTypes: true }) };
  });
}

export function workspaceRelativePath(root: string, path: string): string {
  return toRelativeParts(root, path).join("/");
}
