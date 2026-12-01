/** @jsxImportSource react */
import { useEffect, useState } from "react";

import { createDenClient, readDenSettings } from "../../../app/lib/den";
import { denSettingsChangedEvent } from "../../../app/lib/den-session-events";
import { useDenAuth } from "./den-auth-provider";

const EMPTY_IDS: ReadonlySet<string> = new Set();

/**
 * Ids under which the active org's cloud LLM providers can appear locally:
 * the cloud record id (used once imported) and the upstream provider id.
 * Loaded only while `enabled`; stays empty until the org list resolves.
 */
export function useCloudOrgProviderIds(enabled: boolean): ReadonlySet<string> {
  const denAuth = useDenAuth();
  const [ids, setIds] = useState<ReadonlySet<string>>(EMPTY_IDS);
  const [settingsVersion, setSettingsVersion] = useState(0);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleSettingsChanged = () => setSettingsVersion((current) => current + 1);
    window.addEventListener(denSettingsChangedEvent, handleSettingsChanged);
    return () => window.removeEventListener(denSettingsChangedEvent, handleSettingsChanged);
  }, []);

  useEffect(() => {
    setIds(EMPTY_IDS);
    if (!enabled || !denAuth.isSignedIn) return;

    const settings = readDenSettings();
    const token = settings.authToken?.trim() ?? "";
    const orgId = settings.activeOrgId?.trim() ?? "";
    if (!token || !orgId) return;

    let cancelled = false;
    void createDenClient({ baseUrl: settings.baseUrl, apiBaseUrl: settings.apiBaseUrl, token })
      .listOrgLlmProviders(orgId)
      .then((providers) => {
        if (cancelled) return;
        const next = new Set<string>();
        for (const provider of providers) {
          for (const id of [provider.id, provider.providerId]) {
            const trimmed = id?.trim();
            if (trimmed) next.add(trimmed);
          }
        }
        setIds(next);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [enabled, denAuth.isSignedIn, settingsVersion]);

  return ids;
}
