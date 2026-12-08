import { lookup } from "node:dns/promises";
import http from "node:http";
import type { Socket } from "node:net";
import net from "node:net";
const blocked = new net.BlockList();
for (const [base, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as [string, number][])
  blocked.addSubnet(base, bits, "ipv4");
export function publicIPv4(ip: string) {
  return net.isIPv4(ip) && !blocked.check(ip, "ipv4");
}
export function parseDestination(value: string): URL {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096 || /[\x00-\x20\x7f\\]/.test(trimmed))
    throw new Error("Enter a valid website address.");
  const url = new URL(
    /^[a-z][a-z\d+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`,
  );
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    (url.port && url.port !== (url.protocol === "https:" ? "443" : "80"))
  )
    throw new Error(
      "Only public HTTP and HTTPS websites on standard ports are supported.",
    );
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    !host.includes(".") ||
    /(?:^|\.)(localhost|local|internal|home|lan|onion|test|invalid)$/.test(
      host,
    ) ||
    host.startsWith("[") ||
    (net.isIP(host) && !publicIPv4(host))
  )
    throw new Error("Private, local and non-public addresses are blocked.");
  return url;
}
export async function resolvePublic(host: string): Promise<string> {
  if (net.isIP(host)) {
    if (publicIPv4(host)) return host;
    throw new Error("Blocked destination");
  }
  const answers = await lookup(host, { family: 4, all: true });
  // Reject mixed public/private answers, not just the first result.
  if (!answers.length)
    throw new EgressFailure("Destination unavailable", "dns");
  if (answers.some((a) => !publicIPv4(a.address)))
    throw new EgressFailure("Blocked destination", "policy");
  return answers[0].address;
}
class EgressFailure extends Error {
  constructor(message: string, readonlyKind: string) {
    super(message);
    this.kind = readonlyKind;
  }
  kind: string;
}
export type EgressOptions = {
  resolve?: (host: string) => Promise<string>;
  dial?: (ip: string, port: number) => Socket;
  maxBytes?: number;
  maxConnections?: number;
  connectionRate?: number;
  connectionBurst?: number;
};
export async function createEgress(options: EgressOptions = {}) {
  const resolve = options.resolve ?? resolvePublic;
  const dial =
    options.dial ?? ((ip, port) => net.connect({ host: ip, port, family: 4 }));
  const maxBytes = options.maxBytes ?? 250 * 1024 * 1024;
  const maxConnections = options.maxConnections ?? 64;
  const sockets = new Set<Socket>();
  const clients = new Set<Socket>();
  let bytes = 0,
    closed = false,
    quotaRecorded = false,
    attempts = 0,
    blockedAttempts = 0,
    rateLimited = 0;
  const reasons: Record<string, number> = {
    policy: 0,
    dns: 0,
    connection: 0,
    rate: 0,
    quota: 0,
    concurrency: 0,
  };
  let lastFailure = "";
  function fail(kind: string, message: string): never {
    throw new EgressFailure(message, kind);
  }
  function record(error: unknown) {
    const kind = error instanceof EgressFailure ? error.kind : "policy";
    reasons[kind]++;
    lastFailure = kind;
  }
  function limit() {
    if (closed || bytes >= maxBytes)
      fail("quota", "Session traffic limit reached");
    if (sockets.size >= maxConnections)
      fail("concurrency", "Session concurrent connection limit reached");
  }
  const rate = options.connectionRate ?? 30,
    burst = options.connectionBurst ?? 90;
  let tokens = burst,
    refill = Date.now();
  function admit() {
    const now = Date.now();
    tokens = Math.min(
      burst,
      tokens + (Math.max(0, now - refill) * rate) / 1000,
    );
    refill = now;
    attempts++;
    if (tokens < 1) {
      rateLimited++;
      fail("rate", "Session connection rate limit reached");
    }
    tokens--;
  }
  function track(chunk: Buffer) {
    bytes += chunk.length;
    if (bytes >= maxBytes) {
      if (!quotaRecorded) {
        quotaRecorded = true;
        record(new EgressFailure("Session traffic limit reached", "quota"));
      }
      for (const s of sockets) s.destroy();
      for (const s of clients) s.destroy();
    }
  }
  async function connect(url: URL) {
    admit();
    limit();
    let ip: string;
    try {
      ip = await resolve(url.hostname);
    } catch (error) {
      if (error instanceof EgressFailure) throw error;
      fail("dns", "Destination DNS lookup failed");
    }
    if (!publicIPv4(ip)) fail("policy", "Blocked destination");
    limit();
    const socket = dial(
      ip,
      Number(url.port || (url.protocol === "https:" ? 443 : 80)),
    );
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.setTimeout(90000, () => {
      record(new EgressFailure("Connection idle timeout", "connection"));
      socket.destroy();
    });
    socket.on("error", () => {
      record(new EgressFailure("Upstream connection failed", "connection"));
      socket.destroy();
    });
    return socket;
  }
  const server = http.createServer(async (req, res) => {
    let socket: Socket | undefined;
    try {
      if (!req.url?.startsWith("http://"))
        throw new Error("Invalid proxy request");
      const url = parseDestination(req.url);
      if (url.protocol !== "http:") throw new Error("Invalid HTTP request");
      socket = await connect(url);
      const headers: http.OutgoingHttpHeaders = {
        ...req.headers,
        host: url.host,
      };
      for (const key of [
        "proxy-authorization",
        "proxy-connection",
        "connection",
        "keep-alive",
        "upgrade",
        "te",
        "trailer",
        "transfer-encoding",
        ...String(req.headers.connection ?? "")
          .split(",")
          .map((v) => v.trim().toLowerCase()),
      ])
        delete headers[key];
      // The agent never resolves DNS: the socket is pinned to the checked address.
      const upstream = http.request(
        {
          hostname: url.hostname,
          port: 80,
          path: url.pathname + url.search,
          method: req.method,
          headers,
          createConnection: () => socket!,
        },
        (incoming) => {
          const clean = { ...incoming.headers };
          for (const key of [
            "connection",
            "proxy-connection",
            "keep-alive",
            "transfer-encoding",
            "upgrade",
            "trailer",
            ...String(incoming.headers.connection ?? "")
              .split(",")
              .map((v) => v.trim().toLowerCase()),
          ])
            delete clean[key];
          res.writeHead(incoming.statusCode ?? 502, clean);
          incoming.on("data", track);
          incoming.pipe(res);
        },
      );
      upstream.on("error", () => {
        record(new EgressFailure("HTTP upstream failed", "connection"));
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      res.on("close", () => upstream.destroy());
      req.on("data", track);
      req.pipe(upstream);
    } catch (error) {
      record(error);
      blockedAttempts++;
      socket?.destroy();
      if (!res.headersSent) res.writeHead(403);
      res.end("Destination blocked or unavailable");
    }
  });
  server.on("connect", async (req, client, head) => {
    let upstream: Socket | undefined;
    try {
      if (!req.url || !/^[a-z\d.-]+:443$/i.test(req.url))
        throw new Error("Invalid tunnel");
      const url = parseDestination(`https://${req.url}`);
      upstream = await connect(url);
      const target = upstream;
      client.on("error", () => target.destroy());
      client.on("close", () => target.destroy());
      target.on("close", () => client.destroy());
      await new Promise<void>((ok, fail) => {
        if (!target.connecting) return ok();
        target.once("connect", ok);
        target.once("error", fail);
        target.once("close", () => fail(new Error("Connection closed")));
      });
      if (client.destroyed) {
        target.destroy();
        return;
      }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) {
        track(head);
        target.write(head);
      }
      client.on("data", track);
      target.on("data", track);
      client.pipe(target);
      target.pipe(client);
    } catch (error) {
      record(
        upstream
          ? new EgressFailure("Upstream connection failed", "connection")
          : error,
      );
      blockedAttempts++;
      upstream?.destroy();
      client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    }
  });
  server.on("connection", (s) => {
    clients.add(s);
    s.on("close", () => clients.delete(s));
    s.setTimeout(90000, () => s.destroy());
    if (clients.size > maxConnections * 2) s.destroy();
  });
  server.on("upgrade", (_req, s) => s.destroy());
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ok);
  });
  return {
    port: (server.address() as net.AddressInfo).port,
    get bytes() {
      return bytes;
    },
    get diagnostics() {
      return {
        bytes,
        connectionAttempts: attempts,
        blockedAttempts,
        rateLimited,
        activeConnections: sockets.size,
        limits: {
          maxBytes,
          maxConnections,
          connectionRate: rate,
          connectionBurst: burst,
        },
        failureReasons: { ...reasons },
        lastFailure,
        quotaExhausted: bytes >= maxBytes,
      };
    },
    close() {
      closed = true;
      for (const s of clients) s.destroy();
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}
