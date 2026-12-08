import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { SessionAudio } from "./audio.ts";
import type { DisplayRequest } from "./display.ts";
import { castOptions, desktop, normalizeDisplay } from "./display.ts";
import type { EgressOptions } from "./egress.ts";
import { createEgress, parseDestination } from "./egress.ts";
import { externalLinkGuard, externalScheme } from "./navigation.ts";
type JSONMap = Record<string, any>;
type Pending = {
  resolve: (x: any) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};
class CDP extends EventEmitter {
  private id = 0;
  private pending = new Map<number, Pending>();
  private buffer = Buffer.alloc(0);
  private writer: Writable;
  private stopped = false;
  constructor(writer: Writable, reader: Readable) {
    super();
    this.writer = writer;
    reader.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      let n;
      while ((n = this.buffer.indexOf(0)) >= 0) {
        const raw = this.buffer.subarray(0, n);
        this.buffer = this.buffer.subarray(n + 1);
        try {
          const msg = JSON.parse(raw.toString());
          if (msg.id) {
            const item = this.pending.get(msg.id);
            if (item) {
              clearTimeout(item.timer);
              this.pending.delete(msg.id);
              msg.error
                ? item.reject(new Error(msg.error.message))
                : item.resolve(msg.result ?? {});
            }
          } else this.emit("event", msg);
        } catch {
          /* malformed frame */
        }
      }
    });
    reader.on("error", () => this.stop());
    reader.on("end", () => this.stop());
    writer.on("error", () => this.stop());
  }
  send(method: string, params: JSONMap = {}, sessionId?: string): Promise<any> {
    if (this.stopped) return Promise.reject(new Error("Browser disconnected"));
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Browser command timed out: ${method}`));
      }, 15000);
      this.pending.set(id, { resolve, reject, timer });
      this.writer.write(
        JSON.stringify({
          id,
          method,
          params,
          ...(sessionId ? { sessionId } : {}),
        }) + "\0",
      );
    });
  }
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.reject(new Error("Browser disconnected"));
    }
    this.pending.clear();
    this.emit("stopped");
  }
}
export type BrowserState = ReturnType<typeof normalizeDisplay> & {
  url: string;
  title: string;
  loading: boolean;
  back: boolean;
  forward: boolean;
  mobile: boolean;
  error: string;
  ready: boolean;
  tabs: number;
  revision: number;
};
export { desktop } from "./display.ts";
export class RemoteBrowser extends EventEmitter {
  private cdp: CDP;
  private process: ReturnType<typeof spawn>;
  private profile: string;
  private egress: Awaited<ReturnType<typeof createEgress>>;
  private sid = "";
  private target = "";
  private targets = new Set<string>();
  private attachBusy = false;
  private closing = false;
  private updateTimer: ReturnType<typeof setTimeout> | undefined;
  private frameTimer: ReturnType<typeof setTimeout> | undefined;
  private displayRequest: DisplayRequest = {};
  private resizing = false;
  private capturing = false;
  private frameRevision = 0;
  private heldKeys = new Map<string, JSONMap>();
  private heldButton: JSONMap | undefined;
  private failures = 0;
  private documentStatus = 0;
  private mainFrameId = "";
  private networkError = "";
  private externalNoticeAt = 0;
  private audio: SessionAudio;
  state: BrowserState = {
    url: "",
    title: "",
    loading: false,
    back: false,
    forward: false,
    mobile: false,
    ...normalizeDisplay(),
    error: "",
    ready: false,
    tabs: 1,
    revision: 0,
  };
  frame = "";
  get frameEvent() {
    return this.frame
      ? { data: this.frame, revision: this.frameRevision }
      : null;
  }
  get audioState() {
    return this.audio.state;
  }
  streamAudio(res: import("node:http").ServerResponse) {
    return this.audio.stream(res);
  }
  get diagnostics() {
    return {
      audio: this.audioState,
      failedRequests: this.failures,
      documentStatus: this.documentStatus,
      lastNetworkError: this.networkError,
      ...this.egress.diagnostics,
    };
  }
  private publishFrame(data: string) {
    this.frame = data;
    this.frameRevision = this.state.revision;
    this.emit("frame", this.frameEvent);
  }
  private constructor(
    cdp: CDP,
    process: ReturnType<typeof spawn>,
    profile: string,
    egress: Awaited<ReturnType<typeof createEgress>>,
    audio: SessionAudio,
  ) {
    super();
    this.audio = audio;
    this.cdp = cdp;
    this.process = process;
    this.profile = profile;
    this.egress = egress;
    cdp.on("event", (m) => this.onEvent(m));
    cdp.on("stopped", () => {
      if (!this.closing) {
        this.state.error =
          "The remote browser disconnected. Start a new session.";
        this.state.ready = false;
        this.publish();
        this.emit("dead");
      }
    });
  }
  static async launch(
    opts: {
      chrome?: string;
      noSandbox?: boolean;
      egress?: EgressOptions;
      display?: DisplayRequest;
      audio?: boolean;
    } = {},
  ) {
    const egress = await createEgress(opts.egress);
    let profile = "";
    let child: ReturnType<typeof spawn> | undefined;
    let remote: RemoteBrowser | undefined;
    let audio: SessionAudio | undefined;
    try {
      profile = await mkdtemp(join(tmpdir(), "dubprox-"));
      audio = await SessionAudio.create(profile, opts.audio ?? false);
      const args = [
        "--headless=new",
        "--remote-debugging-pipe",
        `--user-data-dir=${profile}`,
        `--proxy-server=http://127.0.0.1:${egress.port}`,
        "--proxy-bypass-list=<-loopback>",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-extensions",
        "--disable-default-apps",
        "--disable-dev-shm-usage",
        "--no-first-run",
        "--no-default-browser-check",
        "--no-pings",
        "--disable-features=MediaRouter,Translate,OptimizationHints,AutofillServerCommunication",
        ...(audio.state === "available" ? [] : ["--mute-audio"]),
        `--window-size=${desktop.width},${desktop.height}`,
        ...(opts.noSandbox ? ["--no-sandbox"] : []),
        "about:blank",
      ];
      child = spawn(
        opts.chrome ?? process.env.CHROMIUM_PATH ?? "chromium",
        args,
        {
          stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: profile,
            LANG: "C.UTF-8",
            TMPDIR: profile,
            ...(audio.state === "available" ? audio.env : {}),
          },
          detached: process.platform !== "win32",
        },
      );
      child.stderr?.resume();
      const cdp = new CDP(
        child.stdio[3] as Writable,
        child.stdio[4] as Readable,
      );
      child.on("error", () => cdp.stop());
      child.on("exit", () => cdp.stop());
      remote = new RemoteBrowser(cdp, child, profile, egress, audio);
      remote.displayRequest = opts.display ?? {};
      await cdp.send("Browser.getVersion");
      await cdp.send("Browser.setDownloadBehavior", { behavior: "deny" });
      const { targetInfos } = await cdp.send("Target.getTargets");
      const existing = targetInfos.find((t: JSONMap) => t.type === "page");
      const targetId =
        existing?.targetId ??
        (await cdp.send("Target.createTarget", { url: "about:blank" }))
          .targetId;
      await remote.attach(targetId);
      await cdp.send("Target.setDiscoverTargets", { discover: true });
      return remote;
    } catch (error) {
      if (remote) await remote.close();
      else {
        egress.close();
        child?.kill();
        await audio?.close();
        if (profile)
          await rm(profile, { recursive: true, force: true }).catch(() => {});
      }
      throw error;
    }
  }
  private call(method: string, params: JSONMap = {}) {
    return this.cdp.send(method, params, this.sid);
  }
  private async attach(target: string) {
    if (this.closing) return;
    this.attachBusy = true;
    try {
      if (this.sid) {
        await this.call("Page.stopScreencast").catch(() => {});
        await this.cdp
          .send("Target.detachFromTarget", { sessionId: this.sid })
          .catch(() => {});
      }
      const { sessionId } = await this.cdp.send("Target.attachToTarget", {
        targetId: target,
        flatten: true,
      });
      this.sid = sessionId;
      this.target = target;
      this.targets.add(target);
      this.state.tabs = this.targets.size;
      await this.call("Page.enable");
      const tree = await this.call("Page.getFrameTree");
      this.mainFrameId = tree.frameTree?.frame?.id ?? "";
      this.documentStatus = 0;
      await this.call("Runtime.enable");
      await this.call("Runtime.addBinding", {
        name: "dubproxExternalNotice",
        executionContextName: "dubprox-navigation",
      });
      await this.call("Page.addScriptToEvaluateOnNewDocument", {
        source: externalLinkGuard,
        worldName: "dubprox-navigation",
        runImmediately: true,
      });
      await this.call("Network.enable");
      await this.call("Page.setLifecycleEventsEnabled", { enabled: true });
      await this.setViewport(this.state.mobile, false);
      await this.call("Page.startScreencast", castOptions(this.state));
      this.state.ready = true;
      this.publish();
      await this.refresh();
      await this.capture();
    } finally {
      this.attachBusy = false;
    }
  }
  private publish() {
    this.emit("state", { ...this.state });
  }
  private async capture() {
    if (this.closing || this.resizing || this.capturing) return;
    this.capturing = true;
    const revision = this.state.revision;
    const sid = this.sid;
    try {
      const { data } = await this.call("Page.captureScreenshot", {
        format: "jpeg",
        quality: castOptions(this.state).quality,
        fromSurface: true,
      });
      if (
        data &&
        !this.resizing &&
        revision === this.state.revision &&
        sid === this.sid
      )
        this.publishFrame(data);
    } catch {
    } finally {
      this.capturing = false;
    }
  }
  private laterCapture() {
    if (this.frameTimer) clearTimeout(this.frameTimer);
    this.frameTimer = setTimeout(() => void this.capture(), 250);
  }
  private laterRefresh() {
    if (this.updateTimer) clearTimeout(this.updateTimer);
    this.updateTimer = setTimeout(() => void this.refresh(), 150);
  }
  private reportExternal(value: unknown) {
    const scheme = externalScheme(value);
    if (!scheme || Date.now() - this.externalNoticeAt < 1000) return;
    this.externalNoticeAt = Date.now();
    this.state.loading = false;
    this.state.error = `External ${scheme}: links are not opened on the remote host.`;
    this.publish();
    this.laterCapture();
  }
  private onEvent(m: JSONMap) {
    if (this.closing) return;
    const p = m.params ?? {};
    if (
      m.method === "Target.targetCreated" &&
      p.targetInfo?.type === "page" &&
      p.targetInfo.openerId &&
      !this.targets.has(p.targetInfo.targetId)
    ) {
      if (this.attachBusy || this.targets.size >= 4)
        void this.cdp
          .send("Target.closeTarget", { targetId: p.targetInfo.targetId })
          .catch(() => {});
      else void this.attach(p.targetInfo.targetId).catch(() => {});
      return;
    }
    if (m.method === "Target.targetDestroyed") {
      this.targets.delete(p.targetId);
      this.state.tabs = this.targets.size;
      if (p.targetId === this.target) {
        const previous = [...this.targets].at(-1);
        if (previous) void this.attach(previous).catch(() => {});
        else {
          this.state.ready = false;
          this.state.error = "The remote tab closed.";
          this.publish();
        }
      }
      return;
    }
    if (m.method === "Page.screencastFrame") {
      void this.cdp
        .send(
          "Page.screencastFrameAck",
          { sessionId: p.sessionId },
          m.sessionId,
        )
        .catch(() => {});
      if (
        m.sessionId === this.sid &&
        !this.resizing &&
        typeof p.data === "string"
      )
        this.publishFrame(p.data);
      return;
    }
    if (m.sessionId !== this.sid) return;
    if (
      m.method === "Runtime.bindingCalled" &&
      p.name === "dubproxExternalNotice"
    ) {
      this.reportExternal(p.payload);
      return;
    }
    if (
      (m.method === "Page.frameRequestedNavigation" ||
        m.method === "Page.windowOpen") &&
      externalScheme(p.url)
    ) {
      this.reportExternal(p.url);
      void this.call("Page.stopLoading").catch(() => {});
      return;
    }
    if (
      m.method === "Network.requestWillBeSent" &&
      p.type === "Document" &&
      p.frameId === this.mainFrameId
    )
      this.documentStatus = 0;
    if (m.method === "Network.loadingFailed" && !p.canceled) {
      this.failures++;
      this.networkError = String(
        p.blockedReason ?? p.errorText ?? "Request failed",
      ).slice(0, 160);
    }
    if (
      m.method === "Network.responseReceived" &&
      p.type === "Document" &&
      p.frameId === this.mainFrameId
    )
      this.documentStatus = Number(p.response?.status) || 0;
    if (m.method === "Page.frameNavigated" && !p.frame.parentId) {
      this.mainFrameId = p.frame.id;
      this.state.url =
        p.frame.unreachableUrl ??
        (p.frame.url === "about:blank" ? "" : p.frame.url);
      this.state.error = p.frame.unreachableUrl
        ? this.state.error || "The destination could not be reached."
        : "";
      this.publish();
      this.laterRefresh();
    }
    if (m.method === "Page.navigatedWithinDocument") {
      this.laterRefresh();
      this.laterCapture();
    }
    if (
      m.method === "Page.frameStartedLoading" &&
      p.frameId === this.mainFrameId
    ) {
      this.state.loading = true;
      this.publish();
    }
    if (
      m.method === "Page.loadEventFired" ||
      (m.method === "Page.frameStoppedLoading" &&
        p.frameId === this.mainFrameId)
    ) {
      this.state.loading = false;
      this.publish();
      this.laterRefresh();
      this.laterCapture();
    }
    if (m.method === "Page.javascriptDialogOpening") {
      void this.call("Page.handleJavaScriptDialog", { accept: false }).catch(
        () => {},
      );
    }
  }
  private async refresh() {
    if (this.closing) return;
    try {
      const { entries, currentIndex } = await this.call(
        "Page.getNavigationHistory",
      );
      const entry = entries[currentIndex];
      this.state.url =
        entry?.url === "about:blank" ? "" : (entry?.url ?? this.state.url);
      this.state.title = entry?.title ?? "";
      this.state.back = currentIndex > 0;
      this.state.forward = currentIndex < entries.length - 1;
      this.publish();
    } catch {}
  }
  async navigate(raw: string) {
    const url = parseDestination(raw);
    this.state.loading = true;
    this.state.error = "";
    this.documentStatus = 0;
    this.state.url = url.href;
    this.publish();
    try {
      const r = await this.call("Page.navigate", { url: url.href });
      if (r.errorText) {
        this.state.error = `Could not load website (${r.errorText}).`;
        this.state.loading = false;
        this.publish();
      }
      this.laterRefresh();
      this.laterCapture();
    } catch (e) {
      this.state.loading = false;
      this.state.error = "Navigation timed out. Try again.";
      this.publish();
      throw e;
    }
  }
  async history(delta: number) {
    const { entries, currentIndex } = await this.call(
      "Page.getNavigationHistory",
    );
    const entry = entries[currentIndex + delta];
    if (entry) {
      await this.call("Page.navigateToHistoryEntry", { entryId: entry.id });
      this.laterRefresh();
      this.laterCapture();
    } else if (delta < 0 && this.targets.size > 1) {
      await this.cdp.send("Target.closeTarget", { targetId: this.target });
    }
  }
  async stopLoading() {
    this.state.loading = false;
    this.state.error = "";
    await this.call("Page.stopLoading");
    this.publish();
    this.laterCapture();
    this.laterRefresh();
  }
  async reload() {
    this.documentStatus = 0;
    this.state.error = "";
    await this.call("Page.reload");
    this.laterRefresh();
    this.laterCapture();
  }
  async configureDisplay(request: DisplayRequest) {
    this.displayRequest = { ...this.displayRequest, ...request };
    await this.setViewport(this.state.mobile);
  }
  async setViewport(mobile: boolean, restart = true) {
    const display = normalizeDisplay(this.displayRequest, mobile);
    if (
      restart &&
      this.state.mobile === mobile &&
      Object.entries(display).every(
        ([key, value]) => this.state[key as keyof BrowserState] === value,
      )
    )
      return;
    this.resizing = true;
    try {
      if (restart) {
        await this.releaseInput();
        await this.call("Page.stopScreencast");
      }
      await this.call("Emulation.setDeviceMetricsOverride", {
        width: display.width,
        height: display.height,
        deviceScaleFactor: display.dpr,
        mobile,
        screenWidth: display.width,
        screenHeight: display.height,
      });
      await this.call("Emulation.setTouchEmulationEnabled", {
        enabled: mobile,
        maxTouchPoints: mobile ? 5 : 1,
      });
      Object.assign(this.state, display, {
        mobile,
        revision: this.state.revision + 1,
      });
      this.frame = "";
      this.publish();
      if (restart)
        await this.call("Page.startScreencast", castOptions(this.state));
    } finally {
      this.resizing = false;
    }
    if (restart) this.laterCapture();
  }
  async releaseInput() {
    const button = this.heldButton;
    this.heldButton = undefined;
    if (button)
      await this.call("Input.dispatchMouseEvent", {
        ...button,
        type: "mouseReleased",
        buttons: 0,
      }).catch(() => {});
    for (const key of this.heldKeys.values())
      await this.call("Input.dispatchKeyEvent", {
        ...key,
        type: "keyUp",
        modifiers: 0,
      }).catch(() => {});
    this.heldKeys.clear();
  }
  async input(events: JSONMap[]) {
    if (!Array.isArray(events) || events.length > 40)
      throw new Error("Invalid input batch");
    const allowedButtons = ["none", "left", "middle", "right"];
    for (const e of events) {
      if (!e || typeof e !== "object") continue;
      const mod = Number(e.modifiers) || 0;
      const modifiers = mod & 15;
      if (
        ["mousePressed", "mouseReleased", "mouseMoved", "mouseWheel"].includes(
          e.type,
        )
      ) {
        if (!Number.isFinite(e.x) || !Number.isFinite(e.y)) continue;
        const x = Math.min(this.state.width - 1, Math.max(0, e.x)),
          y = Math.min(this.state.height - 1, Math.max(0, e.y));
        if (e.type === "mousePressed")
          this.heldButton = {
            x,
            y,
            button: allowedButtons.includes(e.button) ? e.button : "left",
            clickCount: 1,
          };
        else if (e.type === "mouseReleased") this.heldButton = undefined;
        else if (e.type === "mouseMoved" && this.heldButton)
          Object.assign(this.heldButton, { x, y });
        await this.call("Input.dispatchMouseEvent", {
          type: e.type,
          x,
          y,
          modifiers,
          button: allowedButtons.includes(e.button) ? e.button : "none",
          buttons: (Number(e.buttons) || 0) & 31,
          clickCount: Math.min(3, Math.max(0, Number(e.clickCount) || 0)),
          ...(e.type === "mouseWheel"
            ? {
                deltaX: Math.max(-2000, Math.min(2000, Number(e.deltaX) || 0)),
                deltaY: Math.max(-2000, Math.min(2000, Number(e.deltaY) || 0)),
              }
            : {}),
        });
      } else if (
        ["keyDown", "keyUp"].includes(e.type) &&
        typeof e.key === "string" &&
        e.key.length <= 40 &&
        typeof e.code === "string" &&
        e.code.length <= 40
      ) {
        if (e.type === "keyDown")
          this.heldKeys.set(e.code, {
            key: e.key,
            code: e.code,
            windowsVirtualKeyCode: Math.min(
              255,
              Math.max(0, Number(e.keyCode) || 0),
            ),
          });
        else this.heldKeys.delete(e.code);
        const text =
          e.type === "keyDown" &&
          typeof e.text === "string" &&
          e.text.length <= 16
            ? e.text
            : undefined;
        await this.call("Input.dispatchKeyEvent", {
          type: e.type,
          key: e.key,
          code: e.code,
          modifiers,
          windowsVirtualKeyCode: Math.min(
            255,
            Math.max(0, Number(e.keyCode) || 0),
          ),
          nativeVirtualKeyCode: Math.min(
            255,
            Math.max(0, Number(e.keyCode) || 0),
          ),
          autoRepeat: !!e.repeat,
          ...(text ? { text, unmodifiedText: text } : {}),
        });
      } else if (
        e.type === "paste" &&
        typeof e.text === "string" &&
        e.text.length <= 16000
      )
        await this.call("Input.insertText", { text: e.text });
    }
    this.laterCapture();
    this.laterRefresh();
  }
  async close() {
    if (this.closing) return;
    this.closing = true;
    clearTimeout(this.updateTimer);
    clearTimeout(this.frameTimer);
    this.egress.close();
    void this.cdp.send("Browser.close").catch(() => {});
    const child = this.process;
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null)
        return resolve();
      const timer = setTimeout(() => {
        try {
          if (child.pid && process.platform !== "win32")
            process.kill(-child.pid, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {}
        resolve();
      }, 1500);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.cdp.stop();
    await this.audio.close();
    await rm(this.profile, {
      recursive: true,
      force: true,
      maxRetries: 3,
    }).catch(() => {});
    this.removeAllListeners();
  }
}
