import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { afterAll, beforeEach, expect, test } from "bun:test"
import { eq } from "@openwork-ee/den-db/drizzle"
import {
  AuditEventTable,
  AuthSessionTable,
  AuthUserTable,
  DaytonaSandboxTable,
  MemberTable,
  OrganizationRoleTable,
  OrganizationTable,
  WorkerBundleTable,
  WorkerInstanceTable,
  WorkerTable,
  WorkerTokenTable,
} from "@openwork-ee/den-db/schema"
import { createDenTypeId } from "@openwork-ee/utils/typeid"

type Hit = { method: string; url: string }
type WorkerId = typeof WorkerTable.$inferSelect.id
type UserId = typeof AuthUserTable.$inferSelect.id
type OrgId = typeof OrganizationTable.$inferSelect.id

const PROTECTED_SERVICE_ID = "svc-protected"
const ACTOR_SERVICE_ID = "svc-actor"

const renderHits: Hit[] = []
const protectedHits: Hit[] = []
const actorHits: Hit[] = []

function consume(req: IncomingMessage, res: ServerResponse, body: string) {
  req.resume()
  res.statusCode = 200
  res.setHeader("content-type", "application/json")
  res.end(body)
}

function listen(onRequest: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(onRequest)
  return new Promise<{ server: Server; origin: string }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") {
        throw new Error("recorder failed to bind")
      }
      resolve({ server, origin: `http://127.0.0.1:${address.port}` })
    })
  })
}

const protectedRuntime = await listen((req, res) => {
  protectedHits.push({ method: req.method ?? "GET", url: req.url ?? "" })
  consume(req, res, JSON.stringify({ ok: true, runtime: "protected" }))
})

const actorRuntime = await listen((req, res) => {
  actorHits.push({ method: req.method ?? "GET", url: req.url ?? "" })
  consume(req, res, JSON.stringify({ ok: true, runtime: "actor" }))
})

const renderApi = await listen((req, res) => {
  renderHits.push({ method: req.method ?? "GET", url: req.url ?? "" })
  const url = req.url ?? ""
  if ((req.method ?? "GET") === "GET" && url.startsWith("/services")) {
    consume(req, res, JSON.stringify([
      {
        service: {
          id: PROTECTED_SERVICE_ID,
          name: "sandbox-protected",
          serviceDetails: { url: protectedRuntime.origin },
        },
      },
      {
        service: {
          id: ACTOR_SERVICE_ID,
          name: "sandbox-actor",
          serviceDetails: { url: actorRuntime.origin },
        },
      },
    ]))
    return
  }
  consume(req, res, JSON.stringify({ ok: true }))
})

process.env.DATABASE_URL ??= "mysql://ubuntu@127.0.0.1:3306/openwork_test"
process.env.DEN_DB_ENCRYPTION_KEY ??= "x".repeat(32)
process.env.BETTER_AUTH_SECRET ??= "y".repeat(32)
process.env.BETTER_AUTH_URL ??= "http://127.0.0.1:8790"
process.env.CORS_ORIGINS ??= "http://127.0.0.1:8790"
process.env.PROVISIONER_MODE = "render"
process.env.RENDER_API_BASE = renderApi.origin
process.env.RENDER_API_KEY = "placeholder"
process.env.RENDER_OWNER_ID = "placeholder"
delete process.env.DAYTONA_API_KEY
delete process.env.RENDER_WORKER_PUBLIC_DOMAIN_SUFFIX

const { default: app } = await import("../src/app.js")
const { db } = await import("../src/db.js")

const servers = [protectedRuntime.server, actorRuntime.server, renderApi.server]

afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))))
})

type SqlArgs = { text: string; values: unknown[] }

function sqlOf(args: unknown[]): SqlArgs {
  const first = args[0]
  if (typeof first === "string") {
    return { text: first, values: Array.isArray(args[1]) ? args[1] : [] }
  }
  if (first && typeof first === "object" && "sql" in first && typeof first.sql === "string") {
    const values = "values" in first && Array.isArray(first.values)
      ? first.values
      : Array.isArray(args[1]) ? args[1] : []
    return { text: first.sql, values }
  }
  return { text: "", values: [] }
}

function isProtectedWorkerSelect(text: string, values: unknown[], workerId: string) {
  if (!/^\s*select\b/i.test(text) || !/from\s+`worker`/i.test(text)) {
    return false
  }
  return text.includes(workerId) || values.some((value) => value === workerId)
}

function watchProtectedWorkerSelects(workerId: string, replacementOwnerId: UserId) {
  const pool = (db as unknown as { $client: { query: (...args: unknown[]) => Promise<unknown> } }).$client
  const original = pool.query.bind(pool)
  let selects = 0
  const seen: string[] = []
  pool.query = async (...args: unknown[]) => {
    const parsed = sqlOf(args)
    seen.push(parsed.text)
    if (isProtectedWorkerSelect(parsed.text, parsed.values, workerId)) {
      selects += 1
      if (selects === 2) {
        await original(
          "update `worker` set `created_by_user_id` = ? where `id` = ?",
          [replacementOwnerId, workerId],
        )
      }
    }
    return original(...args)
  }
  return {
    selects: () => selects,
    seen: () => seen.filter((entry) => entry.toLowerCase().includes("worker")),
    restore() {
      pool.query = original
    },
  }
}

function clearHits() {
  renderHits.length = 0
  protectedHits.length = 0
  actorHits.length = 0
}

beforeEach(async () => {
  clearHits()
  await db.delete(WorkerTokenTable)
  await db.delete(WorkerInstanceTable)
  await db.delete(DaytonaSandboxTable)
  await db.delete(WorkerBundleTable)
  await db.delete(AuditEventTable)
  await db.delete(WorkerTable)
  await db.delete(AuthSessionTable)
  await db.delete(MemberTable)
  await db.delete(OrganizationRoleTable)
  await db.delete(OrganizationTable)
  await db.delete(AuthUserTable)
})

type World = {
  orgId: OrgId
  otherOrgId: OrgId
  ownerId: UserId
  adminId: UserId
  creatorId: UserId
  attackerId: UserId
  protectedWorkerId: WorkerId
  actorWorkerId: WorkerId
  otherOrgWorkerId: WorkerId
}

const sessionFor = {
  owner: "placeholder-session-owner",
  admin: "placeholder-session-admin",
  creator: "placeholder-session-creator",
  attacker: "placeholder-session-attacker",
} as const

async function seedWorld(): Promise<World> {
  const orgId = createDenTypeId("organization")
  const otherOrgId = createDenTypeId("organization")
  const ownerId = createDenTypeId("user")
  const adminId = createDenTypeId("user")
  const creatorId = createDenTypeId("user")
  const attackerId = createDenTypeId("user")
  const protectedWorkerId = createDenTypeId("worker")
  const actorWorkerId = createDenTypeId("worker")
  const otherOrgWorkerId = createDenTypeId("worker")

  await db.insert(OrganizationTable).values([
    { id: orgId, name: "Shared org", slug: orgId },
    { id: otherOrgId, name: "Other org", slug: otherOrgId },
  ])

  await db.insert(AuthUserTable).values([
    { id: ownerId, name: "Owner", email: `owner-${ownerId}@example.invalid`, emailVerified: true },
    { id: adminId, name: "Admin", email: `admin-${adminId}@example.invalid`, emailVerified: true },
    { id: creatorId, name: "Creator", email: `creator-${creatorId}@example.invalid`, emailVerified: true },
    { id: attackerId, name: "Member", email: `member-${attackerId}@example.invalid`, emailVerified: true },
  ])

  await db.insert(MemberTable).values([
    { id: createDenTypeId("member"), organizationId: orgId, userId: ownerId, role: "owner" },
    { id: createDenTypeId("member"), organizationId: orgId, userId: adminId, role: "admin" },
    { id: createDenTypeId("member"), organizationId: orgId, userId: creatorId, role: "member" },
    { id: createDenTypeId("member"), organizationId: orgId, userId: attackerId, role: "member" },
    { id: createDenTypeId("member"), organizationId: otherOrgId, userId: attackerId, role: "member" },
  ])

  const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000)
  await db.insert(AuthSessionTable).values([
    { id: createDenTypeId("session"), userId: ownerId, activeOrganizationId: orgId, token: sessionFor.owner, expiresAt },
    { id: createDenTypeId("session"), userId: adminId, activeOrganizationId: orgId, token: sessionFor.admin, expiresAt },
    { id: createDenTypeId("session"), userId: creatorId, activeOrganizationId: orgId, token: sessionFor.creator, expiresAt },
    { id: createDenTypeId("session"), userId: attackerId, activeOrganizationId: orgId, token: sessionFor.attacker, expiresAt },
  ])

  await insertCloudWorker({
    id: protectedWorkerId,
    orgId,
    userId: creatorId,
    name: "creator-cloud-worker",
    instanceUrl: protectedRuntime.origin,
    sandboxId: "sandbox-protected",
  })
  await insertCloudWorker({
    id: actorWorkerId,
    orgId,
    userId: attackerId,
    name: "member-cloud-worker",
    instanceUrl: actorRuntime.origin,
    sandboxId: "sandbox-actor",
  })
  await insertCloudWorker({
    id: otherOrgWorkerId,
    orgId: otherOrgId,
    userId: creatorId,
    name: "other-org-worker",
    instanceUrl: protectedRuntime.origin,
    sandboxId: "sandbox-other-org",
  })

  return {
    orgId,
    otherOrgId,
    ownerId,
    adminId,
    creatorId,
    attackerId,
    protectedWorkerId,
    actorWorkerId,
    otherOrgWorkerId,
  }
}

async function insertCloudWorker(input: {
  id: WorkerId
  orgId: OrgId
  userId: UserId
  name: string
  instanceUrl: string
  sandboxId: string
}) {
  await db.insert(WorkerTable).values({
    id: input.id,
    org_id: input.orgId,
    created_by_user_id: input.userId,
    name: input.name,
    destination: "cloud",
    status: "healthy",
    sandbox_backend: "daytona",
  })
  await db.insert(WorkerTokenTable).values([
    { id: createDenTypeId("workerToken"), worker_id: input.id, scope: "host", token: `placeholder-host-${input.id}` },
    { id: createDenTypeId("workerToken"), worker_id: input.id, scope: "client", token: `placeholder-client-${input.id}` },
    { id: createDenTypeId("workerToken"), worker_id: input.id, scope: "activity", token: `placeholder-activity-${input.id}` },
  ])
  await db.insert(WorkerInstanceTable).values({
    id: createDenTypeId("workerInstance"),
    worker_id: input.id,
    provider: "render",
    region: "test",
    url: input.instanceUrl,
    status: "healthy",
  })
  await db.insert(DaytonaSandboxTable).values({
    id: createDenTypeId("daytonaSandbox"),
    worker_id: input.id,
    sandbox_id: input.sandboxId,
    workspace_volume_id: `workspace-${input.sandboxId}`,
    data_volume_id: `data-${input.sandboxId}`,
    signed_preview_url: "https://example.invalid/preview",
    signed_preview_url_expires_at: new Date(Date.now() + 60 * 60 * 1000),
    region: "test",
  })
  await db.insert(WorkerBundleTable).values({
    id: createDenTypeId("workerBundle"),
    worker_id: input.id,
    storage_url: `https://example.invalid/bundles/${input.id}`,
    status: "ready",
  })
  await db.insert(AuditEventTable).values({
    id: createDenTypeId("auditEvent"),
    org_id: input.orgId,
    worker_id: input.id,
    actor_user_id: input.userId,
    action: "worker.created",
  })
}

async function snapshot(workerId: WorkerId) {
  const workers = await db.select().from(WorkerTable).where(eq(WorkerTable.id, workerId))
  const tokens = await db.select().from(WorkerTokenTable).where(eq(WorkerTokenTable.worker_id, workerId))
  const instances = await db.select().from(WorkerInstanceTable).where(eq(WorkerInstanceTable.worker_id, workerId))
  const sandboxes = await db.select().from(DaytonaSandboxTable).where(eq(DaytonaSandboxTable.worker_id, workerId))
  const bundles = await db.select().from(WorkerBundleTable).where(eq(WorkerBundleTable.worker_id, workerId))
  const audits = await db.select().from(AuditEventTable).where(eq(AuditEventTable.worker_id, workerId))
  const worker = workers[0] ?? null
  return {
    id: worker?.id ?? null,
    createdByUserId: worker?.created_by_user_id ?? null,
    name: worker?.name ?? null,
    status: worker?.status ?? null,
    tokens: tokens.map((row) => `${row.scope}:${row.token}`).sort(),
    instances: instances.map((row) => `${row.provider}:${row.url}:${row.status}`).sort(),
    sandboxes: sandboxes.map((row) => row.sandbox_id).sort(),
    bundles: bundles.map((row) => `${row.status}:${row.storage_url}`).sort(),
    audits: audits.map((row) => row.action).sort(),
  }
}

function bearer(token: string) {
  return { authorization: `Bearer ${token}` }
}

function expectUntouched(before: Awaited<ReturnType<typeof snapshot>>, after: Awaited<ReturnType<typeof snapshot>>) {
  expect(after).toEqual(before)
}

function expectRemoved(after: Awaited<ReturnType<typeof snapshot>>) {
  expect(after).toEqual({
    id: null,
    createdByUserId: null,
    name: null,
    status: null,
    tokens: [],
    instances: [],
    sandboxes: [],
    bundles: [],
    audits: [],
  })
}

function expectRefused(status: number) {
  expect([403, 404]).toContain(status)
}

function suspendPaths() {
  return renderHits
    .filter((hit) => hit.method === "POST" && hit.url.includes("/suspend"))
    .map((hit) => hit.url.split("?")[0])
}

test("an anonymous caller cannot delete a worker", async () => {
  const world = await seedWorld()
  const before = await snapshot(world.protectedWorkerId)

  const response = await app.request(`http://den.local/v1/workers/${world.protectedWorkerId}`, { method: "DELETE" })

  expect(response.status).toBe(401)
  expectUntouched(before, await snapshot(world.protectedWorkerId))
  expect(renderHits).toEqual([])
  expect(protectedHits).toEqual([])
  expect(actorHits).toEqual([])
})

test("a member discovers a teammate worker through the org list and still cannot delete it", async () => {
  const world = await seedWorld()
  const protectedBefore = await snapshot(world.protectedWorkerId)
  const actorBefore = await snapshot(world.actorWorkerId)

  const listed = await app.request("http://den.local/v1/workers?limit=50", {
    headers: bearer(sessionFor.attacker),
  })
  expect(listed.status).toBe(200)
  const body = await listed.json() as { workers: Array<{ id: string; isMine: boolean; createdByUserId: string }> }
  const teammate = body.workers.find((worker) => worker.id === world.protectedWorkerId)
  expect(teammate?.isMine).toBe(false)
  expect(teammate?.createdByUserId).toBe(world.creatorId)

  clearHits()
  const response = await app.request(`http://den.local/v1/workers/${teammate?.id}`, {
    method: "DELETE",
    headers: bearer(sessionFor.attacker),
  })

  expectRefused(response.status)
  expectUntouched(protectedBefore, await snapshot(world.protectedWorkerId))
  expectUntouched(actorBefore, await snapshot(world.actorWorkerId))
  expect(renderHits).toEqual([])
  expect(protectedHits).toEqual([])
  expect(actorHits).toEqual([])
})

test("a member cannot delete or upgrade the other worker they do not own", async () => {
  const world = await seedWorld()
  const protectedBefore = await snapshot(world.protectedWorkerId)
  const actorBefore = await snapshot(world.actorWorkerId)

  const deleted = await app.request(`http://den.local/v1/workers/${world.protectedWorkerId}`, {
    method: "DELETE",
    headers: bearer(sessionFor.attacker),
  })
  expectRefused(deleted.status)
  expectUntouched(protectedBefore, await snapshot(world.protectedWorkerId))
  expectUntouched(actorBefore, await snapshot(world.actorWorkerId))
  expect(renderHits).toEqual([])

  clearHits()
  const upgraded = await app.request(`http://den.local/v1/workers/${world.protectedWorkerId}/runtime/upgrade`, {
    method: "POST",
    headers: { ...bearer(sessionFor.attacker), "content-type": "application/json" },
    body: JSON.stringify({ target: "protected-worker" }),
  })
  expectRefused(upgraded.status)
  expectUntouched(protectedBefore, await snapshot(world.protectedWorkerId))
  expectUntouched(actorBefore, await snapshot(world.actorWorkerId))
  expect(protectedHits).toEqual([])
  expect(actorHits).toEqual([])
  expect(renderHits).toEqual([])
})

test("delete authorization stays bound to the worker row that was checked", async () => {
  const world = await seedWorld()
  const watch = watchProtectedWorkerSelects(world.protectedWorkerId, world.attackerId)
  try {
    const response = await app.request(`http://den.local/v1/workers/${world.protectedWorkerId}`, {
      method: "DELETE",
      headers: bearer(sessionFor.attacker),
    })
    expect(watch.selects(), watch.seen().join("\n")).toBe(1)
    expectRefused(response.status)
    const row = await snapshot(world.protectedWorkerId)
    expect(row.id).toBe(world.protectedWorkerId)
    expect(row.createdByUserId).toBe(world.creatorId)
    expect(row.sandboxes).toEqual(["sandbox-protected"])
    expect(renderHits).toEqual([])
    expect(await snapshot(world.actorWorkerId)).toMatchObject({ id: world.actorWorkerId, createdByUserId: world.attackerId })
  } finally {
    watch.restore()
  }
})

test("a member cannot delete a cloud worker that another member created", async () => {
  const world = await seedWorld()
  const actorBefore = await snapshot(world.actorWorkerId)
  const protectedBefore = await snapshot(world.protectedWorkerId)

  const forbidden = await app.request(`http://den.local/v1/workers/${world.actorWorkerId}`, {
    method: "DELETE",
    headers: bearer(sessionFor.creator),
  })

  expectRefused(forbidden.status)
  expectUntouched(actorBefore, await snapshot(world.actorWorkerId))
  expectUntouched(protectedBefore, await snapshot(world.protectedWorkerId))
  expect(renderHits).toEqual([])
  expect(protectedHits).toEqual([])
  expect(actorHits).toEqual([])
})

test("the creator can delete their own worker and that delete deprovisions only that worker", async () => {
  const world = await seedWorld()
  const actorBefore = await snapshot(world.actorWorkerId)

  const allowed = await app.request(`http://den.local/v1/workers/${world.protectedWorkerId}`, {
    method: "DELETE",
    headers: bearer(sessionFor.creator),
  })

  expect(allowed.status).toBe(204)
  expectRemoved(await snapshot(world.protectedWorkerId))
  expectUntouched(actorBefore, await snapshot(world.actorWorkerId))
  expect(suspendPaths()).toEqual([`/services/${PROTECTED_SERVICE_ID}/suspend`])
  expect(protectedHits).toEqual([])
  expect(actorHits).toEqual([])
})

test("an organization owner can delete a teammate worker and deprovisions only that worker", async () => {
  const world = await seedWorld()
  const actorBefore = await snapshot(world.actorWorkerId)

  const response = await app.request(`http://den.local/v1/workers/${world.protectedWorkerId}`, {
    method: "DELETE",
    headers: bearer(sessionFor.owner),
  })

  expect(response.status).toBe(204)
  expectRemoved(await snapshot(world.protectedWorkerId))
  expectUntouched(actorBefore, await snapshot(world.actorWorkerId))
  expect(suspendPaths()).toEqual([`/services/${PROTECTED_SERVICE_ID}/suspend`])
})

test("an organization admin can delete or upgrade a teammate worker and the upgrade reaches only that runtime", async () => {
  const world = await seedWorld()
  const actorBefore = await snapshot(world.actorWorkerId)
  const protectedBefore = await snapshot(world.protectedWorkerId)

  const upgraded = await app.request(`http://den.local/v1/workers/${world.protectedWorkerId}/runtime/upgrade`, {
    method: "POST",
    headers: { ...bearer(sessionFor.admin), "content-type": "application/json" },
    body: JSON.stringify({ target: "protected-worker" }),
  })
  expect(upgraded.status).toBe(200)
  await expect(upgraded.json()).resolves.toEqual({ ok: true, runtime: "protected" })
  expect(protectedHits.map((hit) => `${hit.method} ${hit.url}`)).toEqual(["POST /runtime/upgrade"])
  expect(actorHits).toEqual([])
  expect(renderHits).toEqual([])
  expectUntouched(protectedBefore, await snapshot(world.protectedWorkerId))
  expectUntouched(actorBefore, await snapshot(world.actorWorkerId))

  clearHits()
  const deleted = await app.request(`http://den.local/v1/workers/${world.protectedWorkerId}`, {
    method: "DELETE",
    headers: bearer(sessionFor.admin),
  })
  expect(deleted.status).toBe(204)
  expectRemoved(await snapshot(world.protectedWorkerId))
  expectUntouched(actorBefore, await snapshot(world.actorWorkerId))
  expect(suspendPaths()).toEqual([`/services/${PROTECTED_SERVICE_ID}/suspend`])
})

test("org scoping still hides a worker the caller does not belong to", async () => {
  const world = await seedWorld()
  const before = await snapshot(world.otherOrgWorkerId)

  const response = await app.request(`http://den.local/v1/workers/${world.otherOrgWorkerId}`, {
    method: "DELETE",
    headers: bearer(sessionFor.attacker),
  })

  expect(response.status).toBe(404)
  expectUntouched(before, await snapshot(world.otherOrgWorkerId))
  expect(renderHits).toEqual([])
  expect(protectedHits).toEqual([])
})

test("a member upgrade of a teammate worker is not forwarded to either runtime", async () => {
  const world = await seedWorld()
  const protectedBefore = await snapshot(world.protectedWorkerId)
  const actorBefore = await snapshot(world.actorWorkerId)

  const forbidden = await app.request(`http://den.local/v1/workers/${world.protectedWorkerId}/runtime/upgrade`, {
    method: "POST",
    headers: { ...bearer(sessionFor.attacker), "content-type": "application/json" },
    body: JSON.stringify({}),
  })

  expectRefused(forbidden.status)
  expect(protectedHits).toEqual([])
  expect(actorHits).toEqual([])
  expect(renderHits).toEqual([])
  expectUntouched(protectedBefore, await snapshot(world.protectedWorkerId))
  expectUntouched(actorBefore, await snapshot(world.actorWorkerId))
})

test("a member can upgrade the runtime of the worker they created", async () => {
  const world = await seedWorld()

  const allowed = await app.request(`http://den.local/v1/workers/${world.actorWorkerId}/runtime/upgrade`, {
    method: "POST",
    headers: { ...bearer(sessionFor.attacker), "content-type": "application/json" },
    body: JSON.stringify({}),
  })

  expect(allowed.status).toBe(200)
  expect(actorHits.map((hit) => `${hit.method} ${hit.url}`)).toEqual(["POST /runtime/upgrade"])
  expect(protectedHits).toEqual([])
  expect(renderHits).toEqual([])
})
