import {
  destination,
  engines,
  mapPointer,
  qualityFor,
} from "./viewer-utils.js";
const $ = (id) => document.getElementById(id);
const icons = {
  globe:
    '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18 14 14 0 0 1 0-18"/>',
  "arrow-up-right": '<path d="M7 17 17 7M7 7h10v10"/>',
  "arrow-left": '<path d="m12 19-7-7 7-7M5 12h14"/>',
  "arrow-right": '<path d="m12 5 7 7-7 7M5 12h14"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 6M20 4v7h-7"/>',
  star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3l-5.6 2.9 1.1-6.2L3 9.6l6.2-.9z"/>',
  bookmark: '<path d="M6 4h12v17l-6-4-6 4z"/>',
  history: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5m4-1v5l3 2"/>',
  smartphone:
    '<rect x="7" y="3" width="10" height="18" rx="2"/><path d="M11 17h2"/>',
  maximize: '<path d="M8 4H4v4m12-4h4v4m-4 12h4v-4M8 20H4v-4"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  power: '<path d="M12 3v9M6.4 6.4a8 8 0 1 0 11.2 0"/>',
  shield: '<path d="M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6zM9 12l2 2 4-4"/>',
  sparkles:
    '<path d="m12 3 2.3 6.7L21 12l-6.7 2.3L12 21l-2.3-6.7L3 12l6.7-2.3zM5 3v4M3 5h4"/>',
  x: '<path d="m6 6 12 12M18 6 6 18"/>',
  download: '<path d="M12 3v12m-5-5 5 5 5-5M4 17v4h16v-4"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V4H4v12h4"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v5m4-5v5"/>',
  home: '<path d="m3 10 9-7 9 7M5 9v11h14V9m-9 11v-7h4v7"/>',
};
function decorate(root = document) {
  root.querySelectorAll("[data-icon]").forEach((el) => {
    if (!el.querySelector("svg") && icons[el.dataset.icon])
      el.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icons[el.dataset.icon]}</svg>`;
  });
}
decorate();
let state = null,
  source = null,
  expires = 0,
  active = false,
  launchBusy = false,
  history = [],
  streamEpoch = 0,
  toastTimer,
  lastMove = 0,
  queue = [],
  sending = false,
  queueTimer = null,
  generation = 0;
let preference = "auto",
  engine = "duckduckgo",
  resizeTimer,
  displayBusy = false,
  displayAgain = false,
  lastDisplay = "",
  displayedRevision = -1,
  pendingFrame = null,
  decoding = false;
let streamConnected = false,
  frameBytes = 0,
  frames = 0,
  lastFrameAt = 0;
try {
  preference = localStorage.getItem("dubprox-quality") ?? "auto";
  engine = localStorage.getItem("dubprox-search") ?? "duckduckgo";
} catch {}
if (!["auto", "economy", "balanced", "sharp"].includes(preference))
  preference = "auto";
if (!Object.hasOwn(engines, engine)) engine = "duckduckgo";
let bookmarks = [];
try {
  const stored = JSON.parse(localStorage.getItem("dubprox-bookmarks") ?? "[]");
  if (Array.isArray(stored))
    bookmarks = stored
      .filter(
        (v) =>
          v &&
          typeof v.url === "string" &&
          /^https?:\/\//.test(v.url) &&
          typeof v.title === "string",
      )
      .slice(0, 100);
} catch {}
const canvas = $("screen"),
  ctx = canvas.getContext("2d", { alpha: false });
const audio = new Audio();
audio.preload = "none";
let audioEnabled = false;
function stopAudio() {
  audioEnabled = false;
  audio.pause();
  audio.removeAttribute("src");
  audio.load();
}
audio.addEventListener("error", () => {
  if (audioEnabled) {
    stopAudio();
    toast("Audio unavailable. Check Connection details.");
  }
});
audio.addEventListener("ended", () => {
  if (audioEnabled) {
    stopAudio();
    toast("Audio stream ended.");
  }
});
async function toggleAudio() {
  if (audioEnabled) {
    stopAudio();
    toast("Audio off.");
    return;
  }
  audioEnabled = true;
  audio.src = "/api/audio";
  try {
    await audio.play();
    if (audioEnabled) toast("Audio on.");
  } catch {
    if (audioEnabled) {
      stopAudio();
      toast(
        "Audio unavailable. Enable server audio and check Connection details.",
      );
    }
  }
}
async function stopPage() {
  try {
    await api("stop", "POST", {});
    toast("Page loading stopped.");
  } catch (e) {
    toast(e.message);
  }
}
function toast(message) {
  $("toast").textContent = message;
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 3300);
}
async function api(path, method = "GET", data) {
  const r = await fetch(`/api/${path}`, {
    method,
    headers: method === "POST" ? { "Content-Type": "application/json" } : {},
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const result = await r.json();
  if (!r.ok) {
    const e = new Error(result.error ?? "Request failed");
    e.status = r.status;
    throw e;
  }
  return result;
}
function showViewer() {
  active = true;
  lastDisplay = "";
  displayedRevision = -1;
  scheduleDisplay();
  $("viewer").hidden = false;
  $("landing").hidden = true;
  $("screen-placeholder").hidden = false;
  document.title = "Dubprox — Remote browser";
}
function showLanding(ended = false) {
  stopAudio();
  if (document.fullscreenElement)
    void document.exitFullscreen().catch(() => {});
  $("viewer").hidden = true;
  $("landing").hidden = false;
  document.title = "Dubprox";
  if (ended) {
    generation++;
    queue = [];
    releaseLocalInput();
    pendingFrame = null;
    displayedRevision = -1;
    lastDisplay = "";
    streamConnected = false;
    frameBytes = 0;
    frames = 0;
    lastFrameAt = 0;
    clearTimeout(resizeTimer);
    active = false;
    state = null;
    history = [];
    expires = 0;
    source?.close();
    source = null;
    streamEpoch++;
    ctx.fillStyle = "#0b0c15";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    $("address").value = "";
    $("viewer-error").hidden = true;
  }
}
function updateState(next) {
  const previous = state;
  state = next;
  if (document.activeElement !== $("address") || next.url !== previous?.url)
    $("address").value = next.url ?? "";
  if (!$("viewer").hidden)
    document.title = next.title
      ? `${next.title} — Dubprox`
      : "Dubprox — Remote browser";
  const pageTitle = $("page-title");
  if (pageTitle)
    pageTitle.textContent = next.title || next.url || "Connecting…";
  $("loading-line").hidden = !next.loading;
  const reload = document.querySelector('[data-action="reload"]');
  reload.title = next.loading ? "Stop loading" : "Reload";
  reload.setAttribute("aria-label", reload.title);
  const reloadIcon = next.loading ? "x" : "refresh";
  if (reload.dataset.icon !== reloadIcon) {
    reload.dataset.icon = reloadIcon;
    reload.replaceChildren();
    decorate(reload.parentElement);
  }
  $("viewer-error").textContent = next.error || "";
  $("viewer-error").hidden = !next.error;
  document.querySelector('[data-action="back"]').disabled =
    !next.back && next.tabs <= 1;
  document.querySelector('[data-action="forward"]').disabled = !next.forward;
  $("screen-wrap").classList.toggle("mobile", next.mobile);
  if (previous?.revision !== next.revision) {
    displayedRevision = -1;
    pendingFrame = null;
    queue = [];
    releaseLocalInput();
  }
  if (previous?.mobile !== next.mobile || (!previous?.ready && next.ready))
    scheduleDisplay();
  if (next.url && /^https?:\/\//.test(next.url) && !next.loading) {
    const index = history.findIndex((v) => v.url === next.url);
    if (index >= 0) history.splice(index, 1);
    history.unshift({ url: next.url, title: next.title || next.url });
    history = history.slice(0, 100);
  }
  updateStar();
}
function displayRequest() {
  const r = $("viewport").getBoundingClientRect();
  return {
    width: Math.round(r.width || document.documentElement.clientWidth),
    height: Math.round(
      r.height || Math.max(240, document.documentElement.clientHeight - 48),
    ),
    dpr: window.devicePixelRatio || 1,
    quality: qualityFor(preference, navigator.connection),
  };
}
function scheduleDisplay() {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(syncDisplay, 180);
}
async function syncDisplay() {
  if (!active || $("viewer").hidden || !state?.ready) return;
  if (displayBusy) {
    displayAgain = true;
    return;
  }
  const display = displayRequest();
  const key = JSON.stringify(display);
  if (key === lastDisplay) return;
  displayBusy = true;
  const current = generation;
  try {
    if ((await action("display", display, true)) && generation === current)
      lastDisplay = key;
  } finally {
    displayBusy = false;
    if (displayAgain) {
      displayAgain = false;
      scheduleDisplay();
    }
  }
}
new ResizeObserver(scheduleDisplay).observe($("viewport"));
window.addEventListener("resize", scheduleDisplay);
document.addEventListener("fullscreenchange", scheduleDisplay);
navigator.connection?.addEventListener?.("change", scheduleDisplay);
function drawNext() {
  if (decoding || !pendingFrame) return;
  const frame = pendingFrame;
  pendingFrame = null;
  decoding = true;
  const image = new Image();
  const done = () => {
    decoding = false;
    drawNext();
  };
  image.onload = () => {
    try {
      if (
        frame.epoch !== streamEpoch ||
        frame.revision !== state?.revision ||
        !active
      )
        return;
      if (
        canvas.width !== image.naturalWidth ||
        canvas.height !== image.naturalHeight
      ) {
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
      }
      ctx.drawImage(image, 0, 0);
      displayedRevision = frame.revision;
      frames++;
      lastFrameAt = Date.now();
      $("screen-placeholder").hidden = true;
    } finally {
      done();
    }
  };
  image.onerror = done;
  image.src = "data:image/jpeg;base64," + frame.data;
}
function connect() {
  source?.close();
  pendingFrame = null;
  streamConnected = false;
  const epoch = ++streamEpoch;
  source = new EventSource("/api/events");
  source.onopen = () => {
    if (epoch === streamEpoch) {
      streamConnected = true;
      scheduleDisplay();
    }
  };
  source.addEventListener("state", (e) => {
    if (epoch === streamEpoch) {
      updateState(JSON.parse(e.data));
    }
  });
  source.addEventListener("frame", (e) => {
    if (epoch !== streamEpoch) return;
    const frame = JSON.parse(e.data);
    if (
      !frame ||
      frame.revision !== state?.revision ||
      typeof frame.data !== "string"
    )
      return;
    frameBytes += Math.floor((frame.data.length * 3) / 4);
    pendingFrame = { ...frame, epoch };
    drawNext();
  });
  source.addEventListener("ended", () => {
    if (epoch !== streamEpoch) return;
    showLanding(true);
    toast("Your remote session has ended.");
  });
  source.onerror = async () => {
    if (epoch !== streamEpoch) return;
    streamConnected = false;
    try {
      const r = await api("status");
      if (epoch !== streamEpoch) return;
      if (!r.active) {
        showLanding(true);
        toast("Your remote session has ended.");
      }
    } catch {
      if (epoch === streamEpoch) toast("Connection interrupted. Reconnecting…");
    }
  };
}
async function launch(raw) {
  if (launchBusy || !raw.trim()) return;
  launchBusy = true;
  $("launch-error").textContent = "";
  const button = $("launch-form").querySelector("button");
  button.disabled = true;
  $("launch-form").setAttribute("aria-busy", "true");
  button.setAttribute("aria-label", "Connecting");
  try {
    const r = await api("session", "POST", {
      url: destination(raw, engine),
      display: displayRequest(),
    });
    expires = r.expires;
    showViewer();
    updateState(r.state);
    connect();
  } catch (e) {
    $("launch-error").textContent = e.message;
    toast(e.message);
  } finally {
    launchBusy = false;
    button.disabled = false;
    $("launch-form").removeAttribute("aria-busy");
    button.setAttribute("aria-label", "Open website");
  }
}
async function action(action, data = {}, quiet = false) {
  const current = generation;
  try {
    await api("action", "POST", { action, ...data });
    return current === generation;
  } catch (e) {
    if (current !== generation) return false;
    if ([401, 410].includes(e.status)) {
      showLanding(true);
      toast("Your remote session has expired.");
    } else if (!quiet) toast(e.message);
    return false;
  }
}
$("launch-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void launch($("launch-url").value);
});
$("address-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void action("navigate", { url: destination($("address").value, engine) });
  canvas.focus();
});
document
  .querySelectorAll("[data-action]")
  .forEach((el) =>
    el.addEventListener("click", () =>
      el.dataset.action === "reload" && state?.loading
        ? void stopPage()
        : void action(el.dataset.action),
    ),
  );
async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    toast("Fullscreen is not available in this browser.");
  }
}
$("home-button").addEventListener("click", () => {
  showLanding();
  toast("Session remains open. Open a URL to resume.");
});
$("end-button").addEventListener("click", () =>
  $("confirm-dialog").showModal(),
);
$("cancel-end").addEventListener("click", () => $("confirm-dialog").close());
$("confirm-end").addEventListener("click", async () => {
  $("confirm-end").disabled = true;
  try {
    await api("end", "POST", {});
    $("confirm-dialog").close();
    showLanding(true);
    toast("Session ended and remote profile cleared.");
  } catch (e) {
    toast(e.message);
  } finally {
    $("confirm-end").disabled = false;
  }
});
function updateStar() {
  $("bookmark-button").classList.toggle(
    "active",
    bookmarks.some((b) => b.url === state?.url),
  );
  $("bookmark-button").setAttribute(
    "aria-pressed",
    String(bookmarks.some((b) => b.url === state?.url)),
  );
}
function persist() {
  try {
    localStorage.setItem("dubprox-bookmarks", JSON.stringify(bookmarks));
  } catch {
    toast("Bookmarks could not be saved locally.");
  }
  updateStar();
}
$("bookmark-button").addEventListener("click", () => {
  if (!state?.url || !/^https?:\/\//.test(state.url)) return;
  const i = bookmarks.findIndex((b) => b.url === state.url);
  if (i >= 0) {
    bookmarks.splice(i, 1);
    toast("Bookmark removed.");
  } else {
    bookmarks.unshift({ url: state.url, title: state.title || state.url });
    bookmarks = bookmarks.slice(0, 100);
    toast("Bookmark saved on this device.");
  }
  persist();
});
function element(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
function tool(name, desc, icon, callback) {
  const button = element("button", "panel-action");
  const mark = element("span");
  mark.dataset.icon = icon;
  const content = element("span");
  content.append(element("b", "", name), element("small", "", desc));
  button.append(mark, content);
  button.addEventListener("click", callback);
  return button;
}
function openLink(url) {
  $("panel").close();
  if (active && !$("viewer").hidden) void action("navigate", { url });
  else {
    $("launch-url").value = url;
    void launch(url);
  }
}
function renderPanel(kind) {
  const panel = $("panel"),
    body = $("panel-content");
  body.replaceChildren();
  $("panel-title").textContent = {
    history: "Session history",
    bookmarks: "Bookmarks",
    tools: "More tools",
    about: "How it works",
    display: "Display quality",
    search: "Search engine",
    diagnostics: "Connection details",
  }[kind];
  if (kind === "history" || kind === "bookmarks") {
    const entries = kind === "history" ? history : bookmarks;
    if (!entries.length)
      body.append(
        element(
          "p",
          "panel-empty",
          kind === "history"
            ? "Pages visited in this session will appear here."
            : "No bookmarks yet. Use the star in the address bar to save a website.",
        ),
      );
    else {
      const list = element("div", "panel-list");
      entries.forEach((entry) => {
        const row = element("div", "list-row");
        const link = element("button", "list-link");
        link.append(
          element("b", "", entry.title),
          element("small", "", entry.url),
        );
        link.addEventListener("click", () => openLink(entry.url));
        row.append(link);
        if (kind === "bookmarks") {
          const remove = element("button", "icon-btn");
          remove.dataset.icon = "trash";
          remove.title = "Remove bookmark";
          remove.setAttribute("aria-label", "Remove bookmark");
          remove.addEventListener("click", () => {
            bookmarks = bookmarks.filter((v) => v.url !== entry.url);
            persist();
            renderPanel(kind);
          });
          row.append(remove);
        }
        list.append(row);
      });
      body.append(list);
    }
  } else if (kind === "tools") {
    const meta = element("div", "session-meta");
    const title = element(
      "span",
      "",
      state?.title || state?.url || "Remote session",
    );
    title.id = "page-title";
    const clock = element("span", "", "");
    clock.id = "session-clock";
    meta.append(title, clock);
    body.append(meta);
    updateClock();
    body.append(
      tool(
        audioEnabled ? "Mute audio" : "Enable audio",
        "Listen to the remote session (optional server support).",
        "globe",
        () => {
          panel.close();
          void toggleAudio();
        },
      ),
      tool(
        "Stop page loading",
        "Cancel an unresponsive navigation.",
        "x",
        () => {
          panel.close();
          void stopPage();
        },
      ),
      tool(
        "Open in local browser",
        "Leave the proxy for this site; your local IP may be exposed.",
        "arrow-up-right",
        () => {
          try {
            const url = new URL(state?.url ?? "");
            if (
              !["http:", "https:"].includes(url.protocol) ||
              url.username ||
              url.password
            )
              throw new Error();
            if (
              confirm(
                "Open directly in your browser? This request will not use Dubprox.",
              )
            )
              window.open(url.href, "_blank", "noopener,noreferrer");
            panel.close();
          } catch {
            toast("No valid website address.");
          }
        },
      ),
      tool(
        "Display quality",
        "Adjust resolution and streaming quality.",
        "sparkles",
        () => renderPanel("display"),
      ),
      tool(
        "Search engine",
        "Choose where address-bar searches go.",
        "globe",
        () => renderPanel("search"),
      ),
      tool(
        "Connection details",
        "View session and network diagnostics.",
        "shield",
        () => renderPanel("diagnostics"),
      ),
      tool(
        "Session history",
        "Revisit pages from this session.",
        "history",
        () => renderPanel("history"),
      ),
      tool("Bookmarks", "Open or remove saved websites.", "bookmark", () =>
        renderPanel("bookmarks"),
      ),
      tool(
        state?.mobile ? "Desktop viewport" : "Mobile viewport",
        "Change the remote browser size.",
        "smartphone",
        () => {
          panel.close();
          void action("mobile", { value: !state?.mobile });
        },
      ),
      tool(
        document.fullscreenElement ? "Exit fullscreen" : "Fullscreen",
        "Expand the browser view.",
        "maximize",
        () => {
          panel.close();
          void toggleFullscreen();
        },
      ),
      tool(
        "Download screenshot",
        "Save the current remote view as a JPEG.",
        "download",
        () => {
          const a = document.createElement("a");
          a.href = "/api/snapshot";
          a.download = "dubprox-snapshot.jpg";
          a.click();
          panel.close();
        },
      ),
      tool(
        "Copy current URL",
        "Copy the destination address, not a proxy link.",
        "copy",
        async () => {
          try {
            await navigator.clipboard.writeText(state?.url ?? "");
            toast("URL copied.");
          } catch {
            toast("Clipboard unavailable. Copy from the address bar.");
          }
          panel.close();
        },
      ),
      tool(
        "Clear local history",
        "Clear the Dubprox history list; remote browser history remains.",
        "trash",
        () => {
          history = [];
          panel.close();
          toast("Local session history cleared.");
        },
      ),
      tool(
        "Return to landing",
        "Keep this remote session running.",
        "home",
        () => {
          panel.close();
          showLanding();
        },
      ),
      tool(
        "Privacy & limits",
        "Learn what a remote proxy does and does not protect.",
        "shield",
        () => renderPanel("about"),
      ),
    );
  } else if (kind === "display" || kind === "search") {
    const options =
      kind === "display"
        ? [
            [
              "auto",
              "Automatic",
              "Balances quality using available connection information.",
            ],
            ["economy", "Data saver", "Lower bandwidth and frame rate."],
            [
              "balanced",
              "Balanced",
              "High-quality frames with display-aware resolution.",
            ],
            ["sharp", "Sharp", "Maximum JPEG quality; uses more bandwidth."],
          ]
        : [
            ["duckduckgo", "DuckDuckGo", "Private search option."],
            ["brave", "Brave Search", "Independent search index."],
            [
              "google",
              "Google",
              "Google Search; verification may be required.",
            ],
          ];
    const selected = kind === "display" ? preference : engine;
    for (const [value, name, desc] of options) {
      const b = tool(
        name,
        desc,
        value === selected ? "shield" : "globe",
        () => {
          if (kind === "display") {
            preference = value;
            try {
              localStorage.setItem("dubprox-quality", value);
            } catch {}
            scheduleDisplay();
          } else {
            engine = value;
            try {
              localStorage.setItem("dubprox-search", value);
            } catch {}
          }
          renderPanel(kind);
        },
      );
      b.setAttribute("aria-pressed", String(value === selected));
      body.append(b);
    }
    if (kind === "display" && state)
      body.append(
        element(
          "p",
          "panel-empty",
          `Remote viewport: ${state.width} × ${state.height} CSS pixels · ${state.dpr}× scale. Last decoded frame: ${canvas.width} × ${canvas.height}.`,
        ),
      );
  } else if (kind === "diagnostics") {
    const detail = element("div", "about-text");
    detail.append(element("p", "", "Loading session details…"));
    body.append(detail);
    const current = generation;
    void api("diagnostics")
      .then((d) => {
        if (current !== generation || !detail.isConnected) return;
        detail.replaceChildren();
        for (const [label, value] of [
          ["Stream", streamConnected ? "Connected" : "Reconnecting"],
          ["Decoded frames", String(frames)],
          ["Image data received", `${(frameBytes / 1048576).toFixed(1)} MiB`],
          [
            "Last decoded frame",
            lastFrameAt
              ? new Date(lastFrameAt).toLocaleTimeString()
              : "None yet",
          ],
          [
            "Browser viewport",
            `${state?.width} × ${state?.height} @ ${state?.dpr}×`,
          ],
          ["Actual frame", `${canvas.width} × ${canvas.height}`],
          ["HTTP document status", d.documentStatus || "Not available"],
          ["Failed browser requests", d.failedRequests],
          ["Last browser network error", d.lastNetworkError || "None reported"],
          ["Proxy connection attempts", d.connectionAttempts],
          ["Rejected or failed connections", d.blockedAttempts],
          ["Rate-limited connections", d.rateLimited],
          [
            "Proxied traffic",
            `${(d.bytes / 1048576).toFixed(1)} / ${(d.limits.maxBytes / 1048576).toFixed(0)} MiB`,
          ],
          [
            "Active connections",
            `${d.activeConnections} / ${d.limits.maxConnections}`,
          ],
          ["Traffic budget exhausted", d.quotaExhausted ? "Yes" : "No"],
          ["Last egress failure", d.lastFailure || "None"],
          [
            "Failure categories",
            Object.entries(d.failureReasons)
              .map(([key, value]) => `${key}: ${value}`)
              .join(" · "),
          ],
          ["Audio", d.audio],
        ]) {
          const row = element("p");
          row.append(
            element("strong", "", label),
            document.createElement("br"),
            document.createTextNode(String(value)),
          );
          detail.append(row);
        }
        detail.append(
          element(
            "p",
            "",
            "A site can require verification or deny proxy access even when no network error is reported. Complete challenges manually or use another site.",
          ),
        );
      })
      .catch((e) => {
        if (detail.isConnected) detail.textContent = e.message;
      });
    body.append(
      tool("Refresh details", "Read the latest counters.", "refresh", () =>
        renderPanel("diagnostics"),
      ),
    );
  } else {
    const copy = element("div", "about-text");
    for (const [title, description] of [
      [
        "A real browser, remotely.",
        "Dubprox opens websites in a server-side Chromium browser and streams its display to you. Links, JavaScript, forms and scrolling run there. Websites normally see the server’s outgoing IP address, not your device’s IP.",
      ],
      [
        "Temporary sessions.",
        "Each session uses a separate browser profile. Ending a session deletes it; inactivity and maximum lifetime also expire sessions. Bookmarks persist only in your local browser.",
      ],
      [
        "Not anonymity or a VPN.",
        "The operator can access the remote browser and traffic metadata. Websites can identify you through logins or other signals. Do not enter sensitive information on an untrusted deployment.",
      ],
      [
        "Limits.",
        "Audio is optional and experimental; file uploads/downloads, native browser dialogs and DRM are not supported. Some sites block remote or automated browsers. Public IPv4 HTTP(S) on standard ports only.",
      ],
    ]) {
      const p = element("p");
      p.append(
        element("strong", "", title),
        document.createElement("br"),
        document.createTextNode(description),
      );
      copy.append(p);
    }
    body.append(copy);
  }
  decorate(body);
  if (!panel.open) panel.showModal();
}
document
  .querySelectorAll("[data-panel]")
  .forEach((el) =>
    el.addEventListener("click", () => renderPanel(el.dataset.panel)),
  );
$("close-panel").addEventListener("click", () => $("panel").close());
$("panel").addEventListener("click", (e) => {
  if (e.target === $("panel")) {
    const r = $("panel").getBoundingClientRect();
    if (
      e.clientX < r.left ||
      e.clientX > r.right ||
      e.clientY < r.top ||
      e.clientY > r.bottom
    )
      $("panel").close();
  }
});
function mods(e) {
  return (
    (e.altKey ? 1 : 0) |
    (e.ctrlKey ? 2 : 0) |
    (e.metaKey ? 4 : 0) |
    (e.shiftKey ? 8 : 0)
  );
}
function coords(e) {
  return mapPointer(
    canvas.getBoundingClientRect(),
    canvas.width,
    canvas.height,
    state?.width ?? canvas.width,
    state?.height ?? canvas.height,
    e.clientX,
    e.clientY,
  );
}
const pressedKeys = new Map();
let pointer = null;
function releaseLocalInput() {
  pointer = null;
  pressedKeys.clear();
}
function enqueue(event) {
  if (!active || !state?.ready || displayedRevision !== state.revision) return;
  if (event.type === "mouseMoved" && queue.at(-1)?.type === "mouseMoved")
    queue[queue.length - 1] = event;
  else queue.push(event);
  if (queue.length > 120) {
    const index = queue.findIndex(
      (e) => e.type === "mouseMoved" || e.type === "mouseWheel",
    );
    if (index >= 0) queue.splice(index, 1);
    else {
      queue = [];
      releaseLocalInput();
      toast("Input connection overloaded. Click the page again.");
      void action("releaseInput", {}, true);
      return;
    }
  }
  if (!queueTimer) queueTimer = setTimeout(flush, 16);
}
async function flush() {
  queueTimer = null;
  if (sending || !queue.length) return;
  sending = true;
  const current = generation;
  const revision = state?.revision;
  const events = queue.splice(0, 30);
  try {
    if (
      !(await action("input", { events, revision }, true)) &&
      current === generation &&
      revision === state?.revision
    ) {
      queue = [];
      releaseLocalInput();
      toast("Input interrupted. Click the page to resume.");
      await action("releaseInput", {}, true);
    }
  } finally {
    sending = false;
    if (queue.length && !queueTimer) queueTimer = setTimeout(flush, 8);
  }
}
const buttonName = (e) => ["left", "middle", "right"][e.button] ?? "none";
canvas.addEventListener("pointerdown", (e) => {
  if (!state || displayedRevision !== state.revision) return;
  const p = coords(e);
  if (
    p.x < 0 ||
    p.y < 0 ||
    p.x >= state.width ||
    p.y >= state.height ||
    pointer
  )
    return;
  e.preventDefault();
  canvas.focus();
  try {
    canvas.setPointerCapture(e.pointerId);
  } catch {}
  pointer = { id: e.pointerId, button: buttonName(e), count: e.detail || 1, p };
  enqueue({
    type: "mousePressed",
    ...p,
    button: pointer.button,
    buttons: e.buttons,
    clickCount: pointer.count,
    modifiers: mods(e),
  });
});
function finishPointer(e) {
  if (!pointer || pointer.id !== e.pointerId) return;
  const held = pointer;
  pointer = null;
  const p = e.type === "pointerup" ? coords(e) : held.p;
  enqueue({
    type: "mouseReleased",
    ...p,
    button: held.button,
    buttons: 0,
    clickCount: held.count,
    modifiers: mods(e),
  });
}
canvas.addEventListener("pointerup", (e) => {
  e.preventDefault();
  finishPointer(e);
});
canvas.addEventListener("pointercancel", finishPointer);
canvas.addEventListener("lostpointercapture", finishPointer);
canvas.addEventListener("pointermove", (e) => {
  if (performance.now() - lastMove < 20) return;
  lastMove = performance.now();
  const p = coords(e);
  if (pointer) pointer.p = p;
  enqueue({ type: "mouseMoved", ...p, buttons: e.buttons, modifiers: mods(e) });
});
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const multiplier =
      e.deltaMode === 1
        ? 16
        : e.deltaMode === 2
          ? (state?.height ?? canvas.height)
          : 1;
    enqueue({
      type: "mouseWheel",
      ...coords(e),
      deltaX: e.deltaX * multiplier,
      deltaY: e.deltaY * multiplier,
      modifiers: mods(e),
    });
  },
  { passive: false },
);
canvas.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "l") {
    e.preventDefault();
    $("address").focus();
    $("address").select();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") return;
  if (e.key === "Escape" && document.fullscreenElement) return;
  e.preventDefault();
  pressedKeys.set(e.code, {
    type: "keyUp",
    key: e.key,
    code: e.code,
    keyCode: e.keyCode,
    modifiers: 0,
  });
  enqueue({
    type: "keyDown",
    key: e.key,
    code: e.code,
    keyCode: e.keyCode,
    modifiers: mods(e),
    repeat: e.repeat,
    text:
      !e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1
        ? e.key
        : e.key === "Enter"
          ? "\r"
          : undefined,
  });
});
canvas.addEventListener("keyup", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v") return;
  e.preventDefault();
  pressedKeys.delete(e.code);
  enqueue({
    type: "keyUp",
    key: e.key,
    code: e.code,
    keyCode: e.keyCode,
    modifiers: mods(e),
  });
});
canvas.addEventListener("paste", (e) => {
  e.preventDefault();
  enqueue({
    type: "paste",
    text: e.clipboardData?.getData("text/plain") ?? "",
  });
});
canvas.addEventListener("blur", () => {
  if (pointer) {
    const p = pointer;
    pointer = null;
    enqueue({
      type: "mouseReleased",
      ...p.p,
      button: p.button,
      buttons: 0,
      clickCount: p.count,
      modifiers: 0,
    });
  }
  for (const event of pressedKeys.values()) enqueue(event);
  pressedKeys.clear();
});
function updateClock() {
  const clock = $("session-clock");
  if (clock && expires) {
    const remaining = Math.max(0, Math.ceil((expires - Date.now()) / 1000));
    clock.textContent = `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, "0")} left`;
  }
}
setInterval(updateClock, 1000);
(async () => {
  try {
    const r = await api("status");
    if (r.active) {
      expires = r.expires;
      showViewer();
      updateState(r.state);
      connect();
    }
  } catch {}
})();
