/**
 * Spec for the worker-proxy anonymous and authenticated rate limit.
 *
 * The cap must follow the caller, not a client-supplied X-Forwarded-For
 * value. These tests fail while the first X-Forwarded-For entry selects
 * the bucket. They pass once that header can no longer open a new bucket.
 *
 * Caps match ee/apps/den-worker-proxy/src/app.ts:
 *   anonymous GET/HEAD 60, authenticated GET/HEAD 240, authenticated writes 60.
 *
 * Requires DATABASE_URL (mysql mode). The test creates the rate_limit,
 * daytona_sandbox, and worker_token tables when they are missing.
 */
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { after, before, test } from "node:test"
import type { Server } from "node:http"

const databaseUrl = process.env.DATABASE_URL
if (!databaseUrl) {
  throw new Error("DATABASE_URL is required")
}

const anonymousReadMax = 60
const authenticatedReadMax = 240
const authenticatedWriteMax = 60
const workerBody = "worker-response-marker"

type TokenScope = "client" | "host" | "activity"

type StartedServer = {
  server: Server
  port: number
}

let proxy: StartedServer
let upstreamHits = new Map<string, number>()
let upstream: StartedServer
let createDenTypeId: (name: "worker" | "daytonaSandbox" | "workerToken") => string

function sql(statement: string) {
  const parsed = new URL(databaseUrl!)
  execFileSync(
    "mysql",
    [
      "-u",
      decodeURIComponent(parsed.username),
      `-p${decodeURIComponent(parsed.password)}`,
      "-h",
      parsed.hostname,
      "-P",
      parsed.port || "3306",
      parsed.pathname.replace(/^\//, ""),
      "--batch",
      "--skip-column-names",
      "-e",
      statement,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  )
}

function quote(value: string) {
  return `'${value.replaceAll("'", "''")}'`
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo
      resolve(address.port)
    })
  })
}

function request(input: {
  port: number
  method: string
  path: string
  headers: Record<string, string>
}): Promise<{ status: number; body: string }> {
  const body = input.method === "GET" || input.method === "HEAD" ? null : Buffer.from("{}")
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: input.port,
        method: input.method,
        path: input.path,
        headers: {
          connection: "close",
          ...(body
            ? { "content-length": String(body.length), "content-type": "application/json" }
            : {}),
          ...input.headers,
        },
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer) => chunks.push(chunk))
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        })
      },
    )
    req.on("error", reject)
    if (body) {
      req.write(body)
    }
    req.end()
  })
}

async function registerWorker(scope: TokenScope | null) {
  const workerId = createDenTypeId("worker")
  const sandboxId = createDenTypeId("daytonaSandbox")
  const caseId = workerId.slice(-8)
  sql(
    `INSERT INTO daytona_sandbox (
      id, worker_id, sandbox_id, workspace_volume_id, data_volume_id,
      signed_preview_url, signed_preview_url_expires_at, region
    ) VALUES (
      ${quote(sandboxId)},
      ${quote(workerId)},
      ${quote(`sandbox-${caseId}`)},
      ${quote("volume-workspace")},
      ${quote("volume-data")},
      ${quote(`http://127.0.0.1:${upstream.port}`)},
      '2030-01-01 00:00:00.000',
      'test'
    )`,
  )

  let token: string | null = null
  if (scope) {
    token = `placeholder-${scope}-token-${caseId}`
    sql(
      `INSERT INTO worker_token (id, worker_id, scope, token, revoked_at) VALUES (
        ${quote(createDenTypeId("workerToken"))},
        ${quote(workerId)},
        ${quote(scope)},
        ${quote(token)},
        NULL
      )`,
    )
  }

  return { workerId, caseId, token, scope }
}

function authHeaders(scope: TokenScope | null, token: string | null): Record<string, string> {
  if (!scope || !token) {
    return {}
  }
  if (scope === "host") {
    return { "x-openwork-host-token": token }
  }
  return { authorization: `Bearer ${token}` }
}

async function exerciseCap(input: {
  method: string
  max: number
  scope: TokenScope | null
  headerForRequest: (index: number, realIp: string) => Record<string, string>
}) {
  const worker = await registerWorker(input.scope)
  const realIp = `203.0.113.${(worker.caseId.charCodeAt(0) % 200) + 1}`
  const statuses: number[] = []
  const bodies: string[] = []

  for (let index = 0; index < input.max + 1; index += 1) {
    const response = await request({
      port: proxy.port,
      method: input.method,
      path: `/${worker.workerId}/hit/${worker.caseId}`,
      headers: {
        ...authHeaders(worker.scope, worker.token),
        ...input.headerForRequest(index, realIp),
      },
    })
    statuses.push(response.status)
    bodies.push(response.body)
  }

  const hits = upstreamHits.get(worker.caseId) ?? 0
  const allowed = statuses.slice(0, input.max)
  const blocked = statuses[input.max]
  assert.deepEqual(
    allowed,
    Array.from({ length: input.max }, () => 200),
    `${input.method} ${input.scope ?? "anonymous"} expected the first ${input.max} requests to reach the worker, got ${statuses.join(",")}`,
  )
  if (input.method !== "HEAD") {
    assert.equal(bodies[0]?.includes(workerBody), true)
  }
  assert.equal(
    blocked,
    429,
    `${input.method} ${input.scope ?? "anonymous"} request ${input.max + 1} must be rate limited, got ${blocked} body ${bodies[input.max]}`,
  )
  if (input.method !== "HEAD") {
    assert.equal(bodies[input.max]?.includes("worker_proxy_rate_limited"), true)
  }
  assert.equal(
    hits,
    input.max,
    `${input.method} ${input.scope ?? "anonymous"} worker was fetched ${hits} times; the request past the cap must not be proxied`,
  )
}

function stableForwardedHeader(_index: number, realIp: string) {
  return { "x-forwarded-for": realIp }
}

function rotatingForwardedHeader(index: number) {
  return { "x-forwarded-for": `198.51.${Math.floor(index / 250)}.${index % 250}` }
}

function rotatingForwardedPrefix(index: number, realIp: string) {
  return {
    "x-real-ip": realIp,
    "x-forwarded-for": `198.51.${Math.floor(index / 250)}.${index % 250}, ${realIp}`,
  }
}

before(async () => {
  sql(`
    CREATE TABLE IF NOT EXISTS rate_limit (
      id varchar(255) NOT NULL,
      \`key\` varchar(512) NOT NULL,
      count int NOT NULL DEFAULT 0,
      last_request bigint NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY rate_limit_key (\`key\`)
    )
  `)
  sql(`
    CREATE TABLE IF NOT EXISTS daytona_sandbox (
      id varchar(64) NOT NULL,
      worker_id varchar(64) NOT NULL,
      sandbox_id varchar(128) NOT NULL,
      workspace_volume_id varchar(128) NOT NULL,
      data_volume_id varchar(128) NOT NULL,
      signed_preview_url varchar(2048) NOT NULL,
      signed_preview_url_expires_at timestamp(3) NOT NULL,
      region varchar(64) NULL,
      created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY (id),
      UNIQUE KEY daytona_sandbox_worker_id (worker_id),
      UNIQUE KEY daytona_sandbox_sandbox_id (sandbox_id)
    )
  `)
  sql(`
    CREATE TABLE IF NOT EXISTS worker_token (
      id varchar(64) NOT NULL,
      worker_id varchar(64) NOT NULL,
      scope enum('client','host','activity') NOT NULL,
      token varchar(128) NOT NULL,
      created_at timestamp(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      revoked_at timestamp(3) NULL,
      PRIMARY KEY (id),
      UNIQUE KEY worker_token_token (token),
      KEY worker_token_worker_id (worker_id)
    )
  `)

  const utils = await import("@openwork-ee/utils/typeid")
  createDenTypeId = utils.createDenTypeId

  const upstreamServer = http.createServer((req, res) => {
    const caseId = req.url?.split("/").filter(Boolean).at(-1) ?? ""
    upstreamHits.set(caseId, (upstreamHits.get(caseId) ?? 0) + 1)
    res.writeHead(200, { "content-type": "text/plain" })
    if (req.method !== "HEAD") {
      res.end(workerBody)
    } else {
      res.end()
    }
  })
  const upstreamPort = await listen(upstreamServer)
  upstream = { server: upstreamServer, port: upstreamPort }

  const { serve } = await import("@hono/node-server")
  const { default: app } = await import("../src/app.ts")
  const proxyPort = await new Promise<number>((resolve, reject) => {
    const server = serve(
      { fetch: app.fetch, hostname: "127.0.0.1", port: 0 },
      (info) => resolve(info.port),
    )
    server.once("error", reject)
    proxy = { server, port: 0 }
  })
  proxy.port = proxyPort
})

after(async () => {
  proxy.server.closeAllConnections?.()
  upstream.server.closeAllConnections?.()
  await new Promise<void>((resolve) => proxy.server.close(() => resolve()))
  await new Promise<void>((resolve) => upstream.server.close(() => resolve()))
})

test("stable X-Forwarded-For anonymous GET stays inside the 60 request cap", async () => {
  await exerciseCap({
    method: "GET",
    max: anonymousReadMax,
    scope: null,
    headerForRequest: stableForwardedHeader,
  })
})

test("rotating X-Forwarded-For cannot exceed the anonymous GET cap", async () => {
  await exerciseCap({
    method: "GET",
    max: anonymousReadMax,
    scope: null,
    headerForRequest: rotatingForwardedHeader,
  })
})

test("rotating X-Forwarded-For prefix cannot exceed the anonymous GET cap when x-real-ip stays the same", async () => {
  await exerciseCap({
    method: "GET",
    max: anonymousReadMax,
    scope: null,
    headerForRequest: rotatingForwardedPrefix,
  })
})

test("rotating X-Forwarded-For cannot exceed the anonymous HEAD cap", async () => {
  await exerciseCap({
    method: "HEAD",
    max: anonymousReadMax,
    scope: null,
    headerForRequest: rotatingForwardedHeader,
  })
})

test("rotating X-Forwarded-For cannot exceed the authenticated client GET cap", async () => {
  await exerciseCap({
    method: "GET",
    max: authenticatedReadMax,
    scope: "client",
    headerForRequest: rotatingForwardedHeader,
  })
})

test("rotating X-Forwarded-For cannot exceed the authenticated host HEAD cap", async () => {
  await exerciseCap({
    method: "HEAD",
    max: authenticatedReadMax,
    scope: "host",
    headerForRequest: rotatingForwardedHeader,
  })
})

test("rotating X-Forwarded-For cannot exceed the authenticated client POST cap", async () => {
  await exerciseCap({
    method: "POST",
    max: authenticatedWriteMax,
    scope: "client",
    headerForRequest: rotatingForwardedHeader,
  })
})

test("rotating X-Forwarded-For cannot exceed the authenticated host PUT cap", async () => {
  await exerciseCap({
    method: "PUT",
    max: authenticatedWriteMax,
    scope: "host",
    headerForRequest: rotatingForwardedHeader,
  })
})

test("rotating X-Forwarded-For cannot exceed the authenticated activity PATCH cap", async () => {
  await exerciseCap({
    method: "PATCH",
    max: authenticatedWriteMax,
    scope: "activity",
    headerForRequest: rotatingForwardedHeader,
  })
})

test("rotating X-Forwarded-For cannot exceed the authenticated activity DELETE cap", async () => {
  await exerciseCap({
    method: "DELETE",
    max: authenticatedWriteMax,
    scope: "activity",
    headerForRequest: rotatingForwardedPrefix,
  })
})
