import { createRequire } from "node:module";
import { constants as fsConstants } from "node:fs";
import { skillImportFsControl } from "./skill-import-fs-control.mjs";

const require = createRequire(import.meta.url);
const real = require("node:fs/promises");

function followsFinalPath(flags) {
  if (typeof flags !== "number") return true;
  if (typeof fsConstants.O_NOFOLLOW !== "number") return true;
  return (flags & fsConstants.O_NOFOLLOW) !== fsConstants.O_NOFOLLOW;
}

async function follow(target) {
  if (typeof skillImportFsControl.beforeFollow === "function") {
    await skillImportFsControl.beforeFollow(target);
  }
}

export async function readFile(target, options) {
  await follow(target);
  return real.readFile(target, options);
}

export async function open(target, flags, mode) {
  if (followsFinalPath(flags)) await follow(target);
  return real.open(target, flags, mode);
}

export const access = real.access;
export const appendFile = real.appendFile;
export const chmod = real.chmod;
export const chown = real.chown;
export const constants = real.constants;
export const copyFile = real.copyFile;
export const cp = real.cp;
export const glob = real.glob;
export const lchmod = real.lchmod;
export const lchown = real.lchown;
export const link = real.link;
export const lstat = real.lstat;
export const lutimes = real.lutimes;
export const mkdir = real.mkdir;
export const mkdtemp = real.mkdtemp;
export const opendir = real.opendir;
export const readdir = real.readdir;
export const readlink = real.readlink;
export const realpath = real.realpath;
export const rename = real.rename;
export const rm = real.rm;
export const rmdir = real.rmdir;
export const stat = real.stat;
export const statfs = real.statfs;
export const symlink = real.symlink;
export const truncate = real.truncate;
export const unlink = real.unlink;
export const utimes = real.utimes;
export const watch = real.watch;
export const writeFile = real.writeFile;

export default {
  access,
  appendFile,
  chmod,
  chown,
  constants,
  copyFile,
  cp,
  glob,
  lchmod,
  lchown,
  link,
  lstat,
  lutimes,
  mkdir,
  mkdtemp,
  open,
  opendir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  statfs,
  symlink,
  truncate,
  unlink,
  utimes,
  watch,
  writeFile,
};
