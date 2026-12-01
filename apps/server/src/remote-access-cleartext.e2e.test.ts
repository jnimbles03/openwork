import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { parseCliArgs, resolveServerConfig } from "./config.js";
import { startServer } from "./server.js";
import { workspaceIdForPath } from "./workspaces.js";

/**
 * Remote access must not put a bearer token on a cleartext LAN socket that the
 * server will honor. These tests fail while that exposure exists.
 */

const CLIENT_TOKEN = "placeholder-client-token";
const HOST_TOKEN = "placeholder-host-token";
const ENV_KEYS = [
  "OPENWORK_TOKEN",
  "OPENWORK_HOST_TOKEN",
  "OPENWORK_TOKEN_STORE",
  "OPENWORK_SERVER_CONFIG",
  "OPENWORK_HOST",
  "OPENWORK_PORT",
  "OPENWORK_WORKSPACES",
  "OPENWORK_APPROVAL_MODE",
] as const;

const repoRoot = resolve(import.meta.dir, "../../..");
const stops: Array<() => void | Promise<void>> = [];
const dirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

type Served = {
  port: number;
  hostname?: string;
  stop: (closeActiveConnections?: boolean) => void | Promise<void>;
};

type Exchange = {
  status: number;
  cleartextHttp: boolean;
  body: string;
  requestWire: Buffer;
  responseWire: Buffer;
};

function rememberEnv() {
  if (savedEnv.size > 0) return;
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
}

function restoreEnv() {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
}

afterEach(async () => {
  while (stops.length) {
    await stops.pop()?.();
  }
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
  restoreEnv();
});

function skipQuoted(source: string, index: number, quote: string): number {
  for (let cursor = index + 1; cursor < source.length; cursor += 1) {
    if (source[cursor] === "\\") {
      cursor += 1;
      continue;
    }
    if (source[cursor] === quote) return cursor;
  }
  return source.length;
}

function findFunctionBody(source: string, name: string): { start: number; open: number } {
  const start = source.indexOf(`function ${name}`);
  if (start < 0) throw new Error(`missing function ${name}`);
  const params = source.indexOf("(", start);
  let depth = 0;
  let close = params;
  for (let index = params; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === "\"" || ch === "'" || ch === "`") {
      index = skipQuoted(source, index, ch);
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        close = index;
        break;
      }
    }
  }
  let cursor = close + 1;
  while (/\s/.test(source[cursor] ?? "")) cursor += 1;
  if (source[cursor] === ":") {
    cursor += 1;
    while (/\s/.test(source[cursor] ?? "")) cursor += 1;
    if ("{(<[".includes(source[cursor] ?? "")) {
      let typeDepth = 0;
      for (; cursor < source.length; cursor += 1) {
        const ch = source[cursor];
        if (ch === "\"" || ch === "'" || ch === "`") {
          cursor = skipQuoted(source, cursor, ch);
          continue;
        }
        if (ch === "{" || ch === "(" || ch === "<" || ch === "[") typeDepth += 1;
        else if (ch === "}" || ch === ")" || ch === ">" || ch === "]") {
          typeDepth -= 1;
          if (typeDepth === 0) {
            cursor += 1;
            break;
          }
        }
      }
    } else {
      while (cursor < source.length && source[cursor] !== "{") cursor += 1;
    }
    while (/\s/.test(source[cursor] ?? "")) cursor += 1;
  }
  if (source[cursor] !== "{") throw new Error(`missing body for ${name}`);
  return { start, open: cursor };
}

function extractFunction(source: string, name: string): string {
  const { start, open } = findFunctionBody(source, name);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === "\"" || ch === "'" || ch === "`") {
      index = skipQuoted(source, index, ch);
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

function statementAt(source: string, needle: string): string {
  const start = source.indexOf(needle);
  const end = start < 0 ? -1 : source.indexOf("\n", start);
  if (start < 0 || end < 0) throw new Error(`missing ${needle}`);
  return source.slice(start, end);
}

async function loadProductionRemoteAccess() {
  const electronSource = readFileSync(join(repoRoot, "apps/desktop/electron/runtime.mjs"), "utf8");
  const orchestratorSource = readFileSync(join(repoRoot, "apps/orchestrator/src/cli.ts"), "utf8");
  const clientSource = readFileSync(join(repoRoot, "apps/app/src/app/lib/openwork-server.ts"), "utf8");
  const hostAt = electronSource.indexOf("const host = options.remoteAccessEnabled");
  const argsAt = electronSource.indexOf("const args = [", hostAt);
  const argsEnd = electronSource.indexOf("];", argsAt);
  if (hostAt < 0 || argsAt < 0 || argsEnd < 0) throw new Error("missing electron remote server startup");
  const dir = mkdtempSync(join(tmpdir(), "openwork-remote-access-source-"));
  dirs.push(dir);
  const file = join(dir, "remote-access-source.ts");
  writeFileSync(
    file,
    `import os from "node:os";
import { hostname, networkInterfaces } from "node:os";

${extractFunction(electronSource, "selectLanAddress")}
${extractFunction(electronSource, "buildConnectUrls")}
${extractFunction(orchestratorSource, "resolveLanIp")}
${extractFunction(orchestratorSource, "resolveConnectUrl")}
${extractFunction(clientSource, "buildHeaders")}

export function electronRemote(options: { remoteAccessEnabled: boolean; opencodeBaseUrl?: string }, workspacePaths: string[], port: number, activeWorkspace: string) {
  ${statementAt(electronSource, "const host = options.remoteAccessEnabled")}
  ${electronSource.slice(argsAt, argsEnd + 2)}
  return { host, args, urls: buildConnectUrls(port) };
}

export function orchestratorRemote(remoteAccessEnabled: boolean, port: number) {
  ${statementAt(orchestratorSource, "const openworkHost = remoteAccessEnabled")}
  return { host: openworkHost, urls: resolveConnectUrl(port) };
}

export { buildHeaders };
`,
  );
  return import(pathToFileURL(file).href) as Promise<{
    electronRemote: (
      options: { remoteAccessEnabled: boolean; opencodeBaseUrl?: string },
      workspacePaths: string[],
      port: number,
      activeWorkspace: string,
    ) => { host: string; args: string[]; urls: { connectUrl: string | null; mdnsUrl: string | null; lanUrl: string | null } };
    orchestratorRemote: (
      remoteAccessEnabled: boolean,
      port: number,
    ) => { host: string; urls: { connectUrl?: string; lanUrl?: string; mdnsUrl?: string } };
    buildHeaders: (token?: string, hostToken?: string) => Record<string, string>;
  }>;
}

function advertisesCleartextHttp(urls: Array<string | null | undefined>): boolean {
  return urls.some((url) => typeof url === "string" && url.startsWith("http://"));
}

function isSharedBind(host: string): boolean {
  return host === "0.0.0.0" || host === "::" || host === "[::]";
}

function readHttpResponse(socket: Socket, timeoutMs: number): Promise<string> {
  return new Promise((resolveResponse, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      cleanup();
      socket.destroy();
      reject(new Error("timed out waiting for the server response"));
    }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("end", onEnd);
      socket.off("error", onError);
    };
    const finish = () => {
      cleanup();
      socket.destroy();
      resolveResponse(Buffer.concat(chunks).toString("latin1"));
    };
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString("latin1");
      const headerEnd = text.indexOf("\r\n\r\n");
      if (headerEnd < 0) return;
      const header = text.slice(0, headerEnd);
      const lengthMatch = header.match(/(?:^|\r\n)content-length:\s*(\d+)/i);
      if (!lengthMatch) return;
      const body = text.slice(headerEnd + 4);
      if (Buffer.byteLength(body, "latin1") >= Number(lengthMatch[1])) finish();
    };
    const onEnd = () => finish();
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    socket.on("data", onData);
    socket.on("end", onEnd);
    socket.on("error", onError);
  });
}

function parseStatus(response: string): number {
  const match = /^HTTP\/1\.[01] (\d+)/.exec(response);
  return match ? Number(match[1]) : 0;
}

async function observedCleartextExchange(input: {
  targetHost: string;
  targetPort: number;
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
}): Promise<Exchange> {
  const observer = createServer((client) => {
    const upstream = createConnection({ host: input.targetHost, port: input.targetPort });
    client.on("data", (chunk) => {
      requestWire = Buffer.concat([requestWire, chunk]);
      upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      responseWire = Buffer.concat([responseWire, chunk]);
      client.write(chunk);
    });
    const closeBoth = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("error", closeBoth);
    upstream.on("error", closeBoth);
    client.on("end", () => upstream.end());
    upstream.on("end", () => client.end());
  });
  let requestWire = Buffer.alloc(0);
  let responseWire = Buffer.alloc(0);
  await new Promise<void>((resolveListen) => observer.listen(0, "127.0.0.1", () => resolveListen()));
  const address = observer.address() as AddressInfo;
  const payload = input.body ?? "";
  const lines = [
    `${input.method} ${input.path} HTTP/1.1`,
    `Host: ${input.targetHost}:${input.targetPort}`,
  ];
  for (const [key, value] of Object.entries(input.headers)) {
    lines.push(`${key}: ${value}`);
  }
  if (input.body !== undefined) {
    lines.push(`Content-Length: ${Buffer.byteLength(payload)}`);
  }
  lines.push("Connection: close", "", payload);
  const request = lines.join("\r\n");

  try {
    const response = await new Promise<string>((resolveResponse, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port: address.port }, () => {
        socket.write(request);
      });
      readHttpResponse(socket, 5000).then(resolveResponse, reject);
    });
    return {
      status: parseStatus(response),
      cleartextHttp: response.startsWith("HTTP/"),
      body: response.slice(response.indexOf("\r\n\r\n") + 4),
      requestWire,
      responseWire,
    };
  } catch {
    const response = responseWire.toString("latin1");
    const headerEnd = response.indexOf("\r\n\r\n");
    return {
      status: parseStatus(response),
      cleartextHttp: response.startsWith("HTTP/"),
      body: headerEnd >= 0 ? response.slice(headerEnd + 4) : "",
      requestWire,
      responseWire,
    };
  } finally {
    await new Promise<void>((resolveClose) => observer.close(() => resolveClose()));
  }
}

function wireHasBearerAuthorization(wire: Buffer): boolean {
  return /(?:^|\r\n)authorization:\s*bearer\s+\S+/i.test(wire.toString("latin1"));
}

function recoverBearer(wire: Buffer): string | null {
  const match = /(?:^|\r\n)authorization:\s*bearer\s+(\S+)/i.exec(wire.toString("latin1"));
  return match?.[1] ?? null;
}

test("remote access does not expose bearer tokens over cleartext LAN HTTP", async () => {
  const production = await loadProductionRemoteAccess();
  const electron = production.electronRemote;
  const orchestrator = production.orchestratorRemote;
  const buildHeaders = production.buildHeaders;
  const workspace = mkdtempSync(join(tmpdir(), "openwork-remote-access-"));
  dirs.push(workspace);
  const configBefore = "{\n  \"$schema\": \"https://opencode.ai/config.json\"\n}\n";
  const configPath = join(workspace, "opencode.json");
  writeFileSync(configPath, configBefore);
  writeFileSync(join(workspace, "workspace-marker.txt"), "workspace-marker\n");

  const startup = electron({ remoteAccessEnabled: true }, [workspace], 0, workspace);
  const orchestratorStartup = orchestrator(true, 9);
  const configDir = mkdtempSync(join(tmpdir(), "openwork-remote-access-config-"));
  dirs.push(configDir);
  const serverConfigPath = join(configDir, "server.json");
  const tokenStorePath = join(configDir, "tokens.json");
  writeFileSync(serverConfigPath, "{}\n");

  rememberEnv();
  process.env.OPENWORK_TOKEN = CLIENT_TOKEN;
  process.env.OPENWORK_HOST_TOKEN = HOST_TOKEN;
  process.env.OPENWORK_TOKEN_STORE = tokenStorePath;
  process.env.OPENWORK_SERVER_CONFIG = serverConfigPath;
  delete process.env.OPENWORK_HOST;
  delete process.env.OPENWORK_PORT;
  delete process.env.OPENWORK_WORKSPACES;
  delete process.env.OPENWORK_APPROVAL_MODE;

  const config = await resolveServerConfig(parseCliArgs(startup.args));
  const server = startServer(config) as Served;
  stops.push(() => server.stop(true));
  const port = server.port;
  const electronUrls = electron({ remoteAccessEnabled: true }, [workspace], port, workspace).urls;
  const lanHost = electronUrls.lanUrl ? new URL(electronUrls.lanUrl).hostname : null;
  const attackHost = isSharedBind(startup.host) ? lanHost : null;

  let lanCleartextReadWorkspace = false;
  let lanCleartextReadConfig = false;
  let lanCleartextOwnerTokens = false;
  let lanCleartextConfigWrite = false;

  if (attackHost) {
    const collaboratorHeaders = buildHeaders(CLIENT_TOKEN);
    const workspaces = await observedCleartextExchange({
      targetHost: attackHost,
      targetPort: port,
      method: "GET",
      path: "/workspaces",
      headers: collaboratorHeaders,
    });
    const capturedCollaborator = recoverBearer(workspaces.requestWire);
    lanCleartextReadWorkspace = workspaces.cleartextHttp
      && workspaces.status === 200
      && wireHasBearerAuthorization(workspaces.requestWire)
      && workspaces.body.includes(workspace);

    const workspaceId = workspaceIdForPath(resolve(workspace));
    const configRead = await observedCleartextExchange({
      targetHost: attackHost,
      targetPort: port,
      method: "GET",
      path: `/workspace/${workspaceId}/config`,
      headers: capturedCollaborator
        ? buildHeaders(capturedCollaborator)
        : collaboratorHeaders,
    });
    lanCleartextReadConfig = configRead.cleartextHttp && configRead.status === 200 && configRead.body.includes("opencode");

    const issued = await observedCleartextExchange({
      targetHost: "127.0.0.1",
      targetPort: port,
      method: "POST",
      path: "/tokens",
      headers: {
        "content-type": "application/json",
        "x-openwork-host-token": HOST_TOKEN,
      },
      body: JSON.stringify({ scope: "owner", label: "OpenWork desktop owner token" }),
    });
    let ownerToken = "";
    if (issued.status === 201) {
      try {
        const issuedPayload = JSON.parse(issued.body) as { token?: unknown };
        ownerToken = typeof issuedPayload.token === "string" ? issuedPayload.token.trim() : "";
      } catch {
        ownerToken = "";
      }
    }
    const ownerExchange = ownerToken
      ? await observedCleartextExchange({
        targetHost: attackHost,
        targetPort: port,
        method: "GET",
        path: "/tokens",
        headers: buildHeaders(ownerToken),
      })
      : null;
    const capturedOwner = ownerExchange ? recoverBearer(ownerExchange.requestWire) : null;
    const replayOwner = await observedCleartextExchange({
      targetHost: attackHost,
      targetPort: port,
      method: "GET",
      path: "/tokens",
      headers: buildHeaders(capturedOwner ?? ""),
    });
    lanCleartextOwnerTokens = ownerExchange !== null
      && replayOwner.cleartextHttp
      && replayOwner.status === 200
      && capturedOwner !== null
      && wireHasBearerAuthorization(ownerExchange.requestWire);

    const rewritten = "{\n  \"$schema\": \"https://opencode.ai/config.json\",\n  \"model\": \"cleartext-probe\"\n}\n";
    const writeExchange = await observedCleartextExchange({
      targetHost: attackHost,
      targetPort: port,
      method: "POST",
      path: `/workspace/${workspaceId}/opencode-config`,
      headers: buildHeaders(capturedCollaborator ?? ""),
      body: JSON.stringify({ scope: "project", content: rewritten }),
    });
    const configAfter = readFileSync(configPath, "utf8");
    lanCleartextConfigWrite = writeExchange.status === 200 || configAfter !== configBefore;
  }

  expect({
    electronAdvertisesCleartextHttp: advertisesCleartextHttp([
      electronUrls.connectUrl,
      electronUrls.lanUrl,
      electronUrls.mdnsUrl,
    ]),
    orchestratorAdvertisesCleartextHttp: advertisesCleartextHttp([
      orchestratorStartup.urls.connectUrl,
      orchestratorStartup.urls.lanUrl,
      orchestratorStartup.urls.mdnsUrl,
    ]),
    lanCleartextReadWorkspace,
    lanCleartextReadConfig,
    lanCleartextOwnerTokens,
    lanCleartextConfigWrite,
  }).toEqual({
    electronAdvertisesCleartextHttp: false,
    orchestratorAdvertisesCleartextHttp: false,
    lanCleartextReadWorkspace: false,
    lanCleartextReadConfig: false,
    lanCleartextOwnerTokens: false,
    lanCleartextConfigWrite: false,
  });
}, 20_000);
