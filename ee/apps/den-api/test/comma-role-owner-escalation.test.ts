import { randomBytes } from "node:crypto"
import { beforeAll, expect, test } from "bun:test"
import { Hono } from "hono"

/**
 * Spec for the comma-separated custom role owner escalation.
 * These tests fail while a role name such as "helper,owner" can be stored and
 * then treated as the workspace owner. They pass once create, rename, and
 * member assignment reject that value before anything is written.
 */

function seedRequiredEnv() {
  process.env.DATABASE_URL = process.env.DATABASE_URL ?? "mysql://root:password@127.0.0.1:3306/openwork_test"
  process.env.DEN_DB_ENCRYPTION_KEY = process.env.DEN_DB_ENCRYPTION_KEY ?? "x".repeat(32)
  process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET ?? "y".repeat(32)
  process.env.BETTER_AUTH_URL = process.env.BETTER_AUTH_URL ?? "http://127.0.0.1:8790"
  process.env.CORS_ORIGINS = process.env.CORS_ORIGINS ?? "http://127.0.0.1:8790"
  process.env.DB_MODE = process.env.DB_MODE ?? "mysql"
}

seedRequiredEnv()

type DbModule = typeof import("../src/db.js")
type SchemaModule = typeof import("@openwork-ee/den-db/schema")
type DrizzleModule = typeof import("@openwork-ee/den-db/drizzle")
type TypeIdModule = typeof import("@openwork-ee/utils/typeid")
type OrgsModule = typeof import("../src/orgs.js")
type SessionModule = typeof import("../src/session.js")
type RoleRoutesModule = typeof import("../src/routes/org/roles.js")
type MemberRoutesModule = typeof import("../src/routes/org/members.js")
type CoreRoutesModule = typeof import("../src/routes/org/core.js")
type InvitationRoutesModule = typeof import("../src/routes/org/invitations.js")
type ApiKeyRoutesModule = typeof import("../src/routes/org/api-keys.js")

let db: DbModule["db"]
let schema: SchemaModule
let drizzle: DrizzleModule
let createDenTypeId: TypeIdModule["createDenTypeId"]
let roleIncludesOwner: OrgsModule["roleIncludesOwner"]
let app: Hono

beforeAll(async () => {
  seedRequiredEnv()
  const dbModule = await import("../src/db.js")
  schema = await import("@openwork-ee/den-db/schema")
  drizzle = await import("@openwork-ee/den-db/drizzle")
  const typeIdModule = await import("@openwork-ee/utils/typeid")
  const orgsModule = await import("../src/orgs.js")
  const sessionModule: SessionModule = await import("../src/session.js")
  const roleRoutes: RoleRoutesModule = await import("../src/routes/org/roles.js")
  const memberRoutes: MemberRoutesModule = await import("../src/routes/org/members.js")
  const coreRoutes: CoreRoutesModule = await import("../src/routes/org/core.js")
  const invitationRoutes: InvitationRoutesModule = await import("../src/routes/org/invitations.js")
  const apiKeyRoutes: ApiKeyRoutesModule = await import("../src/routes/org/api-keys.js")

  db = dbModule.db
  createDenTypeId = typeIdModule.createDenTypeId
  roleIncludesOwner = orgsModule.roleIncludesOwner

  app = new Hono()
  app.use("*", sessionModule.sessionMiddleware)
  roleRoutes.registerOrgRoleRoutes(app as never)
  memberRoutes.registerOrgMemberRoutes(app as never)
  coreRoutes.registerOrgCoreRoutes(app as never)
  invitationRoutes.registerOrgInvitationRoutes(app as never)
  apiKeyRoutes.registerOrgApiKeyRoutes(app as never)
})

function sessionToken() {
  return `session-${randomBytes(16).toString("hex")}`
}

async function seedWorkspace(label: string) {
  const organizationId = createDenTypeId("organization")
  const ownerUserId = createDenTypeId("user")
  const memberUserId = createDenTypeId("user")
  const ownerMemberId = createDenTypeId("member")
  const targetMemberId = createDenTypeId("member")
  const ownerToken = sessionToken()
  const memberToken = sessionToken()
  const slug = `ws-${label}-${randomBytes(4).toString("hex")}`
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000)

  await db.insert(schema.OrganizationTable).values({
    id: organizationId,
    name: `Workspace ${label}`,
    slug,
  })
  await db.insert(schema.AuthUserTable).values([
    {
      id: ownerUserId,
      name: "Workspace Owner",
      email: `owner-${slug}@example.com`,
      emailVerified: true,
    },
    {
      id: memberUserId,
      name: "Target Member",
      email: `member-${slug}@example.com`,
      emailVerified: true,
    },
  ])
  await db.insert(schema.MemberTable).values([
    {
      id: ownerMemberId,
      organizationId,
      userId: ownerUserId,
      role: "owner",
    },
    {
      id: targetMemberId,
      organizationId,
      userId: memberUserId,
      role: "member",
    },
  ])
  await db.insert(schema.AuthSessionTable).values([
    {
      id: createDenTypeId("session"),
      userId: ownerUserId,
      activeOrganizationId: organizationId,
      token: ownerToken,
      expiresAt,
    },
    {
      id: createDenTypeId("session"),
      userId: memberUserId,
      activeOrganizationId: organizationId,
      token: memberToken,
      expiresAt,
    },
  ])

  return {
    organizationId,
    ownerUserId,
    memberUserId,
    ownerMemberId,
    targetMemberId,
    ownerToken,
    memberToken,
    slug,
    ownerEmail: `owner-${slug}@example.com`,
    memberEmail: `member-${slug}@example.com`,
  }
}

async function requestJson(token: string, path: string, init?: RequestInit) {
  const headers = new Headers(init?.headers)
  headers.set("authorization", `Bearer ${token}`)
  if (init?.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json")
  }
  const response = await app.request(`http://den.local${path}`, {
    ...init,
    headers,
  })
  const text = await response.text()
  let body: any = null
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = { raw: text }
    }
  }
  return { response, body }
}

async function roleRows(organizationId: string, roleName: string) {
  return db
    .select({ id: schema.OrganizationRoleTable.id, role: schema.OrganizationRoleTable.role })
    .from(schema.OrganizationRoleTable)
    .where(drizzle.and(
      drizzle.eq(schema.OrganizationRoleTable.organizationId, organizationId),
      drizzle.eq(schema.OrganizationRoleTable.role, roleName),
    ))
}

async function memberRole(memberId: string) {
  const rows = await db
    .select({ role: schema.MemberTable.role })
    .from(schema.MemberTable)
    .where(drizzle.eq(schema.MemberTable.id, memberId as never))
    .limit(1)
  return rows[0]?.role ?? null
}

async function invitationRole(invitationId: string) {
  const rows = await db
    .select({ role: schema.InvitationTable.role })
    .from(schema.InvitationTable)
    .where(drizzle.eq(schema.InvitationTable.id, invitationId as never))
    .limit(1)
  return rows[0]?.role ?? null
}

async function organizationName(organizationId: string) {
  const rows = await db
    .select({ name: schema.OrganizationTable.name })
    .from(schema.OrganizationTable)
    .where(drizzle.eq(schema.OrganizationTable.id, organizationId))
    .limit(1)
  return rows[0]?.name ?? null
}

const rejectedRoleNames = [
  "owner",
  "Owner",
  " owner ",
  "helper,owner",
  "Helper,Owner",
  "  helper,owner  ",
  "owner,helper",
  ",owner",
  "owner,",
  "helper,owner,admin",
  "helper,admin",
  "helper, owner",
]

test("custom role create rejects comma-split and owner names before inserting a row", async () => {
  const workspace = await seedWorkspace("create")

  for (const roleName of rejectedRoleNames) {
    const { response, body } = await requestJson(workspace.ownerToken, "/v1/roles", {
      method: "POST",
      body: JSON.stringify({ roleName, permission: { workspace: ["read"] } }),
    })
    const stored = await roleRows(workspace.organizationId, roleName.trim().toLowerCase().replace(/\s+/g, "-"))
    expect({
      roleName,
      status: response.status,
      error: body?.error ?? null,
      storedRoles: stored.map((row) => row.role),
    }).toEqual({
      roleName,
      status: 400,
      error: "invalid_role",
      storedRoles: [],
    })
  }

  const outsider = await requestJson(workspace.memberToken, "/v1/roles", {
    method: "POST",
    body: JSON.stringify({ roleName: "qa-reviewer", permission: { workspace: ["read"] } }),
  })
  expect(outsider.response.status).toBe(403)
  expect(await roleRows(workspace.organizationId, "qa-reviewer")).toEqual([])
})

test("renaming a role into a comma-bearing name does not rewrite members or invitations", async () => {
  const workspace = await seedWorkspace("rename")
  const created = await requestJson(workspace.ownerToken, "/v1/roles", {
    method: "POST",
    body: JSON.stringify({ roleName: "qa-reviewer", permission: { workspace: ["read"] } }),
  })
  expect(created.response.status).toBe(201)

  const role = (await roleRows(workspace.organizationId, "qa-reviewer"))[0]
  expect(role?.id).toBeTruthy()

  await db.update(schema.MemberTable)
    .set({ role: "qa-reviewer" })
    .where(drizzle.eq(schema.MemberTable.id, workspace.targetMemberId))
  const invitationId = createDenTypeId("invitation")
  await db.insert(schema.InvitationTable).values({
    id: invitationId,
    organizationId: workspace.organizationId,
    email: `invitee-${workspace.slug}@example.com`,
    role: "qa-reviewer",
    status: "pending",
    inviterId: workspace.ownerUserId,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  })

  for (const roleName of ["helper,owner", "Helper,Owner", "helper,admin", "owner,helper"]) {
    const { response, body } = await requestJson(workspace.ownerToken, `/v1/roles/${role!.id}`, {
      method: "PATCH",
      body: JSON.stringify({ roleName }),
    })
    expect({
      roleName,
      status: response.status,
      error: body?.error ?? null,
      storedRole: (await roleRows(workspace.organizationId, "qa-reviewer")).map((row) => row.role),
      rewritten: await roleRows(workspace.organizationId, roleName.trim().toLowerCase().replace(/\s+/g, "-")),
      memberRole: await memberRole(workspace.targetMemberId),
      invitationRole: await invitationRole(invitationId),
      memberGrantsOwner: roleIncludesOwner(await memberRole(workspace.targetMemberId) ?? ""),
    }).toEqual({
      roleName,
      status: 400,
      error: "invalid_role",
      storedRole: ["qa-reviewer"],
      rewritten: [],
      memberRole: "qa-reviewer",
      invitationRole: "qa-reviewer",
      memberGrantsOwner: false,
    })
  }

  const removed = await requestJson(workspace.ownerToken, `/v1/members/${workspace.targetMemberId}`, {
    method: "DELETE",
  })
  expect(removed.response.status).toBe(204)
  expect(await memberRole(workspace.targetMemberId)).toBeNull()
})

test("assigning a stored comma-bearing role does not grant owner or block later removal", async () => {
  const workspace = await seedWorkspace("assign")
  const hostileRoleId = createDenTypeId("organizationRole")
  await db.insert(schema.OrganizationRoleTable).values({
    id: hostileRoleId,
    organizationId: workspace.organizationId,
    role: "helper,owner",
    permission: JSON.stringify({ workspace: ["read"] }),
  })
  await db.insert(schema.OrganizationRoleTable).values({
    id: createDenTypeId("organizationRole"),
    organizationId: workspace.organizationId,
    role: "helper,admin",
    permission: JSON.stringify({ workspace: ["read"] }),
  })

  for (const roleName of ["helper,owner", "Helper,Owner", "helper,admin", "owner"]) {
    if (roleName === "owner") {
      await db.insert(schema.OrganizationRoleTable).values({
        id: createDenTypeId("organizationRole"),
        organizationId: workspace.organizationId,
        role: "owner",
        permission: JSON.stringify({ workspace: ["read"] }),
      }).onDuplicateKeyUpdate({
        set: { permission: JSON.stringify({ workspace: ["read"] }) },
      })
    }

    const { response, body } = await requestJson(workspace.ownerToken, `/v1/members/${workspace.targetMemberId}/role`, {
      method: "POST",
      body: JSON.stringify({ role: roleName }),
    })
    const storedRole = await memberRole(workspace.targetMemberId)
    expect({
      roleName,
      status: response.status,
      error: body?.error ?? null,
      storedRole,
      grantsOwner: roleIncludesOwner(storedRole ?? ""),
    }).toEqual({
      roleName,
      status: 400,
      error: expect.any(String),
      storedRole: "member",
      grantsOwner: false,
    })
    expect(["invalid_role", "owner_role_locked"]).toContain(body?.error)
  }

  const context = await requestJson(workspace.memberToken, "/v1/org", { method: "GET" })
  expect(context.response.status).toBe(200)
  expect(context.body?.currentMember?.isOwner).toBe(false)
  expect(context.body?.currentMember?.role).toBe("member")

  const orgUpdate = await requestJson(workspace.memberToken, "/v1/org", {
    method: "PATCH",
    body: JSON.stringify({ name: "Taken Over Workspace" }),
  })
  expect(orgUpdate.response.status).toBe(403)
  expect(await organizationName(workspace.organizationId)).toBe("Workspace assign")

  const invitations = await requestJson(workspace.memberToken, "/v1/invitations", {
    method: "POST",
    body: JSON.stringify({ email: `new-${workspace.slug}@example.com`, role: "member" }),
  })
  expect(invitations.response.status).toBe(403)
  const pendingInvites = await db
    .select({ id: schema.InvitationTable.id })
    .from(schema.InvitationTable)
    .where(drizzle.eq(schema.InvitationTable.organizationId, workspace.organizationId))
  expect(pendingInvites).toEqual([])

  const apiKeys = await requestJson(workspace.memberToken, "/v1/api-keys", { method: "GET" })
  expect(apiKeys.response.status).toBe(403)

  const removed = await requestJson(workspace.ownerToken, `/v1/members/${workspace.targetMemberId}`, {
    method: "DELETE",
  })
  expect(removed.response.status).toBe(204)
  expect(await memberRole(workspace.targetMemberId)).toBeNull()

  const ownerDelete = await requestJson(workspace.ownerToken, `/v1/members/${workspace.ownerMemberId}`, {
    method: "DELETE",
  })
  expect(ownerDelete.response.status).toBe(400)
  expect(ownerDelete.body?.error).toBe("owner_role_locked")
  expect(await memberRole(workspace.ownerMemberId)).toBe("owner")
})

test("the dashboard role flow cannot turn another member into an unremovable owner", async () => {
  const workspace = await seedWorkspace("flow")

  const created = await requestJson(workspace.ownerToken, "/v1/roles", {
    method: "POST",
    body: JSON.stringify({
      roleName: "helper,owner",
      permission: { workspace: ["read"] },
    }),
  })
  const createdRows = await roleRows(workspace.organizationId, "helper,owner")
  expect({
    status: created.response.status,
    error: created.body?.error ?? null,
    storedRoles: createdRows.map((row) => row.role),
  }).toEqual({
    status: 400,
    error: "invalid_role",
    storedRoles: [],
  })

  const assigned = await requestJson(workspace.ownerToken, `/v1/members/${workspace.targetMemberId}/role`, {
    method: "POST",
    body: JSON.stringify({ role: "helper,owner" }),
  })
  const storedRole = await memberRole(workspace.targetMemberId)
  expect({
    status: assigned.response.status,
    error: assigned.body?.error ?? null,
    storedRole,
    grantsOwner: roleIncludesOwner(storedRole ?? ""),
  }).toEqual({
    status: 400,
    error: expect.any(String),
    storedRole: "member",
    grantsOwner: false,
  })

  const context = await requestJson(workspace.memberToken, "/v1/org", { method: "GET" })
  expect(context.body?.currentMember?.isOwner).toBe(false)

  const orgUpdate = await requestJson(workspace.memberToken, "/v1/org", {
    method: "PATCH",
    body: JSON.stringify({ allowedEmailDomains: ["attacker.example"] }),
  })
  expect(orgUpdate.response.status).toBe(403)

  const changed = await requestJson(workspace.ownerToken, `/v1/members/${workspace.targetMemberId}/role`, {
    method: "POST",
    body: JSON.stringify({ role: "member" }),
  })
  expect(changed.response.status).toBe(200)
  expect(await memberRole(workspace.targetMemberId)).toBe("member")

  const removed = await requestJson(workspace.ownerToken, `/v1/members/${workspace.targetMemberId}`, {
    method: "DELETE",
  })
  expect(removed.response.status).toBe(204)
  expect(await memberRole(workspace.targetMemberId)).toBeNull()
})

test("a single-token custom role can be created and assigned without becoming owner", async () => {
  const workspace = await seedWorkspace("safe")
  const created = await requestJson(workspace.ownerToken, "/v1/roles", {
    method: "POST",
    body: JSON.stringify({ roleName: "owner-helper", permission: { workspace: ["read"] } }),
  })
  expect(created.response.status).toBe(201)

  const assigned = await requestJson(workspace.ownerToken, `/v1/members/${workspace.targetMemberId}/role`, {
    method: "POST",
    body: JSON.stringify({ role: "owner-helper" }),
  })
  expect(assigned.response.status).toBe(200)
  expect(await memberRole(workspace.targetMemberId)).toBe("owner-helper")

  const context = await requestJson(workspace.memberToken, "/v1/org", { method: "GET" })
  expect(context.response.status).toBe(200)
  expect(context.body?.currentMember?.isOwner).toBe(false)
  expect(context.body?.members?.find((member: { id: string }) => member.id === workspace.targetMemberId)?.isOwner).toBe(false)

  const removed = await requestJson(workspace.ownerToken, `/v1/members/${workspace.targetMemberId}`, {
    method: "DELETE",
  })
  expect(removed.response.status).toBe(204)
})

test("accepting an invitation does not copy a comma-bearing role string onto the member", async () => {
  const workspace = await seedWorkspace("invite")
  const inviteeUserId = createDenTypeId("user")
  const inviteeEmail = `invitee-${workspace.slug}@example.com`
  const inviteeToken = sessionToken()
  await db.insert(schema.AuthUserTable).values({
    id: inviteeUserId,
    name: "Invitee",
    email: inviteeEmail,
    emailVerified: true,
  })
  await db.insert(schema.AuthSessionTable).values({
    id: createDenTypeId("session"),
    userId: inviteeUserId,
    token: inviteeToken,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  })
  await db.insert(schema.OrganizationRoleTable).values({
    id: createDenTypeId("organizationRole"),
    organizationId: workspace.organizationId,
    role: "helper,owner",
    permission: JSON.stringify({ workspace: ["read"] }),
  })
  const invitationId = createDenTypeId("invitation")
  await db.insert(schema.InvitationTable).values({
    id: invitationId,
    organizationId: workspace.organizationId,
    email: inviteeEmail,
    role: "helper,owner",
    status: "pending",
    inviterId: workspace.ownerUserId,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  })

  const accepted = await requestJson(inviteeToken, "/v1/orgs/invitations/accept", {
    method: "POST",
    body: JSON.stringify({ id: invitationId }),
  })
  expect(accepted.response.status).toBe(200)

  const rows = await db
    .select({ role: schema.MemberTable.role })
    .from(schema.MemberTable)
    .where(drizzle.and(
      drizzle.eq(schema.MemberTable.organizationId, workspace.organizationId),
      drizzle.eq(schema.MemberTable.userId, inviteeUserId),
    ))
    .limit(1)
  expect(rows[0]?.role).toBe("member")
  expect(roleIncludesOwner(rows[0]?.role ?? "")).toBe(false)

  const context = await requestJson(inviteeToken, "/v1/org", { method: "GET" })
  expect(context.response.status).toBe(200)
  expect(context.body?.currentMember?.isOwner).toBe(false)
  expect(context.body?.currentMember?.role).toBe("member")
})
