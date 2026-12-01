import { existsSync, readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

const fsPromisesUrl = new URL("./skill-import-fs-promises.mjs", import.meta.url).href;
const electronUrl = new URL("./skill-import-electron-mock.mjs", import.meta.url).href;

function typescriptSibling(specifier, context) {
  if (!specifier.startsWith(".") || !specifier.endsWith(".js")) return null;
  const parent = context.parentURL ? fileURLToPath(context.parentURL) : "";
  if (!parent.includes("/apps/server/")) return null;
  const candidate = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
  return existsSync(fileURLToPath(candidate)) ? candidate.href : null;
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "electron") {
    return { url: electronUrl, shortCircuit: true };
  }
  if (specifier === "node:fs/promises" || specifier === "fs/promises") {
    return { url: fsPromisesUrl, shortCircuit: true };
  }
  const typescript = typescriptSibling(specifier, context);
  if (typescript) return { url: typescript, shortCircuit: true };
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  if (url.startsWith("file:") && url.endsWith(".ts")) {
    const source = stripTypeScriptTypes(readFileSync(fileURLToPath(url), "utf8"), { mode: "strip" });
    return { format: "module", source, shortCircuit: true };
  }
  return nextLoad(url, context);
}
