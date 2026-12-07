import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { destination, mapPointer, qualityFor } from "../public/viewer-utils.js";
import { castOptions, normalizeDisplay } from "../src/display.ts";
import { createEgress } from "../src/egress.ts";

test("dynamic display keeps CSS coordinates separate from bitmap resolution", () => {
  const display = normalizeDisplay({
    width: 1280,
    height: 720,
    dpr: 2,
    quality: "sharp",
  });
  assert.deepEqual(display, {
    width: 1280,
    height: 720,
    dpr: 2,
    quality: "sharp",
    pixelWidth: 2560,
    pixelHeight: 1440,
  });
  assert.equal(castOptions(display).quality, 96);
  assert.deepEqual(
    mapPointer(
      { left: 10, top: 20, width: 1280, height: 720 },
      2560,
      1440,
      1280,
      720,
      650,
      380,
    ),
    { x: 640, y: 360 },
  );
  assert.deepEqual(
    mapPointer(
      { left: 0, top: 0, width: 1000, height: 1000 },
      2000,
      1000,
      1000,
      500,
      500,
      500,
    ),
    { x: 500, y: 250 },
  );
});
test("display limits bound resources and mobile keeps its CSS layout", () => {
  for (const request of [
    { width: 1e10, height: 1e10, dpr: 1000 },
    { width: NaN, height: Infinity, dpr: -100 },
    { width: 3840, height: 2160, dpr: 2 },
  ]) {
    const d = normalizeDisplay(request);
    assert.ok(d.width <= 2560 && d.height <= 1600 && d.dpr >= 1 && d.dpr <= 2);
    assert.ok(d.pixelWidth * d.pixelHeight <= 4200000);
  }
  const mobile = normalizeDisplay({ width: 1920, height: 1080, dpr: 2 }, true);
  assert.equal(mobile.width, 390);
  assert.equal(mobile.height, 844);
  assert.equal(mobile.dpr, 2);
  const economy = normalizeDisplay({
    width: 1280,
    height: 720,
    dpr: 2,
    quality: "economy",
  });
  assert.equal(economy.dpr, 1);
  assert.equal(castOptions(economy).everyNthFrame, 2);
});
test("search destination handling and automatic quality preference", () => {
  assert.equal(destination("example.com"), "example.com");
  assert.equal(
    destination("https://example.com/foo?q=bar"),
    "https://example.com/foo?q=bar",
  );
  assert.equal(destination("http://127.0.0.1"), "http://127.0.0.1");
  assert.equal(destination("file:///etc/passwd"), "file:///etc/passwd");
  assert.equal(
    destination("hello world", "brave"),
    "https://search.brave.com/search?q=hello%20world",
  );
  assert.equal(
    destination("hello world", "google"),
    "https://www.google.com/search?q=hello%20world",
  );
  assert.equal(
    destination("hello world"),
    "https://duckduckgo.com/?q=hello%20world",
  );
  assert.equal(qualityFor("auto", { effectiveType: "3g" }), "economy");
  assert.equal(qualityFor("auto", undefined), "balanced");
  assert.equal(qualityFor("sharp", { saveData: true }), "sharp");
});
test("egress limits new connections and reports aggregate diagnostics", async () => {
  const proxy = await createEgress({
    connectionBurst: 1,
    connectionRate: 0,
    resolve: async () => "127.0.0.1",
  });
  try {
    const request = () =>
      new Promise<number>((resolve, reject) =>
        http
          .get(
            {
              host: "127.0.0.1",
              port: proxy.port,
              path: "http://example.com/",
            },
            (res) => {
              res.resume();
              res.on("end", () => resolve(res.statusCode!));
            },
          )
          .on("error", reject),
      );
    assert.equal(await request(), 403);
    assert.equal(await request(), 403);
    assert.equal(proxy.diagnostics.connectionAttempts, 2);
    assert.equal(proxy.diagnostics.blockedAttempts, 2);
    assert.equal(proxy.diagnostics.rateLimited, 1);
  } finally {
    proxy.close();
  }
});

// Real Chromium smoke: verify that viewport changes retain the same browser and
// that the frame buffer is not silently capped at the original 1366 x 768.
import { RemoteBrowser } from "../src/browser.ts";
function jpegSize(base64: string) {
  const b = Buffer.from(base64, "base64");
  let i = 2;
  assert.equal(b.readUInt16BE(0), 0xffd8);
  while (i + 8 < b.length) {
    if (b[i++] !== 0xff) break;
    while (b[i] === 0xff) i++;
    const marker = b[i++];
    if (marker === 0xda || marker === 0xd9) break;
    const length = b.readUInt16BE(i);
    if ([0xc0, 0xc1, 0xc2].includes(marker))
      return { width: b.readUInt16BE(i + 5), height: b.readUInt16BE(i + 3) };
    if (length < 2) break;
    i += length;
  }
  throw new Error("JPEG dimensions unavailable");
}
test(
  "real Chromium produces high-DPI frames and reconfigures the same session",
  { skip: process.env.RUN_BROWSER_TESTS !== "1", timeout: 45000 },
  async () => {
    const b = await RemoteBrowser.launch({
      noSandbox: process.env.CHROMIUM_NO_SANDBOX === "1",
      display: { width: 900, height: 600, dpr: 2, quality: "sharp" },
    });
    try {
      assert.equal(b.state.dpr, 2);
      assert.equal(b.state.quality, "sharp");
      assert.equal(b.state.width, 900);
      assert.equal(b.state.height, 600);
      assert.ok(b.frame);
      assert.deepEqual(jpegSize(b.frame), { width: 1800, height: 1200 });
      const revision = b.state.revision;
      await b.configureDisplay({
        width: 1200,
        height: 800,
        dpr: 1,
        quality: "balanced",
      });
      const until = Date.now() + 10000;
      while (!b.frame && Date.now() < until)
        await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(b.state.revision, revision + 1);
      assert.equal(b.state.ready, true);
      assert.ok(b.frame);
      assert.equal(b.frameEvent?.revision, b.state.revision);
      assert.deepEqual(jpegSize(b.frame), { width: 1200, height: 800 });
    } finally {
      await b.close();
    }
  },
);
