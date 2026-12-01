import type { DesktopAppRestrictions } from "@openwork/types/den/desktop-app-restrictions";
import type { DenDesktopConfig } from "../lib/den";
import type { ModelRef } from "../types";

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

/**
 * Whether models from `providerId` may be offered to the user. Under
 * `disallowNonCloudModels` only providers in `cloudProviderIds` (the org's
 * cloud LLM providers) are allowed; an unknown cloud list allows nothing.
 */
export function isDesktopProviderAllowed(input: {
  providerId: string;
  checkRestriction: DesktopAppRestrictionChecker;
  cloudProviderIds: ReadonlySet<string>;
}) {
  if (isDesktopProviderBlocked(input)) return false;
  if (!input.checkRestriction({ restriction: "disallowNonCloudModels" })) return true;
  return input.cloudProviderIds.has(input.providerId.trim());
}

/**
 * Whether the user may attach their own credential (API key or OAuth) to
 * `providerId`. Under `disallowNonCloudModels` no personal credential is
 * allowed for any provider; org providers connect through the cloud method.
 */
export function isDesktopPersonalProviderCredentialBlocked(input: {
  providerId: string;
  checkRestriction: DesktopAppRestrictionChecker;
}) {
  if (input.checkRestriction({ restriction: "disallowNonCloudModels" })) return true;
  return isDesktopProviderBlocked(input);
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
