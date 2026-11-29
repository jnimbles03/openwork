import { afterEach, expect, test } from "bun:test";
import { createApp } from "./app-factory.js";
import { createAppDependencies, type AppDependencies } from "./context/app-dependencies.js";

const CLIENT_TOKEN = "placeholder-client-token";
const HOST_TOKEN = "placeholder-host-token";
const CLOUD_AUTH = "placeholder-cloud-auth-token";
const ENV_KEYS = [
  "OPENWORK_TOKEN",
  "OPENWORK_CLIENT_TOKEN",
  "OPENWORK_HOST_TOKEN",
  "OPENWORK_SERVER_V2_CLIENT_TOKEN",
  "OPENWORK_SERVER_V2_HOST_TOKEN",
] as const;

const envBackup = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const servers: Array<{ stop: (closeActiveConnections?: boolean) => void }> = [];

afterEach(() => {
  while (servers.length) {
    servers.pop()?.stop(true);
  }
  for (const key of ENV_KEYS) {
    const previous = envBackup[key];
    if (previous === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous;
    }
  }
});

type ProbeHit = {
  authorizationForwarded: boolean;
  pathname: string;
};

function createAuthorizedApp() {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
  process.env.OPENWORK_TOKEN = CLIENT_TOKEN;
  process.env.OPENWORK_HOST_TOKEN = HOST_TOKEN;
  const dependencies = createAppDependencies({
    environment: "test",
    inMemory: true,
    runtime: { bootstrapPolicy: "disabled" },
    startedAt: new Date("2026-04-15T00:00:00.000Z"),
    version: "0.0.0-test",
  });
  return {
    app: createApp({ dependencies }),
    dependencies,
  };
}

function clientHeaders() {
  return {
    Authorization: `Bearer ${CLIENT_TOKEN}`,
    "Content-Type": "application/json",
  };
}

function hostHeaders() {
  return {
    "Content-Type": "application/json",
    "X-OpenWork-Host-Token": HOST_TOKEN,
  };
}

function startProbe(hostname: "127.0.0.1" | "::1", respond: (pathname: string) => Response) {
  const hits: ProbeHit[] = [];
  const server = Bun.serve({
    fetch(request) {
      const url = new URL(request.url);
      hits.push({
        authorizationForwarded: request.headers.get("authorization") === `Bearer ${CLOUD_AUTH}`,
        pathname: url.pathname,
      });
      return respond(url.pathname);
    },
    hostname,
    port: 0,
  });
  servers.push(server);
  const origin = hostname === "::1" ? `http://[::1]:${server.port}` : `http://127.0.0.1:${server.port}`;
  return { hits, origin, port: server.port };
}

function userResponse(id: string) {
  return Response.json({ user: { id } });
}

function seedCloudSignin(dependencies: AppDependencies, cloudBaseUrl: string, auth: Record<string, string> = { authToken: CLOUD_AUTH }) {
  dependencies.persistence.repositories.cloudSignin.upsert({
    auth,
    cloudBaseUrl,
    id: "cloud_primary",
    lastValidatedAt: null,
    metadata: null,
    orgId: null,
    serverId: dependencies.persistence.registry.localServerId,
    userId: null,
  });
}

function redact(value: string) {
  return value.split(CLOUD_AUTH).join("[cloud-auth]");
}

async function putCloudSignin(app: ReturnType<typeof createApp>, cloudBaseUrl: string, headers: HeadersInit, auth: Record<string, string> = { authToken: CLOUD_AUTH }) {
  return app.request("http://openwork.local/system/cloud-signin", {
    body: JSON.stringify({ auth, cloudBaseUrl }),
    headers,
    method: "PUT",
  });
}

async function validateCloudSignin(app: ReturnType<typeof createApp>, headers: HeadersInit) {
  return app.request("http://openwork.local/system/cloud-signin/validate", {
    headers,
    method: "POST",
  });
}

test("a client token cannot save or validate a cloud sign-in URL", async () => {
  const probe = startProbe("127.0.0.1", () => userResponse("loopback-only-user"));
  const { app, dependencies } = createAuthorizedApp();

  const failures: string[] = [];
  const saved = await putCloudSignin(app, "https://app.openworklabs.com", clientHeaders());
  const savedBody = redact(await saved.text());
  const savedRecord = dependencies.persistence.repositories.cloudSignin.getPrimary();
  if (saved.status !== 403 || savedRecord) {
    failures.push(`cloud host PUT status=${saved.status} stored=${savedRecord?.cloudBaseUrl ?? "no"} body=${savedBody}`);
  }
  dependencies.persistence.repositories.cloudSignin.deletePrimary();

  const internal = await putCloudSignin(app, probe.origin, clientHeaders());
  const internalBody = redact(await internal.text());
  const internalRecord = dependencies.persistence.repositories.cloudSignin.getPrimary();
  if (internal.status !== 403 || internalRecord) {
    failures.push(`loopback PUT status=${internal.status} stored=${internalRecord?.cloudBaseUrl ?? "no"} body=${internalBody}`);
  }

  dependencies.persistence.repositories.cloudSignin.deletePrimary();
  seedCloudSignin(dependencies, probe.origin);
  const validated = await validateCloudSignin(app, clientHeaders());
  const validatedBody = redact(await validated.text());
  if (validated.status !== 403 || validatedBody.includes("loopback-only-user") || probe.hits.length > 0) {
    failures.push(
      `VALIDATE status=${validated.status} hits=${probe.hits.length} forwarded=${probe.hits.some((hit) => hit.authorizationForwarded)} body=${validatedBody}`,
    );
  }
  expect(failures).toEqual([]);
});

test("cloud sign-in validation does not request loopback addresses or return their JSON user", async () => {
  const marker = "loopback-only-user";
  const ipv4 = startProbe("127.0.0.1", (pathname) => {
    if (pathname === "/v1/me") {
      return userResponse(marker);
    }
    return new Response("missing", { status: 404 });
  });
  const ipv6 = startProbe("::1", (pathname) => pathname === "/v1/me" ? userResponse("ipv6-loopback-user") : new Response("missing", { status: 404 }));
  const redirectTarget = startProbe("127.0.0.1", (pathname) => pathname === "/v1/me" ? userResponse("redirected-loopback-user") : new Response("missing", { status: 404 }));
  const redirector = startProbe("127.0.0.1", (pathname) => {
    if (pathname === "/v1/me") {
      return new Response(null, {
        headers: { Location: `${redirectTarget.origin}/v1/me` },
        status: 302,
      });
    }
    return new Response("missing", { status: 404 });
  });
  const statusProbe = startProbe("127.0.0.1", () => new Response("unavailable", { status: 503 }));
  const meProbe = startProbe("127.0.0.1", () => Response.json({ me: { id: "loopback-me-user" } }));

  const targets = [
    { id: "ipv4-literal", marker, origin: ipv4.origin, probe: ipv4 },
    { id: "localhost-name", marker, origin: `http://localhost:${ipv4.port}`, probe: ipv4 },
    { id: "localhost-trailing-dot", marker, origin: `http://localhost.:${ipv4.port}`, probe: ipv4 },
    { id: "unspecified-ipv4", marker, origin: `http://0.0.0.0:${ipv4.port}`, probe: ipv4 },
    { id: "zero-ipv4", marker, origin: `http://0:${ipv4.port}`, probe: ipv4 },
    { id: "short-loopback", marker, origin: `http://127.1:${ipv4.port}`, probe: ipv4 },
    { id: "decimal-loopback", marker, origin: `http://2130706433:${ipv4.port}`, probe: ipv4 },
    { id: "hex-loopback", marker, origin: `http://0x7f000001:${ipv4.port}`, probe: ipv4 },
    { id: "octal-loopback", marker, origin: `http://0177.0.0.1:${ipv4.port}`, probe: ipv4 },
    { id: "mapped-ipv4-loopback", marker, origin: `http://[::ffff:7f00:1]:${ipv4.port}`, probe: ipv4 },
    { id: "userinfo-loopback", marker, origin: `http://example.com@127.0.0.1:${ipv4.port}`, probe: ipv4 },
    { id: "ipv6-loopback", marker: "ipv6-loopback-user", origin: ipv6.origin, probe: ipv6 },
    { id: "expanded-ipv6-loopback", marker: "ipv6-loopback-user", origin: `http://[0:0:0:0:0:0:0:1]:${ipv6.port}`, probe: ipv6 },
    { id: "redirect-to-loopback", marker: "redirected-loopback-user", origin: redirector.origin, probe: redirector, also: redirectTarget },
    { id: "upstream-status", marker: "503", origin: statusProbe.origin, probe: statusProbe },
    { id: "me-object", marker: "loopback-me-user", origin: meProbe.origin, probe: meProbe },
    { id: "auth-token-field", marker, origin: ipv4.origin, probe: ipv4, auth: { token: CLOUD_AUTH } },
  ];

  const failures: string[] = [];
  for (const target of targets) {
    const { app, dependencies } = createAuthorizedApp();
    dependencies.persistence.repositories.cloudSignin.deletePrimary();
    ipv4.hits.length = 0;
    ipv6.hits.length = 0;
    redirector.hits.length = 0;
    redirectTarget.hits.length = 0;
    statusProbe.hits.length = 0;
    meProbe.hits.length = 0;

    const put = await putCloudSignin(app, target.origin, hostHeaders(), target.auth);
    const putBody = redact(await put.text());
    const storedAfterPut = dependencies.persistence.repositories.cloudSignin.getPrimary();
    if (put.status !== 400 || storedAfterPut) {
      failures.push(`${target.id} PUT status=${put.status} stored=${Boolean(storedAfterPut)} body=${putBody}`);
    }

    dependencies.persistence.repositories.cloudSignin.deletePrimary();
    seedCloudSignin(dependencies, target.origin, target.auth);
    const validated = await validateCloudSignin(app, hostHeaders());
    const validatedBody = redact(await validated.text());
    const hits = [...target.probe.hits, ...(target.also?.hits ?? [])];
    if (validated.status !== 400 || validatedBody.includes(target.marker) || hits.length > 0) {
      failures.push(
        `${target.id} VALIDATE status=${validated.status} hits=${hits.length} forwarded=${hits.some((hit) => hit.authorizationForwarded)} body=${validatedBody}`,
      );
    }
    dependencies.persistence.repositories.cloudSignin.deletePrimary();
  }

  expect(failures).toEqual([]);
});

test("cloud sign-in URLs outside the cloud hosts and private ranges are rejected before use", async () => {
  const blocked = [
    "http://10.1.2.3",
    "http://172.16.0.5",
    "http://192.168.1.20",
    "http://169.254.169.254",
    "http://[fd00::1]",
    "http://[fe80::1]",
    "https://example.com",
    "http://example.com",
  ];
  const failures: string[] = [];
  for (const cloudBaseUrl of blocked) {
    const { app, dependencies } = createAuthorizedApp();
    const response = await putCloudSignin(app, cloudBaseUrl, hostHeaders());
    const body = redact(await response.text());
    const stored = dependencies.persistence.repositories.cloudSignin.getPrimary();
    if (response.status !== 400 || stored) {
      failures.push(`${cloudBaseUrl} status=${response.status} stored=${stored?.cloudBaseUrl ?? "no"} body=${body}`);
    }
  }
  expect(failures).toEqual([]);
});
