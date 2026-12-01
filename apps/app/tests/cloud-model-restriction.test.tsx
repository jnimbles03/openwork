/**
 * Org desktop restrictions are supposed to keep workspace prompts on models
 * deployed through the organization cloud connection.
 *
 * OpenCode v1.4.9 `config.providers` returns every provider that has a local
 * credential or a config block, with the models.dev catalog filled in
 * (`packages/opencode/src/provider/provider.ts` Provider.list, and
 * `packages/opencode/src/server/routes/instance/httpapi/config.ts`). That
 * catalog includes personal providers. A provider is an organization cloud
 * connection only when the workspace openwork config records it under
 * `cloudImports.providers` (`readWorkspaceCloudImports`). The session and
 * settings model pickers must not treat "the catalog lists models" as that
 * connection, and sending a prompt must reject a saved model that fails the
 * same restriction, including block Zen model.
 *
 * These tests fail while that bypass is present.
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { GlobalWindow } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes } from "react-router-dom";

const DEN_ORIGIN = "http://127.0.0.1:4019";
const SERVER_ORIGIN = "http://127.0.0.1:4020";
const WORKSPACE_ID = "ws-1";
const SESSION_ID = "session-1";
const CLOUD_PROVIDER_ID = "org-cloud-provider";
const CLOUD_MODEL_ID = "claude-org";
const PERSONAL_API_PROVIDER_ID = "openai";
const PERSONAL_API_MODEL_ID = "gpt-4.1";
const PERSONAL_CONFIG_PROVIDER_ID = "personal-gateway";
const PERSONAL_CONFIG_MODEL_ID = "local-model";
const ZEN_PROVIDER_ID = "opencode";
const ZEN_MODEL_ID = "zen";

const CLOUD_MODEL = { providerID: CLOUD_PROVIDER_ID, modelID: CLOUD_MODEL_ID };
const PERSONAL_API_MODEL = { providerID: PERSONAL_API_PROVIDER_ID, modelID: PERSONAL_API_MODEL_ID };
const ZEN_MODEL = { providerID: ZEN_PROVIDER_ID, modelID: ZEN_MODEL_ID };

type ModelRef = { providerID: string; modelID: string };
type Restrictions = {
  disallowNonCloudModels?: boolean;
  blockZenModel?: boolean;
};

const promptCalls: Array<Record<string, unknown>> = [];
const commandCalls: Array<Record<string, unknown>> = [];
const shellCalls: Array<Record<string, unknown>> = [];
const fetchedUrls: string[] = [];
let restrictions: Restrictions = {};
let defaultModelReads: ModelRef[] = [];
let defaultModelSequence: ModelRef[] = [PERSONAL_API_MODEL];
let root: Root | null = null;
let domWindow: GlobalWindow | null = null;

const captured: { surface: null | { onModelClick: () => void; onSendDraft: (draft: unknown) => Promise<void> } } = {
  surface: null,
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function workspaceConfig() {
  return {
    opencode: {},
    openwork: {
      cloudImports: {
        skillHubs: {},
        skills: {},
        plugins: {},
        providers: {
          "org-cloud-connection": {
            cloudProviderId: "org-cloud-connection",
            providerId: CLOUD_PROVIDER_ID,
            sourceProviderId: "anthropic",
            name: "Org Claude",
            source: "anthropic",
            updatedAt: null,
            modelIds: [CLOUD_MODEL_ID],
            importedAt: 1,
          },
          // A cloud import of the built-in OpenCode provider must still be
          // rejected when block Zen model is on. Catalog membership and a
          // cloud-import record are not enough for that restriction.
          "zen-cloud-connection": {
            cloudProviderId: "zen-cloud-connection",
            providerId: ZEN_PROVIDER_ID,
            sourceProviderId: ZEN_PROVIDER_ID,
            name: "OpenCode Zen",
            source: "opencode",
            updatedAt: null,
            modelIds: [ZEN_MODEL_ID],
            importedAt: 1,
          },
        },
      },
    },
    updatedAt: 1,
  };
}

function catalogProviders() {
  // Shape returned by OpenCode Provider.list / config.providers: personal API
  // keys, personal config blocks, and cloud-imported config blocks all come
  // back with their catalog models. `source` matches the values OpenCode sets
  // (api for a stored key, config after the config merge).
  return [
    {
      id: PERSONAL_API_PROVIDER_ID,
      name: "OpenAI",
      source: "api",
      models: {
        [PERSONAL_API_MODEL_ID]: { id: PERSONAL_API_MODEL_ID, name: "Personal GPT" },
      },
    },
    {
      id: PERSONAL_CONFIG_PROVIDER_ID,
      name: "Personal Gateway",
      source: "config",
      models: {
        [PERSONAL_CONFIG_MODEL_ID]: { id: PERSONAL_CONFIG_MODEL_ID, name: "Personal Gateway Model" },
      },
    },
    {
      id: CLOUD_PROVIDER_ID,
      name: "Org Claude",
      source: "config",
      models: {
        [CLOUD_MODEL_ID]: { id: CLOUD_MODEL_ID, name: "Org Claude" },
      },
    },
    {
      id: ZEN_PROVIDER_ID,
      name: "OpenCode",
      source: "custom",
      models: {
        [ZEN_MODEL_ID]: { id: ZEN_MODEL_ID, name: "Zen Model" },
      },
    },
  ];
}

function installFetch() {
  const fetchImpl: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    fetchedUrls.push(url);
    const parsed = new URL(url);
    const origin = parsed.origin;
    if (origin !== DEN_ORIGIN && origin !== SERVER_ORIGIN) {
      throw new Error(`Test refused a request to ${origin}`);
    }

    if (origin === DEN_ORIGIN) {
      if (parsed.pathname === "/v1/me") {
        return jsonResponse({ user: { id: "member-1", email: "member@example.com", name: "Member" } });
      }
      if (parsed.pathname === "/v1/me/orgs") {
        return jsonResponse({
          orgs: [{ id: "org-1", name: "Example Org", slug: "example", role: "member" }],
          activeOrgId: "org-1",
          activeOrgSlug: "example",
        });
      }
      if (parsed.pathname === "/v1/me/desktop-config") {
        return jsonResponse(restrictions);
      }
      if (parsed.pathname === "/v1/llm-providers") {
        return jsonResponse({ llmProviders: [] });
      }
      return jsonResponse({});
    }

    if (parsed.pathname === "/workspaces") {
      return jsonResponse({
        items: [
          {
            id: WORKSPACE_ID,
            name: "Workspace",
            displayName: "Workspace",
            path: "/workspace/project",
            workspaceType: "local",
          },
        ],
        activeId: WORKSPACE_ID,
      });
    }
    if (parsed.pathname === `/workspace/${WORKSPACE_ID}/config`) {
      return jsonResponse(workspaceConfig());
    }
    if (parsed.pathname.startsWith(`/workspace/${WORKSPACE_ID}/sessions`)) {
      return jsonResponse({ items: [] });
    }
    if (parsed.pathname.startsWith(`/workspace/${WORKSPACE_ID}/events`)) {
      return jsonResponse({ items: [], cursor: 0 });
    }
    if (parsed.pathname === "/capabilities") {
      return jsonResponse({
        skills: { read: true, write: false, source: "openwork" },
        plugins: { read: true, write: false },
        mcp: { read: true, write: false },
        commands: { read: true, write: false },
        config: { read: true, write: true },
      });
    }
    if (parsed.pathname === "/health") {
      return jsonResponse({ ok: true, version: "test", uptimeMs: 1 });
    }
    return jsonResponse({ items: [] });
  };

  globalThis.fetch = fetchImpl;
  if (domWindow) {
    domWindow.fetch = fetchImpl as typeof domWindow.fetch;
  }
}

function installDom() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  domWindow = new GlobalWindow({ url: "http://127.0.0.1:4173/session/session-1" });
  const names = [
    "window",
    "document",
    "navigator",
    "localStorage",
    "sessionStorage",
    "HTMLElement",
    "Element",
    "Node",
    "DocumentFragment",
    "MutationObserver",
    "NodeFilter",
    "getComputedStyle",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "customElements",
  ] as const;
  for (const name of names) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value: name === "window" ? domWindow : (domWindow as unknown as Record<string, unknown>)[name],
    });
  }
  globalThis.CustomEvent = domWindow.CustomEvent;
  globalThis.Event = domWindow.Event;
  globalThis.KeyboardEvent = domWindow.KeyboardEvent;
  globalThis.MouseEvent = domWindow.MouseEvent;

  const storage = domWindow.localStorage;
  storage.setItem("openwork.den.baseUrl", DEN_ORIGIN);
  storage.setItem("openwork.den.apiBaseUrl", DEN_ORIGIN);
  storage.setItem("openwork.den.authToken", "placeholder-token");
  storage.setItem("openwork.den.activeOrgId", "org-1");
  storage.setItem("openwork.den.activeOrgSlug", "example");
  storage.setItem("openwork.den.activeOrgName", "Example Org");
  storage.setItem("openwork.server.urlOverride", SERVER_ORIGIN);
  storage.setItem("openwork.server.token", "placeholder-token");
  storage.setItem("openwork.server.hostToken", "placeholder-host-token");
  storage.setItem(`openwork.den.desktopConfig:${DEN_ORIGIN}::org-1`, JSON.stringify(restrictions));
  installFetch();
}

function readDefaultModel(): ModelRef {
  const next = defaultModelSequence[Math.min(defaultModelReads.length, defaultModelSequence.length - 1)]!;
  defaultModelReads.push(next);
  return next;
}

const localState = {
  ui: { view: "session" as const, tab: "general" as const },
  setUi: () => {},
  prefs: {
    showThinking: false,
    modelVariant: null as string | null,
    releaseChannel: "stable" as const,
    featureFlags: { microsandboxCreateSandbox: false },
    hasCompletedOnboarding: true,
    get defaultModel() {
      return readDefaultModel();
    },
  },
  setPrefs: (updater: (previous: typeof localState.prefs) => typeof localState.prefs) => {
    const next = updater(localState.prefs);
    if (next.modelVariant !== undefined) localState.prefs.modelVariant = next.modelVariant;
    if (next.showThinking !== undefined) localState.prefs.showThinking = next.showThinking;
  },
  ready: true,
};

function opencodeResult(data: unknown) {
  return { data, error: undefined, request: new Request("http://127.0.0.1/opencode"), response: new Response() };
}

function opencodeNamespace(record: Record<string, (parameters: Record<string, unknown>) => Promise<unknown>>) {
  return new Proxy(record, {
    get(target, property) {
      if (typeof property !== "string") return undefined;
      if (property in target) return target[property];
      return async () => opencodeResult({});
    },
  });
}

mock.module("/agent/repos/openwork/apps/app/src/app/lib/opencode.ts", () => ({
  unwrap<T>(result: { data?: T; error?: unknown }) {
    if (result && result.data !== undefined) return result.data as T;
    const message = result?.error instanceof Error ? result.error.message : "mock opencode result missing data";
    throw new Error(message);
  },
  async waitForHealthy() {
    return { healthy: true };
  },
  createClient() {
    const connected = catalogProviders().map((provider) => provider.id);
    return {
      config: opencodeNamespace({
        get: async () => opencodeResult({ disabled_providers: [] }),
        providers: async () => opencodeResult({ providers: catalogProviders(), default: {} }),
      }),
      provider: opencodeNamespace({
        list: async () =>
          opencodeResult({
            all: catalogProviders(),
            connected,
            default: {},
          }),
      }),
      permission: opencodeNamespace({
        list: async () => opencodeResult([]),
      }),
      session: opencodeNamespace({
        promptAsync: async (parameters) => {
          promptCalls.push(parameters);
          return opencodeResult({});
        },
        command: async (parameters) => {
          commandCalls.push(parameters);
          return opencodeResult({});
        },
        shell: async (parameters) => {
          shellCalls.push(parameters);
          return opencodeResult({});
        },
      }),
      app: opencodeNamespace({
        agents: async () => opencodeResult([]),
      }),
      global: opencodeNamespace({}),
      event: opencodeNamespace({}),
      find: opencodeNamespace({}),
    };
  },
}));

mock.module("/agent/repos/openwork/apps/app/src/react-app/kernel/local-provider.tsx", () => ({
  LocalProvider: ({ children }: { children: unknown }) => children,
  useLocal: () => localState,
}));

mock.module("/agent/repos/openwork/apps/app/src/react-app/domains/session/chat/session-page.tsx", () => ({
  SessionPage: (props: { surface?: typeof captured.surface }) => {
    captured.surface = props.surface ?? null;
    return null;
  },
}));

mock.module("/agent/repos/openwork/apps/app/src/react-app/domains/session/sync/runtime-sync.tsx", () => ({
  ReactSessionRuntime: () => null,
}));

const { SessionRoute } = await import("../src/react-app/shell/session-route.tsx");
const { SettingsRoute } = await import("../src/react-app/shell/settings-route.tsx");
const { PlatformProvider } = await import("../src/react-app/kernel/platform.tsx");
const { AppProviders } = await import("../src/react-app/shell/providers.tsx");

function promptDraft() {
  return {
    mode: "prompt" as const,
    text: "Summarize the files in this workspace",
    resolvedText: "Summarize the files in this workspace",
    parts: [{ type: "text" as const, text: "Summarize the files in this workspace" }],
    attachments: [],
  };
}

function pickerText() {
  const document = domWindow?.document;
  if (!document) return "";
  const heading = Array.from(document.querySelectorAll("h3")).find((node) =>
    (node.textContent ?? "").includes("Default model"),
  );
  const modal = heading?.closest(".fixed");
  return modal?.textContent ?? "";
}

function modelKey(model: ModelRef) {
  return `${model.providerID}/${model.modelID}`;
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

async function renderAt(path: string) {
  installDom();
  const container = domWindow!.document.createElement("div");
  domWindow!.document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <PlatformProvider
        value={{
          platform: "web",
          openLink() {},
          restart: async () => {},
          notify: async () => {},
        }}
      >
        <AppProviders>
          <MemoryRouter initialEntries={[path]}>
            <Routes>
              <Route path="/session/:sessionId" element={<SessionRoute />} />
              <Route path="/settings/general" element={<SettingsRoute />} />
              <Route path="/welcome" element={<div>welcome</div>} />
            </Routes>
          </MemoryRouter>
        </AppProviders>
      </PlatformProvider>,
    );
  });
  await settle();
  await settle();
}

async function openSessionPicker() {
  await renderAt(`/session/${SESSION_ID}`);
  expect(captured.surface?.onModelClick).toBeTypeOf("function");
  await act(async () => {
    captured.surface!.onModelClick();
  });
  await settle();
}

async function sendSessionPrompt() {
  await renderAt(`/session/${SESSION_ID}`);
  expect(captured.surface?.onSendDraft).toBeTypeOf("function");
  const send = captured.surface!.onSendDraft;
  let rejected: unknown = null;
  await act(async () => {
    defaultModelReads = [];
    try {
      await send(promptDraft());
    } catch (error) {
      rejected = error;
    }
  });
  return rejected;
}

afterEach(() => {
  if (root) {
    act(() => {
      root?.unmount();
    });
  }
  root = null;
  captured.surface = null;
  promptCalls.length = 0;
  commandCalls.length = 0;
  shellCalls.length = 0;
  fetchedUrls.length = 0;
  defaultModelReads = [];
  defaultModelSequence = [PERSONAL_API_MODEL];
  domWindow?.happyDOM.cancelAsync();
  domWindow?.close();
  domWindow = null;
});

describe("cloud-only model restriction", () => {
  test("session picker keeps only the organization cloud model when non-cloud models are disallowed", async () => {
    restrictions = { disallowNonCloudModels: true, blockZenModel: false };
    await openSessionPicker();

    const text = pickerText();
    expect(text).toContain(modelKey(CLOUD_MODEL));
    expect(text).not.toContain(modelKey(PERSONAL_API_MODEL));
    expect(text).not.toContain(modelKey({ providerID: PERSONAL_CONFIG_PROVIDER_ID, modelID: PERSONAL_CONFIG_MODEL_ID }));
    expect(text).not.toContain(modelKey(ZEN_MODEL));
  });

  test("session picker still hides the zen provider when block zen model is on and other providers remain", async () => {
    restrictions = { disallowNonCloudModels: false, blockZenModel: true };
    await openSessionPicker();

    const text = pickerText();
    expect(text).toContain(modelKey(PERSONAL_API_MODEL));
    expect(text).toContain(modelKey(CLOUD_MODEL));
    expect(text).not.toContain(modelKey(ZEN_MODEL));
  });

  test("session picker shows personal and cloud models when the org has not restricted them", async () => {
    restrictions = {};
    await openSessionPicker();

    const text = pickerText();
    expect(text).toContain(modelKey(PERSONAL_API_MODEL));
    expect(text).toContain(modelKey({ providerID: PERSONAL_CONFIG_PROVIDER_ID, modelID: PERSONAL_CONFIG_MODEL_ID }));
    expect(text).toContain(modelKey(CLOUD_MODEL));
    expect(text).toContain(modelKey(ZEN_MODEL));
  });

  test("sending a saved personal model does not call the prompt API when non-cloud models are disallowed", async () => {
    restrictions = { disallowNonCloudModels: true, blockZenModel: false };
    defaultModelSequence = [PERSONAL_API_MODEL];
    const rejected = await sendSessionPrompt();

    expect(promptCalls).toEqual([]);
    expect(commandCalls).toEqual([]);
    expect(shellCalls).toEqual([]);
    expect(rejected).toBeInstanceOf(Error);
  });

  test("sending a saved personal config provider does not call the prompt API when non-cloud models are disallowed", async () => {
    restrictions = { disallowNonCloudModels: true };
    defaultModelSequence = [{ providerID: PERSONAL_CONFIG_PROVIDER_ID, modelID: PERSONAL_CONFIG_MODEL_ID }];
    const rejected = await sendSessionPrompt();

    expect(promptCalls).toEqual([]);
    expect(rejected).toBeInstanceOf(Error);
  });

  test("sending the saved zen model does not call the prompt API when zen is blocked, even if that provider was cloud-imported", async () => {
    restrictions = { disallowNonCloudModels: false, blockZenModel: true };
    defaultModelSequence = [ZEN_MODEL];
    const rejected = await sendSessionPrompt();

    expect(promptCalls).toEqual([]);
    expect(commandCalls).toEqual([]);
    expect(rejected).toBeInstanceOf(Error);
  });

  test("sending the organization cloud model still calls the prompt API with that model and the workspace text", async () => {
    restrictions = { disallowNonCloudModels: true, blockZenModel: true };
    defaultModelSequence = [CLOUD_MODEL];
    const rejected = await sendSessionPrompt();

    expect(rejected).toBeNull();
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]?.model).toEqual(CLOUD_MODEL);
    expect(JSON.stringify(promptCalls[0]?.parts)).toContain("Summarize the files in this workspace");
    expect(promptCalls[0]?.sessionID).toBe(SESSION_ID);
  });

  test("a model read for the restriction check is the model sent, even if a later read returns a personal model", async () => {
    restrictions = { disallowNonCloudModels: true, blockZenModel: true };
    defaultModelSequence = [CLOUD_MODEL, PERSONAL_API_MODEL, ZEN_MODEL];
    const rejected = await sendSessionPrompt();

    expect(defaultModelReads.length).toBeGreaterThan(0);
    const authorized = defaultModelReads[0]!;
    expect(authorized).toEqual(CLOUD_MODEL);
    if (promptCalls.length === 0) {
      expect(rejected).toBeInstanceOf(Error);
      return;
    }
    expect(promptCalls).toHaveLength(1);
    expect(promptCalls[0]?.model).toEqual(authorized);
    expect(promptCalls[0]?.model).not.toEqual(PERSONAL_API_MODEL);
    expect(promptCalls[0]?.model).not.toEqual(ZEN_MODEL);
  });

  test("settings model picker hides personal and zen models under the same restrictions", async () => {
    restrictions = { disallowNonCloudModels: true, blockZenModel: true };
    await renderAt("/settings/general");

    const change = Array.from(domWindow!.document.querySelectorAll("button")).find((button) =>
      (button.textContent ?? "").includes("Change"),
    );
    expect(change).toBeTruthy();
    await act(async () => {
      change!.dispatchEvent(new domWindow!.MouseEvent("click", { bubbles: true }));
    });
    await settle();

    const text = pickerText();
    expect(text).toContain(modelKey(CLOUD_MODEL));
    expect(text).not.toContain(modelKey(PERSONAL_API_MODEL));
    expect(text).not.toContain(modelKey({ providerID: PERSONAL_CONFIG_PROVIDER_ID, modelID: PERSONAL_CONFIG_MODEL_ID }));
    expect(text).not.toContain(modelKey(ZEN_MODEL));
  });
});
