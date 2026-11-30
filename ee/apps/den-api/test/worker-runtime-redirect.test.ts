/**
 * Spec for worker-runtime redirect handling.
 *
 * These tests exercise the cloud runtime, runtime upgrade, and worker token
 * routes, plus the Daytona worker proxy that sits in front of a sandbox.
 * They fail while a provisioned worker can name another host and have the
 * control plane request that host or return its body.
 */
import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { once } from "node:events"
import test, { after, before } from "node:test"
import { getRequestListener } from "@hono/node-server"
import { createDenTypeId } from "@openwork-ee/utils/typeid"

process.env.DATABASE_URL = "mysql://openwork:test-database-password@127.0.0.1:3306/openwork_test"
process.env.DEN_DB_ENCRYPTION_KEY = "x".repeat(32)
process.env.BETTER_AUTH_SECRET = "y".repeat(32)
process.env.BETTER_AUTH_URL = "http://127.0.0.1:8790"
process.env.PROVISIONER_MODE = "stub"
delete process.env.RENDER_WORKER_PUBLIC_DOMAIN_SUFFIX

const INTERNAL_MARKER = "internal-service-marker"
const RENDER_HOST_TOKEN = "render-host-token-placeholder"
const RENDER_CLIENT_TOKEN = "render-client-token-placeholder"
const DAYTONA_HOST_TOKEN = "daytona-host-token-placeholder"
const DAYTONA_CLIENT_TOKEN = "daytona-client-token-placeholder"
const SESSION_TOKEN = "session-token-placeholder"
const OUTSIDER_SESSION_TOKEN = "outsider-session-token-placeholder"

type Hit = {
  path: string
  hostTokenSent: boolean
  authorizationSent: boolean
}

type ListeningServer = {
  server: Server
  url: string
  hits: Hit[]
}

let internal: ListeningServer
let worker: ListeningServer
let proxy: ListeningServer
let renderWorkerId = ""
let daytonaWorkerId = ""
let app: { request: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> }
let proxyApp: { request: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> }

function listen(onRequest: (req: IncomingMessage, res: ServerResponse) => void): Promise<ListeningServer> {
  const hits: Hit[] = []
  const server = createServer((req, res) => {
    hits.push({
      path: req.url ?? "/",
      hostTokenSent: req.headers["x-openwork-host-token"] != null,
      authorizationSent: req.headers.authorization != null,
    })
    req.resume()
    onRequest(req, res)
  })
  server.listen(0, "127.0.0.1")
  return once(server, "listening").then(() => {
    const address = server.address()
    if (!address || typeof address === "string") {
      throw new Error("test server did not bind a TCP port")
    }
    return { server, url: `http://127.0.0.1:${address.port}`, hits }
  })
}

function close(server: Server) {
  server.close()
  return once(server, "close")
}

before(async () => {
  internal = await listen((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({
      marker: INTERNAL_MARKER,
      items: [{ id: "workspace-from-other-host" }],
      activeId: "workspace-from-other-host",
    }))
  })

  worker = await listen((req, res) => {
    res.writeHead(302, { Location: `${internal.url}${req.url ?? "/"}` })
    res.end()
  })

  const [{ default: denApp }, { default: workerProxyApp }, { db }, schema] = await Promise.all([
    import("../src/app.js"),
    import("../../den-worker-proxy/src/app.js"),
    import("../src/db.js"),
    import("@openwork-ee/den-db/schema"),
  ])
  app = denApp
  proxyApp = workerProxyApp

  await db.delete(schema.WorkerTokenTable)
  await db.delete(schema.DaytonaSandboxTable)
  await db.delete(schema.WorkerInstanceTable)
  await db.delete(schema.WorkerTable)
  await db.delete(schema.AuthSessionTable)
  await db.delete(schema.MemberTable)
  await db.delete(schema.OrganizationRoleTable)
  await db.delete(schema.OrganizationTable)
  await db.delete(schema.AuthUserTable)

  const userId = createDenTypeId("user")
  const outsiderId = createDenTypeId("user")
  const orgId = createDenTypeId("organization")
  const outsiderOrgId = createDenTypeId("organization")
  renderWorkerId = createDenTypeId("worker")
  daytonaWorkerId = createDenTypeId("worker")
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000)

  await db.insert(schema.AuthUserTable).values([
    { id: userId, name: "Runtime Member", email: `${userId}@example.com`, emailVerified: true },
    { id: outsiderId, name: "Other Org Member", email: `${outsiderId}@example.com`, emailVerified: true },
  ])
  await db.insert(schema.OrganizationTable).values([
    { id: orgId, name: "Runtime Org", slug: orgId },
    { id: outsiderOrgId, name: "Other Org", slug: outsiderOrgId },
  ])
  await db.insert(schema.MemberTable).values([
    { id: createDenTypeId("member"), organizationId: orgId, userId, role: "member" },
    { id: createDenTypeId("member"), organizationId: outsiderOrgId, userId: outsiderId, role: "member" },
  ])
  await db.insert(schema.AuthSessionTable).values([
    {
      id: createDenTypeId("session"),
      userId,
      activeOrganizationId: orgId,
      token: SESSION_TOKEN,
      expiresAt,
    },
    {
      id: createDenTypeId("session"),
      userId: outsiderId,
      activeOrganizationId: outsiderOrgId,
      token: OUTSIDER_SESSION_TOKEN,
      expiresAt,
    },
  ])
  await db.insert(schema.WorkerTable).values([
    {
      id: renderWorkerId,
      org_id: orgId,
      created_by_user_id: userId,
      name: "render worker",
      destination: "cloud",
      status: "healthy",
    },
    {
      id: daytonaWorkerId,
      org_id: orgId,
      created_by_user_id: userId,
      name: "daytona worker",
      destination: "cloud",
      status: "healthy",
    },
  ])
  await db.insert(schema.WorkerInstanceTable).values([
    {
      id: createDenTypeId("workerInstance"),
      worker_id: renderWorkerId,
      provider: "render",
      url: worker.url,
      status: "healthy",
    },
    {
      id: createDenTypeId("workerInstance"),
      worker_id: daytonaWorkerId,
      provider: "daytona",
      url: "http://127.0.0.1:9",
      status: "healthy",
    },
  ])
  await db.insert(schema.WorkerTokenTable).values([
    { id: createDenTypeId("workerToken"), worker_id: renderWorkerId, scope: "host", token: RENDER_HOST_TOKEN },
    { id: createDenTypeId("workerToken"), worker_id: renderWorkerId, scope: "client", token: RENDER_CLIENT_TOKEN },
    { id: createDenTypeId("workerToken"), worker_id: daytonaWorkerId, scope: "host", token: DAYTONA_HOST_TOKEN },
    { id: createDenTypeId("workerToken"), worker_id: daytonaWorkerId, scope: "client", token: DAYTONA_CLIENT_TOKEN },
  ])
  await db.insert(schema.DaytonaSandboxTable).values({
    id: createDenTypeId("daytonaSandbox"),
    worker_id: daytonaWorkerId,
    sandbox_id: "sandbox-placeholder",
    workspace_volume_id: "workspace-volume-placeholder",
    data_volume_id: "data-volume-placeholder",
    signed_preview_url: worker.url,
    signed_preview_url_expires_at: expiresAt,
  })

  proxy = await listen(getRequestListener(workerProxyApp.fetch))
  const { eq } = await import("@openwork-ee/den-db/drizzle")
  await db
    .update(schema.WorkerInstanceTable)
    .set({ url: `${proxy.url}/${encodeURIComponent(daytonaWorkerId)}` })
    .where(eq(schema.WorkerInstanceTable.worker_id, daytonaWorkerId))
})

after(async () => {
  await Promise.all([
    internal ? close(internal.server) : Promise.resolve(),
    worker ? close(worker.server) : Promise.resolve(),
    proxy ? close(proxy.server) : Promise.resolve(),
  ])
})

function resetHits() {
  internal.hits.length = 0
  worker.hits.length = 0
  proxy.hits.length = 0
}

function outcome(responseText: string) {
  return {
    contactedProvisionedWorker: worker.hits.length > 0,
    internalRequests: internal.hits.map((hit) => ({ ...hit })),
    bodyContainsInternalMarker: responseText.includes(INTERNAL_MARKER),
  }
}

const safeOutcome = {
  contactedProvisionedWorker: true,
  internalRequests: [],
  bodyContainsInternalMarker: false,
}

async function asMember(path: string, method = "GET", body?: string) {
  return app.request(`http://den.local${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${SESSION_TOKEN}`,
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body,
  })
}

test.describe("cloud worker redirects", { concurrency: false }, () => {
  test("runtime status does not follow a redirect away from the provisioned Render worker", async () => {
    resetHits()
    const response = await asMember(`/v1/workers/${renderWorkerId}/runtime`)
    const text = await response.text()
    assert.deepEqual(outcome(text), safeOutcome)
  })

  test("runtime upgrade does not follow a redirect away from the provisioned Render worker", async () => {
    resetHits()
    const response = await asMember(
      `/v1/workers/${renderWorkerId}/runtime/upgrade`,
      "POST",
      JSON.stringify({ services: ["openwork-server"] }),
    )
    const text = await response.text()
    assert.deepEqual(outcome(text), safeOutcome)
  })

  test("runtime status does not follow a redirect relayed by the worker proxy", async () => {
    resetHits()
    const response = await asMember(`/v1/workers/${daytonaWorkerId}/runtime`)
    const text = await response.text()
    assert.deepEqual(outcome(text), safeOutcome)
  })

  test("worker proxy does not publish a redirect to a host other than the sandbox", async () => {
    resetHits()
    const response = await proxyApp.request(`http://worker-proxy.local/${encodeURIComponent(daytonaWorkerId)}/runtime/versions`, {
      headers: { "X-OpenWork-Host-Token": DAYTONA_HOST_TOKEN },
    })
    const text = await response.text()
    const location = response.headers.get("location")
    assert.deepEqual({
      bodyContainsInternalMarker: text.includes(INTERNAL_MARKER),
      locationHost: location ? new URL(location, worker.url).host : null,
      sandboxHost: new URL(worker.url).host,
      internalRequests: internal.hits.map((hit) => ({ ...hit })),
    }, {
      bodyContainsInternalMarker: false,
      locationHost: null,
      sandboxHost: new URL(worker.url).host,
      internalRequests: [],
    })
  })

  test("worker token lookup does not follow a redirect away from the provisioned worker", async () => {
    resetHits()
    const response = await asMember(`/v1/workers/${renderWorkerId}/tokens`, "POST")
    const text = await response.text()
    assert.deepEqual(outcome(text), safeOutcome)
  })

  test("a member of another organization cannot read the worker runtime", async () => {
    resetHits()
    const response = await app.request(`http://den.local/v1/workers/${renderWorkerId}/runtime`, {
      headers: { Authorization: `Bearer ${OUTSIDER_SESSION_TOKEN}` },
    })
    const text = await response.text()
    assert.equal(response.status, 404)
    assert.deepEqual(outcome(text), {
      contactedProvisionedWorker: false,
      internalRequests: [],
      bodyContainsInternalMarker: false,
    })
  })
})
