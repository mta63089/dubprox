# Dubprox

A minimalist remote web browser and HTTP(S) proxy, built with Node.js, TypeScript, Chromium, native browser APIs and CSS. No API key, database, account, runtime npm dependencies, or third-party frontend scripts are required. TypeScript and Node.js definitions are development dependencies.

## Quick start (Linux)

Requirements: Node.js 22.13+ (22.16+ recommended), a current Chromium or Google Chrome installation, and network access. Run as an ordinary, unprivileged user, not root. Chromium must be able to launch with its sandbox enabled.

```bash
node --version
command -v chromium || command -v google-chrome
```

From the repository root:

```bash
# If chromium is installed and on PATH:
pnpm start
# Or: npm start
```

On Ubuntu 24.04, if you use Google Chrome rather than Chromium:

```bash
CHROMIUM_PATH=/usr/bin/google-chrome pnpm start
```

If using Ubuntu's Snap Chromium, it may have profile/namespace restrictions; use a current non-Snap Google Chrome installation or a dedicated Debian VM if it fails. `CHROMIUM_PATH` must point to a Chromium-compatible executable. No package installation is needed for the JS/TS code itself. `pnpm dev` watches backend files. Open **<http://localhost:3000>** and enter a website URL. The first request starts Chromium.

To configure the environment, copy `.env.example` to `.env`, adjust the values, then use:

```bash
node --env-file=.env --experimental-strip-types src/server.ts
```

The `start` script reads environment variables exported by your shell; it does not automatically load `.env`.

## Features

- Real remote Chromium: links, redirects, relative URLs, page scripts, forms, and same-page navigation run remotely without rewriting website content.
- Compact toolbar: back, forward, reload, editable address, bookmark, loading indicator, tools and session termination. Page title and session timer are available in the tools menu.
- Temporary isolated browser profiles with cookies retained during the session and removed on clean termination.
- Session history panel (stored only in the current frontend instance), local bookmarks, and copy destination URL.
- Display-aware desktop viewport, fixed mobile layout, high-DPI rendering, full-screen mode, JPEG snapshots. Auto, Data saver, Balanced and Sharp modes are available in More tools.
- Address-bar search with DuckDuckGo (default), Brave Search or Google; change the provider from the Search menu. Search terms are sent to the chosen engine through the remote browser.
- Connection details show actual decoded frame resolution, stream counters, HTTP document status, failure categories and network quota usage.
- Stop loading from the toolbar or tools menu. External-protocol links are intercepted where possible rather than launching host applications. Open a website locally only after explicit confirmation (direct traffic is not proxied).
- Optional experimental audio streaming from a dedicated per-session PulseAudio sink.
- Session termination, automatic expiration, and a home screen that can resume the session by opening a URL.
- Minimal ghost identity, subtle signal echoes, address-field interactions, loading indicators, responsive layout and reduced-motion support.

## Architecture

```
Local browser (canvas + input + SSE)
        | same-origin HTTP API
        v
Node.js session manager --- Chromium DevTools pipe
        |                        |
        |                 isolated Chromium process
        |                        |
        +--- per-session HTTP/CONNECT egress proxy
                                 |
                        public IPv4 web destinations
```

Chromium renders the destination itself, with its own JavaScript runtime and temporary cookie store. CDP sends rendered JPEG frames to the frontend via Server-Sent Events. The viewer forwards pointer, wheel and keyboard input. Destination HTML and scripts are never injected into the Dubprox frontend. The origin website generally sees the server's egress IP address. All sessions use the same server IP unless the operator configures routing externally.

`src/server.ts` serves static assets, issues random HttpOnly session cookies, handles input and events, and manages session lifetimes. `src/browser.ts` handles Chromium/CDP lifecycle, frames, input, and navigation. `src/egress.ts` validates URLs, blocks special-use addresses, resolves public IPv4, pins outbound connections to validated addresses, tunnels HTTPS without intercepting TLS, and limits per-session network usage. It is not a general-purpose SOCKS or HTTP proxy endpoint exposed to the internet.

## Deployment and security

The local build is a functional application foundation, **not an audited public proxy service**. Do not expose it to arbitrary users before hardening the environment. A remote browser executes untrusted sites and public proxies attract abuse. Use a dedicated, expendable VM/containerized worker environment isolated from credentials, private network services, cloud metadata, host mounts and other workloads. Keep Chromium updated and its OS sandbox enabled. Never run as root or disable the sandbox in production. The application-level DNS/URL checks are defense in depth, not a substitute for network isolation: enforce outbound firewall rules at the VM/container boundary, prevent the Chromium process from making direct internet connections or accessing other local ports (allow only its dedicated egress proxy), and deny reserved/private/internal destinations at the network layer. DNS and proxy traffic must be explicitly permitted as appropriate. Add monitoring and enforce acceptable-use limits, per-user or edge rate limits and access restrictions as needed; do not rely on client-provided forwarding headers. The server has no authentication/payment system.

Suggested topology: HTTPS edge/reverse proxy → Node on 127.0.0.1:3000 → isolated Chromium workers with egress controls. `PUBLIC_ORIGIN` must match the public HTTPS origin exactly, enabling Secure cookies and validating Origin. SSE requires buffering disabled and streaming timeouts compatible with long-lived connections. For example, a Caddy reverse proxy on an isolated VM:

```caddyfile
# Replace the hostname with your actual domain.
dubprox.example.com {
    reverse_proxy 127.0.0.1:3000 {
        flush_interval -1
    }
}
```

This Caddy example handles TLS and routing only; it does not implement the worker isolation or firewall described above. Behind a reverse proxy, the built-in creation rate limit treats the proxy's socket address as the client; implement genuine per-client rate limiting at the trusted edge. The project is not suitable for Cloudflare Pages or Workers alone (requires long-running Node processes, Chromium subprocesses, sockets and persistent streams). Cloudflare DNS or Tunnel can front a properly secured origin, but check provider acceptable-use rules first.

| Environment variable | Default | Purpose |
|---|---|---|
| `HOST` | `127.0.0.1` | Bind interface |
| `PORT` | `3000` | HTTP listener |
| `CHROMIUM_PATH` | `chromium` | Chrome executable |
| `MAX_SESSIONS` | `4` | Simultaneous Chromium processes |
| `IDLE_MINUTES` | `10` | Time without interaction before expiry |
| `SESSION_MINUTES` | `45` | Maximum session lifetime |
| `PUBLIC_ORIGIN` | unset | Exact HTTPS origin for reverse-proxy deployments |

Default network limits: 30 new upstream connections per second per session (90-connection burst), 250 MiB of proxied traffic, up to 64 upstream connections per session, public IPv4 only, standard HTTP/HTTPS ports, four remote tabs maximum. Actual memory/CPU/bandwidth requirements depend heavily on the sites and concurrency. Load test before increasing session limits. Process crashes or abrupt OS shutdown may leave temporary profile directories (`dubprox-*` in the OS temp directory); use an ephemeral volume and appropriate cleanup on startup/termination. Do not store sensitive data in these sessions. The operator can observe traffic metadata and remote browser content; this is not end-to-end privacy from the operator or an anonymity guarantee.

The following additional environment variables are server-side only. Invalid or out-of-range values fall back to the defaults. Do not raise quotas solely to work around website security decisions.

| Variable | Default | Allowed range |
| --- | --- | --- |
| `PROXY_MAX_MIB` | 250 | 50–4096 |
| `PROXY_MAX_CONNECTIONS` | 64 | 16–128 |
| `PROXY_CONNECTION_RATE` | 30 | 5–60 connections/second |
| `PROXY_CONNECTION_BURST` | 90 | 10–180 connections |
| `PROXY_AUDIO` | 0 | Set to `1` to enable experimental audio |

Connection details reports policy rejections, DNS failures, connection errors, concurrency limits, rate limits and traffic-budget exhaustion. These are cumulative event counters; a failed connection can generate multiple error events. A destination HTTP 503 with no local limit or connection errors is evidence of a response from the destination or an upstream service, not necessarily a bot block. No automatic retries or challenge bypass are performed.

## Experimental audio (Linux)

Audio is disabled by default. The optional path launches a separate PulseAudio daemon and null sink for each session, using a private runtime directory, Unix socket and cookie. FFmpeg encodes the session monitor to Ogg/Opus for one authenticated listener. It does not use the host's default microphone or speaker monitor. It is not a process isolation boundary; dedicated workers remain necessary for production.

Check for the required executables and encoder:

```bash
command -v pulseaudio && command -v ffmpeg
ffmpeg -hide_banner -encoders | grep libopus
```

On a dedicated Linux server install the appropriate PulseAudio and FFmpeg packages if missing. Do not replace a desktop's existing PipeWire/PulseAudio stack without checking its package dependencies. Enable audio before launching a new browsing session:

```bash
PROXY_AUDIO=1 pnpm dev
```

Then choose **More tools → Enable audio**. Toggle the same menu item to mute. If audio startup fails, the browser falls back to muted mode; Connection details reports availability. Snap Chromium confinement, missing PulseAudio support, and browser Ogg/Opus support may affect playback. The JPEG and audio streams are independent, so synchronization and playback latency are not guaranteed. Full audio playback has not yet been verified in the build environment (PulseAudio daemon unavailable).

## Display and connection behavior

Desktop sizing follows the available browser viewport. CSS viewport dimensions are capped at 2560 × 1600; raster size is bounded at 4.2 megapixels and scale at 2× to limit worker memory and bandwidth. Smaller displays and fractional device pixel ratios are supported. Actual Chromium screencast dimensions may be smaller than requested; the viewer displays the decoded bitmap without an intermediate low-resolution canvas. Mouse coordinates map back to CSS pixels, independent of raster scale. Mobile mode keeps a 390 × 844 CSS viewport.

Automatic quality uses the local browser’s Network Information API when available (Data Saver and slow connections use Economy; otherwise Balanced). It is not a real-time congestion controller. Data saver uses 72% JPEG and every other frame; Balanced uses 90%; Sharp uses 96%. Quality settings and search engine preferences are stored locally, not browsing history or cookies. High-quality streams can consume substantial bandwidth. The session's remote profile is retained until explicit end or expiry; reconnecting does not create a new browser. Passive viewing still expires after the configured inactivity period.

Third-party sites may challenge or block remote browsers and shared IP addresses. Dubprox supports manual interactions but does not bypass verification, spoof browser fingerprints, or automatically solve challenges. Connection details may help diagnose errors but cannot reveal a site's internal bot-scoring reasons. If verification fails repeatedly, stop retrying or use an alternative site/search provider. No promise of CAPTCHA compatibility is made.

## Testing

```bash
pnpm install
pnpm check
pnpm typecheck
pnpm test
RUN_BROWSER_TESTS=1 pnpm test
RUN_BROWSER_TESTS=1 RUN_NAVIGATION_TESTS=1 pnpm test
```

`check` validates syntax; `typecheck` runs strict TypeScript checking without emitting code. The default tests cover URL validation, blocked DNS answers, pinned outbound HTTP requests, API security, display bounds, coordinate mapping, search selection, quality preferences aggregate connection rate limiting, failure classification, external-link handling, audio-disabled behavior and session authorization. `RUN_BROWSER_TESTS=1` checks real Chromium launch, cookie isolation, frame streaming, screenshot and session termination. `RUN_NAVIGATION_TESTS=1` additionally tests click-through navigation, form submission, history and viewport changes using an isolated fixture and injected test-only resolver/dialer (no public network necessary). Use an unrestricted test Chromium with sandbox enabled. The Chromium fixture test was attempted in the build environment but its managed URL-block policy prevented navigation; it remains included and must be run on your machine. Session streaming smoke was previously tested in the build environment using the local-only test flag `CHROMIUM_NO_SANDBOX=1` because the build container runs as root. Do not use that flag on an internet-facing machine.

## Current limitations

- The viewer streams pixels, not local DOM; remote text selection/copy, browser accessibility semantics, native dialogs, file uploads/downloads, DRM and advanced touch/IME input are not implemented. Audio is experimental and separately streamed; synchronized WebRTC media is not implemented. Clipboard paste of text is supported on compatible local browsers.
- External-protocol navigation is intercepted on a best-effort basis; Dubprox does not launch torrent clients, mail clients or other host programs. Host application execution must also be prevented by the production worker sandbox.
- Some anti-bot/login systems, IPv6-only sites, websites on nonstandard ports, plaintext WebSocket connections, browser permission requests and certain pop-up flows may not work. New tabs switch the view to the newest popup; back can return to an earlier tab when its navigation history is exhausted.
- Browser navigation is not yet verified on unrestricted websites in the build environment, and the project has not undergone a security audit or production load testing.

See [CHANGELOG.md](CHANGELOG.md) for release history.
