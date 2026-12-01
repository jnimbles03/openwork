/**
 * Spec for the cloud worker cap.
 *
 * These tests exercise POST /v1/workers on the real route, session lookup,
 * organization membership, limit read, and Daytona sandbox create call.
 * They fail while the cap is checked and the worker row is inserted as
 * separate unlocked statements. A fix has to make the seat reservation
 * atomic: a second read of the same count, still outside a lock, must not
 * pass.
 *
 * The Daytona HTTP client is stopped inside this process. Volume lookup is
 * answered locally so provisioning reaches POST /sandbox, and that POST is
 * refused before a socket opens.
 *
 * Not covered here:
 * - POST /v1/workers with destination "local" never consults the worker cap.
 * - POST /v1/invitations uses the same check-then-insert pattern for the
 *   member cap.
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import http from "node:http"
import https from "node:https"
import { createRequire } from "node:module"
import { Readable, Writable } from "node:stream"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"

type Queryable = {
  query: (sql: unknown, values?: unknown) => Promise<unknown>
}

const databaseUrl = "mysql://openwork_test:placeholder-db-password@127.0.0.1:3306/openwork_worker_cap"

process.env.DATABASE_URL ??= databaseUrl
process.env.DB_MODE ??= "mysql"
process.env.DEN_DB_ENCRYPTION_KEY ??= "placeholder-den-db-encryption-key"
process.env.BETTER_AUTH_SECRET ??= "placeholder-better-auth-secret-value"
process.env.BETTER_AUTH_URL ??= "http://127.0.0.1:8790"
process.env.CORS_ORIGINS ??= "http://127.0.0.1:8790"
process.env.DAYTONA_API_KEY ??= "placeholder-daytona-api-key"
delete process.env.PROVISIONER_MODE
delete process.env.DAYTONA_EXPERIMENTAL_OTEL_ENABLED

const testFile = fileURLToPath(import.meta.url)
const seenSql: string[] = []
let sandboxCreateAttempts = 0
let rawQuery: Queryable["query"] | null = null
let pool: { end: () => Promise<void> } | null = null
let appPromise: Promise<{
  request: (input: string, init?: RequestInit) => Promise<Response> | Response
}> | null = null

type WorkerSummary = {
  status: number
  error: string | null
  limit: number | null
  currentCount: number | null
  hasHostToken: boolean
  hasClientToken: boolean
  launchMode: string | null
}

type ChildReport = {
  summaries: WorkerSummary[]
  sandboxCreateAttempts: number
}

function sqlText(value: unknown) {
  if (typeof value === "string") return value
  if (value && typeof value === "object" && "sql" in value && typeof value.sql === "string") {
    return value.sql
  }
  return ""
}

function normalizeSql(sql: string) {
  return sql.toLowerCase().replace(/\s+/g, " ").trim()
}

function isWorkerCount(sql: string) {
  const normalized = normalizeSql(sql)
  return normalized.startsWith("select")
    && normalized.includes("count(")
    && /from [`']?worker[`']?/.test(normalized)
    && !normalized.includes("worker_token")
    && !normalized.includes("worker_instance")
    && !normalized.includes("worker_bundle")
}

function isWorkerInsert(sql: string) {
  const normalized = normalizeSql(sql)
  return /^insert\s+into\s+[`']?worker[`']?(?:\s|\()/.test(normalized)
}

function requestTarget(args: unknown[]) {
  const first = args[0] as { hostname?: string; host?: string; method?: string; path?: string; pathname?: string } | string | URL | undefined
  const callback = args.find((entry) => typeof entry === "function") as ((response: Readable) => void) | undefined
  if (typeof first === "string" || first instanceof URL) {
    const url = new URL(first)
    const options = args[1] as { method?: string } | undefined
    return { host: url.hostname, method: options?.method ?? "GET", path: url.pathname, callback }
  }
  return {
    host: first?.hostname ?? first?.host?.split(":")[0],
    method: first?.method ?? "GET",
    path: first?.pathname ?? first?.path?.split("?")[0] ?? "",
    callback,
  }
}

function localJsonResponse(statusCode: number, body: unknown) {
  const payload = Buffer.from(JSON.stringify(body))
  const response = new Readable({
    read() {
      this.push(payload)
      this.push(null)
    },
  })
  Object.assign(response, {
    statusCode,
    headers: {
      "content-type": "application/json",
      "content-length": String(payload.length),
    },
    httpVersion: "1.1",
  })
  return response
}

function localRequest(statusCode: number, body: unknown, callback: ((response: Readable) => void) | undefined) {
  const request = new Writable({
    write(_chunk, _encoding, done) {
      done()
    },
  })
  const requestWithFlags = request as Writable & {
    finished: boolean
    setTimeout: (ms: number) => Writable
    setHeader: () => void
    getHeader: () => undefined
    removeHeader: () => void
    abort: () => void
  }
  requestWithFlags.finished = false
  requestWithFlags.setTimeout = () => request
  requestWithFlags.setHeader = () => {}
  requestWithFlags.getHeader = () => undefined
  requestWithFlags.removeHeader = () => {}
  requestWithFlags.abort = () => request.destroy()
  const end = request.end.bind(request)
  request.end = ((...endArgs: unknown[]) => {
    const result = end(...endArgs as [])
    requestWithFlags.finished = true
    queueMicrotask(() => callback?.(localJsonResponse(statusCode, body)))
    return result
  }) as Writable["end"]
  return request
}

function installOutboundGuard() {
  const guard = (original: typeof https.request) => function guarded(this: unknown, ...args: unknown[]) {
    const target = requestTarget(args)
    if (!target.host || target.host === "127.0.0.1" || target.host === "localhost") {
      return original.apply(this, args as never)
    }
    const method = target.method.toUpperCase()
    if (method === "GET" && target.path.includes("/volumes/by-name/")) {
      const name = decodeURIComponent(target.path.split("/").at(-1) ?? "")
      return localRequest(200, { id: "placeholder-volume-id", name, state: "ready" }, target.callback)
    }
    if (method === "POST" && target.path.endsWith("/sandbox")) {
      sandboxCreateAttempts += 1
      return localRequest(500, { message: "sandbox create blocked in test" }, target.callback)
    }
    throw new Error(`blocked outbound request ${method} ${target.host}${target.path}`)
  }
  https.request = guard(https.request)
  http.request = guard(http.request)
}

function installPoolBarrier(pool: Queryable) {
  rawQuery = pool.query.bind(pool)
  const run = rawQuery
  pool.query = (async (sql: unknown, values?: unknown) => {
    const text = sqlText(sql)
    if (text) {
      seenSql.push(normalizeSql(text))
      if (seenSql.length > 80) seenSql.shift()
    }
    const barrier = process.env.CAP_RACE_BARRIER === "1"
    if (!barrier || (!isWorkerCount(text) && !isWorkerInsert(text))) {
      return run(sql as never, values as never)
    }
    if (isWorkerCount(text)) {
      const result = await run(sql as never, values as never)
      await waitForPeers("count")
      return result
    }
    await waitForPeers("insert")
    return run(sql, values)
  }) as Queryable["query"]
}

function loadMysql() {
  const packageJson = fileURLToPath(new URL("../../../packages/den-db/package.json", import.meta.url))
  return createRequire(packageJson)("mysql2/promise") as {
    createPool: (config: unknown) => Queryable
  }
}

async function waitForPeers(phase: "count" | "insert") {
  const query = rawQuery
  if (!query) throw new Error("database pool was not installed")
  const expected = Number(process.env.CAP_RACE_EXPECTED ?? "0")
  const gate = `${process.env.CAP_RACE_GATE}:${phase}`
  await query(
    "INSERT INTO cap_race_gate (gate_name, seen, opened) VALUES (?, 1, 0) ON DUPLICATE KEY UPDATE seen = seen + 1",
    [gate],
  )
  const started = Date.now()
  while (Date.now() - started < 8_000) {
    const [rows] = await query("SELECT seen, opened FROM cap_race_gate WHERE gate_name = ?", [gate]) as unknown as [Array<{ seen: number; opened: number }>]
    const row = rows[0]
    if (row && Number(row.seen) >= expected && Number(row.opened) === 0) {
      await query("UPDATE cap_race_gate SET opened = 1 WHERE gate_name = ? AND opened = 0", [gate])
    }
    const [again] = await query("SELECT opened FROM cap_race_gate WHERE gate_name = ?", [gate]) as unknown as [Array<{ opened: number }>]
    if (again[0] && Number(again[0].opened) === 1) return
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
  throw new Error(`timed out waiting for ${phase}. recent sql: ${seenSql.join(" || ")}`)
}

async function loadApp() {
  if (!appPromise) {
    appPromise = (async () => {
      installOutboundGuard()
      const mysql = loadMysql()
      const originalCreatePool = mysql.createPool
      mysql.createPool = (config: unknown) => {
        const created = originalCreatePool(config)
        pool = created as { end: () => Promise<void> }
        installPoolBarrier(created)
        return created
      }
      const [{ default: app }, { env }] = await Promise.all([
        import("../src/app.js"),
        import("../src/env.js"),
      ])
      assert.equal(env.provisionerMode, "daytona")
      assert.equal(env.dbMode, "mysql")
      return app
    })()
  }
  return appPromise
}

async function database() {
  await loadApp()
  const { db } = await import("../src/db.js")
  const { createDenTypeId } = await import("@openwork-ee/utils/typeid")
  const {
    AuthSessionTable,
    AuthUserTable,
    MemberTable,
    OrganizationTable,
    WorkerTable,
    WorkerTokenTable,
  } = await import("@openwork-ee/den-db/schema")
  const { eq } = await import("@openwork-ee/den-db/drizzle")
  const query = rawQuery
  if (!query) throw new Error("database pool was not installed")
  await query(`
    CREATE TABLE IF NOT EXISTS cap_race_gate (
      gate_name varchar(128) NOT NULL PRIMARY KEY,
      seen int NOT NULL DEFAULT 0,
      opened tinyint NOT NULL DEFAULT 0
    )
  `)
  return { db, eq, query, createDenTypeId, AuthSessionTable, AuthUserTable, MemberTable, OrganizationTable, WorkerTable, WorkerTokenTable }
}

async function seedWorkspace(input: { workerLimit: number | null; existingWorkers: number }) {
  const { db, createDenTypeId, AuthSessionTable, AuthUserTable, MemberTable, OrganizationTable, WorkerTable } = await database()
  const userId = createDenTypeId("user")
  const otherUserId = createDenTypeId("user")
  const orgId = createDenTypeId("organization")
  const metadata = input.workerLimit === null
    ? null
    : { limits: { members: 5, workers: input.workerLimit } }

  await db.insert(AuthUserTable).values([
    { id: userId, name: "Member One", email: `${userId}@example.com`, emailVerified: true },
    { id: otherUserId, name: "Member Two", email: `${otherUserId}@example.com`, emailVerified: true },
  ])
  await db.insert(OrganizationTable).values({
    id: orgId,
    name: "Cap Workspace",
    slug: orgId,
    metadata,
    desktopAppRestrictions: {},
  })
  await db.insert(MemberTable).values([
    { id: createDenTypeId("member"), organizationId: orgId, userId, role: "member" },
    { id: createDenTypeId("member"), organizationId: orgId, userId: otherUserId, role: "member" },
  ])

  const sessionToken = `placeholder-session-${orgId}`
  const otherSessionToken = `placeholder-session-other-${orgId}`
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000)
  await db.insert(AuthSessionTable).values([
    { id: createDenTypeId("session"), userId, activeOrganizationId: orgId, token: sessionToken, expiresAt },
    { id: createDenTypeId("session"), userId: otherUserId, activeOrganizationId: orgId, token: otherSessionToken, expiresAt },
  ])

  for (let index = 0; index < input.existingWorkers; index += 1) {
    await db.insert(WorkerTable).values({
      id: createDenTypeId("worker"),
      org_id: orgId,
      created_by_user_id: userId,
      name: `existing-${index}`,
      destination: "cloud",
      status: "healthy",
    })
  }

  return { orgId, sessionToken, otherSessionToken, userId }
}

async function summarizeResponse(response: Response): Promise<WorkerSummary> {
  const body = await response.json() as {
    error?: unknown
    limit?: unknown
    currentCount?: unknown
    tokens?: { host?: unknown; client?: unknown }
    launch?: { mode?: unknown }
  }
  return {
    status: response.status,
    error: typeof body.error === "string" ? body.error : null,
    limit: typeof body.limit === "number" ? body.limit : null,
    currentCount: typeof body.currentCount === "number" ? body.currentCount : null,
    hasHostToken: typeof body.tokens?.host === "string" && body.tokens.host.length > 0,
    hasClientToken: typeof body.tokens?.client === "string" && body.tokens.client.length > 0,
    launchMode: typeof body.launch?.mode === "string" ? body.launch.mode : null,
  }
}

async function postCloudWorker(token: string, name: string) {
  const app = await loadApp()
  const response = await app.request("http://den.local/v1/workers", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ destination: "cloud", name }),
  })
  return summarizeResponse(response)
}

async function waitForProvisioning(orgId: string) {
  const { db, eq, WorkerTable } = await database()
  const started = Date.now()
  while (Date.now() - started < 10_000) {
    const rows = await db.select().from(WorkerTable).where(eq(WorkerTable.org_id, orgId))
    if (rows.every((row) => row.status !== "provisioning")) return rows
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`provisioning did not settle. sandbox attempts=${sandboxCreateAttempts}. recent sql: ${seenSql.join(" || ")}`)
}

async function countTokens(orgId: string) {
  const { db, eq, WorkerTable, WorkerTokenTable } = await database()
  const workers = await db.select({ id: WorkerTable.id }).from(WorkerTable).where(eq(WorkerTable.org_id, orgId))
  if (workers.length === 0) return 0
  const { inArray } = await import("@openwork-ee/den-db/drizzle")
  const tokens = await db.select({ id: WorkerTokenTable.id }).from(WorkerTokenTable).where(inArray(WorkerTokenTable.worker_id, workers.map((worker) => worker.id)))
  return tokens.length
}

function assertWithinCap(input: {
  summaries: WorkerSummary[]
  workers: Array<{ destination: string }>
  existingWorkers: number
  workerLimit: number
  sandboxCreateAttempts: number
  tokenCount: number
}) {
  const accepted = input.summaries.filter((summary) => summary.status === 202)
  const rejected = input.summaries.filter((summary) => summary.status === 409)
  const seats = Math.max(0, input.workerLimit - input.existingWorkers)

  assert.equal(accepted.length + rejected.length, input.summaries.length, JSON.stringify(input.summaries))
  assert.equal(accepted.length, seats, JSON.stringify(input.summaries))
  assert.ok(accepted.every((summary) => summary.hasHostToken && summary.hasClientToken && summary.launchMode === "async"))
  assert.ok(rejected.every((summary) => summary.error === "org_limit_reached" && summary.limit === input.workerLimit && !summary.hasHostToken && !summary.hasClientToken))
  assert.equal(input.workers.length, input.existingWorkers + seats)
  assert.ok(input.workers.every((worker) => worker.destination === "cloud"))
  assert.equal(input.sandboxCreateAttempts, seats)
  assert.equal(input.tokenCount, seats * 3)
}

async function runChild() {
  const attempts = Number(process.env.CAP_RACE_ATTEMPTS ?? "0")
  const token = process.env.CAP_RACE_TOKEN ?? ""
  const prefix = process.env.CAP_RACE_NAME_PREFIX ?? "cloud"
  const summaries: WorkerSummary[] = []
  await Promise.all(Array.from({ length: attempts }, async (_value, index) => {
    summaries.push(await postCloudWorker(token, `${prefix}-${index}`))
  }))
  if (process.env.CAP_RACE_ORG_ID) {
    await waitForProvisioning(process.env.CAP_RACE_ORG_ID)
  }
  process.stdout.write(`CAP_RACE_RESULT ${JSON.stringify({ summaries, sandboxCreateAttempts } satisfies ChildReport)}\n`)
}

function runChildren(input: {
  gate: string
  expected: number
  barrier: boolean
  orgId: string
  calls: Array<{ token: string; attempts: number; prefix: string }>
}) {
  return Promise.all(input.calls.map(async (call) => {
    const child = spawn(process.execPath, ["--import", "tsx", testFile], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        ...process.env,
        CAP_RACE_CHILD: "1",
        CAP_RACE_BARRIER: input.barrier ? "1" : "0",
        CAP_RACE_EXPECTED: String(input.expected),
        CAP_RACE_GATE: input.gate,
        CAP_RACE_ORG_ID: input.orgId,
        CAP_RACE_TOKEN: call.token,
        CAP_RACE_ATTEMPTS: String(call.attempts),
        CAP_RACE_NAME_PREFIX: call.prefix,
      },
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.stderr.on("data", (chunk) => { stderr += chunk })
    const exitCode: number = await new Promise((resolve, reject) => {
      child.once("error", reject)
      child.once("exit", (code) => resolve(code ?? 1))
    })
    if (exitCode !== 0) {
      throw new Error(`cap race child exited ${exitCode}\n${stderr}\n${stdout}`)
    }
    const line = stdout.split("\n").find((entry) => entry.startsWith("CAP_RACE_RESULT "))
    if (!line) throw new Error(`cap race child produced no result\n${stderr}\n${stdout}`)
    return JSON.parse(line.slice("CAP_RACE_RESULT ".length)) as ChildReport
  }))
}

async function raceCreates(input: {
  workerLimit: number | null
  existingWorkers: number
  attemptsPerMember: number
}) {
  const seeded = await seedWorkspace({
    workerLimit: input.workerLimit,
    existingWorkers: input.existingWorkers,
  })
  const { query } = await database()
  const gate = `gate-${seeded.orgId}`
  await query("DELETE FROM cap_race_gate WHERE gate_name LIKE ?", [`${gate}:%`])
  const reports = await runChildren({
    gate,
    expected: input.attemptsPerMember * 2,
    barrier: true,
    orgId: seeded.orgId,
    calls: [
      { token: seeded.sessionToken, attempts: input.attemptsPerMember, prefix: "member-one" },
      { token: seeded.otherSessionToken, attempts: input.attemptsPerMember, prefix: "member-two" },
    ],
  })
  const { db, eq, WorkerTable } = await database()
  const workers = await db.select().from(WorkerTable).where(eq(WorkerTable.org_id, seeded.orgId))
  const effectiveLimit = input.workerLimit ?? 1
  assertWithinCap({
    summaries: reports.flatMap((report) => report.summaries),
    workers,
    existingWorkers: input.existingWorkers,
    workerLimit: effectiveLimit,
    sandboxCreateAttempts: reports.reduce((sum, report) => sum + report.sandboxCreateAttempts, 0),
    tokenCount: await countTokens(seeded.orgId),
  })
}

if (process.env.CAP_RACE_CHILD === "1") {
  runChild().then(() => process.exit(0), (error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : error)
    process.exit(1)
  })
} else {
  after(async () => {
    await pool?.end()
  })

  let tail = Promise.resolve()
  const serial = (name: string, fn: () => Promise<void>) => {
    const previous = tail
    let release = () => {}
    const finished = new Promise<void>((resolve) => { release = resolve })
    tail = previous.then(() => finished)
    test(name, { timeout: 40_000 }, async () => {
      await previous
      try {
        await fn()
      } finally {
        release()
      }
    })
  }

  serial("one cloud worker is created while the organization is under its cap", async () => {
    sandboxCreateAttempts = 0
    const seeded = await seedWorkspace({ workerLimit: 1, existingWorkers: 0 })
    const summary = await postCloudWorker(seeded.sessionToken, "solo")
    const workers = await waitForProvisioning(seeded.orgId)
    assertWithinCap({
      summaries: [summary],
      workers,
      existingWorkers: 0,
      workerLimit: 1,
      sandboxCreateAttempts,
      tokenCount: await countTokens(seeded.orgId),
    })
  })

  serial("a full worker cap refuses another cloud worker before provisioning", async () => {
    sandboxCreateAttempts = 0
    const seeded = await seedWorkspace({ workerLimit: 1, existingWorkers: 1 })
    const summary = await postCloudWorker(seeded.sessionToken, "over-cap")
    const { db, eq, WorkerTable } = await database()
    const workers = await db.select().from(WorkerTable).where(eq(WorkerTable.org_id, seeded.orgId))
    assertWithinCap({
      summaries: [summary],
      workers,
      existingWorkers: 1,
      workerLimit: 1,
      sandboxCreateAttempts,
      tokenCount: await countTokens(seeded.orgId),
    })
  })

  serial("an unsigned caller cannot create a cloud worker", async () => {
    sandboxCreateAttempts = 0
    const before = await database()
    const beforeRows = await before.db.select({ id: before.WorkerTable.id }).from(before.WorkerTable)
    const app = await loadApp()
    const response = await app.request("http://den.local/v1/workers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ destination: "cloud", name: "unsigned" }),
    })
    assert.equal(response.status, 401)
    const after = await database()
    const afterRows = await after.db.select({ id: after.WorkerTable.id }).from(after.WorkerTable)
    assert.equal(afterRows.length, beforeRows.length)
    assert.equal(sandboxCreateAttempts, 0)
  })

  serial("overlapping cloud creates cannot share one stale seat under an explicit cap", async () => {
    await raceCreates({ workerLimit: 1, existingWorkers: 0, attemptsPerMember: 2 })
  })

  serial("overlapping cloud creates cannot share the last remaining seat", async () => {
    await raceCreates({ workerLimit: 2, existingWorkers: 1, attemptsPerMember: 2 })
  })

  serial("overlapping cloud creates cannot exceed the default cap of one worker", async () => {
    await raceCreates({ workerLimit: null, existingWorkers: 0, attemptsPerMember: 2 })
  })
}
