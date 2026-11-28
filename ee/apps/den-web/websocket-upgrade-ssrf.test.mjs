/**
 * Spec for the built-in Next.js server den-web starts with
 * `next start --hostname 0.0.0.0`.
 *
 * An absolute-form WebSocket upgrade from an unauthenticated client must not
 * make that server open a connection to the host in the request target, and
 * must not return that host's bytes to the client.
 *
 * This fails while ee/apps/den-web depends on next 16.2.1. It passes once that
 * dependency is next 16.2.5 or later. The version under test is read from
 * ee/apps/den-web/package.json so the assertion tracks the upgrade.
 *
 * Run: node --test ee/apps/den-web/websocket-upgrade-ssrf.test.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const appDir = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8"));
const nextVersion = pkg.dependencies.next;
const reactVersion = pkg.dependencies.react;
const reactDomVersion = pkg.dependencies["react-dom"];

const PROBE_PATH = "/secret-upgrade";
const PROBE_BODY = "fixture-internal-response";

test(
  "den-web next start does not proxy absolute-form websocket upgrades",
  { timeout: 180_000 },
  async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "den-web-next-upgrade-"));
    const hits = [];
    const internal = await listenInternal(hits);
    const targetPort = internal.address().port;
    let child = null;

    try {
      await installAndBuild(work);
      const started = await startNext(work);
      child = started.child;

      const response = await sendAbsoluteUpgrade({
        nextPort: started.port,
        targetPort,
      });

      await delay(400);

      assert.equal(
        hits.length,
        0,
        `next ${nextVersion} opened ${hits.length} connection(s) to 127.0.0.1:${targetPort}: ${JSON.stringify(hits)}`
      );
      assert.equal(
        response.includes(PROBE_BODY),
        false,
        `next ${nextVersion} returned the internal listener body to the client`
      );
    } finally {
      if (child) stopProcess(child);
      await new Promise((resolve) => internal.close(resolve));
      fs.rmSync(work, { recursive: true, force: true });
    }
  }
);

function listenInternal(hits) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      hits.push({ kind: "request", method: req.method, url: req.url, host: req.headers.host });
      res.end(PROBE_BODY);
    });
    server.on("upgrade", (req, socket) => {
      hits.push({ kind: "upgrade", method: req.method, url: req.url, host: req.headers.host });
      const body = Buffer.from(PROBE_BODY);
      socket.write(
        `HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\n\r\n`
      );
      socket.write(body);
      socket.end();
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function installAndBuild(work) {
  fs.writeFileSync(
    path.join(work, "package.json"),
    JSON.stringify({
      name: "den-web-upgrade-spec",
      private: true,
      dependencies: {
        next: nextVersion,
        react: reactVersion,
        "react-dom": reactDomVersion,
      },
    })
  );
  // Routing options that den-web's next.config.js actually sets. It has no
  // rewrites and no middleware. transpilePackages and outputFileTracingRoot
  // only affect the build graph, so they are omitted here.
  fs.writeFileSync(
    path.join(work, "next.config.js"),
    "module.exports = { reactStrictMode: true, skipTrailingSlashRedirect: true };\n"
  );
  fs.mkdirSync(path.join(work, "app"));
  fs.writeFileSync(
    path.join(work, "app/layout.js"),
    "export default function Layout({ children }) { return <html><body>{children}</body></html> }\n"
  );
  fs.writeFileSync(
    path.join(work, "app/page.js"),
    "export default function Page() { return <div>ok</div> }\n"
  );

  await run("npm", ["install", "--silent", "--no-audit", "--no-fund"], work);
  await run(process.execPath, [path.join(work, "node_modules/next/dist/bin/next"), "build"], work);
}

function startNext(work) {
  const child = spawn(
    process.execPath,
    [
      path.join(work, "node_modules/next/dist/bin/next"),
      "start",
      "--hostname",
      "0.0.0.0",
      "--port",
      "0",
    ],
    {
      cwd: work,
      detached: true,
      env: { ...process.env, NODE_ENV: "production" },
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  let log = "";
  const portReady = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`next start did not listen\n${log}`));
    }, 30_000);
    const onData = (buf) => {
      log += buf.toString();
      const match = log.match(/Local:\s+http:\/\/localhost:(\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`next start exited ${code}\n${log}`));
    });
  });

  return portReady.then((port) => ({ child, port }));
}

function sendAbsoluteUpgrade({ nextPort, targetPort }) {
  const payload = Buffer.from(
    `GET http://127.0.0.1:${targetPort}${PROBE_PATH} HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${nextPort}\r\n` +
      `Connection: Upgrade\r\n` +
      `Upgrade: websocket\r\n` +
      `Sec-WebSocket-Version: 13\r\n` +
      `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
      `\r\n`,
    "latin1"
  );

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port: nextPort });
    const chunks = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("latin1"));
    };
    socket.once("connect", () => socket.write(payload));
    socket.on("data", (chunk) => chunks.push(chunk));
    socket.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    socket.setTimeout(3000, () => socket.destroy());
    socket.once("close", finish);
  });
}

function run(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (buf) => {
      out += buf.toString();
    });
    child.stderr.on("data", (buf) => {
      out += buf.toString();
    });
    child.once("exit", (code) => {
      if (code === 0) resolve(out);
      else reject(new Error(`${cmd} ${args.join(" ")} exited ${code}\n${out}`));
    });
  });
}

function stopProcess(child) {
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
