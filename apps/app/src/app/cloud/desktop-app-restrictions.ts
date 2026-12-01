import type { DesktopAppRestrictions } from "@openwork/types/den/desktop-app-restrictions";
import type { DenDesktopConfig } from "../lib/den";
import type { ModelRef } from "../types";
import { readWorkspaceCloudImports, type CloudImportedProvider } from "./import-state";

export type DesktopAppRestrictionKey = keyof DesktopAppRestrictions;

export type DesktopAppRestrictionChecker = (input: {
  restriction: DesktopAppRestrictionKey;
}) => boolean;

export const DESKTOP_RESTRICTION_OPENCODE_PROVIDER_ID = "opencode";

export function checkDesktopAppRestriction(input: {
  config: DenDesktopConfig | null | undefined;
  restriction: DesktopAppRestrictionKey;
}) {
  return input.config?.[input.restriction] === true;
}

export function isDesktopProviderBlocked(input: {
  providerId: string;
  checkRestriction: DesktopAppRestrictionChecker;
}) {
  const providerId = input.providerId.trim().toLowerCase();
  if (!providerId) return false;

  if (providerId === DESKTOP_RESTRICTION_OPENCODE_PROVIDER_ID) {
    return input.checkRestriction({ restriction: "blockZenModel" });
  }

  return false;
}

export function isDesktopModelBlocked(input: {
  model: ModelRef;
  checkRestriction: DesktopAppRestrictionChecker;
}) {
  return isDesktopProviderBlocked({
    providerId: input.model.providerID,
    checkRestriction: input.checkRestriction,
  });
}

export function isOrgCloudModel(input: {
  model: ModelRef;
  cloudProviders: Iterable<CloudImportedProvider>;
}) {
  const providerId = input.model.providerID.trim();
  const modelId = input.model.modelID.trim();
  if (!providerId || !modelId) return false;
  // The built-in OpenCode provider routes through OpenCode Zen, not the
  // organization connection, even if an import record names it.
  if (providerId.toLowerCase() === DESKTOP_RESTRICTION_OPENCODE_PROVIDER_ID) return false;
  for (const provider of input.cloudProviders) {
    if (provider.providerId === providerId && provider.modelIds.includes(modelId)) {
      return true;
    }
  }
  return false;
}

// `cloudProviders` must come from the workspace's recorded cloud imports.
// OpenCode's provider catalog also lists personal providers, so having
// catalog models is not evidence of an organization cloud connection.
export function isDesktopModelAllowed(input: {
  model: ModelRef;
  checkRestriction: DesktopAppRestrictionChecker;
  cloudProviders: Iterable<CloudImportedProvider>;
}) {
  if (isDesktopModelBlocked(input)) return false;
  if (input.checkRestriction({ restriction: "disallowNonCloudModels" })) {
    return isOrgCloudModel(input);
  }
  return true;
}

export async function readWorkspaceCloudProviders(input: {
  client: { getConfig: (workspaceId: string) => Promise<{ openwork?: unknown }> };
  workspaceId: string;
}): Promise<CloudImportedProvider[]> {
  const config = await input.client.getConfig(input.workspaceId);
  return Object.values(readWorkspaceCloudImports(config.openwork).providers);
}

export class DesktopModelRestrictedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DesktopModelRestrictedError";
  }
}

// Returns the model the caller must send. Callers read the model once, pass it
// here, and send the returned value so the checked model is the sent model.
export async function authorizeDesktopPromptModel(input: {
  model: ModelRef | null | undefined;
  checkRestriction: DesktopAppRestrictionChecker;
  loadCloudProviders: () => Promise<Iterable<CloudImportedProvider>>;
}): Promise<ModelRef | null> {
  const model = input.model
    ? { providerID: input.model.providerID, modelID: input.model.modelID }
    : null;
  const restrictToCloud = input.checkRestriction({ restriction: "disallowNonCloudModels" });

  if (!model) {
    if (restrictToCloud) {
      throw new DesktopModelRestrictedError(
        "Your organization requires an organization cloud model. Choose one in the model picker before sending.",
      );
    }
    return null;
  }

  if (isDesktopModelBlocked({ model, checkRestriction: input.checkRestriction })) {
    throw new DesktopModelRestrictedError(
      `Your organization has blocked ${model.providerID}/${model.modelID}. Choose another model before sending.`,
    );
  }

  if (restrictToCloud) {
    const cloudProviders = await input.loadCloudProviders();
    if (!isOrgCloudModel({ model, cloudProviders })) {
      throw new DesktopModelRestrictedError(
        `Your organization only allows organization cloud models. ${model.providerID}/${model.modelID} is not one of them.`,
      );
    }
  }

  return model;
}

type DesktopAppRestrictionSyncContext = {
  checkRestriction: DesktopAppRestrictionChecker;
  reconcileRestrictedModels?: () => void;
  ensureProjectProviderDisabledState?: (providerId: string, disabled: boolean) => Promise<unknown>;
  onError?: (error: Error, details: {
    restriction: DesktopAppRestrictionKey;
    action: string;
    providerId?: string;
  }) => void;
};

export async function runDesktopAppRestrictionSyncEffects(
  input: DesktopAppRestrictionSyncContext,
) {
  const shouldDisableOpencodeProvider = input.checkRestriction({ restriction: "blockZenModel" });

  input.reconcileRestrictedModels?.();

  if (input.ensureProjectProviderDisabledState) {
    try {
      await input.ensureProjectProviderDisabledState(
        DESKTOP_RESTRICTION_OPENCODE_PROVIDER_ID,
        shouldDisableOpencodeProvider,
      );
    } catch (error) {
      input.onError?.(
        error instanceof Error ? error : new Error(String(error ?? "Desktop restriction effect failed.")),
        {
          restriction: "blockZenModel",
          action: "ensureProjectProviderDisabledState",
          providerId: DESKTOP_RESTRICTION_OPENCODE_PROVIDER_ID,
        },
      );
    }
  }
}
