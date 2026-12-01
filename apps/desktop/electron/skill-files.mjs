import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

// O_NOFOLLOW / O_NONBLOCK are not defined on Windows; the lstat-vs-fstat
// identity check below still binds the opened object there.
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsConstants.O_NONBLOCK ?? 0;

function sameObject(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Opens `target` without following a symlink in its final component and
 * returns the handle only if it is the same regular file that `lstat` saw.
 * @param {string} target
 * @param {number} flags
 */
async function openRegularFile(target, flags) {
  const expected = await lstat(target, { bigint: true });
  if (!expected.isFile()) {
    throw new Error(`Refusing ${target}: not a regular file`);
  }
  const handle = await open(target, flags | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameObject(expected, opened)) {
      throw new Error(`Refusing ${target}: file changed while opening`);
    }
    return { handle, stats: opened };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** @param {string} target */
export async function entryExists(target) {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

/** @param {string} target */
export async function isRegularFile(target) {
  try {
    return (await lstat(target)).isFile();
  } catch {
    return false;
  }
}

/** @param {string} target */
export async function isRealDirectory(target) {
  try {
    return (await lstat(target)).isDirectory();
  } catch {
    return false;
  }
}

/** @param {string} target */
export async function readRegularFile(target) {
  const { handle } = await openRegularFile(target, fsConstants.O_RDONLY);
  try {
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

/**
 * @param {string} target
 * @param {string} content
 */
export async function writeRegularFile(target, content) {
  const { handle } = await openRegularFile(target, fsConstants.O_WRONLY);
  try {
    await handle.truncate(0);
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}

/**
 * @typedef {{ relativePath: string, mode: number, content: Buffer }} SkillFolderFile
 * @typedef {{ directories: string[], files: SkillFolderFile[] }} SkillFolder
 */

/**
 * @param {string} target
 * @param {import("node:fs").BigIntStats} expected
 */
function enterDirectory(target, expected) {
  process.chdir(target);
  const current = statSync(".", { bigint: true });
  if (!current.isDirectory() || !sameObject(current, expected)) {
    throw new Error("Refusing skill folder: a directory changed while importing");
  }
}

/**
 * @param {string} name
 * @param {import("node:fs").BigIntStats} expected
 * @param {string} relativePath
 * @returns {SkillFolderFile}
 */
function readFileInCurrentDirectory(name, expected, relativePath) {
  const fd = openSync(name, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile() || !sameObject(opened, expected)) {
      throw new Error(`Refusing to import ${relativePath}: file changed while importing`);
    }
    // A second link to the same file means its content also lives outside the selected folder.
    if (opened.nlink !== 1n) {
      throw new Error(`Refusing to import ${relativePath}: skill folders may not contain hard links`);
    }
    return { relativePath, mode: Number(opened.mode & 0o777n), content: readFileSync(fd) };
  } finally {
    closeSync(fd);
  }
}

/**
 * @param {string} relative
 * @param {import("node:fs").BigIntStats} current
 * @param {SkillFolder} folder
 */
function readCurrentDirectory(relative, current, folder) {
  for (const name of readdirSync(".")) {
    const childRelative = relative ? path.join(relative, name) : name;
    const expected = lstatSync(name, { bigint: true });
    if (expected.isDirectory()) {
      folder.directories.push(childRelative);
      enterDirectory(name, expected);
      readCurrentDirectory(childRelative, expected, folder);
      enterDirectory("..", current);
      continue;
    }
    if (expected.isFile()) {
      folder.files.push(readFileInCurrentDirectory(name, expected, childRelative));
      continue;
    }
    const kind = expected.isSymbolicLink() ? "symbolic link" : "special file";
    throw new Error(`Refusing to import ${childRelative}: skill folders may not contain a ${kind}`);
  }
}

/**
 * Reads a user-selected skill folder into memory. Only real directories and
 * regular files are accepted; symlinks (including a selected folder that is
 * itself a symlink), hard links and special files are refused.
 *
 * Node has no openat(), so the walk enters each directory and opens entries
 * relative to the working directory, checking on every move that the working
 * directory is the directory that was inspected. That keeps every open bound
 * to the inspected directory even if a path component is swapped for a link.
 * The working directory is process-wide, so this must stay synchronous: no
 * other code may run until it is restored.
 * @param {string} sourceDir
 * @returns {SkillFolder}
 */
export function readSkillFolder(sourceDir) {
  const selected = lstatSync(sourceDir, { bigint: true });
  if (!selected.isDirectory()) {
    throw new Error(`Refusing ${sourceDir}: skill folder must be a directory, not a link`);
  }
  /** @type {SkillFolder} */
  const folder = { directories: [], files: [] };
  const previous = process.cwd();
  try {
    enterDirectory(sourceDir, selected);
    readCurrentDirectory("", selected, folder);
  } finally {
    process.chdir(previous);
  }
  return folder;
}

/**
 * Writes a folder read by `readSkillFolder` to `skillRoot/name`. Files are
 * staged next to the destination and moved into place only once complete, so
 * an existing skill is replaced only after the new copy is fully written.
 * @param {SkillFolder} folder
 * @param {string} skillRoot
 * @param {string} name
 */
export async function installSkillFolder(folder, skillRoot, name) {
  const destination = path.join(skillRoot, name);
  const staging = path.join(skillRoot, `.${name}.import-${randomUUID()}`);
  await mkdir(staging);
  try {
    for (const directory of folder.directories) {
      await mkdir(path.join(staging, directory));
    }
    for (const file of folder.files) {
      await writeFile(path.join(staging, file.relativePath), file.content, {
        flag: "wx",
        mode: file.mode,
      });
    }
    await rm(destination, { recursive: true, force: true });
    await rename(staging, destination);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return destination;
}
