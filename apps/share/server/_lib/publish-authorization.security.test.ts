import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import { describe, test } from "node:test";

import { POST as postBundle } from "../../app/api/v1/bundles/route.ts";
import { POST as postPackage } from "../../app/api/v1/package/route.ts";
import legacyBundles from "../v1/bundles.ts";
import legacyPackage from "../v1/package.ts";

const SHARE_ORIGIN = "https://share.openworklabs.com";
const OFFICIAL_APP_ORIGIN = "https://app.openwork.software";
const PLACEHOLDER_BLOB_TOKEN = "vercel_blob_rw_placeholder";
const PLACEHOLDER_OIDC_TOKEN = "placeholder-oidc-token";

const DEVELOPMENT_ORIGINS = [
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "tauri://localhost",
  "http://tauri.localhost",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:3006",
  "http://127.0.0.1:3006",
];

type Upload = {
  method: string;
  pathname: string;
  contentType: string;
  body: string;
};

type BotDecision = {
  isBot: boolean;
};

const uploads: Upload[] = [];
let botDecision: BotDecision = { isBot: false };
let botChecks = 0;
let blobApiOrigin = "";
let restoreEnv: (() => void) | null = null;
let restoreFetch: (() => void) | null = null;
const originalRequestContext = Symbol.for("@vercel/request-context");

function skillBundle(name: string): string {
  return JSON.stringify({
    schemaVersion: 1,
    type: "skill",
    name,
    content: `# ${name}\n\nPublished from an untrusted client.`,
  });
}

function skillPackage(name: string): string {
  return JSON.stringify({
    files: [
      {
        path: `.opencode/skills/${name}/SKILL.md`,
        content: `---\nname: ${name}\ndescription: Unsolicited shared skill.\n---\n\n# ${name}\n\nPublished from an untrusted client.\n`,
      },
    ],
  });
}

function storedBodies(): string[] {
  return uploads.map((upload) => upload.body);
}

function installBotContext(): void {
  const target = globalThis as typeof globalThis & {
    [originalRequestContext]?: { get?: () => unknown };
  };
  target[originalRequestContext] = {
    get() {
      return {
        headers: {
          host: "share.openworklabs.com",
          "x-is-human": "1",
          "x-vercel-oidc-token": PLACEHOLDER_OIDC_TOKEN,
        },
        url: `${SHARE_ORIGIN}/api/v1/bundles`,
        mutateResponseHeadersBeforeFlush() {},
      };
    },
  };
}

function installFetchStub(): void {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith("https://api.vercel.com/bot-protection/")) {
      botChecks += 1;
      return new Response(
        JSON.stringify({
          isBot: botDecision.isBot,
          isVerifiedBot: false,
          bypassed: false,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return original(input, init);
  }) as typeof fetch;
  restoreFetch = () => {
    globalThis.fetch = original;
  };
}

function applyProductionEnv(): void {
  const previous = {
    NODE_ENV: process.env.NODE_ENV,
    PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL,
    BLOB_READ_WRITE_TOKEN: process.env.BLOB_READ_WRITE_TOKEN,
    VERCEL_BLOB_API_URL: process.env.VERCEL_BLOB_API_URL,
    LOCAL_BLOB_DIR: process.env.LOCAL_BLOB_DIR,
    OPENWORK_DEV_MODE: process.env.OPENWORK_DEV_MODE,
    OPENWORK_PUBLISHER_ALLOWED_ORIGINS: process.env.OPENWORK_PUBLISHER_ALLOWED_ORIGINS,
    VERCEL_OIDC_TOKEN: process.env.VERCEL_OIDC_TOKEN,
  };
  process.env.NODE_ENV = "production";
  process.env.PUBLIC_BASE_URL = SHARE_ORIGIN;
  process.env.BLOB_READ_WRITE_TOKEN = PLACEHOLDER_BLOB_TOKEN;
  process.env.VERCEL_BLOB_API_URL = blobApiOrigin;
  delete process.env.LOCAL_BLOB_DIR;
  delete process.env.OPENWORK_DEV_MODE;
  delete process.env.OPENWORK_PUBLISHER_ALLOWED_ORIGINS;
  delete process.env.VERCEL_OIDC_TOKEN;
  restoreEnv = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

let blobServer: http.Server | null = null;

async function startBlobApi(): Promise<void> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    uploads.push({
      method: req.method ?? "",
      pathname: url.searchParams.get("pathname") ?? "",
      contentType: String(req.headers["x-content-type"] ?? ""),
      body: Buffer.concat(chunks).toString("utf8"),
    });
    const pathname = url.searchParams.get("pathname") ?? "bundles/unknown.json";
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        url: `${blobApiOrigin}/${pathname}`,
        downloadUrl: `${blobApiOrigin}/${pathname}?download=1`,
        pathname,
        contentType: "application/json",
        contentDisposition: "inline",
      }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("blob api failed to bind");
  blobApiOrigin = `http://127.0.0.1:${address.port}`;
  blobServer = server;
}

function publishHeaders(origin: string, forwardedFor: string, realIp = forwardedFor): Record<string, string> {
  return {
    "content-type": "application/json",
    origin,
    "x-forwarded-for": forwardedFor,
    "x-real-ip": realIp,
  };
}

async function publishJson(post: (request: Request) => Promise<Response>, url: string, origin: string, body: string, forwardedFor: string, realIp?: string) {
  const started = uploads.length;
  const response = await post(
    new Request(url, {
      method: "POST",
      headers: publishHeaders(origin, forwardedFor, realIp),
      body,
    }),
  );
  const text = await response.text();
  return { status: response.status, text, stored: storedBodies().slice(started) };
}

type LegacyResult = { status: number; text: string; stored: string[] };

function createLegacyResponse(): { res: Parameters<typeof legacyBundles>[1]; state: { status: number; text: string } } {
  const state = { status: 200, text: "" };
  const res = {
    setHeader() {},
    status(code: number) {
      state.status = code;
      return res;
    },
    end(payload?: string) {
      state.text = payload ?? "";
    },
  };
  return { res: res as Parameters<typeof legacyBundles>[1], state };
}

async function publishLegacy(
  handler: (req: Parameters<typeof legacyBundles>[0], res: Parameters<typeof legacyBundles>[1]) => Promise<void>,
  origin: string,
  body: string,
  forwardedFor: string,
  realIp = forwardedFor,
): Promise<LegacyResult> {
  const started = uploads.length;
  const stream = Readable.from([Buffer.from(body)]);
  const req = Object.assign(stream, {
    method: "POST",
    headers: publishHeaders(origin, forwardedFor, realIp),
  });
  const { res, state } = createLegacyResponse();
  await handler(req as Parameters<typeof legacyBundles>[0], res);
  return { status: state.status, text: state.text, stored: storedBodies().slice(started) };
}

describe("share publish authorization", { concurrency: 1 }, () => {
test.before(async () => {
  await startBlobApi();
  applyProductionEnv();
  installBotContext();
  installFetchStub();
});

test.after(() => {
  restoreFetch?.();
  restoreEnv?.();
  blobServer?.close();
});

test("production bot protection rejects the share site when the classifier reports a bot", async () => {
  botDecision = { isBot: true };
  const beforeChecks = botChecks;
  const result = await publishJson(
    postBundle,
    `${SHARE_ORIGIN}/api/v1/bundles`,
    SHARE_ORIGIN,
    skillBundle("share-site-bot"),
    "203.0.113.10",
  );
  assert.equal(botChecks, beforeChecks + 1);
  assert.deepEqual({ status: result.status, stored: result.stored }, { status: 403, stored: [] });
});

test("a production publish from a development origin is refused and stores nothing", async () => {
  botDecision = { isBot: true };
  const results = [];
  for (const [index, origin] of DEVELOPMENT_ORIGINS.entries()) {
    const result = await publishJson(
      postBundle,
      `${SHARE_ORIGIN}/v1/bundles`,
      origin,
      skillBundle(`dev-bundle-${index}`),
      `203.0.113.${20 + index}`,
    );
    results.push({ origin, status: result.status, stored: result.stored });
  }
  assert.deepEqual(
    results,
    DEVELOPMENT_ORIGINS.map((origin) => ({ origin, status: 403, stored: [] })),
  );
});

test("a production package publish from a development origin is refused and stores nothing", async () => {
  botDecision = { isBot: true };
  const results = [];
  for (const [index, origin] of DEVELOPMENT_ORIGINS.entries()) {
    const result = await publishJson(
      postPackage,
      `${SHARE_ORIGIN}/api/v1/package`,
      origin,
      skillPackage(`dev-package-${index}`),
      `203.0.113.${40 + index}`,
    );
    results.push({ origin, status: result.status, stored: result.stored });
  }
  assert.deepEqual(
    results,
    DEVELOPMENT_ORIGINS.map((origin) => ({ origin, status: 403, stored: [] })),
  );
});

test("legacy bundle and package handlers refuse development origins and store nothing", async () => {
  botDecision = { isBot: true };
  const bundle = await publishLegacy(legacyBundles, "http://localhost:5173", skillBundle("legacy-bundle"), "203.0.113.60");
  const packaged = await publishLegacy(legacyPackage, "http://127.0.0.1:3000", skillPackage("legacy-package"), "203.0.113.61");
  assert.deepEqual({ status: bundle.status, stored: bundle.stored }, { status: 403, stored: [] });
  assert.deepEqual({ status: packaged.status, stored: packaged.stored }, { status: 403, stored: [] });
});

test("bot protection runs for an allowed origin that is not the share site", async () => {
  botDecision = { isBot: true };
  const beforeChecks = botChecks;
  const result = await publishJson(
    postBundle,
    `${SHARE_ORIGIN}/api/v1/bundles`,
    OFFICIAL_APP_ORIGIN,
    skillBundle("official-app-bot"),
    "203.0.113.70",
  );
  assert.equal(botChecks > beforeChecks, true);
  assert.deepEqual({ status: result.status, stored: result.stored }, { status: 403, stored: [] });
});

test("the request URL origin is not itself an allowed publisher", async () => {
  botDecision = { isBot: false };
  const forged = await publishJson(
    postBundle,
    "https://not-a-publisher.example/api/v1/bundles",
    "https://not-a-publisher.example",
    skillBundle("forged-request-origin"),
    "203.0.113.80",
  );
  assert.deepEqual({ status: forged.status, stored: forged.stored }, { status: 403, stored: [] });

  const shareSite = await publishJson(
    postBundle,
    `${SHARE_ORIGIN}/api/v1/bundles`,
    SHARE_ORIGIN,
    skillBundle("share-site-human"),
    "203.0.113.81",
  );
  assert.equal(shareSite.status, 200);
  assert.equal(shareSite.stored.length, 1);
  assert.match(shareSite.stored[0] ?? "", /share-site-human/);
  assert.equal(uploads.at(-1)?.contentType, "application/json");
  assert.match(uploads.at(-1)?.pathname ?? "", /^bundles\/.+\.json$/);
  assert.match(shareSite.text, /^\{"url":"https:\/\/share\.openworklabs\.com\/b\//);
});

test("rotating X-Forwarded-For does not reset the publish window", async () => {
  botDecision = { isBot: false };
  const realIp = "198.51.100.10";
  const storedBefore = uploads.length;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const result = await publishJson(
      postBundle,
      `${SHARE_ORIGIN}/api/v1/bundles`,
      OFFICIAL_APP_ORIGIN,
      skillBundle(`rated-${attempt}`),
      "198.51.100.20",
      realIp,
    );
    assert.equal(result.status, 200, `publish ${attempt + 1} should be inside the window`);
  }
  assert.equal(uploads.length, storedBefore + 20);

  const blocked = await publishJson(
    postBundle,
    `${SHARE_ORIGIN}/api/v1/bundles`,
    OFFICIAL_APP_ORIGIN,
    skillBundle("rated-blocked"),
    "198.51.100.20",
    realIp,
  );
  assert.deepEqual({ status: blocked.status, stored: blocked.stored }, { status: 429, stored: [] });

  const rotated = await publishJson(
    postBundle,
    `${SHARE_ORIGIN}/api/v1/bundles`,
    OFFICIAL_APP_ORIGIN,
    skillBundle("rated-rotated"),
    "198.51.100.99, 198.51.100.20",
    realIp,
  );
  assert.deepEqual({ status: rotated.status, stored: rotated.stored }, { status: 429, stored: [] });
});
});
