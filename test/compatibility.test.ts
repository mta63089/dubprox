import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { SessionAudio, encoderArgs } from "../src/audio.ts";
import { createEgress } from "../src/egress.ts";
import { externalLinkGuard, externalScheme } from "../src/navigation.ts";
import { createApp } from "../src/server.ts";
async function request(port: number, path: string) {
  return new Promise<number>((resolve, reject) =>
    http
      .get({ host: "127.0.0.1", port, path }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode!));
      })
      .on("error", reject),
  );
}
test("external schemes are distinguished from ordinary browser navigation", () => {
  for (const url of [
    "https://example.org",
    "http://example.org",
    "about:blank",
    "data:text/html,hello",
    "blob:https://example.org/id",
    "javascript:void(0)",
    "/relative",
  ])
    assert.equal(externalScheme(url), undefined);
  for (const scheme of ["magnet", "mailto", "tel", "file", "custom"])
    assert.equal(externalScheme(scheme + ":value"), scheme);
  assert.equal(externalScheme("MAGNET:?xt=example"), "magnet");
  assert.equal(externalScheme("x".repeat(17000) + ":"), undefined);
});
test("external anchor guard cancels external clicks and leaves HTTP links alone", () => {
  const handlers = new Map<string, (event: unknown) => void>();
  const notices: string[] = [];
  class Anchor {
    href: string;
    constructor(href: string) {
      this.href = href;
    }
    getAttribute() {
      return this.href;
    }
  }
  runInNewContext(externalLinkGuard, {
    HTMLAnchorElement: Anchor,
    HTMLAreaElement: class {},
    addEventListener: (name: string, fn: (event: unknown) => void) =>
      handlers.set(name, fn),
    dubproxExternalNotice: (value: string) => notices.push(value),
  });
  const click = (href: string) => {
    let prevented = false;
    let stopped = false;
    handlers.get("click")!({
      composedPath: () => [new Anchor(href)],
      preventDefault: () => {
        prevented = true;
      },
      stopImmediatePropagation: () => {
        stopped = true;
      },
    });
    return { prevented, stopped };
  };
  assert.deepEqual(click("https://example.org"), {
    prevented: false,
    stopped: false,
  });
  assert.deepEqual(click("mailto:person@example.org"), {
    prevented: true,
    stopped: true,
  });
  assert.deepEqual(click("magnet:?xt=example"), {
    prevented: true,
    stopped: true,
  });
  assert.deepEqual(notices, ["mailto:", "magnet:"]);
});
test("diagnostics distinguish policy, DNS, and connection-rate failures", async () => {
  const proxy = await createEgress({
    connectionRate: 0,
    connectionBurst: 2,
    resolve: async (host) => {
      if (host === "private.example") return "127.0.0.1";
      throw new Error("ENOTFOUND");
    },
  });
  try {
    assert.equal(await request(proxy.port, "http://private.example/"), 403);
    assert.equal(await request(proxy.port, "http://missing.example/"), 403);
    assert.equal(await request(proxy.port, "http://limited.example/"), 403);
    assert.equal(proxy.diagnostics.failureReasons.policy, 1);
    assert.equal(proxy.diagnostics.failureReasons.dns, 1);
    assert.equal(proxy.diagnostics.failureReasons.rate, 1);
    assert.equal(proxy.diagnostics.lastFailure, "rate");
    assert.equal(proxy.diagnostics.limits.connectionBurst, 2);
  } finally {
    proxy.close();
  }
});
test("an exhausted byte quota stops connections and reports the limit", async () => {
  const fixture = http.createServer((_req, res) => res.end("x".repeat(8192)));
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const port = (fixture.address() as net.AddressInfo).port;
  const proxy = await createEgress({
    maxBytes: 1024,
    resolve: async () => "93.184.216.34",
    dial: () => net.connect(port, "127.0.0.1"),
  });
  try {
    await new Promise<void>((resolve) => {
      const req = http.get(
        {
          host: "127.0.0.1",
          port: proxy.port,
          path: "http://fixture.example/",
        },
        (res) => {
          res.resume();
          res.on("end", resolve);
          res.on("error", resolve);
          res.on("close", resolve);
        },
      );
      req.on("error", () => resolve());
    });
    assert.equal(proxy.diagnostics.quotaExhausted, true);
    assert.ok(proxy.diagnostics.failureReasons.quota >= 1);
    assert.equal(await request(proxy.port, "http://fixture.example/"), 403);
  } finally {
    proxy.close();
    fixture.closeAllConnections();
    await new Promise<void>((resolve) => fixture.close(() => resolve()));
  }
});
test("disabled audio never starts a host audio recorder", async () => {
  const profile = await mkdtemp(join(tmpdir(), "dubprox-audio-test-"));
  try {
    const audio = await SessionAudio.create(profile, false);
    assert.equal(audio.state, "disabled");
    assert.deepEqual(audio.env, {});
    await audio.close();
    assert.ok(encoderArgs().includes("dubprox.monitor"));
    assert.ok(encoderArgs().includes("libopus"));
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});
test("audio and stop endpoints require an owned session", async () => {
  const app = createApp();
  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const url = `http://127.0.0.1:${(app.server.address() as net.AddressInfo).port}`;
  try {
    assert.equal((await fetch(url + "/api/audio")).status, 401);
    assert.equal(
      (await fetch(url + "/api/stop", { method: "POST" })).status,
      401,
    );
    assert.equal(
      (
        await fetch(url + "/api/audio", {
          headers: { origin: "https://other.example" },
        })
      ).status,
      403,
    );
  } finally {
    await app.close();
  }
});
