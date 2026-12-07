import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import net from "node:net";
import test from "node:test";
import { RemoteBrowser } from "../src/browser.ts";
import { createEgress, parseDestination, publicIPv4 } from "../src/egress.ts";
import { createApp } from "../src/server.ts";
const listen = async (server: http.Server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (server.address() as net.AddressInfo).port;
};
const close = (server: http.Server) =>
  new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
async function waitFor(check: () => boolean, ms = 12000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Timed out waiting for browser state");
}
test("destination validation blocks private, encoded, non-HTTP and custom-port destinations", () => {
  for (const s of [
    "localhost",
    "http://127.0.0.1",
    "http://2130706433",
    "http://0x7f000001",
    "http://169.254.169.254",
    "http://192.168.0.1",
    "http://[::1]",
    "http://10.1.2.3",
    "http://100.64.0.1",
    "file:///etc/passwd",
    "https://user:pass@example.com",
    "https://example.com:8080",
    "http://example.com\\@127.0.0.1",
  ])
    assert.throws(() => parseDestination(s), s);
  assert.equal(parseDestination("example.com").href, "https://example.com/");
  assert.equal(publicIPv4("8.8.8.8"), true);
  assert.equal(publicIPv4("198.18.0.1"), false);
});
test("egress pins connections to checked IP and blocks private DNS answers", async () => {
  const fixture = http.createServer((req, res) =>
    res.end(`fixture:${req.url}`),
  );
  const port = await listen(fixture);
  let pinned = "";
  const egress = await createEgress({
    resolve: async (host) =>
      host === "blocked.example" ? "127.0.0.1" : "93.184.216.34",
    dial: (ip, p) => {
      pinned = `${ip}:${p}`;
      return net.connect(port, "127.0.0.1");
    },
  });
  try {
    const request = (url: string) =>
      new Promise<{ status: number; text: string }>((resolve, reject) => {
        http
          .get({ host: "127.0.0.1", port: egress.port, path: url }, (res) => {
            let text = "";
            res.on("data", (c) => (text += c));
            res.on("end", () => resolve({ status: res.statusCode!, text }));
          })
          .on("error", reject);
      });
    assert.deepEqual(await request("http://fixture.example/test?q=1"), {
      status: 200,
      text: "fixture:/test?q=1",
    });
    assert.equal(pinned, "93.184.216.34:80");
    assert.equal((await request("http://blocked.example/")).status, 403);
    assert.equal((await request("http://127.0.0.1/")).status, 403);
  } finally {
    egress.close();
    await close(fixture);
  }
});
test("application serves assets and rejects unauthorized and cross-origin requests", async () => {
  const app = createApp();
  const port = await listen(app.server);
  try {
    const base = `http://127.0.0.1:${port}`;
    const landing = await fetch(base);
    assert.equal(landing.status, 200);
    const html = await landing.text();
    assert.match(html, /id="launch-form"/);
    assert.match(html, /id="launch-url"/);
    assert.doesNotMatch(html, /landing-header|feature-strip|Go ghost/);
    assert.ok(landing.headers.get("content-security-policy"));
    assert.equal(
      (await fetch(base + "/api/action", { method: "POST", body: "{}" }))
        .status,
      401,
    );
    assert.equal(
      (
        await fetch(base + "/api/session", {
          method: "POST",
          headers: { origin: "https://evil.example" },
          body: "{}",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(base + "/api/session", {
          method: "POST",
          body: JSON.stringify({ url: "http://127.0.0.1" }),
        })
      ).status,
      400,
    );
  } finally {
    await app.close();
  }
});
test(
  "real Chromium follows links, handles typing, history and viewport changes through the proxy",
  { skip: process.env.RUN_NAVIGATION_TESTS !== "1", timeout: 60000 },
  async () => {
    const fixture = http.createServer((req, res) => {
      res.setHeader("Content-Type", "text/html");
      res.end(
        req.url?.startsWith("/next")
          ? "<title>Next</title><h1>Next page</h1>"
          : '<title>Start</title><style>body{margin:0}a{display:block;width:200px;height:50px}input{width:200px;height:45px}</style><a href="/next">Next page</a><form action="/next"><input name="q" autofocus></form>',
      );
    });
    const port = await listen(fixture);
    let browser: RemoteBrowser | undefined;
    try {
      browser = await RemoteBrowser.launch({
        noSandbox: process.env.CHROMIUM_NO_SANDBOX === "1",
        egress: {
          resolve: async (host) => {
            if (host === "fixture.example") return "93.184.216.34";
            throw new Error("Not in test fixture");
          },
          dial: (_ip, p) => {
            assert.equal(p, 80);
            return net.connect(port, "127.0.0.1");
          },
        },
      });
      const b = browser;
      await b.navigate("http://fixture.example/");
      await waitFor(
        () => b.state.title === "Start" && !!b.frame && !b.state.loading,
      );
      await b.input([
        {
          type: "mousePressed",
          x: 25,
          y: 20,
          button: "left",
          buttons: 1,
          clickCount: 1,
        },
        {
          type: "mouseReleased",
          x: 25,
          y: 20,
          button: "left",
          buttons: 0,
          clickCount: 1,
        },
      ]);
      await waitFor(
        () => b.state.title === "Next" && b.state.url.endsWith("/next"),
      );
      assert.ok(b.state.back);
      await b.history(-1);
      await waitFor(() => b.state.title === "Start");
      await b.input([
        {
          type: "mousePressed",
          x: 25,
          y: 70,
          button: "left",
          buttons: 1,
          clickCount: 1,
        },
        {
          type: "mouseReleased",
          x: 25,
          y: 70,
          button: "left",
          buttons: 0,
          clickCount: 1,
        },
        { type: "paste", text: "dubprox test" },
        {
          type: "keyDown",
          key: "Enter",
          code: "Enter",
          keyCode: 13,
          text: "\r",
        },
        { type: "keyUp", key: "Enter", code: "Enter", keyCode: 13 },
      ]);
      await waitFor(() => b.state.url.includes("q=dubprox+test"));
      await b.setViewport(true);
      assert.equal(b.state.width, 390);
      assert.equal(b.state.mobile, true);
      assert.ok(Buffer.from(b.frame, "base64").length > 100);
    } finally {
      await browser?.close();
      await close(fixture);
    }
  },
);
test(
  "Chromium session API starts, streams frames and clears the isolated profile",
  { skip: process.env.RUN_BROWSER_TESTS !== "1", timeout: 45000 },
  async () => {
    const app = createApp({
      noSandbox: process.env.CHROMIUM_NO_SANDBOX === "1",
      maxSessions: 1,
    });
    const port = await listen(app.server);
    const base = `http://127.0.0.1:${port}`;
    try {
      const created = await fetch(base + "/api/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://example.com" }),
      });
      assert.equal(created.status, 201);
      const cookie = created.headers.get("set-cookie")!.split(";")[0];
      const response = await created.json();
      assert.ok(response.state.ready);
      assert.equal(
        (await (await fetch(base + "/api/status")).json()).active,
        false,
      );
      assert.equal(
        (
          await (
            await fetch(base + "/api/status", { headers: { cookie } })
          ).json()
        ).active,
        true,
      );
      const controller = new AbortController();
      try {
        const stream = await fetch(base + "/api/events", {
          headers: { cookie },
          signal: controller.signal,
        });
        assert.equal(stream.status, 200);
        const reader = stream.body!.getReader();
        let content = "";
        while (!content.includes("event: frame")) {
          const { done, value } = await reader.read();
          if (done) break;
          content += Buffer.from(value).toString();
        }
        assert.match(content, /event: state/);
        assert.match(content, /event: frame/);
        const snapshot = await fetch(base + "/api/snapshot", {
          headers: { cookie },
        });
        assert.equal(snapshot.status, 200);
        assert.equal(snapshot.headers.get("content-type"), "image/jpeg");
        assert.ok((await snapshot.arrayBuffer()).byteLength > 100);
      } finally {
        controller.abort();
      }
      assert.equal(
        (
          await fetch(base + "/api/end", {
            method: "POST",
            headers: { cookie },
            body: "{}",
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await (
            await fetch(base + "/api/status", { headers: { cookie } })
          ).json()
        ).active,
        false,
      );
    } finally {
      await app.close();
    }
  },
);
