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
  frameNumber = 0,
  streamEpoch = 0,
  toastTimer,
  lastMove = 0,
  queue = [],
  sending = false,
  queueTimer = null,
  generation = 0;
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
  $("viewer").hidden = false;
  $("landing").hidden = true;
  $("screen-placeholder").hidden = false;
  document.title = "Dubprox — Remote browser";
}
function showLanding(ended = false) {
  if (document.fullscreenElement)
    void document.exitFullscreen().catch(() => {});
  $("viewer").hidden = true;
  $("landing").hidden = false;
  document.title = "Dubprox";
  if (ended) {
    generation++;
    queue = [];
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
  $("viewer-error").textContent = next.error || "";
  $("viewer-error").hidden = !next.error;
  document.querySelector('[data-action="back"]').disabled =
    !next.back && next.tabs <= 1;
  document.querySelector('[data-action="forward"]').disabled = !next.forward;
  $("screen-wrap").classList.toggle("mobile", next.mobile);
  if (canvas.width !== next.width || canvas.height !== next.height) {
    canvas.width = next.width;
    canvas.height = next.height;
  }
  if (next.url && /^https?:\/\//.test(next.url) && !next.loading) {
    const index = history.findIndex((v) => v.url === next.url);
    if (index >= 0) history.splice(index, 1);
    history.unshift({ url: next.url, title: next.title || next.url });
    history = history.slice(0, 100);
  }
  updateStar();
}
function connect() {
  source?.close();
  const epoch = ++streamEpoch;
  source = new EventSource("/api/events");
  source.addEventListener("state", (e) => {
    if (epoch === streamEpoch) updateState(JSON.parse(e.data));
  });
  source.addEventListener("frame", (e) => {
    if (epoch !== streamEpoch) return;
    const n = ++frameNumber;
    const image = new Image();
    image.onload = () => {
      if (n !== frameNumber || epoch !== streamEpoch) return;
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      $("screen-placeholder").hidden = true;
    };
    image.src = "data:image/jpeg;base64," + JSON.parse(e.data);
  });
  source.addEventListener("ended", () => {
    if (epoch !== streamEpoch) return;
    showLanding(true);
    toast("Your remote session has ended.");
  });
  source.onerror = async () => {
    if (epoch !== streamEpoch) return;
    try {
      const r = await api("status");
      if (!r.active) {
        showLanding(true);
        toast("Your remote session has ended.");
      }
    } catch {
      toast("Connection interrupted. Reconnecting…");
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
    const r = await api("session", "POST", { url: raw });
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
  try {
    await api("action", "POST", { action, ...data });
  } catch (e) {
    if ([401, 410].includes(e.status)) {
      showLanding(true);
      toast("Your remote session has expired.");
    } else if (!quiet) toast(e.message);
  }
}
$("launch-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void launch($("launch-url").value);
});
$("address-form").addEventListener("submit", (e) => {
  e.preventDefault();
  void action("navigate", { url: $("address").value });
  canvas.focus();
});
document
  .querySelectorAll("[data-action]")
  .forEach((el) =>
    el.addEventListener("click", () => void action(el.dataset.action)),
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
        "Audio, file uploads/downloads, native browser dialogs and DRM are not supported. Some sites block remote or automated browsers. Public IPv4 HTTP(S) on standard ports only.",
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
  const r = canvas.getBoundingClientRect();
  const scale = Math.min(r.width / canvas.width, r.height / canvas.height);
  const w = canvas.width * scale,
    h = canvas.height * scale;
  return {
    x: (e.clientX - r.left - (r.width - w) / 2) / scale,
    y: (e.clientY - r.top - (r.height - h) / 2) / scale,
  };
}
function enqueue(event) {
  if (!active || !state?.ready) return;
  if (event.type === "mouseMoved" && queue.at(-1)?.type === "mouseMoved")
    queue[queue.length - 1] = event;
  else queue.push(event);
  if (queue.length > 120) queue.splice(0, queue.length - 120);
  if (!queueTimer) queueTimer = setTimeout(flush, 24);
}
async function flush() {
  queueTimer = null;
  if (sending || !queue.length) return;
  sending = true;
  const current = generation;
  const events = queue.splice(0, 30);
  try {
    await action("input", { events }, true);
  } finally {
    sending = false;
    if (current === generation && queue.length && !queueTimer)
      queueTimer = setTimeout(flush, 10);
  }
}
const buttonName = (e) => ["left", "middle", "right"][e.button] ?? "none";
canvas.addEventListener("pointerdown", (e) => {
  const p = coords(e);
  if (p.x < 0 || p.y < 0 || p.x > canvas.width || p.y > canvas.height) return;
  e.preventDefault();
  canvas.focus();
  try {
    canvas.setPointerCapture(e.pointerId);
  } catch {}
  enqueue({
    type: "mousePressed",
    ...p,
    button: buttonName(e),
    buttons: e.buttons,
    clickCount: e.detail || 1,
    modifiers: mods(e),
  });
});
canvas.addEventListener("pointerup", (e) => {
  e.preventDefault();
  enqueue({
    type: "mouseReleased",
    ...coords(e),
    button: buttonName(e),
    buttons: e.buttons,
    clickCount: e.detail || 1,
    modifiers: mods(e),
  });
});
canvas.addEventListener("pointermove", (e) => {
  if (performance.now() - lastMove < 40) return;
  lastMove = performance.now();
  enqueue({
    type: "mouseMoved",
    ...coords(e),
    buttons: e.buttons,
    modifiers: mods(e),
  });
});
canvas.addEventListener("contextmenu", (e) => e.preventDefault());
canvas.addEventListener(
  "wheel",
  (e) => {
    e.preventDefault();
    const multiplier =
      e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? canvas.height : 1;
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
