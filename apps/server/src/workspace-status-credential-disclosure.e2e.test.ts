import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseCliArgs, resolveServerConfig } from "./config.js";
import { startServer } from "./server.js";
import { workspaceIdForPath } from "./workspaces.js";

/**
 * Secure behavior for workspace status serialization.
 *
 * These tests fail while GET /status, GET /workspaces, and the workspace-scoped
 * copies return the OpenCode basic-auth username and password to client tokens.
 * They pass once those values stay on the server. The engine stand-in follows
 * OpenCode v1.4.9 (packages/opencode/src/server/middleware.ts AuthMiddleware and
 * hono 4.10.7 basic-auth) and only records a session create or permission reply
 * after that check succeeds.
 */

type Served = {
  port: number;
  stop: (closeActiveConnections?: boolean) => void | Promise<void>;
};

type EngineAction = {
  kind: "session" | "permission";
  id: string;
};

type Engine = {
  url: string;
  username: string;
  password: string;
  actions: EngineAction[];
  stop: () => Promise<void>;
};

const CLIENT_TOKEN = "placeholder-client-token";
const HOST_TOKEN = "placeholder-host-token";
const ENGINE_USER_ALPHA = "placeholder-engine-user-alpha";
const ENGINE_PASSWORD_ALPHA = "placeholder-engine-password-alpha";
const ENGINE_USER_BETA = "placeholder-engine-user-beta";
const ENGINE_PASSWORD_BETA = "placeholder-engine-password-beta";
const SECRET_VALUES = [ENGINE_USER_ALPHA, ENGINE_PASSWORD_ALPHA, ENGINE_USER_BETA, ENGINE_PASSWORD_BETA];

const PERMISSION_ID = "req_placeholder";
const SESSION_MARKER = "session-marker";

const ENV_KEYS = [
  "OPENWORK_SERVER_CONFIG",
  "OPENWORK_WORKSPACES",
  "OPENWORK_OPENCODE_BASE_URL",
  "OPENWORK_OPENCODE_DIRECTORY",
  "OPENWORK_OPENCODE_USERNAME",
  "OPENWORK_OPENCODE_PASSWORD",
  "OPENWORK_TOKEN",
  "OPENWORK_HOST_TOKEN",
  "OPENWORK_APPROVAL_MODE",
  "OPENWORK_APPROVAL_TIMEOUT_MS",
  "OPENWORK_CORS_ORIGINS",
  "OPENWORK_READONLY",
  "OPENWORK_LOG_FORMAT",
  "OPENWORK_LOG_REQUESTS",
  "OPENWORK_HOST",
  "OPENWORK_PORT",
  "OPENWORK_TOKEN_STORE",
  "OPENWORK_ENV_STORE",
  "OPENWORK_DATA_DIR",
] as const;

const CREDENTIALS_REGEXP = /^ *(?:[Bb][Aa][Ss][Ii][Cc]) +([A-Za-z0-9._~+/-]+=*) *$/;
const USER_PASS_REGEXP = /^([^:]*):(.*)$/;

const stops: Array<() => Promise<void>> = [];
const roots: string[] = [];
const priorEnv = new Map<string, string | undefined>();

function rememberEnv() {
  priorEnv.clear();
  for (const key of ENV_KEYS) priorEnv.set(key, process.env[key]);
}

function restoreEnv() {
  for (const [key, value] of priorEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function decodeBase64(str: string): Uint8Array {
  const binary = atob(str);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  const half = binary.length / 2;
  for (let i = 0, j = binary.length - 1; i <= half; i++, j--) {
    bytes[i] = binary.charCodeAt(i);
    bytes[j] = binary.charCodeAt(j);
  }
  return bytes;
}

function parseBasicAuthorization(header: string | null): { username: string; password: string } | undefined {
  const match = CREDENTIALS_REGEXP.exec(header ?? "");
  if (!match) return undefined;
  try {
    const decoded = new TextDecoder().decode(decodeBase64(match[1]));
    const userPass = USER_PASS_REGEXP.exec(decoded);
    if (!userPass) return undefined;
    return { username: userPass[1], password: userPass[2] };
  } catch {
    return undefined;
  }
}

async function sha256Hex(data: string): Promise<string | null> {
  if (!crypto?.subtle) return null;
  const buffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return Array.prototype.map.call(new Uint8Array(buffer), (byte: number) => (`00${byte.toString(16)}`).slice(-2)).join("");
}

async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  if (!left || !right) return false;
  return left === right && a === b;
}

async function basicAuthAllows(request: Request, username: string, password: string): Promise<boolean> {
  if (request.method === "OPTIONS") return true;
  if (!password) return true;
  const url = new URL(request.url);
  const queryToken = url.searchParams.get("auth_token");
  const header = queryToken ? `Basic ${queryToken}` : request.headers.get("authorization");
  const presented = parseBasicAuthorization(header);
  if (!presented) return false;
  const [usernameEqual, passwordEqual] = await Promise.all([
    timingSafeEqual(username, presented.username),
    timingSafeEqual(password, presented.password),
  ]);
  return usernameEqual && passwordEqual;
}

function startEngine(username: string, password: string): Engine {
  const actions: EngineAction[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const allowed = await basicAuthAllows(request, username, password);
      if (!allowed) {
        return new Response("Unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="Secure Area"' },
        });
      }

      if (request.method === "GET" && url.pathname === "/permission") {
        return Response.json(actions.filter((action) => action.kind === "permission").map((action) => ({ id: action.id })));
      }

      if (request.method === "POST" && url.pathname === "/session") {
        const body = (await request.json().catch(() => ({}))) as { marker?: unknown };
        const id = typeof body.marker === "string" ? body.marker : SESSION_MARKER;
        actions.push({ kind: "session", id });
        return Response.json({ id });
      }

      const reply = url.pathname.match(/^\/permission\/([^/]+)\/reply$/);
      if (request.method === "POST" && reply) {
        const body = (await request.json().catch(() => ({}))) as { reply?: unknown };
        if (body.reply !== "once" && body.reply !== "always" && body.reply !== "reject") {
          return Response.json({ code: "bad_request" }, { status: 400 });
        }
        actions.push({ kind: "permission", id: reply[1] });
        return Response.json(true);
      }

      return Response.json({ code: "not_found" }, { status: 404 });
    },
  }) as Served;

  return {
    url: `http://127.0.0.1:${server.port}`,
    username,
    password,
    actions,
    stop: async () => {
      await server.stop(true);
    },
  };
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` };
}

function hostAuth() {
  return { "x-openwork-host-token": HOST_TOKEN, "content-type": "application/json" };
}

function assertSecretsAbsent(payload: unknown) {
  const text = JSON.stringify(payload);
  for (const secret of SECRET_VALUES) {
    expect(text.includes(secret)).toBe(false);
  }
}

type DisclosedTarget = {
  baseUrl?: string;
  username?: string;
  password?: string;
};

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  return typeof record[key] === "string" ? record[key] : undefined;
}

function collectDisclosedTargets(value: unknown, out: DisclosedTarget[]) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) collectDisclosedTargets(item, out);
    return;
  }
  const record = value as Record<string, unknown>;
  const nested = record.opencode && typeof record.opencode === "object" && !Array.isArray(record.opencode)
    ? record.opencode as Record<string, unknown>
    : undefined;
  const baseUrl = stringField(record, "baseUrl") ?? (nested ? stringField(nested, "baseUrl") : undefined);
  const username = stringField(record, "username")
    ?? stringField(record, "opencodeUsername")
    ?? (nested ? stringField(nested, "username") : undefined);
  const password = stringField(record, "password")
    ?? stringField(record, "opencodePassword")
    ?? (nested ? stringField(nested, "password") : undefined);
  if (baseUrl?.startsWith("http")) out.push({ baseUrl, username, password });
  for (const child of Object.values(record)) collectDisclosedTargets(child, out);
}

function basicHeader(username: string, password: string) {
  return `Basic ${btoa(`${username}:${password}`)}`;
}

async function boot() {
  rememberEnv();
  for (const key of ENV_KEYS) delete process.env[key];

  const root = await mkdtemp(join(tmpdir(), "openwork-status-creds-"));
  roots.push(root);
  const alphaRoot = join(root, "alpha");
  const betaRoot = join(root, "beta");
  const createdRoot = join(root, "created");
  await mkdir(alphaRoot, { recursive: true });
  await mkdir(betaRoot, { recursive: true });
  await mkdir(createdRoot, { recursive: true });
  process.env.OPENWORK_TOKEN_STORE = join(root, "tokens.json");
  process.env.OPENWORK_ENV_STORE = join(root, "env.json");
  process.env.OPENWORK_DATA_DIR = join(root, "data");

  const alpha = startEngine(ENGINE_USER_ALPHA, ENGINE_PASSWORD_ALPHA);
  const beta = startEngine(ENGINE_USER_BETA, ENGINE_PASSWORD_BETA);
  stops.push(alpha.stop, beta.stop);

  const configPath = join(root, "server.json");
  await writeFile(
    configPath,
    `${JSON.stringify({
      host: "127.0.0.1",
      port: 0,
      token: CLIENT_TOKEN,
      hostToken: HOST_TOKEN,
      logRequests: false,
      approval: { mode: "auto", timeoutMs: 1000 },
      opencodeBaseUrl: alpha.url,
      opencodeUsername: ENGINE_USER_ALPHA,
      opencodePassword: ENGINE_PASSWORD_ALPHA,
      workspaces: [
        { path: alphaRoot },
        {
          path: betaRoot,
          baseUrl: beta.url,
          opencodeUsername: ENGINE_USER_BETA,
          opencodePassword: ENGINE_PASSWORD_BETA,
        },
      ],
    })}\n`,
    "utf8",
  );

  const config = await resolveServerConfig(parseCliArgs(["--config", configPath, "--no-log-requests"]));
  const server = startServer(config) as Served;
  stops.push(async () => {
    await server.stop(true);
  });

  return {
    base: `http://127.0.0.1:${server.port}`,
    alpha,
    beta,
    alphaId: workspaceIdForPath(alphaRoot),
    betaId: workspaceIdForPath(betaRoot),
    createdRoot,
  };
}

async function issueToken(base: string, scope: "owner" | "collaborator" | "viewer") {
  const response = await fetch(`${base}/tokens`, {
    method: "POST",
    headers: hostAuth(),
    body: JSON.stringify({ scope, label: scope }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { token?: string };
  expect(typeof body.token).toBe("string");
  return body.token as string;
}

async function readJson(response: Response) {
  expect(response.status).toBe(200);
  return response.json() as Promise<unknown>;
}

afterEach(async () => {
  while (stops.length) {
    await stops.pop()?.();
  }
  while (roots.length) {
    await rm(roots.pop()!, { recursive: true, force: true });
  }
  restoreEnv();
});

describe("workspace status credential disclosure", () => {
  test("client status and workspace routes omit engine basic-auth secrets", async () => {
    const { base, alphaId, betaId } = await boot();
    const viewer = await issueToken(base, "viewer");
    const collaborator = await issueToken(base, "collaborator");
    const tokens = [viewer, collaborator, CLIENT_TOKEN];
    const paths = [
      "/status",
      "/workspaces",
      `/w/${alphaId}/status`,
      `/w/${alphaId}/workspaces`,
      `/w/${betaId}/status`,
      `/w/${betaId}/workspaces`,
    ];

    for (const token of tokens) {
      const whoami = await readJson(await fetch(`${base}/whoami`, { headers: bearer(token) }));
      const scope = (whoami as { actor?: { scope?: string } }).actor?.scope;
      expect(scope === "viewer" || scope === "collaborator").toBe(true);

      for (const path of paths) {
        const response = await fetch(`${base}${path}`, { headers: bearer(token) });
        const body = await readJson(response);
        assertSecretsAbsent(body);
      }
    }

    const anonymous = await fetch(`${base}/status`);
    expect(anonymous.status).toBe(401);
    assertSecretsAbsent(await anonymous.json());
  });

  test("credentials copied from client responses cannot call the engine", async () => {
    const { base, alpha, beta, alphaId, betaId } = await boot();
    const viewer = await issueToken(base, "viewer");
    const collaborator = await issueToken(base, "collaborator");
    const paths = [
      "/status",
      "/workspaces",
      `/w/${alphaId}/status`,
      `/w/${betaId}/workspaces`,
    ];

    for (const token of [viewer, collaborator, CLIENT_TOKEN]) {
      for (const path of paths) {
        const body = await readJson(await fetch(`${base}${path}`, { headers: bearer(token) }));
        const targets: DisclosedTarget[] = [];
        collectDisclosedTargets(body, targets);

        for (const target of targets) {
          const headers = new Headers({ "content-type": "application/json" });
          if (target.username && target.password) {
            headers.set("authorization", basicHeader(target.username, target.password));
          }
          const engine = target.baseUrl;
          expect(typeof engine).toBe("string");
          const session = await fetch(`${engine}/session`, {
            method: "POST",
            headers,
            body: JSON.stringify({ marker: SESSION_MARKER }),
          });
          const reply = await fetch(`${engine}/permission/${PERMISSION_ID}/reply`, {
            method: "POST",
            headers,
            body: JSON.stringify({ reply: "once" }),
          });
          expect(reply.status).toBe(401);
          expect(session.status).toBe(401);
        }
        assertSecretsAbsent(body);
      }
    }

    expect(alpha.actions).toEqual([]);
    expect(beta.actions).toEqual([]);

    const accepted = await fetch(`${alpha.url}/session`, {
      method: "POST",
      headers: {
        authorization: basicHeader(ENGINE_USER_ALPHA, ENGINE_PASSWORD_ALPHA),
        "content-type": "application/json",
      },
      body: JSON.stringify({ marker: "harness-session" }),
    });
    expect(accepted.status).toBe(200);
    const approved = await fetch(`${beta.url}/permission/${PERMISSION_ID}/reply`, {
      method: "POST",
      headers: {
        authorization: basicHeader(ENGINE_USER_BETA, ENGINE_PASSWORD_BETA),
        "content-type": "application/json",
      },
      body: JSON.stringify({ reply: "once" }),
    });
    expect(approved.status).toBe(200);
    expect(alpha.actions).toEqual([{ kind: "session", id: "harness-session" }]);
    expect(beta.actions).toEqual([{ kind: "permission", id: PERMISSION_ID }]);

    const rejected = await fetch(`${alpha.url}/permission/${PERMISSION_ID}/reply`, {
      method: "POST",
      headers: {
        authorization: basicHeader(ENGINE_USER_ALPHA, "placeholder-wrong-password"),
        "content-type": "application/json",
      },
      body: JSON.stringify({ reply: "once" }),
    });
    expect(rejected.status).toBe(401);
    expect(alpha.actions).toEqual([{ kind: "session", id: "harness-session" }]);
  });

  test("viewer writes and collaborator permission replies stay on the proxy", async () => {
    const { base, alpha, beta, alphaId, betaId } = await boot();
    const viewer = await issueToken(base, "viewer");
    const collaborator = await issueToken(base, "collaborator");

    const listed = await readJson(await fetch(`${base}/opencode/permission`, { headers: bearer(viewer) }));
    expect(listed).toEqual([]);

    const viewerSessionPaths = [`/opencode/session`, `/w/${alphaId}/opencode/session`, `/w/${betaId}/opencode/session`];
    for (const path of viewerSessionPaths) {
      const response = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { ...bearer(viewer), "content-type": "application/json" },
        body: JSON.stringify({ marker: "viewer-session" }),
      });
      expect(response.status).toBe(403);
    }

    const replyPaths = [
      `/opencode/permission/${PERMISSION_ID}/reply`,
      `/w/${alphaId}/opencode/permission/${PERMISSION_ID}/reply`,
      `/w/${betaId}/opencode/permission/${PERMISSION_ID}/reply`,
    ];
    for (const token of [viewer, collaborator]) {
      for (const path of replyPaths) {
        const response = await fetch(`${base}${path}`, {
          method: "POST",
          headers: { ...bearer(token), "content-type": "application/json" },
          body: JSON.stringify({ reply: "once" }),
        });
        expect(response.status).toBe(403);
      }
    }

    const collaboratorSession = await fetch(`${base}/opencode/session`, {
      method: "POST",
      headers: { ...bearer(collaborator), "content-type": "application/json" },
      body: JSON.stringify({ marker: "collaborator-session" }),
    });
    expect(collaboratorSession.status).toBe(200);
    expect(alpha.actions).toEqual([{ kind: "session", id: "collaborator-session" }]);
    expect(beta.actions).toEqual([]);
  });

  test("owner workspace mutations omit engine basic-auth secrets", async () => {
    const { base, alphaId, createdRoot } = await boot();
    const owner = await issueToken(base, "owner");

    const created = await fetch(`${base}/workspaces/local`, {
      method: "POST",
      headers: { ...bearer(owner), "content-type": "application/json" },
      body: JSON.stringify({ folderPath: createdRoot, name: "Created" }),
    });
    expect(created.status).toBe(201);
    assertSecretsAbsent(await created.json());

    const renamed = await fetch(`${base}/workspaces/${alphaId}/display-name`, {
      method: "PATCH",
      headers: { ...bearer(owner), "content-type": "application/json" },
      body: JSON.stringify({ displayName: "Renamed" }),
    });
    expect(renamed.status).toBe(200);
    assertSecretsAbsent(await renamed.json());

    const activated = await fetch(`${base}/workspaces/${alphaId}/activate`, {
      method: "POST",
      headers: bearer(owner),
    });
    expect(activated.status).toBe(200);
    assertSecretsAbsent(await activated.json());

    const removed = await fetch(`${base}/workspaces/${alphaId}`, {
      method: "DELETE",
      headers: bearer(owner),
    });
    expect(removed.status).toBe(200);
    assertSecretsAbsent(await removed.json());

    const viewer = await issueToken(base, "viewer");
    const denied = await fetch(`${base}/workspaces/${alphaId}/activate`, {
      method: "POST",
      headers: bearer(viewer),
    });
    expect(denied.status).toBe(401);
  });
});
