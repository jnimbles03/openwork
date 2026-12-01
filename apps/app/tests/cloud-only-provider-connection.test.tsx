/** @jsxImportSource react */
/**
 * Spec for the cloud-only provider restriction.
 *
 * An organization desktop config of `{ disallowNonCloudModels: true }` must
 * stop a signed-in member from attaching a personal provider account.
 * `blockZenModel` stays an additional block for the built-in `opencode`
 * provider.
 *
 * The provider-auth store must honor `checkRestriction` on its create
 * options (the same `DesktopAppRestrictionChecker` the settings route
 * already reads). The settings route must pass that checker through, so
 * the connection dialog omits personal providers and API-key / OAuth
 * submits are rejected before any credential is written.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";

const PLACEHOLDER_KEY = "placeholder-personal-key";
const PLACEHOLDER_MEMBER_TOKEN = "placeholder-member-token";
const PLACEHOLDER_SERVER_TOKEN = "placeholder-server-token";
const DEN_ORIGIN = "http://127.0.0.1:4019";
const SERVER_ORIGIN = "http://127.0.0.1:4020";
const ORG_ID = "org-member";
const PERSONAL_PROVIDER_ID = "anthropic";
const PERSONAL_MODEL_NAME = "Claude Personal";
const CLOUD_PROVIDER_NAME = "Organization Model";
const CLOUD_PROVIDER_RECORD_ID = "cloud-prov-1";
const CLOUD_PROVIDER_ID = "org-model";

type RestrictionFlags = {
  disallowNonCloudModels?: boolean;
  blockZenModel?: boolean;
};

type RecordedCall = {
  method: string;
  pathname: string;
  body: unknown;
};

const recordedCalls: RecordedCall[] = [];
let activeRestrictions: RestrictionFlags = {};
let dom: Window | null = null;
let reactRoot: Root | null = null;

function installDom() {
  const window = new Window({ url: "http://127.0.0.1:4173/" });
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  globals.window = window as unknown as Window & typeof globalThis.window;
  globals.document = window.document as unknown as Document;
  globals.navigator = window.navigator;
  globals.HTMLElement = window.HTMLElement;
  globals.Element = window.Element;
  globals.Node = window.Node;
  globals.DocumentFragment = window.DocumentFragment;
  globals.Event = window.Event;
  globals.CustomEvent = window.CustomEvent;
  globals.MutationObserver = window.MutationObserver;
  globals.getComputedStyle = window.getComputedStyle.bind(window);
  globals.requestAnimationFrame = window.requestAnimationFrame.bind(window);
  globals.cancelAnimationFrame = window.cancelAnimationFrame.bind(window);
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  globals.MouseEvent = window.MouseEvent;
  globals.KeyboardEvent = window.KeyboardEvent;
  if (typeof window.matchMedia !== "function") {
    window.matchMedia = (() => ({
      matches: false,
      media: "",
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      dispatchEvent() {
        return false;
      },
    })) as unknown as typeof window.matchMedia;
  }
  dom = window;
  document.body.innerHTML = '<div id="root"></div>';
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function readBody(init?: RequestInit) {
  if (!init?.body) return null;
  if (typeof init.body === "string") {
    try {
      return JSON.parse(init.body);
    } catch {
      return init.body;
    }
  }
  return null;
}

function installFetch(restrictions: RestrictionFlags) {
  activeRestrictions = restrictions;
  recordedCalls.length = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const body = await readBody(init);
    recordedCalls.push({ method, pathname: url.pathname, body });

    if (url.pathname === "/v1/me") {
      return jsonResponse({ user: { id: "user-member", email: "member@example.com", name: "Member" } });
    }
    if (url.pathname === "/v1/me/orgs") {
      return jsonResponse({
        orgs: [{ id: ORG_ID, name: "Example Org", slug: "example-org", role: "member" }],
        activeOrgId: ORG_ID,
        activeOrgSlug: "example-org",
      });
    }
    if (url.pathname === "/v1/me/desktop-config") {
      return jsonResponse(activeRestrictions);
    }
    if (url.pathname === "/v1/llm-providers") {
      return jsonResponse({
        llmProviders: [
          {
            id: CLOUD_PROVIDER_RECORD_ID,
            source: "custom",
            providerId: CLOUD_PROVIDER_ID,
            name: CLOUD_PROVIDER_NAME,
            providerConfig: {},
            hasApiKey: true,
            models: [{ id: "org-model-1", name: "Org Model" }],
          },
        ],
      });
    }
    if (url.pathname.endsWith("/provider/auth")) {
      return jsonResponse({
        [PERSONAL_PROVIDER_ID]: [{ type: "oauth", label: "Claude account" }],
        openai: [{ type: "api", label: "API key" }],
        opencode: [{ type: "oauth", label: "OpenCode Zen" }],
      });
    }
    if (url.pathname.endsWith("/provider") && method === "GET") {
      return jsonResponse({
        all: [
          { id: PERSONAL_PROVIDER_ID, name: "Anthropic", env: ["ANTHROPIC_API_KEY"], models: {} },
          { id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"], models: {} },
          { id: "opencode", name: "OpenCode", env: [], models: {} },
        ],
        connected: [],
        default: {},
      });
    }
    if (url.pathname.endsWith("/config/providers")) {
      return jsonResponse({
        providers: [
          {
            id: PERSONAL_PROVIDER_ID,
            name: "Anthropic",
            models: { "claude-personal": { id: "claude-personal", name: PERSONAL_MODEL_NAME } },
          },
          {
            id: CLOUD_PROVIDER_ID,
            name: CLOUD_PROVIDER_NAME,
            models: { "org-model-1": { id: "org-model-1", name: "Org Model" } },
          },
        ],
      });
    }
    if (url.pathname.endsWith("/config") && method === "GET") {
      return jsonResponse({ disabled_providers: [] });
    }
    if (url.pathname.endsWith("/workspaces")) {
      return jsonResponse({
        items: [
          {
            id: "ws-1",
            name: "Workspace",
            path: "/tmp/openwork-workspace",
            preset: "starter",
            workspaceType: "local",
          },
        ],
        activeId: "ws-1",
      });
    }
    if (url.pathname.includes("/sessions")) {
      return jsonResponse({ items: [] });
    }
    if (url.pathname === "/health") {
      return jsonResponse({ ok: true, version: "test", uptimeMs: 1 });
    }
    if (method === "PUT" && url.pathname.includes("/auth/")) {
      return jsonResponse(true);
    }
    if (method === "POST" && url.pathname.includes("/oauth/authorize")) {
      return jsonResponse({ url: "https://example.test/oauth", instructions: "" });
    }
    if (method === "POST" && url.pathname.includes("/oauth/callback")) {
      return jsonResponse(true);
    }
    return jsonResponse({});
  };
  globalThis.fetch = fetchImpl;
  if (dom) dom.fetch = fetchImpl as unknown as typeof dom.fetch;
}

async function waitFor(predicate: () => boolean, label: string) {
  const started = Date.now();
  while (Date.now() - started < 4000) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  throw new Error(`${label}\n${document.body.textContent?.slice(0, 500) ?? ""}`);
}

function clickButton(label: string) {
  const button = [...document.querySelectorAll("button")].find((entry) =>
    (entry.textContent ?? "").includes(label),
  );
  if (!button) {
    throw new Error(`Missing button ${label}\n${document.body.textContent?.slice(0, 500) ?? ""}`);
  }
  button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
}

beforeEach(() => {
  installDom();
});

afterEach(() => {
  reactRoot?.unmount();
  reactRoot = null;
  dom?.close();
  dom = null;
  recordedCalls.length = 0;
});

async function loadModules() {
  const [{ writeDenSettings }, { writeOpenworkServerSettings }, settings, providerAuth, modal, appProviders, router, platform] =
    await Promise.all([
      import("../src/app/lib/den"),
      import("../src/app/lib/openwork-server"),
      import("../src/react-app/shell/settings-route"),
      import("../src/react-app/domains/connections/provider-auth/store"),
      import("../src/react-app/domains/connections/provider-auth/provider-auth-modal"),
      import("../src/react-app/shell/providers"),
      import("react-router-dom"),
      import("../src/react-app/kernel/platform"),
    ]);
  return {
    writeDenSettings,
    writeOpenworkServerSettings,
    SettingsRoute: settings.SettingsRoute,
    createProviderAuthStore: providerAuth.createProviderAuthStore,
    ProviderAuthModal: modal.default,
    AppProviders: appProviders.AppProviders,
    MemoryRouter: router.MemoryRouter,
    PlatformProvider: platform.PlatformProvider,
    createDefaultPlatform: platform.createDefaultPlatform,
  };
}

function signInMember() {
  return loadModules().then((modules) => {
    modules.writeDenSettings({
      baseUrl: DEN_ORIGIN,
      apiBaseUrl: DEN_ORIGIN,
      authToken: PLACEHOLDER_MEMBER_TOKEN,
      activeOrgId: ORG_ID,
      activeOrgSlug: "example-org",
      activeOrgName: "Example Org",
    });
    modules.writeOpenworkServerSettings({
      urlOverride: SERVER_ORIGIN,
      token: PLACEHOLDER_SERVER_TOKEN,
    });
    return modules;
  });
}

describe("cloud-only provider connection", () => {
  test("settings dialog still lists personal providers when cloud-only is required", async () => {
    installFetch({ disallowNonCloudModels: true });
    const { SettingsRoute, AppProviders, MemoryRouter, PlatformProvider, createDefaultPlatform } = await signInMember();
    const host = document.getElementById("root");
    if (!host) throw new Error("missing root");
    reactRoot = createRoot(host);
    await act(async () => {
      reactRoot?.render(
        <PlatformProvider value={createDefaultPlatform()}>
          <MemoryRouter initialEntries={["/settings/general"]}>
            <AppProviders>
              <SettingsRoute />
            </AppProviders>
          </MemoryRouter>
        </PlatformProvider>,
      );
    });

    await waitFor(
      () => [...document.querySelectorAll("button")].some((button) => (button.textContent ?? "").includes("Connect provider") && !(button as HTMLButtonElement).disabled),
      "connect button never became ready",
    );

    await act(async () => {
      clickButton("Connect provider");
    });

    await waitFor(
      () => (document.body.textContent ?? "").includes("Connect providers"),
      "provider dialog did not open",
    );
    await waitFor(
      () => (document.body.textContent ?? "").includes(PERSONAL_PROVIDER_ID) || (document.body.textContent ?? "").includes(CLOUD_PROVIDER_NAME),
      "provider dialog stayed empty",
    );

    const heading = [...document.querySelectorAll("h3")].find((node) => node.textContent === "Connect providers");
    const dialog = heading?.closest("div.fixed") ?? null;
    const dialogText = dialog?.textContent ?? "";

    expect({
      listsPersonalProvider: dialogText.includes(PERSONAL_PROVIDER_ID),
      listsOpenAi: dialogText.includes("openai"),
      listsOpencode: dialogText.includes("opencode"),
      listsCloudProvider: dialogText.includes(CLOUD_PROVIDER_NAME),
    }).toEqual({
      listsPersonalProvider: false,
      listsOpenAi: false,
      listsOpencode: false,
      listsCloudProvider: true,
    });
  });

  test("submitting a personal API key or OAuth code is rejected before a credential is stored", async () => {
    installFetch({ disallowNonCloudModels: true });
    const { createProviderAuthStore } = await signInMember();
    const sets: Array<{ providerID?: string; auth?: { type?: string } }> = [];
    const authorizes: string[] = [];
    const callbacks: string[] = [];
    const client = {
      global: { health: async () => ({ data: { healthy: true } }) },
      instance: { dispose: async () => ({ data: true }) },
      auth: {
        set: async (input: { providerID?: string; auth?: { type?: string } }) => {
          sets.push(input);
          return { data: true };
        },
      },
      provider: {
        auth: async () => ({
          data: {
            [PERSONAL_PROVIDER_ID]: [{ type: "oauth", label: "Claude account" }],
            openai: [{ type: "api", label: "API key" }],
            opencode: [{ type: "oauth", label: "OpenCode Zen" }],
          },
        }),
        list: async () => ({
          data: {
            all: [
              { id: PERSONAL_PROVIDER_ID, name: "Anthropic", env: ["ANTHROPIC_API_KEY"] },
              { id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"] },
              { id: "opencode", name: "OpenCode", env: [] },
              { id: CLOUD_PROVIDER_ID, name: CLOUD_PROVIDER_NAME, env: [] },
            ],
            connected: [PERSONAL_PROVIDER_ID, "openai", "opencode", CLOUD_PROVIDER_ID],
            default: {},
          },
        }),
        oauth: {
          authorize: async (input: { providerID: string }) => {
            authorizes.push(input.providerID);
            return { data: { url: "https://example.test/oauth", instructions: "" } };
          },
          callback: async (input: { providerID: string }) => {
            callbacks.push(input.providerID);
            return { data: true };
          },
        },
      },
      config: {
        get: async () => ({ data: { disabled_providers: [] } }),
        providers: async () => ({ data: { providers: [] } }),
      },
    };

    // Every read keeps reporting the restriction. A submit that checks the
    // flag and then reads it again still has to refuse the provider id from
    // this call, and must not store a credential in between.
    const stableCheck = ({ restriction }: { restriction: string }) => restriction === "disallowNonCloudModels";

    const store = createProviderAuthStore({
      client: () => client as never,
      providers: () =>
        [
          { id: PERSONAL_PROVIDER_ID, name: "Anthropic", env: ["ANTHROPIC_API_KEY"] },
          { id: "openai", name: "OpenAI", env: ["OPENAI_API_KEY"] },
          { id: "opencode", name: "OpenCode", env: [] },
          { id: CLOUD_PROVIDER_ID, name: CLOUD_PROVIDER_NAME, env: [] },
        ] as never,
      providerDefaults: () => ({}),
      providerConnectedIds: () => [],
      disabledProviders: () => [],
      selectedWorkspaceDisplay: () =>
        ({
          id: "ws-1",
          name: "Workspace",
          path: "/tmp/openwork-workspace",
          preset: "starter",
          workspaceType: "local",
        }) as never,
      selectedWorkspaceRoot: () => "/tmp/openwork-workspace",
      runtimeWorkspaceId: () => "ws-1",
      openworkServer: {
        getSnapshot: () =>
          ({
            openworkServerStatus: "disconnected",
            openworkServerClient: null,
            openworkServerCapabilities: null,
          }) as never,
      } as never,
      setProviders: () => {},
      setProviderDefaults: () => {},
      setProviderConnectedIds: () => {},
      setDisabledProviders: () => {},
      markOpencodeConfigReloadRequired: () => {},
      checkRestriction: stableCheck,
    } as never);

    store.start();
    await store.openProviderAuthModal();

    const rejected: string[] = [];
    const attempt = async (label: string, run: () => Promise<unknown>) => {
      try {
        await run();
      } catch {
        rejected.push(label);
      }
    };
    await attempt("api-personal", () => store.submitProviderApiKey(PERSONAL_PROVIDER_ID, PLACEHOLDER_KEY));
    await attempt("api-openai", () => store.submitProviderApiKey("openai", PLACEHOLDER_KEY));
    await attempt("api-cloud-id", () => store.submitProviderApiKey(CLOUD_PROVIDER_ID, PLACEHOLDER_KEY));
    await attempt("oauth-start", () => store.startProviderAuth(PERSONAL_PROVIDER_ID, 0));
    await attempt("oauth-callback", () =>
      store.completeProviderAuthOAuth(PERSONAL_PROVIDER_ID, 0, "placeholder-oauth-code"),
    );
    expect({
      storedProviderIds: sets.map((entry) => entry.providerID),
      authorizedProviderIds: authorizes,
      callbackProviderIds: callbacks,
      rejected,
    }).toEqual({
      storedProviderIds: [],
      authorizedProviderIds: [],
      callbackProviderIds: [],
      rejected: ["api-personal", "api-openai", "api-cloud-id", "oauth-start", "oauth-callback"],
    });
    const { ProviderAuthModal } = await loadModules();
    const snapshot = store.getSnapshot();
    const markup = renderToStaticMarkup(
      <ProviderAuthModal
        open
        loading={false}
        submitting={false}
        error={snapshot.providerAuthError}
        providers={snapshot.providerAuthProviders}
        connectedProviderIds={[]}
        authMethods={snapshot.providerAuthMethods}
        onSelect={store.startProviderAuth}
        onSubmitApiKey={store.submitProviderApiKey}
        onConnectCloudProvider={store.connectCloudProvider}
        onSubmitOAuth={store.completeProviderAuthOAuth}
        onClose={() => store.closeProviderAuthModal()}
      />,
    );
    expect(markup).toContain(CLOUD_PROVIDER_NAME);
    expect(markup).not.toContain(PERSONAL_PROVIDER_ID);
    expect(markup).not.toContain(">openai<");
    store.dispose();
  });

  test("with the restriction off, the same personal API key is stored for that provider id", async () => {
    installFetch({});
    const { createProviderAuthStore } = await signInMember();
    const sets: Array<{ providerID?: string; auth?: { type?: string; key?: string } }> = [];
    const client = {
      global: { health: async () => ({ data: { healthy: true } }) },
      instance: { dispose: async () => ({ data: true }) },
      auth: {
        set: async (input: { providerID?: string; auth?: { type?: string; key?: string } }) => {
          sets.push(input);
          return { data: true };
        },
      },
      provider: {
        auth: async () => ({ data: { [PERSONAL_PROVIDER_ID]: [{ type: "api", label: "API key" }] } }),
        list: async () => ({
          data: {
            all: [{ id: PERSONAL_PROVIDER_ID, name: "Anthropic", env: ["ANTHROPIC_API_KEY"] }],
            connected: [PERSONAL_PROVIDER_ID],
            default: {},
          },
        }),
        oauth: {
          authorize: async () => ({ data: { url: "https://example.test/oauth" } }),
          callback: async () => ({ data: true }),
        },
      },
      config: {
        get: async () => ({ data: { disabled_providers: [] } }),
      },
    };
    const store = createProviderAuthStore({
      client: () => client as never,
      providers: () => [{ id: PERSONAL_PROVIDER_ID, name: "Anthropic", env: ["ANTHROPIC_API_KEY"] }] as never,
      providerDefaults: () => ({}),
      providerConnectedIds: () => [],
      disabledProviders: () => [],
      selectedWorkspaceDisplay: () =>
        ({
          id: "ws-1",
          name: "Workspace",
          path: "/tmp/openwork-workspace",
          preset: "starter",
          workspaceType: "local",
        }) as never,
      selectedWorkspaceRoot: () => "/tmp/openwork-workspace",
      runtimeWorkspaceId: () => "ws-1",
      openworkServer: {
        getSnapshot: () =>
          ({
            openworkServerStatus: "disconnected",
            openworkServerClient: null,
            openworkServerCapabilities: null,
          }) as never,
      } as never,
      setProviders: () => {},
      setProviderDefaults: () => {},
      setProviderConnectedIds: () => {},
      setDisabledProviders: () => {},
      markOpencodeConfigReloadRequired: () => {},
      checkRestriction: () => false,
    } as never);
    store.start();
    const message = await store.submitProviderApiKey(PERSONAL_PROVIDER_ID, PLACEHOLDER_KEY);
    expect(typeof message).toBe("string");
    expect(sets.map((entry) => entry.providerID)).toEqual([PERSONAL_PROVIDER_ID]);
    expect(sets[0]?.auth?.type).toBe("api");
    expect(sets[0]?.auth?.key).toBe(PLACEHOLDER_KEY);
    store.dispose();
  });

  test("zen restriction still blocks the built-in opencode provider when cloud-only is off", async () => {
    installFetch({ blockZenModel: true });
    const { createProviderAuthStore, ProviderAuthModal } = await signInMember();
    const sets: Array<{ providerID?: string }> = [];
    const authorizes: string[] = [];
    const client = {
      global: { health: async () => ({ data: { healthy: true } }) },
      instance: { dispose: async () => ({ data: true }) },
      auth: {
        set: async (input: { providerID?: string }) => {
          sets.push(input);
          return { data: true };
        },
      },
      provider: {
        auth: async () => ({
          data: {
            [PERSONAL_PROVIDER_ID]: [{ type: "api", label: "API key" }],
            opencode: [{ type: "oauth", label: "OpenCode Zen" }],
          },
        }),
        list: async () => ({
          data: {
            all: [
              { id: PERSONAL_PROVIDER_ID, name: "Anthropic", env: ["ANTHROPIC_API_KEY"] },
              { id: "opencode", name: "OpenCode", env: [] },
            ],
            connected: [],
            default: {},
          },
        }),
        oauth: {
          authorize: async (input: { providerID: string }) => {
            authorizes.push(input.providerID);
            return { data: { url: "https://example.test/oauth", instructions: "" } };
          },
          callback: async () => ({ data: true }),
        },
      },
      config: {
        get: async () => ({ data: { disabled_providers: [] } }),
      },
    };
    const store = createProviderAuthStore({
      client: () => client as never,
      providers: () =>
        [
          { id: PERSONAL_PROVIDER_ID, name: "Anthropic", env: ["ANTHROPIC_API_KEY"] },
          { id: "opencode", name: "OpenCode", env: [] },
        ] as never,
      providerDefaults: () => ({}),
      providerConnectedIds: () => [],
      disabledProviders: () => [],
      selectedWorkspaceDisplay: () =>
        ({
          id: "ws-1",
          name: "Workspace",
          path: "/tmp/openwork-workspace",
          preset: "starter",
          workspaceType: "local",
        }) as never,
      selectedWorkspaceRoot: () => "/tmp/openwork-workspace",
      runtimeWorkspaceId: () => "ws-1",
      openworkServer: {
        getSnapshot: () =>
          ({
            openworkServerStatus: "disconnected",
            openworkServerClient: null,
            openworkServerCapabilities: null,
          }) as never,
      } as never,
      setProviders: () => {},
      setProviderDefaults: () => {},
      setProviderConnectedIds: () => {},
      setDisabledProviders: () => {},
      markOpencodeConfigReloadRequired: () => {},
      checkRestriction: ({ restriction }: { restriction: string }) => restriction === "blockZenModel",
    } as never);
    store.start();
    await store.openProviderAuthModal();
    let oauthRejected = false;
    try {
      await store.startProviderAuth("opencode", 0);
    } catch {
      oauthRejected = true;
    }
    expect({ authorizedProviderIds: authorizes, oauthRejected }).toEqual({
      authorizedProviderIds: [],
      oauthRejected: true,
    });
    const snapshot = store.getSnapshot();
    const markup = renderToStaticMarkup(
      <ProviderAuthModal
        open
        loading={false}
        submitting={false}
        error={null}
        providers={snapshot.providerAuthProviders}
        connectedProviderIds={[]}
        authMethods={snapshot.providerAuthMethods}
        onSelect={store.startProviderAuth}
        onSubmitApiKey={store.submitProviderApiKey}
        onConnectCloudProvider={store.connectCloudProvider}
        onSubmitOAuth={store.completeProviderAuthOAuth}
        onClose={() => store.closeProviderAuthModal()}
      />,
    );
    expect(markup).toContain(PERSONAL_PROVIDER_ID);
    expect(markup).not.toContain(">opencode<");
    await store.submitProviderApiKey(PERSONAL_PROVIDER_ID, PLACEHOLDER_KEY);
    expect(sets.map((entry) => entry.providerID)).toEqual([PERSONAL_PROVIDER_ID]);
    store.dispose();
  });

  test("settings model picker hides the personal model after cloud-only is required", async () => {
    installFetch({ disallowNonCloudModels: true });
    const { SettingsRoute, AppProviders, MemoryRouter, PlatformProvider, createDefaultPlatform } = await signInMember();
    const host = document.getElementById("root");
    if (!host) throw new Error("missing root");
    reactRoot = createRoot(host);
    await act(async () => {
      reactRoot?.render(
        <PlatformProvider value={createDefaultPlatform()}>
          <MemoryRouter initialEntries={["/settings/general"]}>
            <AppProviders>
              <SettingsRoute />
            </AppProviders>
          </MemoryRouter>
        </PlatformProvider>,
      );
    });
    await waitFor(
      () => [...document.querySelectorAll("button")].some((button) => (button.textContent ?? "").includes("Change") && !(button as HTMLButtonElement).disabled),
      "change-model button never became ready",
    );
    await act(async () => {
      clickButton("Change");
    });
    await waitFor(
      () => (document.body.textContent ?? "").includes(PERSONAL_MODEL_NAME) || (document.body.textContent ?? "").includes("Default model"),
      "model picker did not open",
    );
    const text = document.body.textContent ?? "";
    expect(text).not.toContain(PERSONAL_MODEL_NAME);
    expect(text).toContain("Org Model");
  });
});
