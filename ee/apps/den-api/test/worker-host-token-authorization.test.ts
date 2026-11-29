import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { parseCliArgs, resolveServerConfig } from "../../../../apps/server/src/config.js"
import { startServer } from "../../../../apps/server/src/server.js"

/**
 * These tests exercise the worker token route and the OpenWork server host-token
 * check. They fail while a signed-in organization member can obtain another
 * member's host token, and they pass once that credential stays with the creator.
 *
 * Run against a den-db schema (drizzle-kit push) with DATABASE_URL set.
 * Placeholder credential strings below are not real secrets.
 */

const databaseUrl = process.env.DATABASE_URL?.trim() ?? ""
if (!databaseUrl) {
  throw new Error("Set DATABASE_URL to a MySQL database with the den-db schema before running this test.")
}

process.env.DATABASE_URL = databaseUrl
process.env.DEN_DB_ENCRYPTION_KEY ??= "placeholder-encryption-key-32chars"
process.env.BETTER_AUTH_SECRET ??= "placeholder-better-auth-secret-32"
process.env.BETTER_AUTH_URL ??= "http://127.0.0.1:8790"
process.env.PROVISIONER_MODE ??= "stub"
process.env.DB_MODE ??= "mysql"

const VICTIM_HOST_TOKEN = "placeholder-victim-host-token"
const VICTIM_CLIENT_TOKEN = "placeholder-victim-client-token"
const MEMBER_HOST_TOKEN = "placeholder-member-host-token"
const MEMBER_CLIENT_TOKEN = "placeholder-member-client-token"
const CREATOR_SESSION = "placeholder-creator-session"
const MEMBER_SESSION = "placeholder-member-session"
const OUTSIDER_SESSION = "placeholder-outsider-session"

type DenApp = {
  request: (input: string, init?: RequestInit) => Promise<Response> | Response
}

type Served = {
  port: number
  stop: (closeActiveConnections?: boolean) => void | Promise<void>
}

type TokenPayload = {
  tokens?: {
    owner?: string | null
    host?: string | null
    client?: string | null
  }
  error?: string
}

const dirs: string[] = []
let app: DenApp
let db: typeof import("../src/db.js").db
let ids: {
  orgId: string
  otherOrgId: string
  creatorId: string
  memberId: string
  outsiderId: string
  victimWorkerId: string
  memberWorkerId: string
}
let workerBase = ""
let stopServer: (() => Promise<void>) | null = null

function rememberDir(path: string) {
  dirs.push(path)
  return path
}

async function bootWorkerServer() {
  const workspace = rememberDir(mkdtempSync(join(tmpdir(), "openwork-worker-workspace-")))
  const tokenStore = join(rememberDir(mkdtempSync(join(tmpdir(), "openwork-worker-tokens-"))), "tokens.json")
  const configPath = join(rememberDir(mkdtempSync(join(tmpdir(), "openwork-worker-config-"))), "server.json")
  process.env.OPENWORK_HOST_TOKEN = VICTIM_HOST_TOKEN
  process.env.OPENWORK_TOKEN = VICTIM_CLIENT_TOKEN
  process.env.OPENWORK_TOKEN_STORE = tokenStore
  process.env.OPENWORK_ENV_STORE = join(dirnameOf(tokenStore), "env.json")
  delete process.env.OPENWORK_SERVER_CONFIG

  const config = await resolveServerConfig(parseCliArgs([
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--workspace",
    workspace,
    "--config",
    configPath,
    "--approval",
    "manual",
    "--cors",
    "*",
  ]))

  if (config.hostToken !== VICTIM_HOST_TOKEN || config.hostTokenSource !== "env") {
    throw new Error("Worker server did not load the host token from OPENWORK_HOST_TOKEN")
  }
  if (config.token !== VICTIM_CLIENT_TOKEN || config.tokenSource !== "env") {
    throw new Error("Worker server did not load the client token from OPENWORK_TOKEN")
  }

  const server = startServer(config) as Served
  stopServer = async () => {
    await server.stop(true)
  }
  workerBase = `http://127.0.0.1:${server.port}`
}

function dirnameOf(path: string) {
  return path.slice(0, path.lastIndexOf("/"))
}

async function seed() {
  const { createDenTypeId } = await import("@openwork-ee/utils/typeid")
  const {
    AuthSessionTable,
    AuthUserTable,
    MemberTable,
    OrganizationTable,
    WorkerInstanceTable,
    WorkerTable,
    WorkerTokenTable,
  } = await import("@openwork-ee/den-db/schema")

  ids = {
    orgId: createDenTypeId("organization"),
    otherOrgId: createDenTypeId("organization"),
    creatorId: createDenTypeId("user"),
    memberId: createDenTypeId("user"),
    outsiderId: createDenTypeId("user"),
    victimWorkerId: createDenTypeId("worker"),
    memberWorkerId: createDenTypeId("worker"),
  }

  await db.insert(OrganizationTable).values([
    { id: ids.orgId, name: "Shared Org", slug: `shared-${ids.orgId}`, desktopAppRestrictions: {} },
    { id: ids.otherOrgId, name: "Other Org", slug: `other-${ids.otherOrgId}`, desktopAppRestrictions: {} },
  ])

  await db.insert(AuthUserTable).values([
    { id: ids.creatorId, name: "Creator", email: `${ids.creatorId}@example.test`, emailVerified: true },
    { id: ids.memberId, name: "Member", email: `${ids.memberId}@example.test`, emailVerified: true },
    { id: ids.outsiderId, name: "Outsider", email: `${ids.outsiderId}@example.test`, emailVerified: true },
  ])

  await db.insert(MemberTable).values([
    { id: createDenTypeId("member"), organizationId: ids.orgId, userId: ids.creatorId, role: "owner" },
    { id: createDenTypeId("member"), organizationId: ids.orgId, userId: ids.memberId, role: "member" },
    { id: createDenTypeId("member"), organizationId: ids.otherOrgId, userId: ids.outsiderId, role: "owner" },
  ])

  const expiresAt = new Date(Date.now() + 60 * 60 * 1000)
  await db.insert(AuthSessionTable).values([
    {
      id: createDenTypeId("session"),
      userId: ids.creatorId,
      activeOrganizationId: ids.orgId,
      token: CREATOR_SESSION,
      expiresAt,
    },
    {
      id: createDenTypeId("session"),
      userId: ids.memberId,
      activeOrganizationId: ids.orgId,
      token: MEMBER_SESSION,
      expiresAt,
    },
    {
      id: createDenTypeId("session"),
      userId: ids.outsiderId,
      activeOrganizationId: ids.otherOrgId,
      token: OUTSIDER_SESSION,
      expiresAt,
    },
  ])

  await db.insert(WorkerTable).values([
    {
      id: ids.victimWorkerId,
      org_id: ids.orgId,
      created_by_user_id: ids.creatorId,
      name: "Creator cloud worker",
      destination: "cloud",
      status: "healthy",
    },
    {
      id: ids.memberWorkerId,
      org_id: ids.orgId,
      created_by_user_id: ids.memberId,
      name: "Member cloud worker",
      destination: "cloud",
      status: "healthy",
    },
  ])

  await db.insert(WorkerInstanceTable).values([
    {
      id: createDenTypeId("workerInstance"),
      worker_id: ids.victimWorkerId,
      provider: "test",
      url: workerBase,
      status: "healthy",
    },
    {
      id: createDenTypeId("workerInstance"),
      worker_id: ids.memberWorkerId,
      provider: "test",
      url: "http://127.0.0.1:9",
      status: "healthy",
    },
  ])

  await db.insert(WorkerTokenTable).values([
    { id: createDenTypeId("workerToken"), worker_id: ids.victimWorkerId, scope: "host", token: VICTIM_HOST_TOKEN },
    { id: createDenTypeId("workerToken"), worker_id: ids.victimWorkerId, scope: "client", token: VICTIM_CLIENT_TOKEN },
    { id: createDenTypeId("workerToken"), worker_id: ids.victimWorkerId, scope: "activity", token: "placeholder-victim-activity-token" },
    { id: createDenTypeId("workerToken"), worker_id: ids.memberWorkerId, scope: "host", token: MEMBER_HOST_TOKEN },
    { id: createDenTypeId("workerToken"), worker_id: ids.memberWorkerId, scope: "client", token: MEMBER_CLIENT_TOKEN },
    { id: createDenTypeId("workerToken"), worker_id: ids.memberWorkerId, scope: "activity", token: "placeholder-member-activity-token" },
  ])
}

async function cleanup() {
  if (!db || !ids) return
  const { inArray } = await import("@openwork-ee/den-db/drizzle")
  const {
    AuthSessionTable,
    AuthUserTable,
    MemberTable,
    OrganizationRoleTable,
    OrganizationTable,
    WorkerInstanceTable,
    WorkerTable,
    WorkerTokenTable,
  } = await import("@openwork-ee/den-db/schema")

  const workerIds = [ids.victimWorkerId, ids.memberWorkerId]
  const userIds = [ids.creatorId, ids.memberId, ids.outsiderId]
  const orgIds = [ids.orgId, ids.otherOrgId]

  await db.delete(WorkerTokenTable).where(inArray(WorkerTokenTable.worker_id, workerIds))
  await db.delete(WorkerInstanceTable).where(inArray(WorkerInstanceTable.worker_id, workerIds))
  await db.delete(WorkerTable).where(inArray(WorkerTable.id, workerIds))
  await db.delete(MemberTable).where(inArray(MemberTable.userId, userIds))
  await db.delete(OrganizationRoleTable).where(inArray(OrganizationRoleTable.organizationId, orgIds))
  await db.delete(AuthSessionTable).where(inArray(AuthSessionTable.userId, userIds))
  await db.delete(AuthUserTable).where(inArray(AuthUserTable.id, userIds))
  await db.delete(OrganizationTable).where(inArray(OrganizationTable.id, orgIds))
}

async function api(session: string, path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers)
  headers.set("authorization", `Bearer ${session}`)
  if (init?.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json")
  }
  return app.request(path, { ...init, headers })
}

async function readJson(response: Response) {
  const text = await response.text()
  return {
    text,
    body: text ? JSON.parse(text) as Record<string, unknown> : {},
  }
}

async function workerFetch(path: string, init?: RequestInit) {
  return fetch(`${workerBase}${path}`, init)
}

async function hostHeaderActsAsOwner(credential: string | null | undefined) {
  if (!credential) return false
  // GET /tokens is host-auth. requireHost accepts the host token header as owner scope.
  const response = await workerFetch("/tokens", {
    headers: { "x-openwork-host-token": credential },
  })
  return response.status === 200
}

function tokenValues(body: Record<string, unknown>) {
  const tokens = (body.tokens ?? {}) as TokenPayload["tokens"]
  return {
    owner: tokens?.owner ?? null,
    host: tokens?.host ?? null,
    client: tokens?.client ?? null,
  }
}

beforeAll(async () => {
  await bootWorkerServer()
  const dbModule = await import("../src/db.js")
  db = dbModule.db
  app = (await import("../src/app.js")).default as DenApp
  await seed()
}, 60_000)

afterAll(async () => {
  await cleanup().catch(() => undefined)
  if (stopServer) await stopServer()
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true })
  }
  delete process.env.OPENWORK_HOST_TOKEN
  delete process.env.OPENWORK_TOKEN
  delete process.env.OPENWORK_TOKEN_STORE
  delete process.env.OPENWORK_ENV_STORE
})

test("a member can list another member's worker in the active organization", async () => {
  const response = await api(MEMBER_SESSION, "/v1/workers?limit=20")
  expect(response.status).toBe(200)
  const { body } = await readJson(response)
  const workers = body.workers as Array<{ id: string; isMine: boolean; createdByUserId: string }>
  const victim = workers.find((worker) => worker.id === ids.victimWorkerId)
  const own = workers.find((worker) => worker.id === ids.memberWorkerId)
  expect(victim).toBeDefined()
  expect(victim?.isMine).toBe(false)
  expect(victim?.createdByUserId).toBe(ids.creatorId)
  expect(own?.isMine).toBe(true)
})

test("the creator still receives the host token, and that token is owner scope on the worker", async () => {
  const response = await api(CREATOR_SESSION, `/v1/workers/${ids.victimWorkerId}/tokens`, {
    method: "POST",
    body: JSON.stringify({}),
  })
  expect(response.status).toBe(200)
  const { body } = await readJson(response)
  const tokens = tokenValues(body)
  expect(tokens.owner).toBe(VICTIM_HOST_TOKEN)
  expect(tokens.host).toBe(VICTIM_HOST_TOKEN)
  expect(tokens.client).toBe(VICTIM_CLIENT_TOKEN)
  expect(await hostHeaderActsAsOwner(tokens.host)).toBe(true)

  const minted = await workerFetch("/tokens", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-openwork-host-token": tokens.host ?? "",
    },
    body: JSON.stringify({ scope: "owner", label: "placeholder-minted-owner" }),
  })
  expect(minted.status).toBe(201)
  const mintedBody = await minted.json() as { scope?: string }
  expect(mintedBody.scope).toBe("owner")

  const approval = await workerFetch("/approvals/placeholder-approval-id", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-openwork-host-token": tokens.host ?? "",
    },
    body: JSON.stringify({ reply: "allow" }),
  })
  expect(approval.status).toBe(404)

  const clientApproval = await workerFetch("/approvals/placeholder-approval-id", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${tokens.client}`,
    },
    body: JSON.stringify({ reply: "allow" }),
  })
  expect(clientApproval.status).toBe(401)

  const workspaceDir = rememberDir(mkdtempSync(join(tmpdir(), "openwork-created-workspace-")))
  const created = await workerFetch("/workspaces/local", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-openwork-host-token": tokens.host ?? "",
    },
    body: JSON.stringify({ folderPath: workspaceDir, name: "placeholder-workspace" }),
  })
  expect(created.status).toBe(201)
})

test("another organization member cannot obtain a host token the worker accepts as owner", async () => {
  const response = await api(MEMBER_SESSION, `/v1/workers/${ids.victimWorkerId}/tokens`, {
    method: "POST",
    body: JSON.stringify({}),
  })
  const { text, body } = await readJson(response)
  const tokens = tokenValues(body)

  expect(await hostHeaderActsAsOwner(tokens.owner)).toBe(false)
  expect(await hostHeaderActsAsOwner(tokens.host)).toBe(false)
  expect(await hostHeaderActsAsOwner(tokens.client)).toBe(false)
  expect(text.includes(VICTIM_HOST_TOKEN)).toBe(false)
  expect(text.includes(MEMBER_HOST_TOKEN)).toBe(false)
  expect(tokens.owner ?? null).toBeNull()
  expect(tokens.host ?? null).toBeNull()

  if (response.status === 200 && tokens.client) {
    expect(tokens.client).toBe(VICTIM_CLIENT_TOKEN)
  } else {
    expect(response.status).toBe(403)
    expect(body.error).toBe("forbidden")
  }

  const disclosedHost = tokens.host ?? tokens.owner
  const minted = await workerFetch("/tokens", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-openwork-host-token": disclosedHost ?? "placeholder-absent-token",
    },
    body: JSON.stringify({ scope: "owner", label: "placeholder-should-not-mint" }),
  })
  expect(minted.status).toBe(401)

  const approval = await workerFetch("/approvals/placeholder-approval-id", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-openwork-host-token": disclosedHost ?? "placeholder-absent-token",
    },
    body: JSON.stringify({ reply: "allow" }),
  })
  expect(approval.status).toBe(401)

  const workspaceDir = rememberDir(mkdtempSync(join(tmpdir(), "openwork-member-workspace-")))
  const created = await workerFetch("/workspaces/local", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-openwork-host-token": disclosedHost ?? "placeholder-absent-token",
    },
    body: JSON.stringify({ folderPath: workspaceDir, name: "placeholder-should-not-create" }),
  })
  expect(created.status).toBe(401)
})

test("a member requesting their own worker does not receive the other worker's host token", async () => {
  const response = await api(MEMBER_SESSION, `/v1/workers/${ids.memberWorkerId}/tokens`, {
    method: "POST",
    body: JSON.stringify({}),
  })
  expect(response.status).toBe(200)
  const { text, body } = await readJson(response)
  const tokens = tokenValues(body)
  expect(tokens.owner).toBe(MEMBER_HOST_TOKEN)
  expect(tokens.host).toBe(MEMBER_HOST_TOKEN)
  expect(tokens.client).toBe(MEMBER_CLIENT_TOKEN)
  expect(text.includes(VICTIM_HOST_TOKEN)).toBe(false)
  expect(await hostHeaderActsAsOwner(tokens.host)).toBe(false)
})

test("a user outside the organization cannot read the worker tokens", async () => {
  const response = await api(OUTSIDER_SESSION, `/v1/workers/${ids.victimWorkerId}/tokens`, {
    method: "POST",
    body: JSON.stringify({}),
  })
  expect(response.status).toBe(404)
  const { text } = await readJson(response)
  expect(text.includes(VICTIM_HOST_TOKEN)).toBe(false)
})

test("rename stays limited to the creating user", async () => {
  const response = await api(MEMBER_SESSION, `/v1/workers/${ids.victimWorkerId}`, {
    method: "PATCH",
    body: JSON.stringify({ name: "renamed-by-member" }),
  })
  expect(response.status).toBe(403)
})

test("a member cannot drive a host-authenticated runtime upgrade on another member's worker", async () => {
  const response = await api(MEMBER_SESSION, `/v1/workers/${ids.victimWorkerId}/runtime/upgrade`, {
    method: "POST",
    body: JSON.stringify({}),
  })
  const { body } = await readJson(response)
  expect(response.status).toBe(403)
  expect(body.error).toBe("forbidden")
})
