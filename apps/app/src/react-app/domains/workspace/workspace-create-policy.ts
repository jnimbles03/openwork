import {
  workspaceBootstrap,
  workspaceCreate,
  workspaceCreateRemote,
  type WorkspaceList,
} from "../../../app/lib/desktop";
import type { DesktopAppRestrictionResolver } from "../cloud/desktop-config-provider";

export const WORKSPACE_LIMIT_NOTICE = {
  title: "Additional workspaces are restricted",
  message:
    "Your organization administrator has restricted access to adding additional workspaces.",
} as const;

export class WorkspaceCreateRestrictedError extends Error {
  constructor() {
    super(WORKSPACE_LIMIT_NOTICE.message);
    this.name = "WorkspaceCreateRestrictedError";
  }
}

export function isWorkspaceCreateRestrictedError(
  error: unknown,
): error is WorkspaceCreateRestrictedError {
  return error instanceof WorkspaceCreateRestrictedError;
}

type PolicyInput = {
  resolveRestriction: DesktopAppRestrictionResolver;
  /** Workspaces the caller already knows about (e.g. server-listed ones). */
  knownWorkspaceCount?: number;
};

// Every guarded create runs through this queue so two confirms can't both
// observe "no workspace yet" before either one is written.
let createQueue: Promise<unknown> = Promise.resolve();

function serialized<T>(task: () => Promise<T>): Promise<T> {
  const run = createQueue.then(task, task);
  createQueue = run.catch(() => undefined);
  return run;
}

async function assertMayAddWorkspace(input: PolicyInput) {
  const restricted = await input.resolveRestriction({ restriction: "blockMultipleWorkspaces" });
  if (!restricted) return;
  let existing: number;
  try {
    existing = (await workspaceBootstrap()).workspaces.length;
  } catch {
    throw new WorkspaceCreateRestrictedError();
  }
  if (Math.max(existing, input.knownWorkspaceCount ?? 0) > 0) {
    throw new WorkspaceCreateRestrictedError();
  }
}

/**
 * The only sanctioned way for UI to add a local workspace. Enforces the org
 * `blockMultipleWorkspaces` restriction before the desktop creates the folder.
 */
export function createLocalWorkspaceWithinPolicy(
  input: PolicyInput & { workspace: Parameters<typeof workspaceCreate>[0] },
): Promise<WorkspaceList> {
  return serialized(async () => {
    await assertMayAddWorkspace(input);
    return workspaceCreate(input.workspace);
  });
}

export function createRemoteWorkspaceWithinPolicy(
  input: PolicyInput & { workspace: Parameters<typeof workspaceCreateRemote>[0] },
): Promise<WorkspaceList> {
  return serialized(async () => {
    await assertMayAddWorkspace(input);
    return workspaceCreateRemote(input.workspace);
  });
}
