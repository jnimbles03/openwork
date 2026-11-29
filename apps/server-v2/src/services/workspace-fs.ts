import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { RouteError } from "../http.js";

// Every workspace-relative filesystem access goes through this module.
//
// - Paths are resolved against the real path of the workspace root. Symlinks in
//   parent components are followed only when their real target stays inside the
//   root; the final component is never followed.
// - Resolution and the action run synchronously, so no other request handled
//   by this process can rename a path component in between.
// - Reads open the resolved path with O_NOFOLLOW and refuse if the opened object
//   is not the one that was resolved.

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

export type WorkspaceTarget = {
  existing: fs.Stats | null;
  existingAncestor: string;
  missingParents: string[];
  name: string;
  parentPath: string;
  path: string;
  relativePath: string;
  root: string;
};

function traversalError() {
  return new RouteError(400, "invalid_request", "Path traversal is not allowed.");
}

function symlinkError() {
  return new RouteError(400, "invalid_request", "Symbolic links are not supported for this operation.");
}

function changedError() {
  return new RouteError(409, "conflict", "Path changed while the request was being processed.");
}

function errorCode(error: unknown) {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined;
}

function sameIdentity(left: fs.Stats, right: fs.Stats) {
  return left.dev === right.dev && left.ino === right.ino;
}

function isInside(root: string, candidate: string) {
  if (candidate === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate.startsWith(prefix);
}

function lstatOrNull(target: string) {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return null;
    throw error;
  }
}

function toRelativeParts(rootInput: string, input: string) {
  let raw = String(input ?? "");
  if (raw.includes("\u0000")) {
    throw new RouteError(400, "invalid_request", "Path contains a null byte.");
  }
  if (path.isAbsolute(raw)) {
    raw = path.relative(path.resolve(rootInput), path.resolve(raw));
    if (path.isAbsolute(raw)) throw traversalError();
  }
  const parts = raw.replace(/\\/g, "/").split("/").filter(Boolean);
  if (!parts.length) {
    throw new RouteError(400, "invalid_request", "Path must point to an entry inside the workspace.");
  }
  for (const part of parts) {
    if (part === "." || part === "..") throw traversalError();
  }
  return parts;
}

function resolveRoot(rootInput: string) {
  try {
    return fs.realpathSync(path.resolve(rootInput));
  } catch {
    throw new RouteError(404, "not_found", "Workspace directory not found.");
  }
}

export function resolveWorkspaceTarget(rootInput: string, input: string): WorkspaceTarget {
  const parts = toRelativeParts(rootInput, input);
  const root = resolveRoot(rootInput);
  let current = root;
  let existingAncestor = root;
  const missingParents: string[] = [];

  for (const part of parts.slice(0, -1)) {
    if (missingParents.length) {
      missingParents.push(part);
      current = path.join(current, part);
      continue;
    }
    const next = path.join(current, part);
    const info = lstatOrNull(next);
    if (!info) {
      missingParents.push(part);
      current = next;
      continue;
    }
    let directory = next;
    let directoryInfo = info;
    if (info.isSymbolicLink()) {
      try {
        directory = fs.realpathSync(next);
      } catch {
        throw traversalError();
      }
      if (!isInside(root, directory)) throw traversalError();
      directoryInfo = fs.statSync(directory);
    }
    if (!directoryInfo.isDirectory()) {
      throw new RouteError(400, "invalid_request", "Path parent is not a directory.");
    }
    current = directory;
    existingAncestor = directory;
  }

  const name = parts[parts.length - 1]!;
  const target = path.join(current, name);
  return {
    existing: missingParents.length ? null : lstatOrNull(target),
    existingAncestor,
    missingParents,
    name,
    parentPath: current,
    path: target,
    relativePath: parts.join("/"),
    root,
  };
}

function ensureParent(target: WorkspaceTarget) {
  let current = target.existingAncestor;
  for (const part of target.missingParents) {
    const next = path.join(current, part);
    try {
      fs.mkdirSync(next);
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    if (!fs.lstatSync(next).isDirectory()) {
      throw new RouteError(400, "invalid_request", "Path parent is not a directory.");
    }
    current = next;
  }
  if (current !== target.parentPath) throw changedError();
  return current;
}

function openResolvedFile(target: WorkspaceTarget, flags: number) {
  let fd: number;
  try {
    fd = fs.openSync(target.path, flags | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return null;
    if (code === "ELOOP" || code === "EMLINK") throw symlinkError();
    throw error;
  }
  const opened = fs.fstatSync(fd);
  if (!target.existing || !sameIdentity(opened, target.existing)) {
    fs.closeSync(fd);
    throw changedError();
  }
  return { fd, stats: opened };
}

export function workspaceEntryStats(root: string, input: string) {
  return resolveWorkspaceTarget(root, input).existing;
}

// Returns null when the entry is missing or is not a regular file; `bytes` is
// null when the file is larger than `maxBytes`.
export function readWorkspaceFile(root: string, input: string, options?: { maxBytes?: number }) {
  const target = resolveWorkspaceTarget(root, input);
  if (!target.existing) return null;
  if (target.existing.isSymbolicLink()) throw symlinkError();
  if (!target.existing.isFile()) return null;
  const opened = openResolvedFile(target, fs.constants.O_RDONLY);
  if (!opened) return null;
  try {
    if (options?.maxBytes !== undefined && opened.stats.size > options.maxBytes) {
      return { bytes: null, path: target.path, stats: opened.stats };
    }
    return { bytes: fs.readFileSync(opened.fd), path: target.path, stats: opened.stats };
  } finally {
    fs.closeSync(opened.fd);
  }
}

export function readWorkspaceText(root: string, input: string) {
  const result = readWorkspaceFile(root, input);
  return result?.bytes ? result.bytes.toString("utf8") : null;
}

export function writeWorkspaceFile(
  root: string,
  input: string,
  data: string | Uint8Array,
  options?: { precondition?: (existing: fs.Stats | null) => void },
) {
  const target = resolveWorkspaceTarget(root, input);
  if (target.existing?.isSymbolicLink()) throw symlinkError();
  if (target.existing && !target.existing.isFile()) {
    throw new RouteError(400, "invalid_request", "Path must point to a file.");
  }
  options?.precondition?.(target.existing);
  const parent = ensureParent(target);
  const destination = path.join(parent, target.name);
  const tmp = `${destination}.tmp-${randomUUID()}`;
  const mode = target.existing ? target.existing.mode & 0o777 : 0o666;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, mode);
  try {
    fs.writeFileSync(fd, data);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, destination);
  } catch (error) {
    fs.rmSync(tmp, { force: true });
    throw error;
  }
  return { path: destination, previous: target.existing, stats: fs.lstatSync(destination) };
}

export function appendWorkspaceFile(root: string, input: string, data: string) {
  const target = resolveWorkspaceTarget(root, input);
  if (target.existing?.isSymbolicLink()) throw symlinkError();
  if (target.existing && !target.existing.isFile()) {
    throw new RouteError(400, "invalid_request", "Path must point to a file.");
  }
  ensureParent(target);
  const fd = target.existing
    ? openResolvedFile(target, fs.constants.O_WRONLY | fs.constants.O_APPEND)?.fd
    : fs.openSync(
        target.path,
        fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
        0o666,
      );
  if (fd === undefined) throw changedError();
  try {
    fs.writeSync(fd, data);
  } finally {
    fs.closeSync(fd);
  }
}

export function makeWorkspaceDirectory(root: string, input: string) {
  const target = resolveWorkspaceTarget(root, input);
  if (target.existing) {
    if (target.existing.isSymbolicLink()) throw symlinkError();
    if (!target.existing.isDirectory()) {
      throw new RouteError(400, "invalid_request", "Path exists and is not a directory.");
    }
    return target.path;
  }
  const destination = path.join(ensureParent(target), target.name);
  try {
    fs.mkdirSync(destination);
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
  }
  if (!fs.lstatSync(destination).isDirectory()) {
    throw new RouteError(400, "invalid_request", "Path exists and is not a directory.");
  }
  return destination;
}

// Removes the entry itself; a symlink is unlinked, never followed.
export function removeWorkspaceEntry(root: string, input: string, options?: { recursive?: boolean }) {
  const target = resolveWorkspaceTarget(root, input);
  if (!target.existing) return null;
  fs.rmSync(target.path, { force: false, recursive: options?.recursive === true });
  return target.path;
}

export function renameWorkspaceEntry(root: string, from: string, to: string) {
  const source = resolveWorkspaceTarget(root, from);
  const destination = resolveWorkspaceTarget(root, to);
  if (!source.existing) return null;
  if (source.existing.isSymbolicLink() || destination.existing?.isSymbolicLink()) throw symlinkError();
  const destinationPath = path.join(ensureParent(destination), destination.name);
  fs.renameSync(source.path, destinationPath);
  return { from: source.path, to: destinationPath };
}

// Lists a directory inside the workspace. A symlinked directory is listed only
// when its real target stays inside the workspace root.
export function readWorkspaceDirectory(root: string, input: string) {
  const target = resolveWorkspaceTarget(root, input);
  if (!target.existing) return null;
  let directory = target.path;
  if (target.existing.isSymbolicLink()) {
    try {
      directory = fs.realpathSync(target.path);
    } catch {
      return null;
    }
    if (!isInside(target.root, directory)) throw traversalError();
    if (!fs.statSync(directory).isDirectory()) return null;
  } else if (!target.existing.isDirectory()) {
    return null;
  }
  return { entries: fs.readdirSync(directory, { withFileTypes: true }), path: directory };
}
