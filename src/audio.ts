import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { join } from "node:path";
export type AudioState = "disabled" | "available" | "unavailable";
export function encoderArgs() {
  return [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "pulse",
    "-i",
    "dubprox.monitor",
    "-vn",
    "-ac",
    "2",
    "-ar",
    "48000",
    "-c:a",
    "libopus",
    "-b:a",
    "64k",
    "-f",
    "ogg",
    "-page_duration",
    "20000",
    "-flush_packets",
    "1",
    "pipe:1",
  ];
}
function terminate(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null)
    return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      resolve();
    }, 750);
    child.once("close", done);
    if (!child.kill("SIGTERM")) done();
  });
}
/** One private PulseAudio daemon and null sink per remote profile. Never capture the host's default audio. */
export class SessionAudio {
  private daemon?: ChildProcess;
  private encoder?: ChildProcess;
  private response?: ServerResponse;
  private closed = false;
  state: AudioState = "disabled";
  env: NodeJS.ProcessEnv = {};
  static async create(profile: string, enabled: boolean) {
    const audio = new SessionAudio();
    if (!enabled) return audio;
    audio.state = "unavailable";
    if (process.platform !== "linux") return audio;
    try {
      const dir = join(profile, "audio");
      await mkdir(dir, { mode: 0o700 });
      const socket = join(dir, "native");
      const cookie = join(dir, "cookie");
      const client = join(dir, "client.conf");
      await writeFile(cookie, randomBytes(256), { mode: 0o600 });
      await writeFile(client, "autospawn = no\nenable-shm = no\n", {
        mode: 0o600,
      });
      const env = {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: profile,
        LANG: "C.UTF-8",
        XDG_RUNTIME_DIR: dir,
        PULSE_RUNTIME_PATH: dir,
        PULSE_STATE_PATH: dir,
        PULSE_SERVER: `unix:${socket}`,
        PULSE_COOKIE: cookie,
        PULSE_CLIENTCONFIG: client,
        PULSE_SINK: "dubprox",
      };
      audio.env = env;
      const child = spawn(
        "pulseaudio",
        [
          "--daemonize=no",
          "--use-pid-file=no",
          "--exit-idle-time=-1",
          "--disallow-exit=yes",
          "--disallow-module-loading=yes",
          "--disable-shm=yes",
          "--log-target=stderr",
          "-n",
          "-L",
          "module-null-sink sink_name=dubprox rate=48000 channels=2",
          "-L",
          `module-native-protocol-unix socket=${socket} auth-cookie=${cookie} auth-anonymous=0`,
        ],
        { env, stdio: ["ignore", "ignore", "ignore"] },
      );
      audio.daemon = child;
      let failed = false;
      child.on("error", () => {
        failed = true;
        audio.state = "unavailable";
        audio.stopStream();
      });
      child.on("exit", () => {
        failed = true;
        audio.state = "unavailable";
        audio.stopStream();
      });
      const deadline = Date.now() + 2500;
      while (!failed && Date.now() < deadline) {
        if (
          (await stat(socket)
            .then((s) => s.isSocket())
            .catch(() => false)) &&
          !failed
        ) {
          audio.state = "available";
          return audio;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await audio.close();
    } catch {
      await audio.close();
    }
    audio.state = "unavailable";
    return audio;
  }
  /** A single authenticated listener; stop and reap the encoder on disconnect. */
  stream(res: ServerResponse) {
    if (this.closed || this.state !== "available" || this.encoder) return false;
    const child = spawn("ffmpeg", encoderArgs(), {
      env: this.env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    this.encoder = child;
    this.response = res;
    const fail = () => {
      if (this.encoder !== child) return;
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Audio encoder unavailable. Check PulseAudio and FFmpeg.");
      }
      this.stopStream();
    };
    const timer = setTimeout(fail, 8000);
    timer.unref();
    res.on("close", () => {
      clearTimeout(timer);
      if (this.encoder === child) this.stopStream();
    });
    child.on("error", fail);
    child.on("close", () => {
      clearTimeout(timer);
      fail();
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (this.encoder !== child || res.destroyed) return;
      clearTimeout(timer);
      if (!res.headersSent) {
        res.writeHead(200, {
          "Content-Type": "audio/ogg; codecs=opus",
          "X-Accel-Buffering": "no",
        });
        res.flushHeaders();
      }
      if (res.writableLength > 256 * 1024) {
        this.stopStream();
        return;
      }
      res.write(chunk);
    });
    return true;
  }
  stopStream() {
    const child = this.encoder;
    const res = this.response;
    this.encoder = undefined;
    this.response = undefined;
    const stopped = child ? terminate(child) : Promise.resolve();
    if (res && !res.destroyed && !res.writableEnded) res.end();
    return stopped;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.stopStream();
    if (this.daemon) await terminate(this.daemon);
  }
}
