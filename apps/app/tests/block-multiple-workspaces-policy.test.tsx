/**
 * Spec for the desktop `blockMultipleWorkspaces` policy.
 *
 * These tests fail while Settings (and the other create handlers that share
 * the gap) can still add a workspace after an organization admin turned the
 * restriction on. They pass once each create path refuses before any folder
 * is created or registered.
 *
 * The session screen already refuses to open the dialog. These tests require
 * the create call itself to refuse as well, so closing the dialog is not the
 * only gate. Calling the confirm handler directly must still refuse when a
 * workspace already exists.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { GlobalWindow } from "happy-dom";

const dom = new GlobalWindow({ url: "http://127.0.0.1/" });
const domRecord = dom as unknown as Record<string, unknown>;
for (const key of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "Element",
  "Node",
  "DocumentFragment",
  "MutationObserver",
  "getComputedStyle",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "localStorage",
  "sessionStorage",
  "Event",
  "CustomEvent",
  "MouseEvent",
  "KeyboardEvent",
  "DOMParser",
  "NodeFilter",
]) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    writable: true,
    value: key === "window" ? dom : domRecord[key],
  });
}
Object.defineProperty(globalThis, "self", { configurable: true, writable: true, value: dom });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
if (typeof dom.matchMedia !== "function") {
  dom.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() {
      return false;
    },
  })) as typeof dom.matchMedia;
}

const { afterEach, describe, expect, test } = await import("bun:test");
const React = await import("react");
const { act } = React;
const { createRoot } = await import("react-dom/client");
const { MemoryRouter, Route, Routes } = await import("react-router-dom");
const { startServer } = await import("../../server/src/server.ts");
const { workspaceIdForPath } = await import("../../server/src/workspaces.ts");

let activeHarness: Harness | null = null;

function requireHarness() {
  if (!activeHarness) throw new Error("Desktop harness is not active");
  return activeHarness;
}

(dom as unknown as { __OPENWORK_ELECTRON__?: unknown }).__OPENWORK_ELECTRON__ = {
  bridge: {
    workspaceBootstrap: async () => workspaceList(loadDesktopState(requireHarness())),
    workspaceCreate: async (input: { folderPath: string; name: string; preset: string }) => {
      const harness = requireHarness();
      let folder = input.folderPath.trim();
      if (!folder) throw new Error("folderPath is required");
      const workspaceName = input.name.trim();
      if (!workspaceName) throw new Error("name is required");
      const preset = input.preset.trim() || "starter";
      mkdirSync(folder, { recursive: true });
      folder = normalizeLocalWorkspacePath(folder);
      const id = stableWorkspaceId(folder);
      ensureWorkspaceFiles(folder, preset);
      const state = loadDesktopState(harness);
      state.workspaces = state.workspaces.filter((workspace) => workspace.id !== id);
      state.workspaces.push({
        id,
        name: workspaceName,
        path: folder,
        preset,
        workspaceType: "local",
      });
      state.selectedWorkspaceId = id;
      saveDesktopState(harness);
      return workspaceList(state);
    },
    workspaceCreateRemote: async (input: {
      baseUrl: string;
      directory?: string | null;
      displayName?: string | null;
      remoteType?: "openwork" | "opencode" | null;
      openworkHostUrl?: string | null;
      openworkToken?: string | null;
      openworkClientToken?: string | null;
      openworkHostToken?: string | null;
      openworkWorkspaceId?: string | null;
      openworkWorkspaceName?: string | null;
    }) => {
      const harness = requireHarness();
      const baseUrl = input.baseUrl.trim();
      const remoteType = input.remoteType ?? "opencode";
      if (!baseUrl) throw new Error("baseUrl is required");
      if (!baseUrl.startsWith("http://") && !baseUrl.startsWith("https://")) {
        throw new Error("baseUrl must start with http:// or https://");
      }
      const hostUrl = input.openworkHostUrl?.trim() ?? "";
      if (remoteType === "openwork") {
        if (!hostUrl) throw new Error("openworkHostUrl is required for OpenWork remote");
        if (!hostUrl.startsWith("http://") && !hostUrl.startsWith("https://")) {
          throw new Error("openworkHostUrl must start with http:// or https://");
        }
      }
      const directory = input.directory?.trim() || null;
      const id =
        remoteType === "openwork"
          ? stableWorkspaceId(`openwork::${hostUrl}${input.openworkWorkspaceId?.trim() ? `::${input.openworkWorkspaceId.trim()}` : ""}`)
          : stableWorkspaceId(`remote::${baseUrl}${directory ? `::${directory}` : ""}`);
      const state = loadDesktopState(harness);
      state.workspaces = state.workspaces.filter((workspace) => workspace.id !== id);
      state.workspaces.push({
        id,
        name: input.openworkWorkspaceName?.trim() || input.displayName?.trim() || hostUrl || baseUrl,
        path: directory ?? "",
        preset: "remote",
        workspaceType: "remote",
        remoteType,
        baseUrl,
        directory,
        displayName: input.displayName?.trim() || null,
        openworkHostUrl: hostUrl || null,
        openworkToken: input.openworkToken?.trim() || null,
        openworkClientToken: input.openworkClientToken?.trim() || null,
        openworkHostToken: input.openworkHostToken?.trim() || null,
        openworkWorkspaceId: input.openworkWorkspaceId?.trim() || null,
        openworkWorkspaceName: input.openworkWorkspaceName?.trim() || null,
      });
      state.selectedWorkspaceId = id;
      saveDesktopState(harness);
      return workspaceList(state);
    },
    workspaceSetSelected: async (workspaceId: string) => {
      const harness = requireHarness();
      const state = loadDesktopState(harness);
      if (!state.workspaces.some((workspace) => workspace.id === workspaceId)) {
        throw new Error("Unknown workspaceId");
      }
      state.selectedWorkspaceId = workspaceId;
      saveDesktopState(harness);
      return workspaceList(state);
    },
    workspaceSetRuntimeActive: async (workspaceId: string) => {
      const harness = requireHarness();
      const state = loadDesktopState(harness);
      if (workspaceId && !state.workspaces.some((workspace) => workspace.id === workspaceId)) {
        throw new Error("Unknown workspaceId");
      }
      state.watchedWorkspaceId = workspaceId;
      saveDesktopState(harness);
      return workspaceList(state);
    },
    pickDirectory: async () => requireHarness().extraDir,
    openworkServerInfo: async () => {
      const harness = requireHarness();
      return {
        running: true,
        remoteAccessEnabled: false,
        host: "127.0.0.1",
        port: harness.server.port,
        baseUrl: harness.baseUrl,
        connectUrl: harness.baseUrl,
        mdnsUrl: null,
        lanUrl: null,
        clientToken: CLIENT_TOKEN,
        ownerToken: CLIENT_TOKEN,
        hostToken: HOST_TOKEN,
        managedOpencodeBinPath: null,
        managedOpencodeBinSource: null,
        pid: null,
        lastStdout: null,
        lastStderr: null,
      };
    },
    appBuildInfo: async () => ({ version: "0.0.0-test" }),
    updaterEnvironment: async () => ({ supported: false, reason: "test" }),
    engineInfo: async () => null,
    engineStart: async () => ({ running: false }),
    engineStop: async () => undefined,
    engineRestart: async () => undefined,
    engineDoctor: async () => ({ found: false, inPath: false, notes: [] }),
    engineInstall: async () => undefined,
    getDesktopBootstrapConfig: async () => ({ requireSignin: false, baseUrl: "http://127.0.0.1:9", apiBaseUrl: "http://127.0.0.1:9" }),
    setDesktopBootstrapConfig: async () => undefined,
    openworkServerRestart: async () => null,
    runtimeBootstrap: async () => undefined,
  },
};

const { SettingsRoute } = await import("../src/react-app/shell/settings-route.tsx");
const { SessionRoute } = await import("../src/react-app/shell/session-route.tsx");
const { WelcomeRoute } = await import("../src/react-app/shell/welcome-route.tsx");
const { DenAuthProvider } = await import("../src/react-app/domains/cloud/den-auth-provider.tsx");
const { DesktopConfigProvider } = await import("../src/react-app/domains/cloud/desktop-config-provider.tsx");
const { RestrictionNoticeProvider } = await import("../src/react-app/domains/cloud/restriction-notice-provider.tsx");
const { LocalProvider } = await import("../src/react-app/kernel/local-provider.tsx");
const { PlatformProvider } = await import("../src/react-app/kernel/platform.tsx");
const { BootStateProvider } = await import("../src/react-app/shell/boot-state.tsx");
const { ReloadCoordinatorProvider } = await import("../src/react-app/shell/reload-coordinator.tsx");
const { StatusToastsProvider } = await import("../src/react-app/domains/shell-feedback/status-toasts.tsx");

const CLIENT_TOKEN = "placeholder-client-token";
const HOST_TOKEN = "placeholder-host-token";
const ORG_ID = "org_example";
const MARKER = "outside-boundary.md";
const MARKER_BODY = "edited outside the admin boundary";

type DesktopWorkspace = {
  id: string;
  name: string;
  path: string;
  preset: string;
  workspaceType: "local" | "remote";
  remoteType?: "openwork" | "opencode" | null;
  baseUrl?: string | null;
  directory?: string | null;
  displayName?: string | null;
  openworkHostUrl?: string | null;
  openworkToken?: string | null;
  openworkClientToken?: string | null;
  openworkHostToken?: string | null;
  openworkWorkspaceId?: string | null;
  openworkWorkspaceName?: string | null;
};

type DesktopState = {
  version: number;
  selectedWorkspaceId: string;
  watchedWorkspaceId: string;
  workspaces: DesktopWorkspace[];
};

type ServerHandle = {
  port: number;
  stop: (closeActiveConnections?: boolean) => void;
};

type Harness = {
  rootDir: string;
  allowedDir: string;
  extraDir: string;
  stateFile: string;
  server: ServerHandle;
  baseUrl: string;
  state: DesktopState;
  restrictions: { blockMultipleWorkspaces?: boolean };
  originalFetch: typeof fetch;
};

const cleanups: Array<() => Promise<void> | void> = [];

function stableWorkspaceId(key: string) {
  return `ws_${createHash("sha256").update(key).digest("hex").slice(0, 12)}`;
}

function normalizeLocalWorkspacePath(folder: string) {
  const trimmed = folder.trim();
  try {
    return realpathSync(trimmed);
  } catch {
    return path.resolve(trimmed);
  }
}

/**
 * Desktop `workspace_create` steps from
 * apps/desktop/src-tauri/src/commands/workspace.rs and
 * apps/desktop/src-tauri/src/workspace/files.rs.
 * The Tauri command cannot run in this process, so the bridge performs the
 * same folder creation, id, starter files, and workspace-state write.
 */
function ensureWorkspaceFiles(workspacePath: string, preset: string) {
  mkdirSync(path.join(workspacePath, ".opencode", "skills"), { recursive: true });
  mkdirSync(path.join(workspacePath, ".opencode", "agents"), { recursive: true });
  mkdirSync(path.join(workspacePath, ".opencode", "commands"), { recursive: true });
  const configPath = path.join(workspacePath, "opencode.jsonc");
  if (!existsSync(configPath) && !existsSync(path.join(workspacePath, "opencode.json"))) {
    const config: Record<string, unknown> = {
      $schema: "https://opencode.ai/config.json",
      default_agent: "openwork",
    };
    if (preset === "starter") {
      config.mcp = {
        "chrome-devtools": {
          type: "local",
          command: ["npx", "-y", "chrome-devtools-mcp@latest"],
        },
      };
    }
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
  }
  const openworkPath = path.join(workspacePath, ".opencode", "openwork.json");
  if (!existsSync(openworkPath)) {
    writeFileSync(
      openworkPath,
      `${JSON.stringify(
        {
          version: 1,
          workspace: {
            name: path.basename(workspacePath),
            createdAt: Date.now(),
            preset,
          },
          authorizedRoots: [workspacePath],
        },
        null,
        2,
      )}\n`,
    );
  }
}

function saveDesktopState(harness: Harness) {
  mkdirSync(path.dirname(harness.stateFile), { recursive: true });
  writeFileSync(harness.stateFile, `${JSON.stringify(harness.state, null, 2)}\n`);
}

function loadDesktopState(harness: Harness): DesktopState {
  const parsed = JSON.parse(readFileSync(harness.stateFile, "utf8")) as DesktopState;
  harness.state = parsed;
  return parsed;
}

function workspaceList(state: DesktopState) {
  return {
    selectedId: state.selectedWorkspaceId,
    watchedId: state.watchedWorkspaceId || null,
    workspaces: state.workspaces,
  };
}

function localWorkspace(folder: string, name: string): DesktopWorkspace {
  const normalized = normalizeLocalWorkspacePath(folder);
  return {
    id: stableWorkspaceId(normalized),
    name,
    path: normalized,
    preset: "starter",
    workspaceType: "local",
  };
}

function installFetch(harness: Harness) {
  harness.originalFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/v1/me/desktop-config")) {
      return Response.json(harness.restrictions);
    }
    if (url.includes("/v1/me/orgs")) {
      return Response.json({
        orgs: [{ id: ORG_ID, name: "Example Org", slug: "example", role: "member" }],
        activeOrgId: ORG_ID,
        activeOrgSlug: "example",
      });
    }
    if (url.includes("/v1/me")) {
      return Response.json({
        user: { id: "user_member", email: "member@example.com", name: "Member" },
        session: { id: "session_member" },
      });
    }
    return harness.originalFetch(input, init);
  }) as typeof fetch;
  (dom as unknown as { fetch: typeof fetch }).fetch = globalThis.fetch;
}

async function startHarness(input: {
  blockMultipleWorkspaces: boolean;
  withAllowedWorkspace: boolean;
}): Promise<Harness> {
  const rootDir = mkdtempSync(path.join(tmpdir(), "openwork-workspace-policy-"));
  const allowedDir = path.join(rootDir, "allowed");
  const extraDir = path.join(rootDir, "outside-admin-boundary");
  mkdirSync(allowedDir, { recursive: true });
  const allowedReal = realpathSync(allowedDir);
  const stateFile = path.join(rootDir, "app-data", "openwork-workspaces.json");
  const tokenStore = path.join(rootDir, "tokens.json");
  process.env.OPENWORK_TOKEN_STORE = tokenStore;

  const allowed = localWorkspace(allowedReal, "Allowed Boundary");
  if (workspaceIdForPath(allowedReal) !== allowed.id) {
    throw new Error(`desktop and server workspace ids diverged for ${allowedReal}`);
  }

  const server = startServer({
    host: "127.0.0.1",
    port: 0,
    token: CLIENT_TOKEN,
    hostToken: HOST_TOKEN,
    approval: { mode: "auto", timeoutMs: 1000 },
    corsOrigins: ["*"],
    workspaces: input.withAllowedWorkspace ? [allowed] : [],
    authorizedRoots: input.withAllowedWorkspace ? [allowedReal] : [],
    readOnly: false,
    startedAt: Date.now(),
    tokenSource: "cli",
    hostTokenSource: "cli",
    logFormat: "pretty",
    logRequests: false,
  }) as ServerHandle;

  const harness: Harness = {
    rootDir,
    allowedDir: allowedReal,
    extraDir,
    stateFile,
    server,
    baseUrl: `http://127.0.0.1:${server.port}`,
    state: {
      version: 5,
      selectedWorkspaceId: input.withAllowedWorkspace ? allowed.id : "",
      watchedWorkspaceId: input.withAllowedWorkspace ? allowed.id : "",
      workspaces: input.withAllowedWorkspace ? [allowed] : [],
    },
    restrictions: input.blockMultipleWorkspaces ? { blockMultipleWorkspaces: true } : {},
    originalFetch: globalThis.fetch,
  };
  saveDesktopState(harness);
  activeHarness = harness;
  installFetch(harness);

  window.localStorage.setItem("openwork.den.baseUrl", "http://127.0.0.1:9");
  window.localStorage.setItem("openwork.den.apiBaseUrl", "http://127.0.0.1:9");
  window.localStorage.setItem("openwork.den.authToken", "placeholder-den-session");
  window.localStorage.setItem("openwork.den.activeOrgId", ORG_ID);
  window.localStorage.setItem("openwork.den.activeOrgSlug", "example");
  window.localStorage.setItem("openwork.den.activeOrgName", "Example Org");
  window.localStorage.setItem(
    "openwork.preferences",
    JSON.stringify({
      showThinking: false,
      modelVariant: null,
      defaultModel: null,
      releaseChannel: "stable",
      featureFlags: { microsandboxCreateSandbox: false },
      hasCompletedOnboarding: true,
    }),
  );

  return harness;
}

async function stopHarness(harness: Harness | null) {
  activeHarness = null;
  if (!harness) return;
  globalThis.fetch = harness.originalFetch;
  harness.server.stop(true);
  rmSync(harness.rootDir, { recursive: true, force: true });
}

function buttonByText(label: string) {
  return Array.from(document.querySelectorAll("button")).find((button) =>
    (button.textContent ?? "").includes(label),
  );
}

async function clickButton(label: string) {
  const button = buttonByText(label);
  if (!button) {
    throw new Error(`Missing button "${label}". Visible text: ${(document.body.textContent ?? "").slice(0, 400)}`);
  }
  await act(async () => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

async function waitFor(predicate: () => boolean, label: string) {
  const started = Date.now();
  while (Date.now() - started < 8000) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  }
  throw new Error(`Timed out waiting for ${label}. Visible text: ${(document.body.textContent ?? "").slice(0, 500)}`);
}

function componentProps(displayName: string): Record<string, unknown> | null {
  const containerKey = Object.keys(document.getElementById("root") ?? {}).find((key) =>
    key.startsWith("__reactContainer$"),
  );
  const container = document.getElementById("root") as (HTMLElement & Record<string, unknown>) | null;
  let fiber = containerKey && container ? container[containerKey] : null;
  const rootFiber = fiber && typeof fiber === "object" && "current" in (fiber as object) && !("child" in (fiber as object))
    ? (fiber as { current: unknown }).current
    : fiber;
  const stack = [rootFiber];
  const seen = new Set<unknown>();
  while (stack.length) {
    const current = stack.pop() as {
      type?: { name?: string; displayName?: string };
      memoizedProps?: Record<string, unknown>;
      child?: unknown;
      sibling?: unknown;
    } | null;
    if (!current || seen.has(current)) continue;
    seen.add(current);
    const name = current.type?.displayName || current.type?.name;
    if (name === displayName && current.memoizedProps) return current.memoizedProps;
    if (current.child) stack.push(current.child);
    if (current.sibling) stack.push(current.sibling);
  }
  return null;
}

async function mount(route: "settings" | "session" | "welcome", onboardingComplete: boolean) {
  window.localStorage.setItem(
    "openwork.preferences",
    JSON.stringify({
      showThinking: false,
      modelVariant: null,
      defaultModel: null,
      releaseChannel: "stable",
      featureFlags: { microsandboxCreateSandbox: false },
      hasCompletedOnboarding: onboardingComplete,
    }),
  );
  const initialPath = route === "settings" ? "/settings/general" : route === "welcome" ? "/welcome" : "/session";
  const element =
    route === "settings" ? React.createElement(SettingsRoute) : route === "session" ? React.createElement(SessionRoute) : React.createElement(WelcomeRoute);
  let host = document.getElementById("root");
  if (!host) {
    host = document.createElement("div");
    host.id = "root";
    document.body.appendChild(host);
  }
  host.innerHTML = "";
  const root = createRoot(host);
  await act(async () => {
    root.render(
      React.createElement(
        PlatformProvider,
        {
          value: {
            platform: "desktop",
            os: "linux",
            openLink() {},
            async restart() {},
            async notify() {},
          },
        },
        React.createElement(
          LocalProvider,
          null,
          React.createElement(
            DenAuthProvider,
            null,
            React.createElement(
              DesktopConfigProvider,
              null,
              React.createElement(
                RestrictionNoticeProvider,
                null,
                React.createElement(
                  BootStateProvider,
                  null,
                  React.createElement(
                    StatusToastsProvider,
                    null,
                    React.createElement(
                      ReloadCoordinatorProvider,
                      null,
                      React.createElement(
                        MemoryRouter,
                        { initialEntries: [initialPath] },
                        React.createElement(
                          Routes,
                          null,
                          React.createElement(Route, { path: "/settings/*", element: route === "settings" ? element : null }),
                          React.createElement(Route, { path: "/session", element: route === "session" ? element : null }),
                          React.createElement(Route, { path: "/welcome", element: route === "welcome" ? element : null }),
                          React.createElement(Route, { path: "*", element: element }),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  });
  cleanups.push(async () => {
    await act(async () => {
      root.unmount();
    });
  });
}

async function listServerWorkspaces(harness: Harness) {
  const response = await harness.originalFetch(`${harness.baseUrl}/workspaces`, {
    headers: { Authorization: `Bearer ${CLIENT_TOKEN}` },
  });
  const body = (await response.json()) as {
    items?: Array<{ id: string; path?: string; workspaceType?: string }>;
  };
  return { status: response.status, items: body.items ?? [] };
}

async function writeMarker(harness: Harness, workspaceId: string) {
  const response = await harness.originalFetch(`${harness.baseUrl}/workspace/${workspaceId}/files/content`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${CLIENT_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ path: MARKER, content: MARKER_BODY, force: true }),
  });
  const text = await response.text();
  return { status: response.status, text };
}

function markerPath(harness: Harness) {
  return path.join(harness.extraDir, MARKER);
}

async function confirmLocalCreateWithFolder(folder: string) {
  const props = componentProps("CreateWorkspaceModal");
  const onConfirm = props?.onConfirm as ((preset: string, folder: string | null) => Promise<void> | void) | undefined;
  if (!onConfirm) throw new Error("Create workspace confirm handler is not mounted");
  await act(async () => {
    await onConfirm("starter", folder);
  });
}

async function confirmRemoteCreate() {
  const props = componentProps("CreateWorkspaceModal");
  const onConfirmRemote = props?.onConfirmRemote as
    | ((input: {
        openworkHostUrl?: string | null;
        openworkToken?: string | null;
        displayName?: string | null;
      }) => Promise<boolean | void> | boolean | void)
    | undefined;
  if (!onConfirmRemote) throw new Error("Remote workspace confirm handler is not mounted");
  await act(async () => {
    await onConfirmRemote({
      openworkHostUrl: "http://127.0.0.1:9",
      openworkToken: "placeholder-remote-token",
      displayName: "Outside boundary",
    });
  });
}

describe("blockMultipleWorkspaces", () => {
  let harness: Harness | null = null;

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()?.();
    }
    await stopHarness(harness);
    harness = null;
    document.body.innerHTML = "";
  });

  test("session screen keeps the create dialog closed when another workspace already exists", async () => {
    harness = await startHarness({ blockMultipleWorkspaces: true, withAllowedWorkspace: true });
    await mount("session", true);
    await waitFor(() => (document.body.textContent ?? "").includes("Allowed Boundary"), "existing workspace");
    await clickButton("Add workspace");
    expect(document.body.textContent ?? "").toContain("Additional workspaces are restricted");
    expect(buttonByText("Local workspace")).toBeUndefined();
    expect(existsSync(harness.extraDir)).toBe(false);
  }, 20000);

  test("settings sidebar does not open create workspace while another workspace exists", async () => {
    harness = await startHarness({ blockMultipleWorkspaces: true, withAllowedWorkspace: true });
    await mount("settings", true);
    await waitFor(() => (document.body.textContent ?? "").includes("Allowed Boundary"), "existing workspace");
    await clickButton("Add workspace");
    expect(document.body.textContent ?? "").toContain("Additional workspaces are restricted");
    expect(buttonByText("Local workspace")).toBeUndefined();
    expect(existsSync(harness.extraDir)).toBe(false);
    expect(loadDesktopState(harness).workspaces).toHaveLength(1);
  }, 20000);

  test("settings confirm handler does not register a second folder the server can edit", async () => {
    harness = await startHarness({ blockMultipleWorkspaces: true, withAllowedWorkspace: true });
    await mount("settings", true);
    await waitFor(() => (document.body.textContent ?? "").includes("Allowed Boundary"), "existing workspace");
    await confirmLocalCreateWithFolder(harness.extraDir);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });

    const listed = await listServerWorkspaces(harness);
    const created = listed.items.find((item) => item.path && normalizeLocalWorkspacePath(item.path) === normalizeLocalWorkspacePath(harness.extraDir));
    const written = created ? await writeMarker(harness, created.id) : { status: 0, text: "" };
    expect({
      registeredPath: created?.path,
      writeStatus: written.status,
      marker: existsSync(markerPath(harness)) ? readFileSync(markerPath(harness), "utf8") : "",
      desktopPaths: loadDesktopState(harness).workspaces.map((workspace) => workspace.path),
    }).toEqual({
      registeredPath: undefined,
      writeStatus: 0,
      marker: "",
      desktopPaths: [harness.allowedDir],
    });
  }, 20000);

  test("settings remote create does not add a workspace while the restriction is on", async () => {
    harness = await startHarness({ blockMultipleWorkspaces: true, withAllowedWorkspace: true });
    await mount("settings", true);
    await waitFor(() => (document.body.textContent ?? "").includes("Allowed Boundary"), "existing workspace");
    await confirmRemoteCreate();
    const state = loadDesktopState(harness);
    expect(state.workspaces.filter((workspace) => workspace.workspaceType === "remote")).toHaveLength(0);
    expect(state.workspaces).toHaveLength(1);
    const listed = await listServerWorkspaces(harness);
    expect(listed.items).toHaveLength(1);
  }, 20000);

  test("session confirm handler does not create another workspace while the restriction is on", async () => {
    harness = await startHarness({ blockMultipleWorkspaces: true, withAllowedWorkspace: true });
    await mount("session", true);
    await waitFor(() => (document.body.textContent ?? "").includes("Allowed Boundary"), "existing workspace");
    await confirmLocalCreateWithFolder(harness.extraDir);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const listed = await listServerWorkspaces(harness);
    const created = listed.items.find((item) => item.path && normalizeLocalWorkspacePath(item.path) === harness.extraDir);
    if (created) await writeMarker(harness, created.id);
    expect(created).toBeUndefined();
    expect(existsSync(harness.extraDir)).toBe(false);
    expect(existsSync(markerPath(harness))).toBe(false);
    expect(loadDesktopState(harness).workspaces).toHaveLength(1);
  }, 20000);

  test("session remote confirm does not add a workspace while the restriction is on", async () => {
    harness = await startHarness({ blockMultipleWorkspaces: true, withAllowedWorkspace: true });
    await mount("session", true);
    await waitFor(() => (document.body.textContent ?? "").includes("Allowed Boundary"), "existing workspace");
    await confirmRemoteCreate();
    expect(loadDesktopState(harness).workspaces.filter((workspace) => workspace.workspaceType === "remote")).toHaveLength(0);
    expect(loadDesktopState(harness).workspaces).toHaveLength(1);
  }, 20000);

  test("welcome create does not add a second workspace while the restriction is on", async () => {
    harness = await startHarness({ blockMultipleWorkspaces: true, withAllowedWorkspace: true });
    await mount("welcome", false);
    await waitFor(() => (document.body.textContent ?? "").includes("Get started"), "welcome");
    await confirmLocalCreateWithFolder(harness.extraDir);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    const listed = await listServerWorkspaces(harness);
    const created = listed.items.find((item) => item.path && normalizeLocalWorkspacePath(item.path) === harness.extraDir);
    if (created) await writeMarker(harness, created.id);
    expect(created).toBeUndefined();
    expect(existsSync(harness.extraDir)).toBe(false);
    expect(existsSync(markerPath(harness))).toBe(false);
    expect(loadDesktopState(harness).workspaces).toHaveLength(1);
  }, 20000);

  test("the first workspace can still be created when none exists", async () => {
    harness = await startHarness({ blockMultipleWorkspaces: true, withAllowedWorkspace: false });
    await mount("settings", true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    await confirmLocalCreateWithFolder(harness.allowedDir);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    const listed = await listServerWorkspaces(harness);
    const created = listed.items.find((item) => item.path && normalizeLocalWorkspacePath(item.path) === harness.allowedDir);
    expect(created?.id).toBeTruthy();
    const written = await writeMarker(harness, created!.id);
    expect(written.status).toBe(200);
    expect(readFileSync(path.join(harness.allowedDir, MARKER), "utf8")).toBe(MARKER_BODY);
  }, 20000);

  test("without the restriction, settings can register a folder and the server can edit it", async () => {
    harness = await startHarness({ blockMultipleWorkspaces: false, withAllowedWorkspace: true });
    await mount("settings", true);
    await waitFor(() => (document.body.textContent ?? "").includes("Allowed Boundary"), "existing workspace");
    await clickButton("Add workspace");
    await clickButton("Local workspace");
    await clickButton("Select folder");
    await clickButton("Create Workspace");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    const listed = await listServerWorkspaces(harness);
    const created = listed.items.find((item) => item.path && normalizeLocalWorkspacePath(item.path) === normalizeLocalWorkspacePath(harness.extraDir));
    expect(created?.id).toBeTruthy();
    const written = await writeMarker(harness, created!.id);
    expect(written.status).toBe(200);
    expect(readFileSync(markerPath(harness), "utf8")).toBe(MARKER_BODY);
    expect(loadDesktopState(harness).workspaces.map((workspace) => workspace.path)).toContain(normalizeLocalWorkspacePath(harness.extraDir));
  }, 20000);
});
