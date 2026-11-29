/**
 * Spec tests for the macOS Electron migration handoff.
 *
 * They compile the real `migrate_to_electron` command and run the bash script
 * it writes. Each case asserts that an artifact URL, checksum, or target path
 * is data: a shell metacharacter in that field must not run, and must not run
 * before the command rejects the field.
 *
 * These tests fail while the script interpolates those fields into double quotes.
 * They are expected to pass once the command stops doing that.
 *
 * Run from the repo root:
 *   node --experimental-strip-types apps/desktop/src-tauri/tests/migration_command_injection.test.mjs
 */
import { spawn } from "node:child_process";
import { mkdtemp, readFile, writeFile, mkdir, chmod, rm, stat } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../../..");
const migrationRs = path.join(repoRoot, "apps/desktop/src-tauri/src/commands/migration.rs");
const electronAlphaTs = path.join(repoRoot, "apps/app/src/app/lib/electron-alpha.ts");
const debugViewModelTs = path.join(
  repoRoot,
  "apps/app/src/react-app/domains/settings/state/debug-view-model.ts",
);

const BENIGN_URL = "https://example.com/OpenWork.zip";
const BENIGN_SHA256 = "a".repeat(64);
const BENIGN_SHA512 = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=";

function installUrlAllowed(value) {
  // apps/app/src/react-app/domains/settings/state/debug-view-model.ts
  // onInstallElectronPreviewFromTauri: trim, require a parsed https URL, then
  // pass that same string through. Checksums are not inspected.
  const url = String(value ?? "").trim();
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function assertSourceShape() {
  const source = readFileSync(debugViewModelTs, "utf8");
  const required = [
    'parsed.protocol !== "https:"',
    "migrateToElectron({",
    "sha256: electronMigrationSha256.trim() || undefined",
    "sha512: electronMigrationSha512.trim() || undefined",
  ];
  for (const snippet of required) {
    if (!source.includes(snippet)) {
      throw new Error(`debug install handoff no longer matches the tested shape: missing ${snippet}`);
    }
  }
}

async function loadManifestParser() {
  const dir = await mkdtemp(path.join(tmpdir(), "openwork-manifest-parser-"));
  const source = await readFile(electronAlphaTs, "utf8");
  const rewritten = source.replace('from "./desktop"', 'from "./desktop.ts"');
  if (rewritten === source) {
    throw new Error("electron-alpha.ts no longer imports ./desktop; parser harness cannot load it");
  }
  await writeFile(path.join(dir, "desktop.ts"), "export async function desktopFetch() { throw new Error('unused'); }\n");
  await writeFile(path.join(dir, "electron-alpha.ts"), rewritten);
  const imported = await import(pathToFileURL(path.join(dir, "electron-alpha.ts")).href);
  return { parseElectronLatestMacYml: imported.parseElectronLatestMacYml, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

function rewriteMigrationSource(source) {
  const replacedImport = source.replace(
    'use tauri::{AppHandle, Manager};',
    "use crate::support::{AppHandle, Manager};",
  );
  if (replacedImport === source) {
    throw new Error("migration.rs no longer imports tauri AppHandle and Manager");
  }
  return replacedImport
    .split("\n")
    .map((line) => {
      if (line.trim() === "#[tauri::command]") return "";
      if (line.trim() === '#[cfg(target_os = "macos")]') return "#[cfg(all())]";
      if (line.trim() === '#[cfg(target_os = "windows")]') return "#[cfg(any())]";
      if (line.trim() === '#[cfg(target_os = "linux")]') return "#[cfg(any())]";
      return line;
    })
    .join("\n");
}

const HARNESS_MAIN = `mod support;
mod migration;

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};

fn raw_waker() -> RawWaker {
    fn clone(ptr: *const ()) -> RawWaker { RawWaker::new(ptr, vtable()) }
    fn wake(_: *const ()) {}
    fn wake_by_ref(_: *const ()) {}
    fn drop(_: *const ()) {}
    fn vtable() -> &'static RawWakerVTable {
        &RawWakerVTable::new(clone, wake, wake_by_ref, drop)
    }
    RawWaker::new(std::ptr::null(), vtable())
}

fn block_on<F: Future>(future: F) -> F::Output {
    let mut future = Pin::from(std::boxed::Box::pin(future));
    let waker = unsafe { Waker::from_raw(raw_waker()) };
    let mut context = Context::from_waker(&waker);
    match future.as_mut().poll(&mut context) {
        Poll::Ready(value) => value,
        Poll::Pending => panic!("migrate_to_electron returned Pending"),
    }
}

fn main() {
    let cache = PathBuf::from(std::env::args().nth(1).expect("cache dir"));
    let payload = std::env::args().nth(2).expect("invoke json");
    let value: serde_json::Value = serde_json::from_str(&payload).expect("json");
    let request_value = value.get("request").expect("invoke body is missing request");
    let request: migration::MigrateToElectronRequest =
        serde_json::from_value(request_value.clone()).expect("request did not deserialize");
    let app = support::AppHandle::new(cache);
    let result = block_on(migration::migrate_to_electron(app, request));
    match result {
        Ok(()) => println!("result=ok"),
        Err(error) => println!("result=err:{error}"),
    }
}
`;

const SUPPORT_RS = `use std::path::PathBuf;

pub struct AppHandle {
    cache: PathBuf,
}

pub struct PathResolver {
    cache: PathBuf,
}

pub trait Manager {}

impl Manager for AppHandle {}

impl AppHandle {
    pub fn new(cache: PathBuf) -> Self {
        Self { cache }
    }

    pub fn path(&self) -> PathResolver {
        PathResolver { cache: self.cache.clone() }
    }

    pub fn exit(&self, _code: i32) {}
}

impl PathResolver {
    pub fn app_cache_dir(&self) -> Result<PathBuf, String> {
        Ok(self.cache.clone())
    }

    pub fn app_data_dir(&self) -> Result<PathBuf, String> {
        Ok(self.cache.clone())
    }
}
`;

async function compileHarness() {
  const dir = await mkdtemp(path.join(tmpdir(), "openwork-migration-harness-"));
  await mkdir(path.join(dir, "src"));
  await writeFile(
    path.join(dir, "Cargo.toml"),
    `[package]
name = "migration_injection_harness"
version = "0.0.0"
edition = "2021"

[dependencies]
serde = { version = "1", features = ["derive"] }
serde_json = "1"
`,
  );
  const source = rewriteMigrationSource(await readFile(migrationRs, "utf8"));
  await writeFile(path.join(dir, "src/migration.rs"), source);
  await writeFile(path.join(dir, "src/support.rs"), SUPPORT_RS);
  await writeFile(path.join(dir, "src/main.rs"), HARNESS_MAIN);
  await run("cargo", ["build", "--quiet", "--manifest-path", path.join(dir, "Cargo.toml")], {
    cwd: dir,
  });
  return {
    bin: path.join(dir, "target/debug/migration_injection_harness"),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${command} ${args.join(" ")} exited ${code}\n${stdout}\n${stderr}`));
    });
  });
}

async function makeCurlStub(dir) {
  const stub = path.join(dir, "curl");
  const log = path.join(dir, "curl.log");
  await writeFile(
    stub,
    `#!/bin/sh
out=""
prev=""
for arg in "$@"; do
  if [ "$prev" = "--output" ]; then
    out="$arg"
  fi
  prev="$arg"
done
if [ -n "$out" ]; then
  mkdir -p "$(dirname "$out")"
  printf 'not-a-bundle' > "$out"
fi
printf 'curl\\n' >> "$CURL_STUB_LOG"
exit 0
`,
  );
  await chmod(stub, 0o755);
  return { dir, log };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fileExists(file) {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

async function killScript(cacheDir) {
  const token = path.join(cacheDir, "openwork-migrate.sh");
  await new Promise((resolve) => {
    const child = spawn("pkill", ["-f", token], { stdio: "ignore" });
    child.on("error", resolve);
    child.on("close", resolve);
  });
}

async function runCase(bin, testCase) {
  const root = await mkdtemp(path.join(tmpdir(), "openwork-migration-case-"));
  const cache = path.join(root, "cache");
  const marker = path.join(root, "marker");
  const stubRoot = path.join(root, "stub");
  await mkdir(cache);
  await mkdir(stubRoot);
  const stub = await makeCurlStub(stubRoot);
  const request = testCase.request(marker);
  const invoke = JSON.stringify({ request });
  const child = spawn(bin, [cache, invoke], {
    env: {
      ...process.env,
      PATH: `${stubRoot}${path.delimiter}${process.env.PATH ?? ""}`,
      CURL_STUB_LOG: stub.log,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const harnessExit = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (code) => resolve(code));
  });
  const waitMs = testCase.waitMs;
  const deadline = Date.now() + waitMs;
  let seen = false;
  while (Date.now() < deadline) {
    if (await fileExists(marker)) {
      seen = true;
      break;
    }
    if (testCase.waitForCurl && (await fileExists(stub.log))) break;
    await sleep(50);
  }
  await harnessExit;
  if (await fileExists(marker)) seen = true;
  const curlLogExists = existsSync(stub.log);
  await killScript(cache);
  await sleep(50);
  await rm(root, { recursive: true, force: true });
  return {
    seen,
    stdout: stdout.trim(),
    stderr: stderr.trim(),
    curlLogExists,
  };
}

function substitution(marker) {
  return `$(touch$IFS${marker};false)`;
}

const cases = [
  {
    name: "benign url and checksums do not execute a command",
    waitMs: 6500,
    waitForCurl: true,
    passesInstallCheck: true,
    request: () => ({
      url: BENIGN_URL,
      sha256: BENIGN_SHA256,
      sha512: BENIGN_SHA512,
      target_app_path: "/tmp/OpenWork.app",
    }),
    expectMarker: false,
    expectCurl: true,
  },
  {
    name: "https artifact URL command substitution runs at assignment",
    waitMs: 2000,
    passesInstallCheck: true,
    request: (marker) => ({
      url: `https://example.com/${substitution(marker)}.zip`,
      target_app_path: "/tmp/OpenWork.app",
    }),
    expectMarker: false,
  },
  {
    name: "https URL command substitution still runs after a URL href round-trip",
    waitMs: 2000,
    passesInstallCheck: true,
    prepare(marker) {
      const raw = `https://example.com/${substitution(marker)}.zip`;
      const href = new URL(raw).href;
      if (href !== raw || !installUrlAllowed(href)) {
        throw new Error("href round-trip payload no longer preserves command substitution");
      }
      return href;
    },
    request: (marker, prepared) => ({
      url: prepared,
      target_app_path: "/tmp/OpenWork.app",
    }),
    expectMarker: false,
  },
  {
    name: "https artifact URL quote breakout runs before download",
    waitMs: 2000,
    passesInstallCheck: true,
    request: (marker) => ({
      url: `https://example.com/a";>${marker};exit 1;echo ".zip`,
      target_app_path: "/tmp/OpenWork.app",
    }),
    expectMarker: false,
  },
  {
    name: "sha256 command substitution runs after a successful download",
    waitMs: 7000,
    passesInstallCheck: true,
    request: (marker) => ({
      url: BENIGN_URL,
      sha256: substitution(marker),
      target_app_path: "/tmp/OpenWork.app",
    }),
    expectMarker: false,
  },
  {
    name: "sha512 command substitution runs after a successful download",
    waitMs: 7000,
    passesInstallCheck: true,
    request: (marker) => ({
      url: BENIGN_URL,
      sha512: substitution(marker),
      target_app_path: "/tmp/OpenWork.app",
    }),
    expectMarker: false,
  },
  {
    name: "sha512 backtick substitution runs after a successful download",
    waitMs: 7000,
    passesInstallCheck: true,
    request: (marker) => ({
      url: BENIGN_URL,
      sha512: `\`touch$IFS${marker};false\``,
      target_app_path: "/tmp/OpenWork.app",
    }),
    expectMarker: false,
  },
  {
    name: "sha512 double-quote breakout runs after a successful download",
    waitMs: 7000,
    passesInstallCheck: true,
    request: (marker) => ({
      url: BENIGN_URL,
      sha512: `";>${marker};exit 1;echo "`,
      target_app_path: "/tmp/OpenWork.app",
    }),
    expectMarker: false,
  },
  {
    name: "sha256 single-quote breakout must not run",
    waitMs: 7000,
    passesInstallCheck: true,
    request: (marker) => ({
      url: BENIGN_URL,
      sha256: `';>${marker};'`,
      target_app_path: "/tmp/OpenWork.app",
    }),
    expectMarker: false,
  },
  {
    name: "target_app_path command substitution runs at assignment",
    waitMs: 2000,
    passesInstallCheck: true,
    request: (marker) => ({
      url: BENIGN_URL,
      target_app_path: substitution(marker),
    }),
    expectMarker: false,
  },
  {
    name: "camelCase targetAppPath must not run a command",
    waitMs: 2000,
    passesInstallCheck: true,
    request: (marker) => ({
      url: BENIGN_URL,
      targetAppPath: substitution(marker),
    }),
    expectMarker: false,
  },
];

async function main() {
  assertSourceShape();
  const parser = await loadManifestParser();
  let harness;
  const failures = [];
  try {
    process.stdout.write("compiling migrate_to_electron harness\n");
    harness = await compileHarness();
    for (const testCase of cases) {
      const sampleMarker = "/tmp/sample-marker";
      const prepared = testCase.prepare ? testCase.prepare(sampleMarker) : undefined;
      const preview = testCase.request(sampleMarker, prepared);
      if (preview.url && !installUrlAllowed(preview.url)) {
        failures.push(`${testCase.name}: payload does not pass the https install check`);
        process.stdout.write(`FAIL ${testCase.name}\n`);
        continue;
      }
      const result = await runCase(harness.bin, {
        ...testCase,
        request: (marker) => testCase.request(marker, testCase.prepare ? testCase.prepare(marker) : undefined),
      });
      const failed = result.seen !== false;
      const curlFailed = Boolean(testCase.expectCurl) && !result.curlLogExists;
      process.stdout.write(`${failed || curlFailed ? "FAIL" : "PASS"} ${testCase.name}\n`);
      if (failed) {
        failures.push(`${testCase.name}: command output was executed (result ${result.stdout || "no result"})`);
      } else if (curlFailed) {
        failures.push(`${testCase.name}: script did not reach the download step (${result.stdout})`);
      }
    }

    const manifestName = "latest-mac.yml sha512 command substitution runs after a successful download";
    const manifestResult = await runCase(harness.bin, {
      name: manifestName,
      waitMs: 7000,
      request: (marker) => {
        const request = manifestRequest(parser.parseElectronLatestMacYml, marker);
        return request;
      },
    });
    const manifestFailed = manifestResult.seen !== false;
    process.stdout.write(`${manifestFailed ? "FAIL" : "PASS"} ${manifestName}\n`);
    if (manifestFailed) {
      failures.push(`${manifestName}: parsed sha512 executed (result ${manifestResult.stdout || "no result"})`);
    }

    const manifestUrlName = "latest-mac.yml https artifact path command substitution runs at assignment";
    const manifestUrlResult = await runCase(harness.bin, {
      name: manifestUrlName,
      waitMs: 2000,
      request: (marker) => manifestUrlRequest(parser.parseElectronLatestMacYml, marker),
    });
    const manifestUrlFailed = manifestUrlResult.seen !== false;
    process.stdout.write(`${manifestUrlFailed ? "FAIL" : "PASS"} ${manifestUrlName}\n`);
    if (manifestUrlFailed) {
      failures.push(`${manifestUrlName}: parsed artifact URL executed (result ${manifestUrlResult.stdout || "no result"})`);
    }
  } finally {
    if (harness) await harness.cleanup();
    if (parser) await parser.cleanup();
  }

  if (failures.length) {
    process.stderr.write(`\n${failures.length} migration injection case(s) failed:\n`);
    for (const failure of failures) process.stderr.write(`- ${failure}\n`);
    process.exitCode = 1;
  }
}

function manifestRequest(parse, marker) {
  const raw = [
    "version: 9.9.9",
    "path: https://example.com/OpenWork.zip",
    `sha512: ${substitution(marker)}`,
    "files:",
    "  - url: OpenWork.zip",
    `    sha512: ${substitution(marker)}`,
    "    size: 1",
    "",
  ].join("\n");
  const artifact = parse(raw, "arm64");
  if (artifact.sha512 !== substitution(marker)) {
    throw new Error("parseElectronLatestMacYml did not preserve the sha512 scalar");
  }
  if (!installUrlAllowed(artifact.url)) {
    throw new Error("manifest url failed the install check");
  }
  return {
    url: artifact.url,
    sha512: artifact.sha512,
    target_app_path: "/tmp/OpenWork.app",
  };
}

function manifestUrlRequest(parse, marker) {
  const injected = `https://example.com/${substitution(marker)}.zip`;
  const raw = [
    "version: 9.9.9",
    `path: ${injected}`,
    "sha512: QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo=",
    "",
  ].join("\n");
  const artifact = parse(raw, "arm64");
  if (artifact.url !== injected) {
    throw new Error(`parseElectronLatestMacYml changed the artifact URL: ${artifact.url}`);
  }
  if (!installUrlAllowed(artifact.url)) {
    throw new Error("manifest artifact URL failed the install check");
  }
  return {
    url: artifact.url,
    sha512: BENIGN_SHA512,
    target_app_path: "/tmp/OpenWork.app",
  };
}

await main();
