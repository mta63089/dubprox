import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { RemoteBrowser } from "./browser.ts";
import type { EgressOptions } from "./egress.ts";
import { parseDestination } from "./egress.ts";
const staticFiles: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/viewer-utils.js": ["viewer-utils.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/ghost.svg": ["ghost.svg", "image/svg+xml"],
};
const root = fileURLToPath(new URL("../public/", import.meta.url));
const policy =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; media-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
function num(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}
function headers(res: ServerResponse) {
  res.setHeader("Content-Security-Policy", policy);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()",
  );
  res.setHeader("Cache-Control", "no-store");
}
function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}
async function body(req: IncomingMessage) {
  let count = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    count += c.length;
    if (count > 100000) throw new Error("Request too large");
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString() || "{}");
}
function sameOrigin(req: IncomingMessage, publicOrigin?: string) {
  const origin = req.headers.origin;
  const site = req.headers["sec-fetch-site"];
  if (site && site !== "same-origin" && site !== "none") return false;
  if (!origin) return true;
  try {
    return (
      origin ===
      (publicOrigin ??
        `${(req.socket as any).encrypted ? "https" : "http"}://${req.headers.host}`)
    );
  } catch {
    return false;
  }
}
function cookie(req: IncomingMessage) {
  return /(?:^|;\s*)dubprox=([a-f0-9]{64})(?:;|$)/.exec(
    req.headers.cookie ?? "",
  )?.[1];
}
type Session = {
  id: string;
  browser: RemoteBrowser;
  created: number;
  touched: number;
  clients: Set<ServerResponse>;
  tokens: number;
  refill: number;
  busy: Promise<unknown>;
  queued: number;
};
export function createApp(
  opts: {
    chrome?: string;
    noSandbox?: boolean;
    egress?: EgressOptions;
    maxSessions?: number;
    idleMs?: number;
    lifeMs?: number;
    publicOrigin?: string;
    secureCookie?: boolean;
    audio?: boolean;
  } = {},
) {
  const sessions = new Map<string, Session>();
  const creation = new Map<
    string,
    {
      count: number;
      until: number;
    }
  >();
  let pending = 0;
  let stopping = false;
  const max = opts.maxSessions ?? num(process.env.MAX_SESSIONS, 4, 1, 100),
    idle = opts.idleMs ?? num(process.env.IDLE_MINUTES, 10, 1, 120) * 60000,
    life = opts.lifeMs ?? num(process.env.SESSION_MINUTES, 45, 1, 240) * 60000;
  const egress = opts.egress ?? {
    maxBytes: num(process.env.PROXY_MAX_MIB, 250, 50, 4096) * 1048576,
    maxConnections: num(process.env.PROXY_MAX_CONNECTIONS, 64, 16, 128),
    connectionRate: num(process.env.PROXY_CONNECTION_RATE, 30, 5, 60),
    connectionBurst: num(process.env.PROXY_CONNECTION_BURST, 90, 10, 180),
  };
  const origin = opts.publicOrigin ?? process.env.PUBLIC_ORIGIN;
  const secure = opts.secureCookie ?? (origin?.startsWith("https://") || false);
  function setCookie(res: ServerResponse, id: string) {
    res.setHeader(
      "Set-Cookie",
      `dubprox=${id}; Path=/; HttpOnly; SameSite=Strict; ${secure ? "Secure; " : ""}Max-Age=${id ? Math.ceil(life / 1000) : 0}`,
    );
  }
  function broadcast(s: Session, event: string, data: unknown) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of s.clients) {
      if (res.destroyed) {
        s.clients.delete(res);
        continue;
      }
      if (res.writableLength > 4000000) {
        if (event === "frame") continue;
        res.end();
        s.clients.delete(res);
        continue;
      }
      res.write(payload);
    }
  }
  async function remove(s: Session) {
    if (!sessions.delete(s.id)) return;
    broadcast(s, "ended", { message: "This session has ended." });
    for (const res of s.clients) res.end();
    s.clients.clear();
    await s.browser.close();
  }
  function take(s: Session) {
    const now = Date.now();
    s.tokens = Math.min(90, s.tokens + (now - s.refill) * 0.035);
    s.refill = now;
    if (s.tokens < 1) return false;
    s.tokens--;
    return true;
  }
  const server = http.createServer(async (req, res) => {
    headers(res);
    try {
      const path = new URL(req.url ?? "/", "http://local").pathname;
      const id = cookie(req);
      let s = id ? sessions.get(id) : undefined;
      if (req.method === "GET" && staticFiles[path]) {
        const [file, type] = staticFiles[path];
        res.writeHead(200, { "Content-Type": type });
        res.end(await readFile(root + file));
        return;
      }
      if (!path.startsWith("/api/")) {
        json(res, 404, { error: "Not found" });
        return;
      }
      if (!sameOrigin(req, origin)) {
        json(res, 403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (
        s &&
        (Date.now() - s.created > life || Date.now() - s.touched > idle)
      ) {
        await remove(s);
        setCookie(res, "");
        if (path === "/api/status") {
          json(res, 200, { active: false, expires: null });
          return;
        }
        if (path === "/api/session") s = undefined;
        else {
          json(res, 410, { error: "Session expired." });
          return;
        }
      }
      if (req.method === "GET" && path === "/api/status") {
        json(res, 200, {
          active: !!s,
          state: s?.browser.state,
          expires: s ? s.created + life : null,
        });
        return;
      }
      if (req.method === "POST" && path === "/api/session") {
        if (stopping) {
          json(res, 503, { error: "The service is shutting down." });
          return;
        }
        const data = await body(req);
        const url = parseDestination(String(data.url ?? ""));
        const display =
          data.display && typeof data.display === "object" ? data.display : {};
        if (s) {
          if (!take(s) || s.queued >= 6) {
            json(res, 429, { error: "Too many requests." });
            return;
          }
          s.touched = Date.now();
          s.queued++;
          const next = s.busy.then(async () => {
            await s.browser.configureDisplay(display);
            await s.browser.navigate(url.href);
          });
          s.busy = next.catch(() => {});
          try {
            await next;
          } finally {
            s.queued--;
          }
          json(res, 200, { state: s.browser.state, expires: s.created + life });
          return;
        }
        const ip = req.socket.remoteAddress ?? "unknown";
        const now = Date.now();
        let limit = creation.get(ip);
        if (!limit || limit.until < now) {
          limit = { count: 0, until: now + 60000 };
          creation.set(ip, limit);
        }
        if (limit.count >= 5) {
          json(res, 429, {
            error: "Too many new sessions. Try again shortly.",
          });
          return;
        }
        if (sessions.size + pending >= max) {
          json(res, 503, {
            error: "All proxy slots are in use. Try again shortly.",
          });
          return;
        }
        limit.count++;
        pending++;
        let browser: RemoteBrowser | undefined;
        try {
          browser = await RemoteBrowser.launch({
            chrome: opts.chrome,
            noSandbox:
              opts.noSandbox ?? process.env.CHROMIUM_NO_SANDBOX === "1",
            egress,
            display,
            audio: opts.audio ?? process.env.PROXY_AUDIO === "1",
          });
          if (stopping) {
            await browser.close();
            json(res, 503, { error: "The service is shutting down." });
            return;
          }
          const session: Session = {
            id: randomBytes(32).toString("hex"),
            browser,
            created: now,
            touched: now,
            clients: new Set(),
            tokens: 90,
            refill: now,
            busy: Promise.resolve(),
            queued: 0,
          };
          sessions.set(session.id, session);
          browser.on("state", (data) => broadcast(session, "state", data));
          browser.on("frame", (data) => broadcast(session, "frame", data));
          browser.on("dead", () => void remove(session));
          setCookie(res, session.id);
          void browser.navigate(url.href).catch(() => {});
          json(res, 201, { state: browser.state, expires: now + life });
        } catch (err) {
          await browser?.close();
          console.error("Browser launch failed:", (err as Error).message);
          json(res, 503, {
            error: "Could not start Chromium. Check server configuration.",
          });
        } finally {
          pending--;
        }
        return;
      }
      if (!s) {
        json(res, 401, { error: "Start a browsing session first." });
        return;
      }
      if (req.method === "GET" && path === "/api/events") {
        if (s.clients.size >= 3) {
          json(res, 429, { error: "Too many viewer connections." });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.flushHeaders();
        s.clients.add(res);
        res.write(`event: state\ndata: ${JSON.stringify(s.browser.state)}\n\n`);
        if (s.browser.frameEvent)
          res.write(
            `event: frame\ndata: ${JSON.stringify(s.browser.frameEvent)}\n\n`,
          );
        res.on("close", () => s.clients.delete(res));
        return;
      }
      if (req.method === "GET" && path === "/api/audio") {
        if (!s.browser.streamAudio(res))
          json(res, 409, { error: "Audio unavailable or already playing." });
        return;
      }
      if (req.method === "POST" && path === "/api/stop") {
        if (!take(s)) {
          json(res, 429, { error: "Too many requests." });
          return;
        }
        s.touched = Date.now();
        await s.browser.stopLoading();
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === "GET" && path === "/api/diagnostics") {
        json(res, 200, s.browser.diagnostics);
        return;
      }
      if (req.method === "GET" && path === "/api/snapshot") {
        if (!s.browser.frame) {
          json(res, 409, { error: "No image is available yet." });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "image/jpeg",
          "Content-Disposition": 'attachment; filename="dubprox-snapshot.jpg"',
        });
        res.end(Buffer.from(s.browser.frame, "base64"));
        return;
      }
      if (req.method === "POST" && path === "/api/end") {
        setCookie(res, "");
        await remove(s);
        json(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && path === "/api/action") {
        if (!take(s) || s.queued >= 6) {
          json(res, 429, { error: "Input rate limit reached." });
          return;
        }
        const data = await body(req);
        s.touched = Date.now();
        const run = async () => {
          switch (data.action) {
            case "navigate":
              await s.browser.navigate(String(data.url ?? ""));
              break;
            case "back":
              await s.browser.history(-1);
              break;
            case "forward":
              await s.browser.history(1);
              break;
            case "reload":
              await s.browser.reload();
              break;
            case "mobile":
              await s.browser.setViewport(!!data.value);
              break;
            case "releaseInput":
              await s.browser.releaseInput();
              break;
            case "display":
              await s.browser.configureDisplay({
                width: data.width,
                height: data.height,
                dpr: data.dpr,
                quality: data.quality,
              });
              break;
            case "input":
              if (
                data.revision !== undefined &&
                data.revision !== s.browser.state.revision
              )
                throw new Error("Display changed; retry input.");
              await s.browser.input(data.events);
              break;
            default:
              throw new Error("Unknown action");
          }
        };
        s.queued++;
        const next = s.busy.then(run);
        s.busy = next.catch(() => {});
        try {
          await next;
        } finally {
          s.queued--;
        }
        json(res, 200, { ok: true });
        return;
      }
      json(res, 404, { error: "Not found" });
    } catch (err) {
      if (!res.headersSent)
        json(res, 400, {
          error: err instanceof Error ? err.message : "Request failed.",
        });
      else res.end();
    }
  });
  server.requestTimeout = 45000;
  server.headersTimeout = 15000;
  const timer = setInterval(() => {
    const now = Date.now();
    for (const s of sessions.values()) {
      if (now - s.created > life || now - s.touched > idle) void remove(s);
      else
        for (const r of s.clients)
          if (!r.destroyed && r.writableLength < 100000)
            r.write(": heartbeat\n\n");
    }
    for (const [ip, v] of creation) if (v.until < now) creation.delete(ip);
  }, 10000);
  timer.unref();
  return {
    server,
    async close() {
      stopping = true;
      clearInterval(timer);
      await Promise.all([...sessions.values()].map(remove));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const app = createApp();
  const port = num(process.env.PORT, 3000, 1, 65535);
  const host = process.env.HOST ?? "127.0.0.1";
  if (
    process.env.CHROMIUM_NO_SANDBOX === "1" &&
    (host !== "127.0.0.1" || process.env.PUBLIC_ORIGIN)
  ) {
    console.error("Unsandboxed Chromium is restricted to local testing.");
    process.exit(1);
  }
  app.server.listen(port, host, () =>
    console.log(`Dubprox listening at http://${host}:${port}`),
  );
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => void app.close().then(() => process.exit(0)));
}
