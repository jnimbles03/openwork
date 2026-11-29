import { afterAll, beforeAll, expect, test } from "bun:test"
import { spawn, type ChildProcess } from "node:child_process"
import { createServer as createNetServer } from "node:net"
import { createServer as createHttpServer, type IncomingMessage } from "node:http"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { eq } from "@openwork-ee/den-db/drizzle"
import {
  AuthSessionTable,
  AuthUserTable,
  MemberTable,
  OrganizationTable,
  WorkerInstanceTable,
  WorkerTable,
  WorkerTokenTable,
} from "@openwork-ee/den-db/schema"
import { createDenTypeId } from "@openwork-ee/utils/typeid"

const DATABASE_URL = process.env.DATABASE_URL ?? "mysql://openwork:openwork@127.0.0.1:3306/openwork_runtime_auth"
const PLACEHOLDER_CLIENT_TOKEN = "placeholder-client-token"
const PLACEHOLDER_HOST_TOKEN = "placeholder-host-token"
const OWNER_SESSION = "placeholder-owner-session"
const MEMBER_SESSION = "placeholder-member-session"
const OUTSIDER_SESSION = "placeholder-outsider-session"

type RecordedRequest = {
  method: string
  path: string
  body: unknown
  hostTokenMatched: boolean
}

const repoRoot = path.resolve(import.meta.dir, "../../../..")
const recorded: RecordedRequest[] = []
let runtimeRoot = ""
let orchestrator: ChildProcess | null = null
let proxy: ReturnType<typeof createHttpServer> | null = null
let sink: ReturnType<typeof createHttpServer> | null = null
let proxyBase = ""
let sinkBase = ""
let serverBase = ""
let signalPath = ""
let npmLogPath = ""
let app: { request: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } | null = null
let db: typeof import("../src/db.js").db | null = null

const ids = {
  owner: createDenTypeId("user"),
  member: createDenTypeId("user"),
  outsider: createDenTypeId("user"),
  org: createDenTypeId("organization"),
  otherOrg: createDenTypeId("organization"),
  ownerSession: createDenTypeId("session"),
  memberSession: createDenTypeId("session"),
  outsiderSession: createDenTypeId("session"),
  ownerMembership: createDenTypeId("member"),
  memberMembership: createDenTypeId("member"),
  outsiderMembership: createDenTypeId("member"),
  worker: createDenTypeId("worker"),
  otherWorker: createDenTypeId("worker"),
  memberWorker: createDenTypeId("worker"),
  instance: createDenTypeId("workerInstance"),
  otherInstance: createDenTypeId("workerInstance"),
  memberInstance: createDenTypeId("workerInstance"),
  hostTokenRow: createDenTypeId("workerToken"),
  clientTokenRow: createDenTypeId("workerToken"),
  otherHostTokenRow: createDenTypeId("workerToken"),
  memberHostTokenRow: createDenTypeId("workerToken"),
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") {
        reject(new Error("failed to reserve a port"))
        return
      }
      server.close(() => resolve(address.port))
    })
  })
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString("utf8")
}

function listen(server: ReturnType<typeof createHttpServer>, port: number): Promise<void> {
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve())
  })
}

async function signalCount(): Promise<number> {
  try {
    const text = await readFile(signalPath, "utf8")
    return text.split("\n").filter((line) => line === "SIGTERM").length
  } catch {
    return 0
  }
}

async function npmLog(): Promise<string> {
  try {
    return await readFile(npmLogPath, "utf8")
  } catch {
    return ""
  }
}

async function serverPid(): Promise<string> {
  const proc = Bun.spawn(["pgrep", "-f", "apps/server/src/cli.ts"], { stdout: "pipe" })
  const text = await new Response(proc.stdout).text()
  await proc.exited
  return text.trim().split("\n").filter(Boolean).sort().join(",")
}

async function waitFor(check: () => Promise<boolean>, timeoutMs: number) {
  const started = Date.now()
  let lastError = "timed out waiting for the worker runtime"
  while (Date.now() - started < timeoutMs) {
    try {
      if (await check()) return
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(lastError)
}

async function waitForHealth() {
  await waitFor(async () => {
    try {
      const response = await fetch(`${serverBase}/health`)
      return response.ok
    } catch {
      return false
    }
  }, 20_000)
}

async function waitForUpgradeIdle() {
  await waitForHealth()
  await waitFor(async () => {
    const response = await fetch(`${serverBase}/runtime/versions`, {
      headers: { authorization: `Bearer ${PLACEHOLDER_CLIENT_TOKEN}` },
    })
    if (!response.ok) return false
    const body = await response.json() as { upgrade?: { status?: string } }
    return body.upgrade?.status !== "running"
  }, 20_000)
}

async function api(pathname: string, session: string | null, init?: RequestInit) {
  if (!app) throw new Error("den-api app was not started")
  const headers = new Headers(init?.headers)
  if (session) headers.set("authorization", `Bearer ${session}`)
  if (init?.body && !headers.has("content-type")) headers.set("content-type", "application/json")
  return app.request(`http://127.0.0.1${pathname}`, { ...init, headers })
}

function collectStrings(value: unknown, found: string[] = []): string[] {
  if (typeof value === "string") {
    found.push(value)
    return found
  }
  if (Array.isArray(value)) {
    for (const entry of value) collectStrings(entry, found)
    return found
  }
  if (value && typeof value === "object") {
    for (const entry of Object.values(value)) collectStrings(entry, found)
  }
  return found
}

beforeAll(async () => {
  process.env.DATABASE_URL = DATABASE_URL
  process.env.DB_MODE = "mysql"
  process.env.DEN_DB_ENCRYPTION_KEY = "placeholder-den-db-encryption-key"
  process.env.BETTER_AUTH_SECRET = "placeholder-better-auth-secret-value"
  process.env.BETTER_AUTH_URL = "http://127.0.0.1:8790"
  process.env.PROVISIONER_MODE = "stub"
  process.env.OPENWORK_DEV_MODE = "0"

  runtimeRoot = await mkdtemp(path.join(tmpdir(), "openwork-runtime-auth-"))
  signalPath = path.join(runtimeRoot, "opencode-signals.txt")
  npmLogPath = path.join(runtimeRoot, "npm.log")
  const workspace = path.join(runtimeRoot, "workspace")
  const sidecarDir = path.join(runtimeRoot, "sidecars")
  await mkdir(workspace, { recursive: true })
  await mkdir(sidecarDir, { recursive: true })
  await writeFile(path.join(runtimeRoot, "env.json"), "{\"variables\":[]}\n")
  await writeFile(signalPath, "")
  await writeFile(npmLogPath, "")
  await writeFile(
    path.join(runtimeRoot, "fake-opencode.mjs"),
    [
      "import http from 'node:http'",
      "import { appendFileSync } from 'node:fs'",
      "const args = process.argv.slice(2)",
      "if (args.includes('--version')) { console.log('0.0.0'); process.exit(0) }",
      "let port = 0",
      "let host = '127.0.0.1'",
      "for (let i = 0; i < args.length; i += 1) {",
      "  if (args[i] === '--port') port = Number(args[i + 1])",
      "  if (args[i] === '--hostname') host = args[i + 1]",
      "}",
      "const signalPath = process.env.FAKE_OPENCODE_SIGNAL_PATH",
      "const server = http.createServer((req, res) => {",
      "  const pathname = (req.url ?? '/').split('?')[0]",
      "  if (pathname === '/global/health') {",
      "    res.writeHead(200, { 'content-type': 'application/json' })",
      "    res.end(JSON.stringify({ healthy: true, version: '0.0.0' }))",
      "    return",
      "  }",
      "  if (pathname === '/path') {",
      "    res.writeHead(200, { 'content-type': 'application/json' })",
      "    res.end(JSON.stringify({ directory: '/tmp' }))",
      "    return",
      "  }",
      "  res.writeHead(404, { 'content-type': 'application/json' })",
      "  res.end(JSON.stringify({ error: 'not_found' }))",
      "})",
      "server.listen(port, host)",
      "process.on('SIGTERM', () => {",
      "  if (signalPath) appendFileSync(signalPath, 'SIGTERM\\n')",
      "  server.close()",
      "  process.exit(0)",
      "})",
      "",
    ].join("\n"),
  )
  await writeFile(
    path.join(runtimeRoot, "fake-opencode"),
    "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 0.0.0; exit 0; fi\nexec node \"$FAKE_OPENCODE_SCRIPT\" \"$@\"\n",
  )
  await writeFile(
    path.join(sidecarDir, "npm"),
    "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$FAKE_NPM_LOG\"\nexit 0\n",
  )
  await Bun.write(path.join(runtimeRoot, "fake-opencode"), await readFile(path.join(runtimeRoot, "fake-opencode")))
  const { chmod } = await import("node:fs/promises")
  await chmod(path.join(runtimeRoot, "fake-opencode"), 0o755)
  await chmod(path.join(sidecarDir, "npm"), 0o755)

  const openworkPort = await freePort()
  const opencodePort = await freePort()
  const proxyPort = await freePort()
  const sinkPort = await freePort()
  serverBase = `http://127.0.0.1:${openworkPort}`
  proxyBase = `http://127.0.0.1:${proxyPort}`
  sinkBase = `http://127.0.0.1:${sinkPort}`

  proxy = createHttpServer(async (request, response) => {
    const body = await readBody(request)
    let parsed: unknown = body
    try {
      parsed = body ? JSON.parse(body) : null
    } catch {
      parsed = body
    }
    recorded.push({
      method: request.method ?? "GET",
      path: request.url ?? "/",
      body: parsed,
      hostTokenMatched: request.headers["x-openwork-host-token"] === PLACEHOLDER_HOST_TOKEN,
    })
    const headers = new Headers()
    const contentType = request.headers["content-type"]
    if (contentType) headers.set("content-type", contentType)
    const hostToken = request.headers["x-openwork-host-token"]
    if (hostToken) headers.set("x-openwork-host-token", hostToken)
    const authorization = request.headers.authorization
    if (authorization) headers.set("authorization", authorization)
    const upstream = await fetch(`${serverBase}${request.url ?? "/"}`, {
      method: request.method,
      headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : body,
    })
    const upstreamBody = await upstream.arrayBuffer()
    const responseHeaders: Record<string, string> = {}
    const upstreamType = upstream.headers.get("content-type")
    if (upstreamType) responseHeaders["content-type"] = upstreamType
    response.writeHead(upstream.status, responseHeaders)
    response.end(Buffer.from(upstreamBody))
  })
  sink = createHttpServer(async (request, response) => {
    const body = await readBody(request)
    recorded.push({
      method: request.method ?? "GET",
      path: `sink:${request.url ?? "/"}`,
      body,
      hostTokenMatched: false,
    })
    response.writeHead(500, { "content-type": "application/json" })
    response.end(JSON.stringify({ error: "unexpected_worker" }))
  })
  await listen(proxy, proxyPort)
  await listen(sink, sinkPort)

  orchestrator = spawn(
    process.execPath,
    [
      "src/cli.ts",
      "serve",
      "--workspace",
      workspace,
      "--no-tui",
      "--log-format",
      "json",
      "--no-opencode-router",
      "--sandbox",
      "none",
      "--allow-external",
      "--opencode-source",
      "external",
      "--opencode-bin",
      path.join(runtimeRoot, "fake-opencode"),
      "--openwork-server-bin",
      path.join(repoRoot, "apps/server/src/cli.ts"),
      "--sidecar-source",
      "external",
      "--openwork-port",
      String(openworkPort),
      "--opencode-port",
      String(opencodePort),
      "--openwork-token",
      PLACEHOLDER_CLIENT_TOKEN,
      "--openwork-host-token",
      PLACEHOLDER_HOST_TOKEN,
      "--approval",
      "manual",
      "--cors",
      "*",
    ],
    {
      cwd: path.join(repoRoot, "apps/orchestrator"),
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        FAKE_OPENCODE_SCRIPT: path.join(runtimeRoot, "fake-opencode.mjs"),
        FAKE_OPENCODE_SIGNAL_PATH: signalPath,
        FAKE_NPM_LOG: npmLogPath,
        OPENWORK_SIDECAR_DIR: sidecarDir,
        OPENWORK_ENV_STORE: path.join(runtimeRoot, "env.json"),
        OPENWORK_SANDBOX: "none",
      },
    },
  )
  orchestrator.unref()
  await waitForHealth()

  const loaded = await import("../src/app.js")
  app = loaded.default
  db = (await import("../src/db.js")).db
  const database = db
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000)
  await database.insert(AuthUserTable).values([
    { id: ids.owner, name: "Owner", email: `${ids.owner}@example.test`, emailVerified: true },
    { id: ids.member, name: "Member", email: `${ids.member}@example.test`, emailVerified: true },
    { id: ids.outsider, name: "Outsider", email: `${ids.outsider}@example.test`, emailVerified: true },
  ])
  await database.insert(OrganizationTable).values([
    { id: ids.org, name: "Shared", slug: ids.org },
    { id: ids.otherOrg, name: "Other", slug: ids.otherOrg },
  ])
  await database.insert(MemberTable).values([
    { id: ids.ownerMembership, organizationId: ids.org, userId: ids.owner, role: "member" },
    { id: ids.memberMembership, organizationId: ids.org, userId: ids.member, role: "member" },
    { id: ids.outsiderMembership, organizationId: ids.otherOrg, userId: ids.outsider, role: "member" },
  ])
  await database.insert(AuthSessionTable).values([
    { id: ids.ownerSession, userId: ids.owner, token: OWNER_SESSION, expiresAt, activeOrganizationId: ids.org },
    { id: ids.memberSession, userId: ids.member, token: MEMBER_SESSION, expiresAt, activeOrganizationId: ids.org },
    { id: ids.outsiderSession, userId: ids.outsider, token: OUTSIDER_SESSION, expiresAt, activeOrganizationId: ids.otherOrg },
  ])
  await database.insert(WorkerTable).values([
    {
      id: ids.worker,
      org_id: ids.org,
      created_by_user_id: ids.owner,
      name: "owner-cloud-worker",
      destination: "cloud",
      status: "healthy",
    },
    {
      id: ids.otherWorker,
      org_id: ids.otherOrg,
      created_by_user_id: ids.outsider,
      name: "other-org-worker",
      destination: "cloud",
      status: "healthy",
    },
    {
      id: ids.memberWorker,
      org_id: ids.org,
      created_by_user_id: ids.member,
      name: "member-cloud-worker",
      destination: "cloud",
      status: "healthy",
    },
  ])
  await database.insert(WorkerInstanceTable).values([
    { id: ids.instance, worker_id: ids.worker, provider: "test", url: proxyBase, status: "healthy" },
    { id: ids.otherInstance, worker_id: ids.otherWorker, provider: "test", url: sinkBase, status: "healthy" },
    { id: ids.memberInstance, worker_id: ids.memberWorker, provider: "test", url: sinkBase, status: "healthy" },
  ])
  await database.insert(WorkerTokenTable).values([
    { id: ids.hostTokenRow, worker_id: ids.worker, scope: "host", token: PLACEHOLDER_HOST_TOKEN },
    { id: ids.clientTokenRow, worker_id: ids.worker, scope: "client", token: PLACEHOLDER_CLIENT_TOKEN },
    { id: ids.otherHostTokenRow, worker_id: ids.otherWorker, scope: "host", token: "placeholder-other-host-token" },
    { id: ids.memberHostTokenRow, worker_id: ids.memberWorker, scope: "host", token: "placeholder-member-host-token" },
  ])
}, 60_000)

afterAll(async () => {
  if (orchestrator?.pid) {
    try {
      process.kill(-orchestrator.pid, "SIGTERM")
    } catch {
      orchestrator.kill("SIGTERM")
    }
  }
  await new Promise<void>((resolve) => {
    if (proxy) proxy.close(() => resolve())
    else resolve()
  })
  await new Promise<void>((resolve) => {
    if (sink) sink.close(() => resolve())
    else resolve()
  })
  if (db) {
    await db.delete(WorkerTokenTable).where(eq(WorkerTokenTable.worker_id, ids.worker))
    await db.delete(WorkerTokenTable).where(eq(WorkerTokenTable.worker_id, ids.otherWorker))
    await db.delete(WorkerTokenTable).where(eq(WorkerTokenTable.worker_id, ids.memberWorker))
    await db.delete(WorkerInstanceTable).where(eq(WorkerInstanceTable.worker_id, ids.worker))
    await db.delete(WorkerInstanceTable).where(eq(WorkerInstanceTable.worker_id, ids.otherWorker))
    await db.delete(WorkerInstanceTable).where(eq(WorkerInstanceTable.worker_id, ids.memberWorker))
    await db.delete(WorkerTable).where(eq(WorkerTable.id, ids.worker))
    await db.delete(WorkerTable).where(eq(WorkerTable.id, ids.otherWorker))
    await db.delete(WorkerTable).where(eq(WorkerTable.id, ids.memberWorker))
    await db.delete(AuthSessionTable).where(eq(AuthSessionTable.userId, ids.owner))
    await db.delete(AuthSessionTable).where(eq(AuthSessionTable.userId, ids.member))
    await db.delete(AuthSessionTable).where(eq(AuthSessionTable.userId, ids.outsider))
    await db.delete(MemberTable).where(eq(MemberTable.organizationId, ids.org))
    await db.delete(MemberTable).where(eq(MemberTable.organizationId, ids.otherOrg))
    await db.delete(OrganizationTable).where(eq(OrganizationTable.id, ids.org))
    await db.delete(OrganizationTable).where(eq(OrganizationTable.id, ids.otherOrg))
    await db.delete(AuthUserTable).where(eq(AuthUserTable.id, ids.owner))
    await db.delete(AuthUserTable).where(eq(AuthUserTable.id, ids.member))
    await db.delete(AuthUserTable).where(eq(AuthUserTable.id, ids.outsider))
  }
  if (runtimeRoot) await rm(runtimeRoot, { recursive: true, force: true })
})

async function listedWorkerIds(session: string) {
  const response = await api("/v1/workers?limit=50", session)
  expect(response.status).toBe(200)
  const body = await response.json() as { workers?: Array<{ id?: string; isMine?: boolean }> }
  return body.workers ?? []
}

test("a member can see another member's cloud worker", async () => {
  const workers = await listedWorkerIds(MEMBER_SESSION)
  const victim = workers.find((worker) => worker.id === ids.worker)
  expect(victim?.isMine).toBe(false)
})

test("anonymous callers and other organizations cannot start a runtime upgrade", async () => {
  const signalsBefore = await signalCount()
  const recordedBefore = recorded.length
  const anonymous = await api(`/v1/workers/${ids.worker}/runtime/upgrade`, null, {
    method: "POST",
    body: JSON.stringify({ services: ["opencode"] }),
  })
  const outsider = await api(`/v1/workers/${ids.worker}/runtime/upgrade`, OUTSIDER_SESSION, {
    method: "POST",
    body: JSON.stringify({ services: ["opencode"] }),
  })
  expect(anonymous.status).toBe(401)
  expect(outsider.status).toBe(404)
  expect(recorded.length).toBe(recordedBefore)
  expect(await signalCount()).toBe(signalsBefore)
})

test("a member cannot upgrade runtime services on another member's worker", async () => {
  const workers = await listedWorkerIds(MEMBER_SESSION)
  const victimId = workers.find((worker) => worker.id === ids.worker)?.id
  expect(victimId).toBe(ids.worker)
  const cases = [
    { services: ["openwork-server"] },
    { services: ["opencode"] },
    { services: ["opencode-router"] },
    {},
    { services: ["opencode"], note: "ignore-me", command: "ignore-me" },
  ]
  const results = []
  for (const body of cases) {
    await waitForUpgradeIdle()
    const signalsBefore = await signalCount()
    const npmBefore = await npmLog()
    const pidBefore = await serverPid()
    const recordedBefore = recorded.length
    const response = await api(`/v1/workers/${victimId}/runtime/upgrade`, MEMBER_SESSION, {
      method: "POST",
      body: JSON.stringify(body),
    })
    if (response.status === 202) {
      try {
        await waitForUpgradeIdle()
      } catch {
        // A restart can take the worker down. The before/after process check records that.
      }
    }
    const restarted = (await signalCount()) !== signalsBefore
      || (await npmLog()) !== npmBefore
      || (await serverPid()) !== pidBefore
    results.push({
      services: "services" in body ? body.services ?? null : null,
      status: response.status,
      forwarded: recorded.length !== recordedBefore,
      restarted,
    })
  }
  expect(results).toEqual(cases.map((body) => ({
    services: "services" in body ? body.services ?? null : null,
    status: 403,
    forwarded: false,
    restarted: false,
  })))
}, 60_000)

test("connection tokens for another member's worker cannot restart its runtime", async () => {
  await waitForUpgradeIdle()
  const signalsBefore = await signalCount()
  const pidBefore = await serverPid()
  const response = await api(`/v1/workers/${ids.worker}/tokens`, MEMBER_SESSION, { method: "POST" })
  const payload = response.status === 200 ? await response.json() : null
  let acceptedUpgrade = false
  for (const value of collectStrings(payload)) {
    const byHost = await fetch(`${serverBase}/runtime/upgrade`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-openwork-host-token": value },
      body: JSON.stringify({ services: ["opencode"] }),
    })
    if (byHost.status === 202) acceptedUpgrade = true
    await byHost.arrayBuffer()
    const byBearer = await fetch(`${serverBase}/runtime/upgrade`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${value}` },
      body: JSON.stringify({ services: ["opencode"] }),
    })
    if (byBearer.status === 202) acceptedUpgrade = true
    await byBearer.arrayBuffer()
    if (acceptedUpgrade) break
  }
  await new Promise((resolve) => setTimeout(resolve, 500))
  expect({
    acceptedUpgrade,
    restarted: (await signalCount()) !== signalsBefore || (await serverPid()) !== pidBefore,
  }).toEqual({ acceptedUpgrade: false, restarted: false })
}, 30_000)

test("reading another member's runtime status does not restart services or return runtime data", async () => {
  const signalsBefore = await signalCount()
  const response = await api(`/v1/workers/${ids.worker}/runtime`, MEMBER_SESSION)
  expect(response.status).not.toBe(200)
  expect(await signalCount()).toBe(signalsBefore)
})

test("the worker creator's upgrade reaches that worker and restarts the named service", async () => {
  await waitForUpgradeIdle()
  const signalsBefore = await signalCount()
  const recordedBefore = recorded.length
  const response = await api(`/v1/workers/${ids.worker}/runtime/upgrade`, OWNER_SESSION, {
    method: "POST",
    body: JSON.stringify({ services: ["opencode"] }),
  })
  expect(response.status).toBe(202)
  const payload = await response.json() as { services?: string[] }
  expect(payload.services).toEqual(["opencode"])
  const forwarded = recorded.slice(recordedBefore).filter((entry) => !entry.path.startsWith("sink:"))
  expect(forwarded.map((entry) => ({ path: entry.path, hostTokenMatched: entry.hostTokenMatched }))).toEqual([
    { path: "/runtime/upgrade", hostTokenMatched: true },
  ])
  await waitFor(async () => (await signalCount()) > signalsBefore, 8_000)
  const sinkHits = recorded.slice(recordedBefore).filter((entry) => entry.path.startsWith("sink:"))
  expect(sinkHits).toEqual([])
}, 30_000)

test("runtime upgrade ignores caller fields other than service names", async () => {
  await waitForUpgradeIdle()
  const recordedBefore = recorded.length
  try {
    const response = await api(`/v1/workers/${ids.worker}/runtime/upgrade`, OWNER_SESSION, {
      method: "POST",
      body: JSON.stringify({
        services: ["opencode", "not-a-runtime-service"],
        note: "ignore-me",
      }),
    })
    expect(response.status).toBe(202)
    const payload = await response.json() as { services?: string[] }
    expect(payload.services).toEqual(["opencode"])
    const forwarded = recorded.slice(recordedBefore).filter((entry) => !entry.path.startsWith("sink:"))
    expect(forwarded).toHaveLength(1)
    expect(forwarded[0]?.body).toEqual({ services: ["opencode"] })
  } finally {
    await waitForUpgradeIdle()
  }
}, 30_000)

test("both worker upgrade routes restart the named service for the host token", async () => {
  await waitForUpgradeIdle()
  const workspaces = await fetch(`${serverBase}/workspaces`, {
    headers: { authorization: `Bearer ${PLACEHOLDER_CLIENT_TOKEN}` },
  })
  expect(workspaces.status).toBe(200)
  const workspaceId = ((await workspaces.json()) as { items?: Array<{ id?: string }> }).items?.[0]?.id
  expect(workspaceId).toBeTruthy()
  for (const pathname of ["/runtime/upgrade", `/w/${workspaceId}/runtime/upgrade`]) {
    await waitForUpgradeIdle()
    const signalsBefore = await signalCount()
    const response = await fetch(`${serverBase}${pathname}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-openwork-host-token": PLACEHOLDER_HOST_TOKEN,
      },
      body: JSON.stringify({ services: ["opencode"], note: "ignore-me" }),
    })
    expect(response.status).toBe(202)
    const payload = await response.json() as { services?: string[] }
    expect(payload.services).toEqual(["opencode"])
    await waitFor(async () => (await signalCount()) > signalsBefore, 8_000)
  }
  const denied = await fetch(`${serverBase}/runtime/upgrade`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${PLACEHOLDER_CLIENT_TOKEN}`,
    },
    body: JSON.stringify({ services: ["opencode"] }),
  })
  expect(denied.status).toBe(401)
}, 30_000)

test("a member can still upgrade the worker they created", async () => {
  const signalsBefore = await signalCount()
  const recordedBefore = recorded.length
  const response = await api(`/v1/workers/${ids.memberWorker}/runtime/upgrade`, MEMBER_SESSION, {
    method: "POST",
    body: JSON.stringify({ services: ["opencode"] }),
  })
  expect(response.status).not.toBe(403)
  const sinkHits = recorded.slice(recordedBefore).filter((entry) => entry.path.startsWith("sink:"))
  expect(sinkHits.length).toBeGreaterThan(0)
  expect(await signalCount()).toBe(signalsBefore)
})
