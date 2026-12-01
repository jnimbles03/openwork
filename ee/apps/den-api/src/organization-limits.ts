import { and, eq, gt, sql } from "@openwork-ee/den-db/drizzle"
import { InvitationTable, MemberTable, OrganizationTable, WorkerTable } from "@openwork-ee/den-db/schema"
import { db } from "./db.js"

export const DEFAULT_ORGANIZATION_LIMITS = {
  members: 5,
  workers: 1,
} as const

export type OrganizationLimitType = keyof typeof DEFAULT_ORGANIZATION_LIMITS

export type OrganizationLimits = {
  members: number
  workers: number
}

type OrganizationId = typeof OrganizationTable.$inferSelect.id

export type OrganizationMetadata = {
  limits: OrganizationLimits
  allowedDesktopVersions?: string[]
} & Record<string, unknown>

type OrganizationMetadataInput = Record<string, unknown> | string | null | undefined

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function normalizePositiveInteger(value: unknown, fallback: number) {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value
  }

  if (typeof value === "string") {
    const parsed = Number(value)
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed
    }
  }

  return fallback
}

function normalizeDesktopVersionString(value: unknown) {
  if (typeof value !== "string") {
    return null
  }

  const normalized = value.trim().replace(/^v/i, "")
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(normalized)
    ? normalized
    : null
}

function normalizeAllowedDesktopVersions(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null
  }

  const versions = [...new Set(value.map((entry) => normalizeDesktopVersionString(entry)).filter((entry): entry is string => Boolean(entry)))]
  return versions
}

function sameStringArray(left: string[] | null, right: string[] | null) {
  if (left === right) {
    return true
  }

  if (!left || !right || left.length !== right.length) {
    return false
  }

  return left.every((entry, index) => right[index] === entry)
}

function parseMetadata(input: OrganizationMetadataInput): Record<string, unknown> {
  if (!input) {
    return {}
  }

  if (typeof input === "string") {
    try {
      const parsed = JSON.parse(input) as unknown
      return isRecord(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  return isRecord(input) ? input : {}
}

export function normalizeOrganizationMetadata(input: OrganizationMetadataInput): {
  metadata: OrganizationMetadata
  changed: boolean
} {
  const parsed = parseMetadata(input)
  const rawLimits = isRecord(parsed.limits) ? parsed.limits : null
  const allowedDesktopVersions = normalizeAllowedDesktopVersions(parsed.allowedDesktopVersions)
  const members = normalizePositiveInteger(rawLimits?.members, DEFAULT_ORGANIZATION_LIMITS.members)
  const workers = normalizePositiveInteger(rawLimits?.workers ?? rawLimits?.Workers, DEFAULT_ORGANIZATION_LIMITS.workers)

  const metadata: OrganizationMetadata = {
    ...parsed,
    limits: {
      members,
      workers,
    },
    ...(allowedDesktopVersions !== null ? { allowedDesktopVersions } : {}),
  } as OrganizationMetadata

  if (allowedDesktopVersions === null) {
    delete metadata.allowedDesktopVersions
  }

  const rawAllowedDesktopVersions = Array.isArray(parsed.allowedDesktopVersions)
    ? parsed.allowedDesktopVersions.filter((entry): entry is string => typeof entry === "string")
    : null

  const changed =
    !isRecord(parsed.limits) ||
    Object.keys(parsed).length === 0 ||
    rawLimits?.members !== members ||
    (rawLimits?.workers ?? rawLimits?.Workers) !== workers ||
    !sameStringArray(rawAllowedDesktopVersions, allowedDesktopVersions)

  return { metadata, changed }
}

export function serializeOrganizationMetadata(metadata: OrganizationMetadataInput) {
  const parsed = parseMetadata(metadata)
  return Object.keys(parsed).length > 0 ? JSON.stringify(parsed) : null
}

export async function getOrInitializeOrganizationMetadata(organizationId: OrganizationId) {
  const rows = await db
    .select({ metadata: OrganizationTable.metadata })
    .from(OrganizationTable)
    .where(eq(OrganizationTable.id, organizationId))
    .limit(1)

  const { metadata, changed } = normalizeOrganizationMetadata(rows[0]?.metadata)
  if (changed) {
    await db
      .update(OrganizationTable)
      .set({ metadata })
      .where(eq(OrganizationTable.id, organizationId))
  }

  return metadata
}

export type OrganizationLimitTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0]

async function countOrganizationMembers(tx: OrganizationLimitTransaction, organizationId: OrganizationId) {
  const rows = await tx
    .select({ count: sql<number>`count(*)` })
    .from(MemberTable)
    .where(eq(MemberTable.organizationId, organizationId))

  return Number(rows[0]?.count ?? 0)
}

async function countPendingOrganizationInvitations(tx: OrganizationLimitTransaction, organizationId: OrganizationId) {
  const rows = await tx
    .select({ count: sql<number>`count(*)` })
    .from(InvitationTable)
    .where(and(eq(InvitationTable.organizationId, organizationId), eq(InvitationTable.status, "pending"), gt(InvitationTable.expiresAt, new Date())))

  return Number(rows[0]?.count ?? 0)
}

async function countOrganizationWorkers(tx: OrganizationLimitTransaction, organizationId: OrganizationId) {
  const rows = await tx
    .select({ count: sql<number>`count(*)` })
    .from(WorkerTable)
    .where(eq(WorkerTable.org_id, organizationId))

  return Number(rows[0]?.count ?? 0)
}

export type OrganizationLimitReservation<T> =
  | { reserved: true; value: T }
  | { reserved: false; limit: number; currentCount: number }

/**
 * Runs `reserve` inside a transaction that holds the organization row lock,
 * so the count and the caller's insert commit together. Any other reservation
 * for the same organization waits on the lock and then counts the committed
 * rows. The lock must be the first statement: InnoDB takes the transaction's
 * read snapshot at its first non-locking read, which has to come after it.
 * Work that should only happen for a committed seat (provisioning, email)
 * belongs after this resolves, not inside `reserve`.
 */
export async function reserveOrganizationLimitSeat<T>(
  organizationId: OrganizationId,
  limitType: OrganizationLimitType,
  reserve: (tx: OrganizationLimitTransaction) => Promise<T>,
): Promise<OrganizationLimitReservation<T>> {
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ metadata: OrganizationTable.metadata })
      .from(OrganizationTable)
      .where(eq(OrganizationTable.id, organizationId))
      .limit(1)
      .for("update")

    if (!rows[0]) {
      throw new Error("organization_not_found")
    }

    const { metadata, changed } = normalizeOrganizationMetadata(rows[0].metadata)
    if (changed) {
      await tx
        .update(OrganizationTable)
        .set({ metadata })
        .where(eq(OrganizationTable.id, organizationId))
    }

    const currentCount =
      limitType === "members"
        ? (await countOrganizationMembers(tx, organizationId)) + (await countPendingOrganizationInvitations(tx, organizationId))
        : await countOrganizationWorkers(tx, organizationId)

    const limit = metadata.limits[limitType]
    if (currentCount >= limit) {
      return { reserved: false as const, limit, currentCount }
    }

    return { reserved: true as const, value: await reserve(tx) }
  })
}
