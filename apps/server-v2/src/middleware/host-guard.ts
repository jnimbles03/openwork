import type { MiddlewareHandler } from "hono";
import { isIP } from "node:net";
import type { AppBindings } from "../context/request-context.js";
import { buildErrorResponse } from "../http.js";

export type HostGuardOptions = {
  allowedHosts?: Array<string>;
  bindHost: string;
};

const WILDCARD_BIND_HOSTS = new Set(["", "0.0.0.0", "::", "[::]"]);

function normalizeHostname(value: string) {
  return value.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function parseHostHeader(value: string) {
  let url: URL;
  try {
    url = new URL(`http://${value.trim()}`);
  } catch {
    return null;
  }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    return null;
  }
  return normalizeHostname(url.hostname);
}

export function createAllowedHostnameMatcher(options: HostGuardOptions) {
  const allowed = new Set<string>(["localhost"]);
  const bindHost = normalizeHostname(options.bindHost);
  if (!WILDCARD_BIND_HOSTS.has(bindHost)) {
    allowed.add(bindHost);
  }
  for (const host of options.allowedHosts ?? []) {
    const normalized = normalizeHostname(host);
    if (normalized) {
      allowed.add(normalized);
    }
  }

  // DNS rebinding needs an attacker-controlled name, so IP literals are safe to accept.
  return (hostname: string) => isIP(hostname) !== 0 || allowed.has(hostname);
}

export function parseAllowedHostsEnv(value: string | undefined) {
  return (value ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function createHostGuardMiddleware(options: HostGuardOptions): MiddlewareHandler<AppBindings> {
  const isAllowedHostname = createAllowedHostnameMatcher(options);

  return async (c, next) => {
    const rawHost = c.req.raw.headers.get("host");
    if (rawHost !== null) {
      const hostname = parseHostHeader(rawHost);
      if (!hostname || !isAllowedHostname(hostname)) {
        return c.json(
          buildErrorResponse({
            code: "forbidden",
            message: "The request Host is not allowed for this server.",
            requestId: c.get("requestId"),
          }),
          403,
        );
      }
    }
    await next();
  };
}
