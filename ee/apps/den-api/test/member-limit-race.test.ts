import { afterAll, beforeAll, expect, test } from "bun:test"
import mysql from "../../../packages/den-db/node_modules/mysql2/promise.js"

/**
 * Holds INSERT statements for one table until every racer has either reached
 * that insert or returned. A second unlocked read of the same counts still
 * arrives here together with the others, so the inserts are released as a
 * group. A transaction that locks the workspace across the check and the
 * insert cannot reach this point more than once; the stall then lets the
 * lock holder finish and the rest observe the reserved seats.
 */
const INSERT_STALL_MS = 2_500

type InsertGate = {
  table: string
  expected: number
  arrived: number
  completed: number
  peak: number
  released: boolean
  waiters: Array<() => void>
  timer: ReturnType<typeof setTimeout> | null
}

let activeGate: InsertGate | null = null
const pools: mysql.Pool[] = []

function sqlText(value: unknown) {
  if (typeof value === "string") return value
  if (value && typeof value === "object" && "sql" in value && typeof value.sql === "string") {
    return value.sql
  }
  return ""
}

function insertedTable(sql: string) {
  const match = sql.trim().match(/^insert\s+into\s+[`"]?([A-Za-z0-9_]+)[`"]?/i)
  return match?.[1]?.toLowerCase() ?? null
}

function releaseGate(gate: InsertGate) {
  if (gate.released) return
  gate.released = true
  if (gate.timer) clearTimeout(gate.timer)
  const waiters = gate.waiters.splice(0)
  for (const waiter of waiters) waiter()
}

function considerGate(gate: InsertGate) {
  if (gate.released) return
  if (gate.arrived + gate.completed >= gate.expected) {
    releaseGate(gate)
    return
  }
  if (gate.arrived > 0 && !gate.timer) {
    gate.timer = setTimeout(() => releaseGate(gate), INSERT_STALL_MS)
  }
}

async function beforeDriverQuery(args: unknown[]) {
  const gate = activeGate
  if (!gate || gate.released) return
  if (insertedTable(sqlText(args[0])) !== gate.table) return
  gate.arrived += 1
  gate.peak = Math.max(gate.peak, gate.arrived)
  considerGate(gate)
  if (gate.released) return
  await new Promise<void>((resolve) => {
    if (gate.released) {
      resolve()
      return
    }
    gate.waiters.push(resolve)
  })
}

function wrapQueryable(prototype: { query: (...args: unknown[]) => Promise<unknown>; execute: (...args: unknown[]) => Promise<unknown> }) {
  const originalQuery = prototype.query
  const originalExecute = prototype.execute
  prototype.query = async function wrappedQuery(this: unknown, ...args: unknown[]) {
    await beforeDriverQuery(args)
    return originalQuery.apply(this, args)
  }
  prototype.execute = async function wrappedExecute(this: unknown, ...args: unknown[]) {
    await beforeDriverQuery(args)
    return originalExecute.apply(this, args)
  }
}

wrapQueryable(mysql.PromisePool.prototype)
wrapQueryable(mysql.PromiseConnection.prototype)

const originalCreatePool = mysql.createPool.bind(mysql)
mysql.createPool = ((config: mysql.PoolOptions) => {
  const pool = originalCreatePool({
    ...config,
    connectionLimit: Math.max(Number(config.connectionLimit ?? 0), 32),
  })
  pools.push(pool)
  return pool
}) as typeof mysql.createPool

const databaseUrl = "mysql://openwork:password@127.0.0.1:3306/openwork_test"
process.env.DATABASE_URL = databaseUrl
process.env.DB_MODE = "mysql"
process.env.DEN_DB_ENCRYPTION_KEY = "x".repeat(32)
process.env.BETTER_AUTH_SECRET = "y".repeat(32)
process.env.BETTER_AUTH_URL = "http://127.0.0.1:8790"
process.env.CORS_ORIGINS = "http://127.0.0.1:8790"
process.env.OPENWORK_DEV_MODE = "0"
process.env.PROVISIONER_MODE = "stub"
process.env.LOOPS_API_KEY = "placeholder-not-a-secret"
process.env.LOOPS_TRANSACTIONAL_ID_DEN_ORG_INVITE_EMAIL = "placeholder-not-a-secret"

const MEMBER_LIMIT = 5
const WORKER_LIMIT = 1
const LOOPS_URL = "https://app.loops.so/api/v1/transactional"

type AppDb = typeof import("../src/db.js").db
type Schema = typeof import("@openwork-ee/den-db/schema")
type Drizzle = typeof import("@openwork-ee/den-db/drizzle")
type TypeIds = typeof import("@openwork-ee/utils/typeid")

let db: AppDb
let schema: Schema
let drizzle: Drizzle
let typeIds: TypeIds
let registerOrgInvitationRoutes: typeof import("../src/routes/org/invitations.js").registerOrgInvitationRoutes
let registerOrgCoreRoutes: typeof import("../src/routes/org/core.js").registerOrgCoreRoutes
let registerWorkerCoreRoutes: typeof import("../src/routes/workers/core.js").registerWorkerCoreRoutes
let Hono: typeof import("hono").Hono

const sentInviteEmails: string[] = []
const originalFetch = globalThis.fetch

beforeAll(async () => {
  globalThis.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    if (url === LOOPS_URL) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { email?: string }
      if (typeof body.email === "string" && body.email.trim()) {
        sentInviteEmails.push(body.email.trim().toLowerCase())
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }
    return originalFetch(input, init)
  }

  const connection = await mysql.createConnection(databaseUrl)
  try {
    const [rows] = await connection.query("SHOW TABLES LIKE 'invitation'")
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error("The invitation table is missing. Push the den-db schema before running this test.")
    }
  } finally {
    await connection.end()
  }

  const dbModule = await import("../src/db.js")
  schema = await import("@openwork-ee/den-db/schema")
  drizzle = await import("@openwork-ee/den-db/drizzle")
  typeIds = await import("@openwork-ee/utils/typeid")
  db = dbModule.db
  registerOrgInvitationRoutes = (await import("../src/routes/org/invitations.js")).registerOrgInvitationRoutes
  registerOrgCoreRoutes = (await import("../src/routes/org/core.js")).registerOrgCoreRoutes
  registerWorkerCoreRoutes = (await import("../src/routes/workers/core.js")).registerWorkerCoreRoutes
  Hono = (await import("hono")).Hono
}, 60_000)

afterAll(async () => {
  globalThis.fetch = originalFetch
  await Promise.all(pools.map((pool) => pool.end()))
})

type ActingUser = {
  id: string
  email: string
  name: string
  emailVerified: boolean
  createdAt: Date
  updatedAt: Date
}

function armInsertGate(table: string, expected: number) {
  if (activeGate) throw new Error(`insert gate for ${activeGate.table} is already armed`)
  const gate: InsertGate = {
    table,
    expected,
    arrived: 0,
    completed: 0,
    peak: 0,
    released: false,
    waiters: [],
    timer: null,
  }
  activeGate = gate
  return {
    get peak() {
      return gate.peak
    },
    complete() {
      gate.completed += 1
      considerGate(gate)
    },
    disarm() {
      releaseGate(gate)
      if (activeGate === gate) activeGate = null
    },
  }
}

async function seedWorkspace(label: string) {
  const ownerId = typeIds.createDenTypeId("user")
  const organizationId = typeIds.createDenTypeId("organization")
  const ownerEmail = `${label}-owner@example.com`
  await db.insert(schema.AuthUserTable).values({
    id: ownerId,
    name: "Workspace Owner",
    email: ownerEmail,
    emailVerified: true,
  })
  await db.insert(schema.OrganizationTable).values({
    id: organizationId,
    name: label,
    slug: organizationId,
    metadata: {
      limits: {
        members: MEMBER_LIMIT,
        workers: WORKER_LIMIT,
      },
    },
  })
  await db.insert(schema.MemberTable).values({
    id: typeIds.createDenTypeId("member"),
    organizationId,
    userId: ownerId,
    role: "owner",
  })
  const owner: ActingUser = {
    id: ownerId,
    email: ownerEmail,
    name: "Workspace Owner",
    emailVerified: true,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
  return { organizationId, owner }
}

function appFor(routes: (app: InstanceType<typeof Hono>) => void, user: () => ActingUser) {
  const app = new Hono()
  app.use("*", async (c, next) => {
    c.set("user", user())
    c.set("session", null)
    c.set("apiKey", null)
    await next()
  })
  routes(app)
  return app
}

async function readOutcome(response: Response) {
  const payload = (await response.json().catch(() => null)) as { error?: unknown; tokens?: unknown } | null
  if (payload && typeof payload === "object") {
    delete payload.tokens
  }
  return {
    status: response.status,
    error: typeof payload?.error === "string" ? payload.error : null,
  }
}

async function countRows(table: "member" | "invitation" | "worker", organizationId: string) {
  if (table === "member") {
    const rows = await db
      .select({ count: drizzle.sql<number>`count(*)` })
      .from(schema.MemberTable)
      .where(drizzle.eq(schema.MemberTable.organizationId, organizationId as never))
    return Number(rows[0]?.count ?? 0)
  }
  if (table === "invitation") {
    const rows = await db
      .select({ count: drizzle.sql<number>`count(*)` })
      .from(schema.InvitationTable)
      .where(drizzle.and(
        drizzle.eq(schema.InvitationTable.organizationId, organizationId as never),
        drizzle.eq(schema.InvitationTable.status, "pending"),
        drizzle.gt(schema.InvitationTable.expiresAt, new Date()),
      ))
    return Number(rows[0]?.count ?? 0)
  }
  const rows = await db
    .select({ count: drizzle.sql<number>`count(*)` })
    .from(schema.WorkerTable)
    .where(drizzle.eq(schema.WorkerTable.org_id, organizationId as never))
  return Number(rows[0]?.count ?? 0)
}

test("parallel invitation creates cannot reserve more seats than the member cap", async () => {
  const { organizationId, owner } = await seedWorkspace("invite-race")
  let actor = owner
  const inviteApp = appFor((app) => {
    registerOrgInvitationRoutes(app)
  }, () => actor)
  const acceptApp = appFor((app) => {
    registerOrgCoreRoutes(app)
  }, () => actor)

  const invitees = Array.from({ length: 8 }, (_, index) => `invite-race-${index}@example.com`)
  const startedEmails = sentInviteEmails.length
  const gate = armInsertGate("invitation", invitees.length)
  let outcomes: Array<{ status: number; error: string | null; email: string }> = []
  try {
    outcomes = await Promise.all(invitees.map(async (email) => {
      try {
        const response = await inviteApp.request("http://den.local/v1/invitations", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email, role: "member" }),
        })
        return { ...(await readOutcome(response)), email }
      } finally {
        gate.complete()
      }
    }))
  } finally {
    gate.disarm()
  }

  const pending = await countRows("invitation", organizationId)
  const membersBeforeAccept = await countRows("member", organizationId)
  const seats = membersBeforeAccept + pending
  const emailsForThisRun = sentInviteEmails.slice(startedEmails)
  const pendingRows = await db
    .select({ email: schema.InvitationTable.email })
    .from(schema.InvitationTable)
    .where(drizzle.and(
      drizzle.eq(schema.InvitationTable.organizationId, organizationId as never),
      drizzle.eq(schema.InvitationTable.status, "pending"),
    ))
  const pendingEmails = new Set(pendingRows.map((row) => row.email.toLowerCase()))
  const emailsWithoutRow = emailsForThisRun.filter((email) => !pendingEmails.has(email))

  const invites = await db
    .select({ id: schema.InvitationTable.id, email: schema.InvitationTable.email })
    .from(schema.InvitationTable)
    .where(drizzle.and(
      drizzle.eq(schema.InvitationTable.organizationId, organizationId as never),
      drizzle.eq(schema.InvitationTable.status, "pending"),
      drizzle.gt(schema.InvitationTable.expiresAt, new Date()),
    ))

  for (const invite of invites) {
    const userId = typeIds.createDenTypeId("user")
    await db.insert(schema.AuthUserTable).values({
      id: userId,
      name: "Invited Member",
      email: invite.email,
      emailVerified: true,
    })
    actor = {
      id: userId,
      email: invite.email,
      name: "Invited Member",
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    }
    const response = await acceptApp.request("http://den.local/v1/orgs/invitations/accept", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: invite.id }),
    })
    const outcome = await readOutcome(response)
    if (outcome.status !== 200) {
      throw new Error(`accepting ${invite.email} returned ${outcome.status} ${outcome.error ?? ""}`.trim())
    }
  }

  const membersAfterAccept = await countRows("member", organizationId)
  const pendingAfterAccept = await countRows("invitation", organizationId)
  const missedLimitPath = outcomes.filter((outcome) => {
    const reserved = outcome.status === 201 || outcome.status === 200 || outcome.status === 502
    const refused = outcome.status === 409 && outcome.error === "org_limit_reached"
    return !reserved && !refused
  })
  const detail = JSON.stringify({
    seats,
    membersBeforeAccept,
    pending,
    emails: emailsForThisRun.length,
    emailsWithoutRow: emailsWithoutRow.length,
    membersAfterAccept,
    pendingAfterAccept,
    gatedInserts: gate.peak,
    missedLimitPath,
  })

  expect(missedLimitPath, detail).toEqual([])
  expect(seats, detail).toBeLessThanOrEqual(MEMBER_LIMIT)
  expect(emailsForThisRun.length, detail).toBeLessThanOrEqual(MEMBER_LIMIT - 1)
  expect(emailsWithoutRow, detail).toEqual([])
  expect(membersAfterAccept, detail).toBeLessThanOrEqual(MEMBER_LIMIT)
  expect(membersAfterAccept + pendingAfterAccept, detail).toBeLessThanOrEqual(MEMBER_LIMIT)
}, 30_000)

test("a second invitation past the member cap is refused without a row or an email", async () => {
  const { organizationId, owner } = await seedWorkspace("invite-serial")
  const app = appFor((app) => {
    registerOrgInvitationRoutes(app)
  }, () => owner)
  const startedEmails = sentInviteEmails.length
  const statuses: number[] = []
  const openSeats = MEMBER_LIMIT - 1
  for (let index = 0; index < openSeats; index += 1) {
    const response = await app.request("http://den.local/v1/invitations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: `invite-serial-${index}@example.com`, role: "member" }),
    })
    const outcome = await readOutcome(response)
    statuses.push(outcome.status)
  }

  const overflowEmail = "invite-serial-overflow@example.com"
  const overflow = await readOutcome(await app.request("http://den.local/v1/invitations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: overflowEmail, role: "member" }),
  }))
  const pending = await countRows("invitation", organizationId)
  const members = await countRows("member", organizationId)
  const overflowRows = await db
    .select({ id: schema.InvitationTable.id })
    .from(schema.InvitationTable)
    .where(drizzle.and(
      drizzle.eq(schema.InvitationTable.organizationId, organizationId as never),
      drizzle.eq(schema.InvitationTable.email, overflowEmail),
    ))
  const overflowEmails = sentInviteEmails.slice(startedEmails).filter((email) => email === overflowEmail)

  expect(statuses.every((status) => status === 201), JSON.stringify(statuses)).toBe(true)
  expect(overflow.status).toBe(409)
  expect(overflow.error).toBe("org_limit_reached")
  expect(overflowRows).toEqual([])
  expect(overflowEmails).toEqual([])
  expect(members + pending).toBe(MEMBER_LIMIT)
}, 30_000)

test("parallel cloud worker creates cannot exceed the worker cap", async () => {
  const { organizationId, owner } = await seedWorkspace("worker-race")
  const app = appFor((app) => {
    registerWorkerCoreRoutes(app)
  }, () => owner)
  const names = Array.from({ length: 4 }, (_, index) => `worker-race-${index}`)
  const gate = armInsertGate("worker", names.length)
  let outcomes: Array<{ status: number; error: string | null }> = []
  try {
    outcomes = await Promise.all(names.map(async (name) => {
      try {
        const response = await app.request("http://den.local/v1/workers", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name, destination: "cloud" }),
        })
        return readOutcome(response)
      } finally {
        gate.complete()
      }
    }))
  } finally {
    gate.disarm()
  }

  await new Promise((resolve) => setTimeout(resolve, 100))
  const workers = await countRows("worker", organizationId)
  const missedLimitPath = outcomes.filter((outcome) => {
    const reserved = outcome.status === 202 || outcome.status === 201
    const refused = outcome.status === 409 && outcome.error === "org_limit_reached"
    return !reserved && !refused
  })
  const detail = JSON.stringify({ workers, gatedInserts: gate.peak, missedLimitPath })
  expect(missedLimitPath, detail).toEqual([])
  expect(workers, detail).toBeLessThanOrEqual(WORKER_LIMIT)
}, 30_000)
