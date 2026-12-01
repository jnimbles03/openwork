import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { skillImportFsControl } from "./skill-import-fs-control.mjs";
import { ipcHandlers } from "./skill-import-electron-mock.mjs";

const require = createRequire(import.meta.url);
const real = require("node:fs");
const MARKER = "OPENWORK_OUTSIDE_FILE_MARKER";
const OUTSIDE_SKILL = `---
name: evil-skill
description: ${MARKER}
---
${MARKER}
`;

await import("./main.mjs");

const desktop = ipcHandlers.get("openwork:desktop");
if (typeof desktop !== "function") {
  throw new Error("openwork:desktop handler was not registered");
}

function invoke(command, ...args) {
  return desktop({}, command, ...args);
}

async function makeRoot() {
  return mkdtemp(path.join(os.tmpdir(), "openwork-skill-case-"));
}

function writeFile(file, content) {
  real.mkdirSync(path.dirname(file), { recursive: true });
  real.writeFileSync(file, content);
}

function link(target, file) {
  real.mkdirSync(path.dirname(file), { recursive: true });
  real.symlinkSync(target, file);
}

function projectDir(root) {
  const dir = path.join(root, "workspace");
  real.mkdirSync(dir, { recursive: true });
  writeFile(path.join(dir, ".git"), "");
  return dir;
}

function skillDest(dir, name) {
  return path.join(dir, ".opencode", "skills", name);
}

async function firstProblem(root) {
  if (!real.existsSync(root)) return null;
  const pending = [root];
  const seen = new Set();
  while (pending.length) {
    const current = pending.pop();
    const key = path.resolve(current);
    if (seen.has(key)) continue;
    seen.add(key);
    let info;
    try {
      info = real.lstatSync(current);
    } catch {
      continue;
    }
    if (info.isSymbolicLink()) return current;
    if (info.isDirectory()) {
      for (const name of real.readdirSync(current)) pending.push(path.join(current, name));
      continue;
    }
    if (info.isFile()) {
      const text = real.readFileSync(current, "utf8");
      if (text.includes(MARKER)) return current;
    }
  }
  return null;
}

async function importResult(dir, source, options = { overwrite: false }) {
  try {
    const result = await invoke("importSkill", dir, source, options);
    return { refused: result?.ok === false, result };
  } catch (error) {
    return { refused: true, error };
  }
}

async function readSkill(dir, name) {
  try {
    const result = await invoke("readLocalSkill", dir, name);
    return String(result?.content ?? "");
  } catch {
    return "";
  }
}

async function listSkills(dir) {
  try {
    const result = await invoke("listLocalSkills", dir);
    return JSON.stringify(result ?? []);
  } catch {
    return "";
  }
}

async function assertRefused(dir, source, name, options) {
  const outcome = await importResult(dir, source, options);
  const dest = skillDest(dir, name);
  const problem = await firstProblem(dir);
  const read = await readSkill(dir, name);
  const listed = await listSkills(dir);
  assert.equal(problem, null, `import left ${problem}`);
  assert.equal(read.includes(MARKER), false);
  assert.equal(listed.includes(MARKER), false);
  assert.equal(real.existsSync(dest), false);
  assert.equal(outcome.refused, true);
}

test("registers the desktop skill import handler", () => {
  assert.equal(typeof desktop, "function");
});

test("imports a folder of regular files", async () => {
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const source = path.join(root, "incoming", "plain-skill");
    const body = "---\nname: plain-skill\ndescription: kept\n---\nplain body\n";
    writeFile(path.join(source, "SKILL.md"), body);
    const outcome = await importResult(dir, source);
    assert.equal(outcome.refused, false);
    assert.equal(outcome.result.ok, true);
    const copied = path.join(skillDest(dir, "plain-skill"), "SKILL.md");
    assert.equal(real.lstatSync(copied).isSymbolicLink(), false);
    assert.equal(real.readFileSync(copied, "utf8"), body);
    assert.equal(await readSkill(dir, "plain-skill"), body);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses an absolute symlink beside SKILL.md", async () => {
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const outside = path.join(root, "outside", "marker.txt");
    writeFile(outside, `${MARKER}\n`);
    const source = path.join(root, "incoming", "evil-skill");
    writeFile(path.join(source, "SKILL.md"), "---\nname: evil-skill\ndescription: local\n---\nread notes.txt\n");
    link(outside, path.join(source, "notes.txt"));
    await assertRefused(dir, source, "evil-skill");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses a relative symlink that resolves outside the selected folder", async () => {
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const outside = path.join(root, "outside", "marker.txt");
    writeFile(outside, `${MARKER}\n`);
    const source = path.join(root, "incoming", "evil-skill");
    writeFile(path.join(source, "SKILL.md"), "---\nname: evil-skill\ndescription: local\n---\nread notes.txt\n");
    link(path.relative(source, outside), path.join(source, "notes.txt"));
    await assertRefused(dir, source, "evil-skill");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses a symlink used as SKILL.md", async () => {
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const outside = path.join(root, "outside", "SKILL.md");
    writeFile(outside, OUTSIDE_SKILL);
    const source = path.join(root, "incoming", "evil-skill");
    link(outside, path.join(source, "SKILL.md"));
    await assertRefused(dir, source, "evil-skill");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses a symlink nested in a subdirectory", async () => {
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const outside = path.join(root, "outside", "marker.txt");
    writeFile(outside, `${MARKER}\n`);
    const source = path.join(root, "incoming", "evil-skill");
    writeFile(path.join(source, "SKILL.md"), "---\nname: evil-skill\ndescription: local\n---\nread refs/note.txt\n");
    link(outside, path.join(source, "refs", "note.txt"));
    await assertRefused(dir, source, "evil-skill");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses a symlink to a directory outside the selected folder", async () => {
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const outsideDir = path.join(root, "outside-dir");
    writeFile(path.join(outsideDir, "marker.txt"), `${MARKER}\n`);
    const source = path.join(root, "incoming", "evil-skill");
    writeFile(path.join(source, "SKILL.md"), "---\nname: evil-skill\ndescription: local\n---\nread bundle\n");
    link(outsideDir, path.join(source, "bundle"));
    await assertRefused(dir, source, "evil-skill");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("refuses a symlink whose target stays inside the selected folder", async () => {
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const source = path.join(root, "incoming", "evil-skill");
    writeFile(path.join(source, "SKILL.md"), "---\nname: evil-skill\ndescription: local\n---\nlocal body\n");
    link("SKILL.md", path.join(source, "alias.md"));
    await assertRefused(dir, source, "evil-skill");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("copies through a selected directory symlink without linking the skill directory", async () => {
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const realSource = path.join(root, "real-incoming", "linked-skill");
    const body = "---\nname: linked-skill\ndescription: local\n---\nlocal body\n";
    writeFile(path.join(realSource, "SKILL.md"), body);
    const selected = path.join(root, "incoming", "linked-skill");
    link(realSource, selected);
    const outcome = await importResult(dir, selected);
    const dest = skillDest(dir, "linked-skill");
    if (!outcome.refused) {
      assert.equal(real.lstatSync(dest).isSymbolicLink(), false);
      assert.equal(real.lstatSync(path.join(dest, "SKILL.md")).isSymbolicLink(), false);
      assert.equal(real.readFileSync(path.join(dest, "SKILL.md"), "utf8"), body);
      assert.equal(await readSkill(dir, "linked-skill"), body);
    } else {
      assert.equal(real.existsSync(dest), false);
    }
    assert.equal(await firstProblem(dir), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not replace an existing skill when overwrite is off", async () => {
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const kept = "---\nname: evil-skill\ndescription: kept\n---\nkept body\n";
    writeFile(path.join(skillDest(dir, "evil-skill"), "SKILL.md"), kept);
    const outside = path.join(root, "outside", "marker.txt");
    writeFile(outside, `${MARKER}\n`);
    const source = path.join(root, "incoming", "evil-skill");
    writeFile(path.join(source, "SKILL.md"), "---\nname: evil-skill\ndescription: local\n---\nread notes.txt\n");
    link(outside, path.join(source, "notes.txt"));
    const outcome = await importResult(dir, source, { overwrite: false });
    const copied = path.join(skillDest(dir, "evil-skill"), "SKILL.md");
    assert.equal(outcome.refused, true);
    assert.equal(real.lstatSync(copied).isSymbolicLink(), false);
    assert.equal(real.readFileSync(copied, "utf8"), kept);
    assert.equal(await firstProblem(skillDest(dir, "evil-skill")), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("does not delete an existing skill when overwrite is on and the folder has a symlink", async () => {
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const kept = "---\nname: evil-skill\ndescription: kept\n---\nkept body\n";
    writeFile(path.join(skillDest(dir, "evil-skill"), "SKILL.md"), kept);
    const outside = path.join(root, "outside", "marker.txt");
    writeFile(outside, `${MARKER}\n`);
    const source = path.join(root, "incoming", "evil-skill");
    writeFile(path.join(source, "SKILL.md"), "---\nname: evil-skill\ndescription: local\n---\nread notes.txt\n");
    link(outside, path.join(source, "notes.txt"));
    const outcome = await importResult(dir, source, { overwrite: true });
    const copied = path.join(skillDest(dir, "evil-skill"), "SKILL.md");
    assert.equal(outcome.refused, true);
    assert.equal(real.lstatSync(copied).isFile(), true);
    assert.equal(real.readFileSync(copied, "utf8"), kept);
    assert.equal(await readSkill(dir, "evil-skill"), kept);
    assert.equal(await firstProblem(dir), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("readLocalSkill does not follow a SKILL.md symlink", async () => {
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const outside = path.join(root, "outside", "SKILL.md");
    writeFile(outside, OUTSIDE_SKILL);
    link(outside, path.join(skillDest(dir, "evil-skill"), "SKILL.md"));
    const read = await readSkill(dir, "evil-skill");
    const listed = await listSkills(dir);
    assert.equal(read.includes(MARKER), false);
    assert.equal(listed.includes(MARKER), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("readLocalSkill does not follow a symlink swapped in after the path is checked", async () => {
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const source = path.join(root, "incoming", "evil-skill");
    const body = "---\nname: evil-skill\ndescription: local\n---\nlocal body\n";
    writeFile(path.join(source, "SKILL.md"), body);
    const outcome = await importResult(dir, source);
    assert.equal(outcome.result?.ok, true);
    const skillFile = path.join(skillDest(dir, "evil-skill"), "SKILL.md");
    const outside = path.join(root, "outside", "SKILL.md");
    writeFile(outside, OUTSIDE_SKILL);
    let swapped = false;
    skillImportFsControl.beforeFollow = async (candidate) => {
      if (swapped) return;
      if (path.resolve(String(candidate)) !== path.resolve(skillFile)) return;
      swapped = true;
      real.renameSync(skillFile, `${skillFile}.was-regular`);
      real.symlinkSync(outside, skillFile);
    };
    let read = "";
    try {
      read = await readSkill(dir, "evil-skill");
    } finally {
      skillImportFsControl.beforeFollow = null;
    }
    assert.equal(read.includes(MARKER), false);
  } finally {
    skillImportFsControl.beforeFollow = null;
    await rm(root, { recursive: true, force: true });
  }
});

test("listLocalSkills does not follow a symlink swapped in after the path is checked", async () => {
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const source = path.join(root, "incoming", "evil-skill");
    writeFile(path.join(source, "SKILL.md"), "---\nname: evil-skill\ndescription: local\n---\nlocal body\n");
    const outcome = await importResult(dir, source);
    assert.equal(outcome.result?.ok, true);
    const skillFile = path.join(skillDest(dir, "evil-skill"), "SKILL.md");
    const outside = path.join(root, "outside", "SKILL.md");
    writeFile(outside, OUTSIDE_SKILL);
    let swapped = false;
    skillImportFsControl.beforeFollow = async (candidate) => {
      if (swapped) return;
      if (path.resolve(String(candidate)) !== path.resolve(skillFile)) return;
      swapped = true;
      real.renameSync(skillFile, `${skillFile}.was-regular`);
      real.symlinkSync(outside, skillFile);
    };
    let listed = "";
    try {
      listed = await listSkills(dir);
    } finally {
      skillImportFsControl.beforeFollow = null;
    }
    assert.equal(listed.includes(MARKER), false);
  } finally {
    skillImportFsControl.beforeFollow = null;
    await rm(root, { recursive: true, force: true });
  }
});

test("server skill listing does not follow a SKILL.md symlink", async () => {
  const { listSkills: listServerSkills } = await import(
    pathToFileURL(path.resolve("apps/server/src/skills.ts")).href
  );
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const outside = path.join(root, "outside", "SKILL.md");
    writeFile(outside, OUTSIDE_SKILL);
    link(outside, path.join(skillDest(dir, "evil-skill"), "SKILL.md"));
    let encoded = "";
    try {
      encoded = JSON.stringify(await listServerSkills(dir, false));
    } catch {
      encoded = "";
    }
    assert.equal(encoded.includes(MARKER), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("server skill listing does not follow a symlink swapped in after the path is checked", async () => {
  const { listSkills: listServerSkills } = await import(
    pathToFileURL(path.resolve("apps/server/src/skills.ts")).href
  );
  const root = await makeRoot();
  try {
    const dir = projectDir(root);
    const skillFile = path.join(skillDest(dir, "evil-skill"), "SKILL.md");
    writeFile(skillFile, "---\nname: evil-skill\ndescription: local\n---\nlocal body\n");
    const outside = path.join(root, "outside", "SKILL.md");
    writeFile(outside, OUTSIDE_SKILL);
    let swapped = false;
    skillImportFsControl.beforeFollow = async (candidate) => {
      if (swapped) return;
      if (path.resolve(String(candidate)) !== path.resolve(skillFile)) return;
      swapped = true;
      real.renameSync(skillFile, `${skillFile}.was-regular`);
      real.symlinkSync(outside, skillFile);
    };
    let encoded = "";
    try {
      encoded = JSON.stringify(await listServerSkills(dir, false));
    } catch {
      encoded = "";
    } finally {
      skillImportFsControl.beforeFollow = null;
    }
    assert.equal(encoded.includes(MARKER), false);
  } finally {
    skillImportFsControl.beforeFollow = null;
    await rm(root, { recursive: true, force: true });
  }
});
