import assert from "node:assert/strict"
import { randomBytes } from "node:crypto"
import { after, before, test } from "node:test"
import { eq } from "@openwork-ee/den-db/drizzle"
import { AuthUserTable } from "@openwork-ee/den-db/schema"
import { DEN_API_KEY_HEADER } from "../src/api-keys.js"
import app from "../src/app.js"
import { auth } from "../src/auth.js"
import { db } from "../src/db.js"

const origin = process.env.BETTER_AUTH_URL ?? "http://127.0.0.1:8790"
const placeholderPassword = "placeholder-password"
const runId = randomBytes(4).toString("hex")
const ownerEmail = `owner-${runId}@example.test`
const memberEmail = `member-${runId}@example.test`
const forwardedFor = `198.51.100.${runId.charCodeAt(0) % 200}`

type JsonRecord = Record<string, unknown>

let ownerCookie = ""
let memberCookie = ""
let organizationId = ""
let membershipId = ""
let memberUserId = ""

function requireEnv(name: string) {
  const value = process.env[name]
  if (!value) {
    throw new Error(`${name} must be set before running this test`)
  }
  return value
}

function headers(init: Record<string, string> = {}) {
  return {
    origin,
    "content-type": "application/json",
    "x-forwarded-for": forwardedFor,
    ...init,
  }
}

async function readJson(response: Response): Promise<JsonRecord> {
  const text = await response.text()
  if (!text) {
    return {}
  }
  return JSON.parse(text) as JsonRecord
}

function cookieHeader(response: Response) {
  const cookies = response.headers.getSetCookie().map((line) => line.split(";")[0]).filter(Boolean)
  assert.ok(cookies.length > 0, `expected a session cookie, received status ${response.status}`)
  return cookies.join("; ")
}

async function signUp(email: string, name: string) {
  const response = await app.request("http://den.local/api/auth/sign-up/email", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      email,
      name,
      password: placeholderPassword,
    }),
  })
  const body = await readJson(response)
  assert.equal(response.status, 200, `sign-up failed for ${email}: ${JSON.stringify(body)}`)
  await db.update(AuthUserTable).set({ emailVerified: true }).where(eq(AuthUserTable.email, email))
}

async function signIn(email: string) {
  const response = await app.request("http://den.local/api/auth/sign-in/email", {
    method: "POST",
    headers: headers(),
    body: JSON.stringify({
      email,
      password: placeholderPassword,
    }),
  })
  const body = await readJson(response)
  assert.equal(response.status, 200, `sign-in failed for ${email}: ${JSON.stringify(body)}`)
  return cookieHeader(response)
}

async function authedJson(path: string, cookie: string, method = "GET", body?: unknown) {
  const response = await app.request(`http://den.local${path}`, {
    method,
    headers: headers(cookie ? { cookie } : {}),
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { response, body: await readJson(response) }
}

function organizationMetadata() {
  return {
    organizationId,
    orgMembershipId: membershipId,
    issuedByUserId: memberUserId,
    issuedByOrgMembershipId: membershipId,
  }
}

async function workspaceAccessWithKey(key: string) {
  const response = await app.request("http://den.local/v1/org", {
    method: "GET",
    headers: headers({ [DEN_API_KEY_HEADER]: key }),
  })
  return { response, body: await readJson(response) }
}

function assertMemberKeyDoesNotAuthorizeWorkspace(input: {
  status: number
  key: unknown
  workspaceStatus: number
  workspaceRole: unknown
  listedKeyIds: string[]
  createdKeyId: unknown
}) {
  const minted = input.status < 400 && typeof input.key === "string" && input.key.length > 0
  if (!minted) {
    assert.ok(input.status >= 400)
    return
  }

  assert.notEqual(
    input.workspaceStatus,
    200,
    `member-minted key was accepted as workspace role ${String(input.workspaceRole)}`,
  )
  assert.equal(
    input.listedKeyIds.includes(String(input.createdKeyId)),
    false,
    "member-minted key was recorded as an organization API key",
  )
}

before(async () => {
  requireEnv("DATABASE_URL")
  requireEnv("DEN_DB_ENCRYPTION_KEY")
  requireEnv("BETTER_AUTH_SECRET")

  await signUp(ownerEmail, "Workspace Owner")
  ownerCookie = await signIn(ownerEmail)

  const createdOrg = await authedJson("/v1/org", ownerCookie, "POST", { name: `Workspace ${runId}` })
  assert.equal(createdOrg.response.status, 201, JSON.stringify(createdOrg.body))
  const organization = createdOrg.body.organization as JsonRecord | undefined
  assert.equal(typeof organization?.id, "string")
  organizationId = organization.id as string

  await signUp(memberEmail, "Workspace Member")
  memberCookie = await signIn(memberEmail)

  const invitation = await authedJson("/v1/invitations", ownerCookie, "POST", {
    email: memberEmail,
    role: "member",
  })
  assert.equal(invitation.response.status, 201, JSON.stringify(invitation.body))
  assert.equal(typeof invitation.body.invitationId, "string")

  const accepted = await authedJson("/v1/orgs/invitations/accept", memberCookie, "POST", {
    id: invitation.body.invitationId,
  })
  assert.equal(accepted.response.status, 200, JSON.stringify(accepted.body))

  const me = await authedJson("/v1/me", memberCookie)
  assert.equal(me.response.status, 200, JSON.stringify(me.body))
  const user = me.body.user as JsonRecord | undefined
  assert.equal(typeof user?.id, "string")
  memberUserId = user.id as string

  const orgs = await authedJson("/v1/me/orgs", memberCookie)
  assert.equal(orgs.response.status, 200, JSON.stringify(orgs.body))
  const listed = orgs.body.orgs as JsonRecord[] | undefined
  const membership = listed?.find((org) => org.id === organizationId)
  assert.equal(typeof membership?.membershipId, "string")
  membershipId = membership.membershipId as string
})

after(async () => {
  await auth.$context.then(async (context) => {
    const adapter = context.adapter
    if (adapter && "close" in adapter && typeof adapter.close === "function") {
      await adapter.close()
    }
  }).catch(() => undefined)
})

test("the organization API key route rejects a regular member", async () => {
  const created = await authedJson("/v1/api-keys", memberCookie, "POST", { name: "member-official" })
  assert.equal(created.response.status, 403)
  assert.equal(created.body.error, "forbidden")
})

test("a regular member cannot mint an organization API key through the auth plugin create route", async () => {
  const created = await authedJson("/api/auth/api-key/create", memberCookie, "POST", {
    name: "member-plugin",
    metadata: organizationMetadata(),
  })

  const key = created.body.key
  const workspace = typeof key === "string" ? await workspaceAccessWithKey(key) : null
  const listed = await authedJson("/v1/api-keys", ownerCookie)
  const apiKeys = Array.isArray(listed.body.apiKeys) ? listed.body.apiKeys as JsonRecord[] : []

  assertMemberKeyDoesNotAuthorizeWorkspace({
    status: created.response.status,
    key,
    workspaceStatus: workspace?.response.status ?? 0,
    workspaceRole: (workspace?.body.currentMember as JsonRecord | undefined)?.role,
    listedKeyIds: apiKeys.map((apiKey) => String(apiKey.id)),
    createdKeyId: created.body.id,
  })
})

test("a regular member cannot attach organization metadata through the auth plugin update route", async () => {
  const personal = await auth.api.createApiKey({
    body: {
      name: "member-personal",
      userId: memberUserId,
    },
  })

  const updated = await authedJson("/api/auth/api-key/update", memberCookie, "POST", {
    keyId: personal.id,
    metadata: organizationMetadata(),
  })
  const workspace = await workspaceAccessWithKey(personal.key)
  const listed = await authedJson("/v1/api-keys", ownerCookie)
  const apiKeys = Array.isArray(listed.body.apiKeys) ? listed.body.apiKeys as JsonRecord[] : []

  assertMemberKeyDoesNotAuthorizeWorkspace({
    status: updated.response.status,
    key: updated.response.status < 400 ? personal.key : null,
    workspaceStatus: workspace.response.status,
    workspaceRole: (workspace.body.currentMember as JsonRecord | undefined)?.role,
    listedKeyIds: apiKeys.map((apiKey) => String(apiKey.id)),
    createdKeyId: personal.id,
  })
})
