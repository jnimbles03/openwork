import { mkdirSync } from "node:fs";
import { register } from "node:module";
import os from "node:os";
import path from "node:path";

const root = path.join(os.tmpdir(), `openwork-skill-import-${process.pid}`);
mkdirSync(path.join(root, ".config"), { recursive: true });
mkdirSync(path.join(root, "user-data"), { recursive: true });
mkdirSync(path.join(root, "data"), { recursive: true });
process.env.HOME = root;
process.env.XDG_CONFIG_HOME = path.join(root, ".config");
process.env.OPENWORK_ELECTRON_USERDATA = path.join(root, "user-data");
process.env.OPENWORK_DATA_DIR = path.join(root, "data");

register(new URL("./skill-import-module-hook.mjs", import.meta.url).href, {
  parentURL: import.meta.url,
});
