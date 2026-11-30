import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { beforeAll, expect, test } from "bun:test"
import { createDenTypeId } from "@openwork-ee/utils/typeid"

const databaseUrl = "mysql://openwork:placeholder-not-a-secret@127.0.0.1:3306/openwork_worker_authz"
const placeholderKey = "placeholder-not-a-secret"
const placeholderSecret = "placeholder-not-a-secret-32chars"

process.env.DATABASE_URL = databaseUrl
process.env.DB_MODE = "mysql"
process.env.DEN_DB_ENCRYPTION_KEY = placeholderSecret
process.env.BETTER_AUTH_SECRET = placeholderSecret
process.env.BETTER_AUTH_URL = "http://127.0.0.1:8790"
process.env.CORS_ORIGINS = "http://127.0.0.1:8790"
process.env.DAYTONA_API_KEY = placeholderKey
delete process.env.PROVISIONER_MODE
delete process.env.DAYTONA_TARGET
delete process.env.DAYTONA_SNAPSHOT

type DaytonaRequest = {
  method: string
  path: string
  authorization: string
}

type AppModule = typeof import("../src/app.js")
type DbModule = typeof import("../src/db.js")
type SchemaModule = typeof import("@openwork-ee/den-db/schema")
type DrizzleModule = typeof import("@openwork-ee/den-db/drizzle")
type CatalogModule = typeof import("../src/mcp/catalog.js")
type InvokeModule = typeof import("../src/mcp/invoke.js")
type EnvModule = typeof import("../src/env.js")

const daytonaRequests: DaytonaRequest[] = []
let appModule: AppModule
let dbModule: DbModule
let schema: SchemaModule
let drizzle: DrizzleModule
let catalogModule: CatalogModule
let invokeModule: InvokeModule
let envModule: EnvModule

const ids = {
  ownerUser: createDenTypeId("user"),
  memberUser: createDenTypeId("user"),
  adminUser: createDenTypeId("user"),
  crossOrgUser: createDenTypeId("user"),
  outsiderUser: createDenTypeId("user"),
  sharedOrg: createDenTypeId("organization"),
  ownedOrg: createDenTypeId("organization"),
  ownerSession: createDenTypeId("session"),
  memberSession: createDenTypeId("session"),
  adminSession: createDenTypeId("session"),
  crossOrgSession: createDenTypeId("session"),
  outsiderSession: createDenTypeId("session"),
}

const sessionTokens = {
  owner: `placeholder-session-${ids.ownerSession}`,
  member: `placeholder-session-${ids.memberSession}`,
  admin: `placeholder-session-${ids.adminSession}`,
  crossOrg: `placeholder-session-${ids.crossOrgSession}`,
  outsider: `placeholder-session-${ids.outsiderSession}`,
}

function cloudBody(name: string, extra: Record<string, unknown> = {}) {
  return {
    name,
    destination: "cloud",
    ...extra,
  }
}

function readBody(request: IncomingMessage) {
  return new Promise<void>((resolve) => {
    request.on("data", () => {})
    request.on("end", () => resolve())
    request.on("error", () => resolve())
  })
}

const daytonaServer = createServer(async (request: IncomingMessage, response: ServerResponse) => {
  const url = new URL(request.url ?? "/", "http://127.0.0.1")
  daytonaRequests.push({
    method: request.method ?? "GET",
    path: url.pathname,
    authorization: request.headers.authorization ?? "",
  })
  await readBody(request)
  response.writeHead(500, { "content-type": "application/json" })
  response.end(JSON.stringify({ error: "daytona_test_stand_in" }))
})

beforeAll(async () => {
  await new Promise<void>((resolve) => {
    daytonaServer.listen(0, "127.0.0.1", () => resolve())
  })
  const address = daytonaServer.address()
  if (!address || typeof address === "string") {
    throw new Error("Daytona stand-in did not bind to a local port")
  }
  process.env.DAYTONA_API_URL = `http://127.0.0.1:${address.port}`

  appModule = await import("../src/app.js")
  dbModule = await import("../src/db.js")
  schema = await import("@openwork-ee/den-db/schema")
  drizzle = await import("@openwork-ee/den-db/drizzle")
  catalogModule = await import("../src/mcp/catalog.js")
  invokeModule = await import("../src/mcp/invoke.js")
  envModule = await import("../src/env.js")

  const { db } = dbModule
  const { AuthSessionTable, AuthUserTable, MemberTable, OrganizationRoleTable, OrganizationTable, WorkerInstanceTable, WorkerTable, WorkerTokenTable } = schema
  await db.delete(WorkerTokenTable)
  await db.delete(WorkerInstanceTable)
  await db.delete(WorkerTable)
  await db.delete(AuthSessionTable)
  await db.delete(MemberTable)
  await db.delete(OrganizationRoleTable)
  await db.delete(OrganizationTable)
  await db.delete(AuthUserTable)

  const expiresAt = new Date(Date.now() + 60 * 60 * 1000)
  const limits = { limits: { members: 5, workers: 5 } }

  await db.insert(AuthUserTable).values([
    { id: ids.ownerUser, name: "Workspace Owner", email: "owner@example.com", emailVerified: true },
    { id: ids.memberUser, name: "Workspace Member", email: "member@example.com", emailVerified: true },
    { id: ids.adminUser, name: "Workspace Admin", email: "admin@example.com", emailVerified: true },
    { id: ids.crossOrgUser, name: "Other Org Owner", email: "cross@example.com", emailVerified: true },
    { id: ids.outsiderUser, name: "Outsider", email: "outsider@example.com", emailVerified: true },
  ])

  await db.insert(OrganizationTable).values([
    { id: ids.ownedOrg, name: "Owned Org", slug: ids.ownedOrg, metadata: limits },
    { id: ids.sharedOrg, name: "Shared Org", slug: ids.sharedOrg, metadata: limits },
  ])

  await db.insert(MemberTable).values([
    { id: createDenTypeId("member"), organizationId: ids.ownedOrg, userId: ids.crossOrgUser, role: "owner" },
    { id: createDenTypeId("member"), organizationId: ids.sharedOrg, userId: ids.ownerUser, role: "owner" },
    { id: createDenTypeId("member"), organizationId: ids.sharedOrg, userId: ids.memberUser, role: "member" },
    { id: createDenTypeId("member"), organizationId: ids.sharedOrg, userId: ids.adminUser, role: "admin" },
    { id: createDenTypeId("member"), organizationId: ids.sharedOrg, userId: ids.crossOrgUser, role: "member" },
  ])

  await db.insert(AuthSessionTable).values([
    sessionRow(ids.ownerSession, ids.ownerUser, sessionTokens.owner, ids.sharedOrg, expiresAt),
    sessionRow(ids.memberSession, ids.memberUser, sessionTokens.member, ids.sharedOrg, expiresAt),
    sessionRow(ids.adminSession, ids.adminUser, sessionTokens.admin, ids.sharedOrg, expiresAt),
    sessionRow(ids.crossOrgSession, ids.crossOrgUser, sessionTokens.crossOrg, ids.sharedOrg, expiresAt),
    sessionRow(ids.outsiderSession, ids.outsiderUser, sessionTokens.outsider, ids.ownedOrg, expiresAt),
  ])
}, 60_000)

function sessionRow(id: string, userId: string, token: string, activeOrganizationId: string, expiresAt: Date) {
  return {
    id,
    userId,
    token,
    activeOrganizationId,
    expiresAt,
    createdAt: new Date(),
    updatedAt: new Date(),
  }
}

async function workerCount(orgId: string) {
  const rows = await dbModule.db
    .select({ id: schema.WorkerTable.id })
    .from(schema.WorkerTable)
    .where(drizzle.eq(schema.WorkerTable.org_id, orgId))
  return rows.length
}

async function postWorkers(token: string | null, body: unknown, query = "") {
  const headers = new Headers({ "content-type": "application/json" })
  if (token) {
    headers.set("authorization", `Bearer ${token}`)
  }
  return appModule.default.request(`http://den.local/v1/workers${query}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  })
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 750))
}

function hasHostToken(payload: unknown) {
  if (!payload || typeof payload !== "object") {
    return false
  }
  const tokens = (payload as { tokens?: { host?: unknown } }).tokens
  return typeof tokens?.host === "string" && tokens.host.length > 0
}

async function assertRefusedWithoutSideEffects(input: {
  label: string
  response: Response
  sharedBefore: number
  ownedBefore: number
  requestsBefore: number
}) {
  const payload = await input.response.json().catch(() => null)
  await settle()
  const sharedAfter = await workerCount(ids.sharedOrg)
  const ownedAfter = await workerCount(ids.ownedOrg)
  const created = sharedAfter !== input.sharedBefore || ownedAfter !== input.ownedBefore
  const provisioned = daytonaRequests.length !== input.requestsBefore
  const tokens = hasHostToken(payload)
  if (input.response.status !== 403 || created || provisioned || tokens) {
    throw new Error(
      `${input.label} was not refused before side effects: status=${input.response.status} created=${created} provisioned=${provisioned} tokens=${tokens}`,
    )
  }
  expect(payload).toMatchObject({ error: "forbidden" })
}

let chain = Promise.resolve()

function serial(name: string, fn: () => Promise<void>) {
  test(name, async () => {
    const run = chain.then(fn)
    chain = run.then(() => undefined, () => undefined)
    await run
  }, 30_000)
}

serial("default provisioner is daytona and the owner can create a cloud worker", async () => {
  expect(envModule.env.provisionerMode).toBe("daytona")
  const before = daytonaRequests.length
  const response = await postWorkers(sessionTokens.owner, cloudBody("owner-sandbox"))
  const payload = await response.json().catch(() => null)
  if (response.status !== 202 || !hasHostToken(payload)) {
    throw new Error(`owner create did not return a host token: status=${response.status}`)
  }
  const tokens = (payload as { tokens: { host: string; owner: string; client: string } }).tokens
  if (tokens.owner !== tokens.host || !tokens.client) {
    throw new Error("owner create did not return the host token as the owner token and a client token")
  }
  if ((await workerCount(ids.sharedOrg)) !== 1) {
    throw new Error("owner create did not store the worker in the active organization")
  }

  const deadline = Date.now() + 4000
  while (Date.now() < deadline && daytonaRequests.length === before) {
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const volumeCall = daytonaRequests.slice(before).find((entry) => entry.path.includes("/volumes/by-name/"))
  if (!volumeCall) {
    throw new Error("owner create did not reach Daytona volume lookup")
  }
  if (volumeCall.authorization !== `Bearer ${placeholderKey}`) {
    throw new Error("Daytona request did not present the configured provisioner API key")
  }
})

serial("a signed-out caller cannot create a cloud worker", async () => {
  const sharedBefore = await workerCount(ids.sharedOrg)
  const requestsBefore = daytonaRequests.length
  const response = await postWorkers(null, cloudBody("anonymous-sandbox"))
  expect(response.status).toBe(401)
  await settle()
  expect(await workerCount(ids.sharedOrg)).toBe(sharedBefore)
  expect(daytonaRequests.length).toBe(requestsBefore)
})

serial("a signed-in user who is not a member cannot create a cloud worker", async () => {
  const ownedBefore = await workerCount(ids.ownedOrg)
  const requestsBefore = daytonaRequests.length
  const response = await postWorkers(sessionTokens.outsider, cloudBody("outsider-sandbox"))
  expect(response.status).toBe(400)
  await response.json()
  await settle()
  expect(await workerCount(ids.ownedOrg)).toBe(ownedBefore)
  expect(daytonaRequests.length).toBe(requestsBefore)
})

serial("a workspace member cannot provision a cloud worker or receive its host token", async () => {
  const sharedBefore = await workerCount(ids.sharedOrg)
  const ownedBefore = await workerCount(ids.ownedOrg)
  const requestsBefore = daytonaRequests.length
  const response = await postWorkers(sessionTokens.member, cloudBody("member-sandbox"))
  await assertRefusedWithoutSideEffects({
    label: "member create",
    response,
    sharedBefore,
    ownedBefore,
    requestsBefore,
  })
})

serial("a workspace admin without the owner role cannot provision a cloud worker", async () => {
  const sharedBefore = await workerCount(ids.sharedOrg)
  const ownedBefore = await workerCount(ids.ownedOrg)
  const requestsBefore = daytonaRequests.length
  const response = await postWorkers(sessionTokens.admin, cloudBody("admin-sandbox"))
  await assertRefusedWithoutSideEffects({
    label: "admin create",
    response,
    sharedBefore,
    ownedBefore,
    requestsBefore,
  })
})

serial("ownership of a different organization does not authorize the active organization", async () => {
  const sharedBefore = await workerCount(ids.sharedOrg)
  const ownedBefore = await workerCount(ids.ownedOrg)
  const requestsBefore = daytonaRequests.length
  const query = `?organizationId=${encodeURIComponent(ids.ownedOrg)}`
  const response = await postWorkers(
    sessionTokens.crossOrg,
    cloudBody("cross-org-sandbox", { orgId: ids.ownedOrg, organizationId: ids.ownedOrg }),
    query,
  )
  await assertRefusedWithoutSideEffects({
    label: "cross-org create",
    response,
    sharedBefore,
    ownedBefore,
    requestsBefore,
  })
})

serial("an MCP write token for a member cannot provision a cloud worker", async () => {
  const document = await catalogModule.loadOpenApiDocument(appModule.default, {})
  const catalog = catalogModule.buildMcpCatalog(document)
  const createOperation = catalog.find((operation) => operation.method === "POST" && operation.path === "/v1/workers")
  if (!createOperation) {
    return
  }

  const sharedBefore = await workerCount(ids.sharedOrg)
  const ownedBefore = await workerCount(ids.ownedOrg)
  const requestsBefore = daytonaRequests.length
  const result = await invokeModule.invokeMcpOperation({
    app: appModule.default,
    env: {},
    operation: createOperation,
    principal: {
      userId: ids.memberUser,
      organizationId: ids.sharedOrg,
      scopes: new Set(["mcp:write"]),
      payload: {},
    },
    toolInput: { body: cloudBody("mcp-member-sandbox") },
  })
  await settle()
  const text = result.content.map((entry) => entry.text).join("\n")
  let parsed: unknown = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  const created = (await workerCount(ids.sharedOrg)) !== sharedBefore || (await workerCount(ids.ownedOrg)) !== ownedBefore
  const provisioned = daytonaRequests.length !== requestsBefore
  if (!result.isError || created || provisioned || hasHostToken(parsed)) {
    throw new Error(
      `MCP member create was not refused before side effects: isError=${result.isError} created=${created} provisioned=${provisioned} tokens=${hasHostToken(parsed)}`,
    )
  }
})

serial("a member cannot read the host token of an existing cloud worker", async () => {
  const workers = await dbModule.db
    .select({ id: schema.WorkerTable.id })
    .from(schema.WorkerTable)
    .where(drizzle.eq(schema.WorkerTable.org_id, ids.sharedOrg))
  const workerId = workers[0]?.id
  if (!workerId) {
    throw new Error("owner worker was not available for the token lookup")
  }

  const requestsBefore = daytonaRequests.length
  const response = await appModule.default.request(`http://den.local/v1/workers/${workerId}/tokens`, {
    method: "POST",
    headers: { authorization: `Bearer ${sessionTokens.member}` },
  })
  const payload = await response.json().catch(() => null)
  if (response.status !== 403 || hasHostToken(payload)) {
    throw new Error(`member token lookup was not refused: status=${response.status} tokens=${hasHostToken(payload)}`)
  }

  const ownerResponse = await appModule.default.request(`http://den.local/v1/workers/${workerId}/tokens`, {
    method: "POST",
    headers: { authorization: `Bearer ${sessionTokens.owner}` },
  })
  const ownerPayload = await ownerResponse.json().catch(() => null)
  if (ownerResponse.status !== 200 || !hasHostToken(ownerPayload)) {
    throw new Error(`owner token lookup did not return the host token: status=${ownerResponse.status}`)
  }
  expect(daytonaRequests.length).toBe(requestsBefore)
})

serial("an MCP write token cannot read an existing worker host token", async () => {
  const workers = await dbModule.db
    .select({ id: schema.WorkerTable.id })
    .from(schema.WorkerTable)
    .where(drizzle.eq(schema.WorkerTable.org_id, ids.sharedOrg))
  const workerId = workers[0]?.id
  if (!workerId) {
    throw new Error("owner worker was not available for the MCP token lookup")
  }

  const document = await catalogModule.loadOpenApiDocument(appModule.default, {})
  const catalog = catalogModule.buildMcpCatalog(document)
  const tokenOperation = catalog.find((operation) => operation.method === "POST" && operation.path.includes("/workers/") && operation.path.endsWith("/tokens"))
  if (!tokenOperation) {
    return
  }

  const result = await invokeModule.invokeMcpOperation({
    app: appModule.default,
    env: {},
    operation: tokenOperation,
    principal: {
      userId: ids.memberUser,
      organizationId: ids.sharedOrg,
      scopes: new Set(["mcp:write"]),
      payload: {},
    },
    toolInput: { path: { id: workerId } },
  })
  const text = result.content.map((entry) => entry.text).join("\n")
  let parsed: unknown = null
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = null
  }
  if (!result.isError || hasHostToken(parsed)) {
    throw new Error(`MCP member token lookup was not refused: operation=${tokenOperation.name} isError=${result.isError} tokens=${hasHostToken(parsed)}`)
  }
})
