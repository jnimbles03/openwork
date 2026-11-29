import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bindHost = "127.0.0.1";
const clientTokenPlaceholder = "client-token";
const hostTokenPlaceholder = "host-token";
const rejectedHostStatuses = [400, 403, 421];

type WorkingLayout = {
  databasePath: string;
  rootDir: string;
};

type HttpResult = {
  body: string;
  status: number;
};

let probeHome = "";
let serverPort = 0;
let serverProcess: Bun.Subprocess | null = null;
let layout: WorkingLayout = { databasePath: "", rootDir: "" };

function serverEnvironment(home: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") {
      env[key] = value;
    }
  }

  for (const key of [
    "APPDATA",
    "OPENWORK_CLIENT_TOKEN",
    "OPENWORK_DATA_DIR",
    "OPENWORK_DEV_MODE",
    "OPENWORK_HOST_TOKEN",
    "OPENWORK_SERVER_V2_CLIENT_TOKEN",
    "OPENWORK_SERVER_V2_HOST_TOKEN",
    "OPENWORK_SERVER_V2_IN_MEMORY",
    "OPENWORK_SERVER_V2_PORT",
    "OPENWORK_SERVER_V2_WORKDIR",
    "OPENWORK_TOKEN",
    "XDG_DATA_HOME",
  ]) {
    delete env[key];
  }

  env.HOME = home;
  env.NODE_ENV = "development";
  env.OPENWORK_SERVER_V2_CLIENT_TOKEN = clientTokenPlaceholder;
  env.OPENWORK_SERVER_V2_HOST = bindHost;
  env.OPENWORK_SERVER_V2_HOST_TOKEN = hostTokenPlaceholder;
  env.OPENWORK_SERVER_V2_RUNTIME_BOOTSTRAP = "disabled";
  return env;
}

function getFreePort() {
  return new Promise<number>((resolve, reject) => {
    const server = http.createServer();
    server.listen(0, bindHost, () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to resolve a test port."));
        return;
      }
      const { port } = address;
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(port);
      });
    });
    server.once("error", reject);
  });
}

function httpGet(port: number, hostHeader: string, pathname: string, headers: Record<string, string> = {}) {
  return new Promise<HttpResult>((resolve, reject) => {
    const request = http.request(
      {
        headers: {
          Connection: "close",
          Host: hostHeader,
          ...headers,
        },
        hostname: bindHost,
        method: "GET",
        path: pathname,
        port,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        response.on("end", () => {
          resolve({
            body: Buffer.concat(chunks).toString("utf8"),
            status: response.statusCode ?? 0,
          });
        });
      },
    );
    request.on("error", reject);
    request.end();
  });
}

async function resolveLayout(env: Record<string, string>): Promise<WorkingLayout> {
  const child = Bun.spawn(
    [
      "bun",
      "-e",
      [
        'import { resolveServerWorkingDirectory } from "./src/database/working-directory.ts";',
        "const layout = resolveServerWorkingDirectory({ environment: process.env.NODE_ENV ?? \"development\" });",
        "console.log(JSON.stringify({ databasePath: layout.databasePath, rootDir: layout.rootDir }));",
      ].join(" "),
    ],
    {
      cwd: packageDir,
      env,
      stderr: "pipe",
      stdout: "pipe",
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(`Failed to resolve the server working directory: ${stderr || stdout}`);
  }
  return JSON.parse(stdout) as WorkingLayout;
}

function assertDoesNotDisclose(body: string) {
  expect(body.includes(layout.rootDir)).toBe(false);
  expect(body.includes(layout.databasePath)).toBe(false);
  expect(body.includes("visible workspace")).toBe(false);
  expect(body.includes("server record")).toBe(false);
}

function authorizationHeader() {
  return {
    Authorization: `Bearer ${clientTokenPlaceholder}`,
  };
}

beforeAll(async () => {
  probeHome = fs.mkdtempSync(path.join(os.tmpdir(), "openwork-server-v2-health-"));
  const env = serverEnvironment(probeHome);
  layout = await resolveLayout(env);
  expect(layout.rootDir.startsWith(probeHome)).toBe(true);
  expect(layout.databasePath.endsWith(`${path.sep}openwork-server-v2.sqlite`)).toBe(true);

  serverPort = await getFreePort();
  serverProcess = Bun.spawn(["bun", "src/cli.ts", "--host", bindHost, "--port", String(serverPort)], {
    cwd: packageDir,
    env,
    stderr: "pipe",
    stdout: "pipe",
  });

  const deadline = Date.now() + 10_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (serverProcess.exitCode !== null) {
      const stderr = await new Response(serverProcess.stderr).text();
      throw new Error(`Server exited before accepting connections: ${stderr}`);
    }
    try {
      await httpGet(serverPort, `${bindHost}:${serverPort}`, "/system/health");
      return;
    } catch (error) {
      lastError = error;
      await Bun.sleep(50);
    }
  }
  throw new Error(`Server did not accept connections: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
});

afterAll(async () => {
  if (serverProcess) {
    serverProcess.kill();
    await serverProcess.exited;
  }
  if (probeHome) {
    fs.rmSync(probeHome, { force: true, recursive: true });
  }
});

test("anonymous health on the bind host does not disclose filesystem paths or workspace counts", async () => {
  const response = await httpGet(serverPort, `${bindHost}:${serverPort}`, "/system/health");

  assertDoesNotDisclose(response.body);
  if (response.status === 200) {
    const payload = JSON.parse(response.body) as { data?: { database?: { path?: string; summary?: string; workingDirectory?: string } } };
    expect(payload.data?.database?.path).toBeUndefined();
    expect(payload.data?.database?.workingDirectory).toBeUndefined();
    expect(payload.data?.database?.summary).toBeUndefined();
  } else {
    expect(response.status).toBe(401);
  }
});

test("a rebound Host is rejected and does not receive the health filesystem payload", async () => {
  const response = await httpGet(serverPort, `rebinding.example:${serverPort}`, "/system/health");

  expect(rejectedHostStatuses).toContain(response.status);
  assertDoesNotDisclose(response.body);
});

test("a client token does not authorize a rebound Host on the health route", async () => {
  const response = await httpGet(serverPort, `rebinding.example:${serverPort}`, "/system/health", authorizationHeader());

  expect(rejectedHostStatuses).toContain(response.status);
  assertDoesNotDisclose(response.body);
});

test("authenticated health on the bind host does not disclose filesystem paths or workspace counts", async () => {
  const response = await httpGet(serverPort, `${bindHost}:${serverPort}`, "/system/health", authorizationHeader());

  expect(response.status).toBe(200);
  assertDoesNotDisclose(response.body);
  const payload = JSON.parse(response.body) as { data?: { database?: { path?: string; summary?: string; workingDirectory?: string }; status?: string } };
  expect(payload.data?.status).toBe("ok");
  expect(payload.data?.database?.path).toBeUndefined();
  expect(payload.data?.database?.workingDirectory).toBeUndefined();
  expect(payload.data?.database?.summary).toBeUndefined();
});

test("authenticated status on a rebound Host is rejected", async () => {
  const response = await httpGet(serverPort, `rebinding.example:${serverPort}`, "/system/status", authorizationHeader());

  expect(rejectedHostStatuses).toContain(response.status);
  assertDoesNotDisclose(response.body);
});

test("anonymous status and metadata stay unauthorized when a token is configured", async () => {
  const status = await httpGet(serverPort, `${bindHost}:${serverPort}`, "/system/status");
  const metadata = await httpGet(serverPort, `${bindHost}:${serverPort}`, "/system/meta");

  expect(status.status).toBe(401);
  expect(metadata.status).toBe(401);
  assertDoesNotDisclose(status.body);
  assertDoesNotDisclose(metadata.body);
});

test("authenticated status on the bind host stays available", async () => {
  const response = await httpGet(serverPort, `${bindHost}:${serverPort}`, "/system/status", authorizationHeader());

  expect(response.status).toBe(200);
});
