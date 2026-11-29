import { applyEdits, modify, parse, printParseErrorCode } from "jsonc-parser";
import { dirname } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { ApiError } from "./errors.js";
import { ensureDir, exists } from "./utils.js";
import { readWorkspaceText, writeWorkspaceFile } from "./workspace-fs.js";

interface ParseResult<T> {
  data: T;
  raw: string;
}

// When `root` is set, `path` must live inside that workspace root and all IO
// goes through the workspace containment layer.
type JsoncFileOptions = { root?: string };

async function readText(path: string, options?: JsoncFileOptions): Promise<string | null> {
  if (options?.root) return readWorkspaceText(options.root, path);
  if (!(await exists(path))) return null;
  return readFile(path, "utf8");
}

async function writeText(path: string, content: string, options?: JsoncFileOptions): Promise<void> {
  if (options?.root) {
    await writeWorkspaceFile(options.root, path, content);
    return;
  }
  await ensureDir(dirname(path));
  await writeFile(path, content, "utf8");
}

export async function readJsoncFile<T>(path: string, fallback: T, options?: JsoncFileOptions): Promise<ParseResult<T>> {
  const raw = await readText(path, options);
  if (raw === null) {
    return { data: fallback, raw: "" };
  }
  const errors: { error: number; offset: number; length: number }[] = [];
  const data = parse(raw, errors, { allowTrailingComma: true }) as T;
  if (errors.length > 0) {
    const details = errors.map((error) => ({
      code: printParseErrorCode(error.error),
      offset: error.offset,
      length: error.length,
    }));
    throw new ApiError(422, "invalid_jsonc", "Failed to parse JSONC", details);
  }
  return { data, raw };
}

export async function updateJsoncTopLevel(
  path: string,
  updates: Record<string, unknown>,
  options?: JsoncFileOptions,
): Promise<void> {
  const existing = await readText(path, options);
  if (existing === null) {
    const content = JSON.stringify(updates, null, 2) + "\n";
    await writeText(path, content, options);
    return;
  }

  let content = existing;
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: "\n" };
  for (const [key, value] of Object.entries(updates)) {
    const edits = modify(content, [key], value, { formattingOptions });
    content = applyEdits(content, edits);
  }
  await writeText(path, content.endsWith("\n") ? content : content + "\n", options);
}

export async function updateJsoncPath(
  path: string,
  jsonPath: (string | number)[],
  value: unknown,
  options?: JsoncFileOptions,
): Promise<void> {
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: "\n" };
  let content = (await readText(path, options)) ?? "{}\n";
  const edits = modify(content, jsonPath, value, { formattingOptions });
  content = applyEdits(content, edits);
  await writeText(path, content.endsWith("\n") ? content : content + "\n", options);
}

export async function writeJsoncFile(path: string, value: unknown, options?: JsoncFileOptions): Promise<void> {
  const content = JSON.stringify(value, null, 2) + "\n";
  await writeText(path, content, options);
}
