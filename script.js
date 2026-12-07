const DEFAULT_WISP = "wss://wisp.mercurywork.shop/";
const REEYUKI_WISP = "wss://hurt-agata-liventcord-api-7072e9a6.koyeb.app/";
const WISP_SERVERS = [
  { name: "Anura's Wisp", url: "wss://anura.pro/" },
  {
    name: "Reeyuki Wisp",
    url: "wss://hurt-agata-liventcord-api-7072e9a6.koyeb.app/",
  },
  { name: "Reeyuki Wisp 2", url: "wss://reeyukiwisp.onrender.com/" },
  { name: "Mercury Workshop", url: "wss://wisp.mercurywork.shop/" },
];

const urlParams = new URLSearchParams(window.location.search);
const wispParam = urlParams.get("wisp");
const wispUrl = wispParam || DEFAULT_WISP;

const savedWisp = localStorage.getItem("proxServer");
if (!savedWisp || (savedWisp === "wss://anura.pro/" && !wispParam)) {
  // Anura is unreachable on some school networks; migrate its old default
  // to the Mercury endpoint while preserving explicit custom Wisp choices.
  localStorage.setItem("proxServer", wispUrl);
} else if (wispParam) {
  localStorage.setItem("proxServer", wispUrl);
}


const URL_SHUFFLE_ENABLED_KEY = "scramjet_url_shuffling";
const URL_SHUFFLE_ALPHABET_KEY = "scramjet_url_shuffle_alphabet";

function createScramjetUrlCodec() {
  if (localStorage.getItem(URL_SHUFFLE_ENABLED_KEY) !== "true") {
    return {
      encode: (value) => (value ? encodeURIComponent(value) : value),
      decode: (value) => (value ? decodeURIComponent(value) : value),
    };
  }

  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let shuffled = localStorage.getItem(URL_SHUFFLE_ALPHABET_KEY) || "";
  if (
    shuffled.length !== alphabet.length ||
    new Set(shuffled).size !== alphabet.length ||
    [...shuffled].some((character) => !alphabet.includes(character))
  ) {
    const chars = [...alphabet];
    for (let i = chars.length - 1; i > 0; i--) {
      const random = new Uint32Array(1);
      crypto.getRandomValues(random);
      const j = random[0] % (i + 1);
      [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    shuffled = chars.join("");
    localStorage.setItem(URL_SHUFFLE_ALPHABET_KEY, shuffled);
  }

  // Scramjet serializes codec functions and evaluates them in its worker.
  // Keep every dependency inside each function so the codec also works there.
  const encode = new Function(`
    return function scramjetShuffleEncode(value) {
      const alphabet = ${JSON.stringify(alphabet)};
      const shuffled = ${JSON.stringify(shuffled)};
      if (!value) return value;
      const bytes = new TextEncoder().encode(String(value));
      let binary = "";
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      const base64 = btoa(binary).replace(/=+$/, "").replace(/\\+/g, "-").replace(/\\//g, "_");
      return base64.replace(/[A-Za-z0-9_-]/g, (character) => shuffled[alphabet.indexOf(character)]);
    };
  `)();

  const decode = new Function(`
    return function scramjetShuffleDecode(value) {
      const alphabet = ${JSON.stringify(alphabet)};
      const shuffled = ${JSON.stringify(shuffled)};
      if (!value) return value;
      let base64 = String(value).replace(/[A-Za-z0-9_-]/g, (character) => alphabet[shuffled.indexOf(character)]);
      base64 = base64.replace(/-/g, "+").replace(/_/g, "/");
      base64 += "=".repeat((4 - (base64.length % 4)) % 4);
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      return new TextDecoder().decode(bytes);
    };
  `)();

  return { encode, decode };
}

let scramjet;
let tabs = [];
let activeTabId = null;
let nextTabId = 1;
let snowInstance = null;

let appBasePath = "";
let bareMuxConnection = null;
let configuredWisp = null;
let transportSetupQueue = Promise.resolve();

async function setWispTransport(wisp) {
  if (!bareMuxConnection) {
    throw new Error("The proxy connection is not ready yet. Please try again.");
  }

  // Serialize transport changes and avoid rebuilding the same transport on
  // every navigation. BareMux owns one shared transport for all tabs.
  const setup = transportSetupQueue.then(async () => {
    if (configuredWisp === wisp) return;

    let timeoutId;
    try {
      await Promise.race([
        bareMuxConnection.setTransport(
          "https://cdn.jsdelivr.net/npm/@mercuryworkshop/epoxy-transport@2.1.28/dist/index.mjs",
          [{ wisp }],
        ),
        new Promise((_, reject) => {
          timeoutId = setTimeout(
            () => reject(new Error("BareMux transport setup timed out.")),
            30000,
          );
        }),
      ]);
      configuredWisp = wisp;
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  });

  // Keep the queue usable after a failed setup while still returning the
  // original rejection to the caller.
  transportSetupQueue = setup.catch(() => {});
  return setup;
}

const APP_WISP_URLS = [REEYUKI_WISP];
const APP_DOMAINS = ["aether.bar", "hianime", "shittify"];

function isAppUrl(url) {
  const u = String(url || "").toLowerCase();
  return APP_DOMAINS.some((d) => u.includes(d));
}

async function hasOfflinePage(url) {
  const worker = navigator.serviceWorker && navigator.serviceWorker.controller;
  if (!worker || typeof MessageChannel === "undefined") return false;
  try { const parsed = new URL(url); parsed.hash = ""; url = parsed.href; } catch {}
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timeout = setTimeout(() => resolve(false), 1200);
    channel.port1.onmessage = (event) => {
      clearTimeout(timeout);
      resolve(Boolean(event.data && event.data.ok && !event.data.active));
      channel.port1.close();
    };
    try {
      worker.postMessage({ type: "penguin-offline-has-page", url }, [channel.port2]);
    } catch {
      clearTimeout(timeout);
      resolve(false);
    }
  });
}

function wispForUrl(url) {
  if (isAppUrl(url)) return REEYUKI_WISP;
  return localStorage.getItem("proxServer") || DEFAULT_WISP;
}

// A successful setTransport() only means the transport module was configured;
// it does not prove that the remote Wisp endpoint accepts WebSocket connections.
// Probe each endpoint before selecting it so blocked/offline servers are skipped.
function probeWispEndpoint(url, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let socket;
    let settled = false;
    const finish = (available) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (socket && socket.readyState < WebSocket.CLOSING) {
        try { socket.close(); } catch {}
      }
      resolve(available);
    };

    const timeout = setTimeout(() => finish(false), timeoutMs);
    try {
      socket = new WebSocket(url);
      socket.addEventListener("open", () => finish(true), { once: true });
      socket.addEventListener("error", () => finish(false), { once: true });
      socket.addEventListener("close", () => finish(false), { once: true });
    } catch {
      finish(false);
    }
  });
}

async function ensureWispForUrl(url) {
  // Saved pages replay from local Cache Storage and must not wait for Wisp.
  if (await hasOfflinePage(url)) {
    console.info("[Penguin offline] Replaying saved page without a Wisp connection:", url);
    return;
  }
  const preferred = wispForUrl(url);
  // Keep the user's chosen endpoint first, then try every built-in and custom
  // endpoint once. This also allows app-specific Wisps to fall back normally.
  const candidates = [...new Set(getWispUrls(preferred))];
  const failures = [];

  for (const candidate of candidates) {
    const reachable = await probeWispEndpoint(candidate);
    if (!reachable) {
      failures.push(`${candidate}: WebSocket connection failed or timed out`);
      continue;
    }

    try {
      await setWispTransport(candidate);
      localStorage.setItem("proxServerActive", candidate);

      if (candidate !== preferred) {
        console.warn(
          `[wisp] Preferred server ${preferred} is unavailable; switched to ${candidate}.`,
        );
        if (typeof Notify !== "undefined") {
          const name =
            [...WISP_SERVERS, ...getStoredWisps()].find((server) => server.url === candidate)?.name ||
            candidate;
          Notify.warning?.(
            "Wisp server fallback",
            `The selected server was unreachable. Connected through ${name} instead.`,
          );
        }
      }

      // Keep the service worker's routing metadata in sync with the selected
      // transport; the actual BareMux transport is configured above.
      if (navigator.serviceWorker?.controller) {
        navigator.serviceWorker.controller.postMessage({
          type: "config",
          wispurl: candidate,
          wispurls: getWispUrls(candidate),
        });
      }
      return candidate;
    } catch (error) {
      failures.push(`${candidate}: ${error?.message || "transport setup failed"}`);
      console.warn(`[wisp] Could not configure ${candidate}; trying the next server.`, error);
    }
  }

  localStorage.removeItem("proxServerActive");
  throw new Error(
    `No available Wisp server. Tried ${candidates.length} endpoint(s). ${failures.join(" | ")}`,
  );
}

async function navigateWithWisp(tab, url) {
  if (!tab || !tab.frame || typeof tab.frame.go !== "function") {
    throw new Error("The browser tab is not ready to navigate.");
  }

  // Keep the original URL while navigating within Google's translated-site
  // wrapper. A normal navigation starts a new page and must not reuse the
  // previous tab's source URL.
  if (!isGoogleTranslateUrl(url)) tab.translationSourceUrl = null;

  if (tab.navigationTimeout) clearTimeout(tab.navigationTimeout);
  tab.loading = true;
  tab.url = url;
  if (tab.id === activeTabId) showIframeLoading(true, url);
  updateTabsUI();

  try {
    await ensureWispForUrl(url);
    tab.frame.go(url);
  } catch (error) {
    tab.loading = false;
    if (tab.id === activeTabId) showIframeLoading(false);
    throw error;
  }

  // Some proxy failures never produce an iframe load event. Recover the UI
  // and show a useful error instead of leaving the tab stuck indefinitely.
  tab.navigationTimeout = setTimeout(() => {
    if (!tab.loading) return;
    tab.loading = false;
    tab.navigationTimeout = null;
    if (tab.id === activeTabId) {
      showIframeLoading(false);
      const panel = document.getElementById("error");
      const message = document.getElementById("error-message");
      if (message) {
        message.textContent =
          "The page did not finish loading. The proxy may be unavailable; try again or change the Wisp server in Settings.";
      }
      if (panel) panel.style.display = "flex";
    }
    updateTabsUI();
  }, 30000);
}

let bookmarks = [];
let history = [];
let downloads = [];
let closedTabs = [];
let zoomLevel = 1.0;
let darkModeEnabled = false;
let darkModeExclusions = {};
let isIncognito = false;

const STORAGE_KEYS = {
  BOOKMARKS: "scramjet_bookmarks",
  HISTORY: "scramjet_history",
  DOWNLOADS: "scramjet_downloads",
  ZOOM: "scramjet_zoom",
  DARKMODE: "scramjet_darkmode",
  DARK_EXCLUSIONS: "scramjet_darkexclusions",
};

function loadPrefs() {
  isIncognito =
    new URLSearchParams(window.location.search).get("incognito") === "true";

  if (!isIncognito) {
    try {
      bookmarks = JSON.parse(
        localStorage.getItem(STORAGE_KEYS.BOOKMARKS) || "[]",
      );
      history = JSON.parse(localStorage.getItem(STORAGE_KEYS.HISTORY) || "[]");
      downloads = JSON.parse(
        localStorage.getItem(STORAGE_KEYS.DOWNLOADS) || "[]",
      );
      zoomLevel = parseFloat(localStorage.getItem(STORAGE_KEYS.ZOOM)) || 1.0;
      darkModeEnabled = localStorage.getItem(STORAGE_KEYS.DARKMODE) === "true";
      darkModeExclusions = JSON.parse(
        localStorage.getItem(STORAGE_KEYS.DARK_EXCLUSIONS) || "{}",
      );
    } catch (e) {
      console.error("Failed to load prefs:", e);
    }
  }
}

function saveBookmarks() {
  if (isIncognito) return;
  try {
    localStorage.setItem(STORAGE_KEYS.BOOKMARKS, JSON.stringify(bookmarks));
  } catch (e) {}
}

function saveHistory() {
  if (isIncognito) return;
  try {
    localStorage.setItem(
      STORAGE_KEYS.HISTORY,
      JSON.stringify(history.slice(-500)),
    );
  } catch (e) {}
}

function saveDownloads() {
  if (isIncognito) return;
  try {
    localStorage.setItem(STORAGE_KEYS.DOWNLOADS, JSON.stringify(downloads));
  } catch (e) {}
}

function savePrefs() {
  if (isIncognito) return;
  try {
    localStorage.setItem(STORAGE_KEYS.ZOOM, String(zoomLevel));
    localStorage.setItem(STORAGE_KEYS.DARKMODE, String(darkModeEnabled));
    localStorage.setItem(
      STORAGE_KEYS.DARK_EXCLUSIONS,
      JSON.stringify(darkModeExclusions),
    );
  } catch (e) {}
}

function addToHistory(url, title) {
  if (isIncognito) return;
  history.push({ url, title: title || url, time: Date.now() });
  saveHistory();
}

const NEKO_ENABLED_KEY = "penguin_neko_enabled";

function startNekoPet() {
  if (localStorage.getItem(NEKO_ENABLED_KEY) === "false") return;
  if (window.__penguinNeko) return;

  if (typeof window.Neko === "function") {
    try {
      const neko = new window.Neko();
      neko.start();
      window.__penguinNeko = neko;
    } catch (error) {
      console.warn("[Neko] Could not start the desktop pet:", error);
    }
    return;
  }

  if (window.__penguinNekoLoading) return;
  window.__penguinNekoLoading = true;
  const script = document.createElement("script");
  script.src = "https://neko-x.pages.dev/neko.js";
  script.async = true;
  script.onload = () => {
    window.__penguinNekoLoading = false;
    startNekoPet();
  };
  script.onerror = () => {
    window.__penguinNekoLoading = false;
    console.warn("[Neko] Could not load https://neko-x.pages.dev/neko.js");
  };
  document.head.appendChild(script);
}

function stopNekoPet() {
  const neko = window.__penguinNeko;
  if (neko && typeof neko.stop === "function") {
    try {
      neko.stop();
    } catch (error) {
      console.warn("[Neko] Could not stop the desktop pet:", error);
    }
  }
  window.__penguinNeko = null;
}

function setNekoEnabled(enabled) {
  localStorage.setItem(NEKO_ENABLED_KEY, String(enabled));
  if (enabled) startNekoPet();
  else stopNekoPet();
}

document.addEventListener("DOMContentLoaded", async function () {
  const root = document.getElementById("app");
  const withTimeout = (promise, label, ms = 20000) =>
    Promise.race([
      promise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(label + " timed out after " + ms / 1000 + " seconds.")), ms),
      ),
    ]);

  try {
    let basePath = location.pathname.replace(/[^/]*$/, "");
    if (!basePath.endsWith("/")) basePath += "/";
    appBasePath = basePath;

    if (typeof window.$scramjetLoadController !== "function") {
      throw new Error("Scramjet failed to load. Check that scramjet.all.js is reachable.");
    }

    const { ScramjetController } = window.$scramjetLoadController();
    if (typeof ScramjetController !== "function") {
      throw new Error("ScramjetController was not found in the Scramjet bundle.");
    }

    const scramjetUrlCodec = createScramjetUrlCodec();
    // Snapshot the serializable functions BEFORE handing the codec object to
    // Scramjet. Controller initialization may normalize/mutate config.codec.
    // Keeping this snapshot avoids reading .encode/.decode after that mutation.
    const scramjetCodecConfig = {
      encode: scramjetUrlCodec.encode.toString(),
      decode: scramjetUrlCodec.decode.toString(),
    };
    const codecProbe = "https://tiktok.com/";
    if (scramjetUrlCodec.decode(scramjetUrlCodec.encode(codecProbe)) !== codecProbe) {
      throw new Error("The URL-shuffle codec failed its startup round-trip check.");
    }

    scramjet = new ScramjetController({
      prefix: basePath + "scramjet/",
      files: {
        wasm: basePath + "scramjet.wasm.wasm",
        all: basePath + "scramjet.all.js",
        sync: basePath + "scramjet.sync.js",
      },
      codec: scramjetUrlCodec,
    });

    await withTimeout(scramjet.init(), "Scramjet initialization");

    if ("serviceWorker" in navigator) {
      const reg = await withTimeout(
        navigator.serviceWorker.register(basePath + "sw.js", {
          scope: basePath,
          updateViaCache: "none",
        }),
        "Service worker registration",
      );
      await withTimeout(navigator.serviceWorker.ready, "Service worker activation");

      // "ready" means an active registration exists, but does not guarantee
      // this document is already controlled. Scramjet's modifyConfig only
      // broadcasts to navigator.serviceWorker.controller, so wait for control
      // before synchronizing the codec used by the proxy URL decoder.
      const waitForServiceWorkerController = async () => {
        if (navigator.serviceWorker.controller) return navigator.serviceWorker.controller;
        await new Promise((resolve, reject) => {
          const onChange = () => {
            if (!navigator.serviceWorker.controller) return;
            navigator.serviceWorker.removeEventListener("controllerchange", onChange);
            resolve();
          };
          navigator.serviceWorker.addEventListener("controllerchange", onChange);
          setTimeout(() => {
            navigator.serviceWorker.removeEventListener("controllerchange", onChange);
            if (navigator.serviceWorker.controller) resolve();
            else reject(new Error("The active service worker did not take control of this page."));
          }, 8000);
        });
        return navigator.serviceWorker.controller;
      };
      const controlledServiceWorker = await withTimeout(
        waitForServiceWorkerController(),
        "Service worker control",
        10000,
      );

      if (typeof scramjet.modifyConfig === "function") {
        // Always synchronize the active codec, including the normal
        // encodeURIComponent/decodeURIComponent codec when shuffling is off.
        // Otherwise the service worker can retain a stale shuffled decoder
        // after the user disables URL shuffling in Settings.
        try {
          await withTimeout(
            scramjet.modifyConfig({ codec: scramjetCodecConfig }),
            "Scramjet URL codec synchronization",
          );
        } catch (codecSyncError) {
          console.error("[url-shuffle] Service worker codec sync failed:", codecSyncError);
          localStorage.setItem(URL_SHUFFLE_ENABLED_KEY, "false");
          console.warn("[url-shuffle] Could not synchronize the URL codec; browser startup will continue.");
        }
      }

      const currentWisp = localStorage.getItem("proxServer") || DEFAULT_WISP;
      const wispUrls = getWispUrls(currentWisp);
      const sw = reg.active || navigator.serviceWorker.controller;

      if (sw) sw.postMessage({ type: "config", wispurl: currentWisp, wispurls: wispUrls });
      if (navigator.serviceWorker.controller && navigator.serviceWorker.controller !== sw) {
        navigator.serviceWorker.controller.postMessage({
          type: "config",
          wispurl: currentWisp,
          wispurls: wispUrls,
        });
      }
      reg.update();

      if (
        typeof BareMux === "undefined" ||
        typeof BareMux.BareMuxConnection !== "function"
      ) {
        throw new Error(
          "BareMux did not finish loading before PenguinProxy startup. Reload the page and check the BareMux module script."
        );
      }
      // Version the SharedWorker URL so clients left behind by older deployments cannot hand out stale MessagePorts.
      bareMuxConnection = new BareMux.BareMuxConnection(basePath + "bareworker.js?build=20261207-2");
      try {
        await setWispTransport(currentWisp);
      } catch (error) {
        console.warn("[wisp] Default server is unavailable; browser UI will still start.", error);
      }
    }

    const savedTheme = localStorage.getItem("selectedTheme");
    if (savedTheme && THEME_NAMES.includes(savedTheme)) applyTheme(savedTheme);
    else applyTheme("dark");
    if (localStorage.getItem("snowEnabled") === "true") toggleSnow(true);
    await loadAdvancedTheme();
    initializeBrowser();
    if (localStorage.getItem(NEKO_ENABLED_KEY) !== "false") startNekoPet();
    initCustomBackground();
    applyCustomColors();

    if (new URLSearchParams(window.location.search).get("embed") === "1") {
      const observer = new MutationObserver(() => {
        const els = document.querySelectorAll(".flex.tabs, .flex.nav, .loading-bar-container");
        if (els.length) {
          els.forEach((el) => el.remove());
          observer.disconnect();
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
  } catch (error) {
    console.error("[startup] Penguin failed to initialize:", error);
    if (root) {
      const message = String(error && error.message ? error.message : error);
      const safeMessage = message.replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
      root.innerHTML = `
        <main style="min-height:100vh;display:grid;place-items:center;padding:24px;box-sizing:border-box;background:#090b12;color:#f4f5f7;font:14px/1.5 system-ui,sans-serif">
          <section style="width:min(560px,100%);padding:28px;border:1px solid #303545;border-radius:18px;background:#111521;box-shadow:0 18px 60px #0008">
            <div style="font-size:28px;margin-bottom:8px">🐧 Penguin could not start</div>
            <p style="color:#b8c0d0">The browser interface stopped during startup. This is usually a missing or blocked script, WASM file, or service worker.</p>
            <pre style="white-space:pre-wrap;overflow-wrap:anywhere;padding:12px;border-radius:10px;background:#080b12;color:#ffb4b4">${safeMessage}</pre>
            <button onclick="location.reload()" style="padding:10px 16px;border:0;border-radius:9px;background:#d9e6ff;color:#111827;font-weight:600;cursor:pointer">Retry</button>
          </section>
        </main>`;
    }
  }
});

async function initializeBrowser() {
  loadPrefs();

  const root = document.getElementById("app");
  root.innerHTML = `
        <div class="browser-container">
          <div class="flex tabs" id="tabs-container" style="display:flex;align-items:center;">
            <div id="penguin-brand" aria-label="Penguin">Penguin</div>
            <div id="tab-strip" style="display:flex;flex:1;overflow:auto;align-items:center;min-width:0;"></div>
            <div id="controls-slot" style="display:flex;align-items:center;flex-shrink:0;"></div>
          </div>
          <div class="flex nav">
            <div class="nav-btn-group">
              <button id="back-btn" title="Back"><i class="fa-solid fa-chevron-left"></i></button>
              <button id="fwd-btn" title="Forward"><i class="fa-solid fa-chevron-right"></i></button>
              <button id="reload-btn" title="Reload"><i class="fa-solid fa-rotate-right"></i></button>
            </div>
            <div class="address-wrapper">
              <i class="fa-solid fa-lock address-icon"></i>
              <input class="bar" id="address-bar" autocomplete="off" spellcheck="false" placeholder="Search or enter a URL" />
              <button id="star-btn" title="Bookmark this page"><i class="fa-solid fa-star"></i></button>
              <button id="home-btn-nav" title="Home"><i class="fa-solid fa-house"></i></button>
            </div>
            <div class="nav-action-group">
              <button id="zoom-out-btn" title="Zoom Out"><i class="fa-solid fa-minus"></i></button>
              <span id="zoom-label" style="margin-top: 10px; font-size:11px;color:var(--text-muted);min-width:35px;text-align:center;">100%</span>
              <button id="zoom-in-btn" title="Zoom In"><i class="fa-solid fa-plus"></i></button>
              <button id="darkmode-btn" title="Dark Mode"><i class="fa-solid fa-moon"></i></button>
              <button id="save-page-btn" title="Bookmark this page"><i class="fa-solid fa-bookmark"></i></button>
              <button id="offline-capture-btn" title="Capture this page for offline use"><i class="fa-solid fa-cloud-arrow-down"></i></button>
              <button id="install-app-btn" title="Install PenguinProxy" style="display:none"><i class="fa-solid fa-download"></i></button>
              <button id="offline-library-btn" title="Offline pages library"><i class="fa-solid fa-box-archive"></i></button>
              <button id="bookmarks-btn" title="Bookmarks"><i class="fa-solid fa-star"></i></button>
              <button id="history-btn" title="History"><i class="fa-solid fa-clock-rotate-left"></i></button>
              <button id="downloads-btn" title="Downloads"><i class="fa-solid fa-download"></i></button>
              <button id="popout-btn" title="Open current page in a separate shell tab"><i class="fa-solid fa-up-right-from-square"></i></button>
              <button id="devtools-btn" title="DevTools"><i class="fa-solid fa-code"></i></button>
              <button id="wisp-settings-btn" title="Proxy Settings"><i class="fa-solid fa-gear"></i></button>
            </div>
          </div>
          <div class="loading-bar-container"><div class="loading-bar" id="loading-bar"></div></div>
          <div class="iframe-container" id="iframe-container">
            <div id="loading" class="message-container" style="display: none;">
              <div class="message-content">
                <div class="spinner"></div>
                <h1 id="loading-title">Connecting</h1>
                <p id="loading-url">Initializing proxy...</p>
                <button id="skip-btn">Skip</button>
              </div>
            </div>
            <div id="error" class="message-container" style="display: none;">
              <div class="message-content">
                <h1>Connection Error</h1>
                <p id="error-message">An error occurred.</p>
              </div>
            </div>
          </div>
        </div>`;

  const app = document.getElementById("app");
  const browserContainer = app.querySelector(".browser-container");
  const layout = document.createElement("div");
  layout.className = "app-layout";
  const sidebar = document.createElement("div");
  sidebar.className = "sidebar";
  sidebar.id = "sidebar";
  sidebar.innerHTML = `
          <div class="sidebar-home">
            <button class="sidebar-btn active" data-view="home" data-tooltip="Home">
              <i class="fa-solid fa-house"></i>
            </button>
          </div>
          <div class="sidebar-inner">
            <div class="sidebar-nav" id="sidebar-nav">
              <button class="sidebar-btn" draggable="true" data-view="browser" data-tooltip="Browser">
                <i class="fa-solid fa-compass"></i>
              </button>
              <button class="sidebar-btn" draggable="true" data-view="music" data-tooltip="Music">
                <img src="shittify.webp" class="sidebar-btn-img" />
              </button>
              <button class="sidebar-btn" draggable="true" data-view="movies" data-tooltip="Movies">
                <i class="fa-solid fa-film"></i>
              </button>
              <button class="sidebar-btn" draggable="true" data-view="anime" data-tooltip="Anime">
                <i class="fa-solid fa-tv"></i>
              </button>
              <button class="sidebar-btn" draggable="true" data-view="games" data-tooltip="Games">
                <i class="fa-solid fa-gamepad"></i>
              </button>
              <button class="sidebar-btn" draggable="true" data-view="updates" data-tooltip="Updates">
                <i class="fa-solid fa-bullhorn"></i>
              </button>
            </div>
          </div>
          <div class="sidebar-footer">
            <button class="sidebar-btn" data-view="settings" data-tooltip="Settings">
              <i class="fa-solid fa-gear"></i>
            </button>
            <button class="sidebar-btn" id="collapse-btn" data-tooltip="Collapse">
              <i class="fa-solid fa-chevron-left"></i>
            </button>
          </div>
        `;
  const contentArea = document.createElement("div");
  contentArea.className = "content-area";
  contentArea.id = "content-area";
  const browserView = document.createElement("div");
  browserView.className = "browser-view active";
  browserView.id = "browser-view";
  browserContainer.remove();
  browserView.appendChild(browserContainer);
  const simpleView = document.createElement("div");
  simpleView.className = "simple-view";
  simpleView.id = "simple-view";
  const simpleContent = document.createElement("div");
  simpleContent.className = "simple-content";
  simpleContent.id = "simple-content";
  simpleView.appendChild(simpleContent);
  const homeView = document.createElement("div");
  homeView.className = "home-view";
  homeView.id = "home-view";
  const homeIframe = document.createElement("iframe");
  homeIframe.onload = () => {
    const vars = readThemeVars();
    const customBg = document.documentElement.hasAttribute("data-custom-bg");
    try {
      homeIframe.contentWindow?.postMessage(
        { type: "theme", vars, customBg },
        "*",
      );
    } catch (e) {}
  };
  homeIframe.src = new URL("/NT.html", window.location.origin).href;
  homeIframe.setAttribute("loading", "eager");
  homeView.appendChild(homeIframe);
  const gamesView = document.createElement("div");
  gamesView.className = "games-view";
  gamesView.id = "games-view";
  const gamesIframe = document.createElement("iframe");
  gamesIframe.onload = () => {
    const vars = readThemeVars();
    const customBg = document.documentElement.hasAttribute("data-custom-bg");
    try {
      gamesIframe.contentWindow?.postMessage(
        { type: "theme", vars, customBg },
        "*",
      );
    } catch (e) {}
  };
  gamesIframe.src = "games.html";
  gamesIframe.setAttribute("loading", "eager");
  gamesView.appendChild(gamesIframe);
  const settingsView = document.createElement("div");
  settingsView.className = "settings-view";
  settingsView.id = "settings-view";
  settingsView.innerHTML = `
          <div class="settings-layout">
            <div class="settings-tabs">
              <button class="settings-tab active" data-tab="appearance" tabindex="0">
                <i class="fa-solid fa-palette"></i> Appearance
              </button>
              <button class="settings-tab" data-tab="privacy" tabindex="0">
                <i class="fa-solid fa-shield"></i> Privacy
              </button>
              <button class="settings-tab" data-tab="general" tabindex="0">
                <i class="fa-solid fa-sliders"></i> General
              </button>
              <button class="settings-tab" data-tab="about" tabindex="0">
                <i class="fa-solid fa-circle-info"></i> About
              </button>
            </div>
            <div class="settings-panels">
              <div class="settings-panel active" id="settings-appearance">
                <div class="category-card">
                  <div class="category-header">
                    <i class="fa-solid fa-palette"></i>
                    <span>Appearance</span>
                  </div>
                  <div class="section-title">Theme</div>
                  <div class="theme-grid" id="settings-theme-list"></div>
                  <div class="section-title" style="margin-top:12px;">Effects</div>
                  <div class="theme-list" id="settings-effects-list">
                    <button class="theme-btn" id="settings-snow-toggle"><i class="fa-regular fa-snowflake"></i> Snow</button>
                  </div>
                  <div class="section-title" style="margin-top:12px;">Custom Background</div>
                  <div class="section-title" style="font-size:12px;color:var(--text-muted);margin:8px 0 6px;">Wallpaper Picker</div>
                  <div class="wallpaper-grid" id="settings-wallpaper-presets"></div>
                  <div class="custom-input-group">
                    <label for="settings-bg-file" class="bg-add-btn">
                      <i class="fa-solid fa-plus"></i> Add Wallpaper
                    </label>
                    <input type="file" id="settings-bg-file" class="file-input" accept="image/*,video/*" style="display:none;" />
                  </div>
                  <div class="wallpaper-grid" id="settings-wallpaper-list"></div>
                  <div id="settings-bg-status" style="font-size:13px;color:var(--text-muted);margin:8px 0;font-family:var(--font-mono);"></div>
                  <div class="section-title" style="margin-top:12px;">Custom Colors</div>
                  <div class="color-grid">
                    <div class="color-field"><label>Accent</label><input type="color" id="color-accent" /></div>
                    <div class="color-field"><label>Background</label><input type="color" id="color-bg" /></div>
                    <div class="color-field"><label>Surface</label><input type="color" id="color-surface" /></div>
                    <div class="color-field"><label>Text</label><input type="color" id="color-text" /></div>
                    <div class="color-field"><label>Border</label><input type="color" id="color-border" /></div>
                  </div>
                  <button class="theme-btn" id="settings-colors-reset" style="width:100%;">
                    <i class="fa-solid fa-rotate-left"></i> Reset Colors
                  </button>
                </div>
                  <div class="category-card">
                    <div class="category-header"><i class="fa-solid fa-wand-magic-sparkles"></i><span>Advanced Liquid Glass Theme</span></div>
                    <div class="penguin-theme-preview"><span id="penguin-wordmark-preview">Penguin</span><small>Live wordmark preview</small></div>
                    <label class="penguin-theme-field"><span>Glass effect</span><input type="checkbox" data-theme-control="glassEnabled" /></label>
                    <label class="penguin-theme-field"><span>Glass blur <output data-theme-output="blur">24px</output></span><input type="range" min="0" max="40" step="1" data-theme-control="blur" /></label>
                    <label class="penguin-theme-field"><span>Surface opacity <output data-theme-output="opacity">64%</output></span><input type="range" min="10" max="95" step="1" data-theme-control="opacity" /></label>
                    <label class="penguin-theme-field"><span>Color saturation <output data-theme-output="saturation">180%</output></span><input type="range" min="50" max="250" step="5" data-theme-control="saturation" /></label>
                    <label class="penguin-theme-field"><span>Glass border <output data-theme-output="borderOpacity">35%</output></span><input type="range" min="0" max="100" step="1" data-theme-control="borderOpacity" /></label>
                    <label class="penguin-theme-field"><span>Corner radius <output data-theme-output="radius">24px</output></span><input type="range" min="6" max="36" step="1" data-theme-control="radius" /></label>
                    <div class="section-title" style="margin-top:20px;">Penguin wordmark</div>
                    <label class="penguin-theme-field"><span>Text color</span><input type="color" data-theme-control="wordColor" /></label>
                    <label class="penguin-theme-field"><span>Text opacity <output data-theme-output="wordOpacity">52%</output></span><input type="range" min="0" max="100" step="1" data-theme-control="wordOpacity" /></label>
                    <label class="penguin-theme-field"><span>Font family</span><input type="text" data-theme-control="fontFamily" placeholder="sans-serif" /></label>
                    <label class="penguin-theme-field"><span>Font size <output data-theme-output="fontSize">120px</output></span><input type="range" min="24" max="160" step="1" data-theme-control="fontSize" /></label>
                    <label class="penguin-theme-field"><span>Font weight <output data-theme-output="fontWeight">800</output></span><input type="range" min="100" max="900" step="100" data-theme-control="fontWeight" /></label>
                    <label class="penguin-theme-field"><span>Letter spacing <output data-theme-output="letterSpacing">-0.075em</output></span><input type="range" min="-0.15" max="0.2" step="0.005" data-theme-control="letterSpacing" /></label>
                    <label class="penguin-theme-field"><span>Text shadow</span><textarea data-theme-control="textShadow" rows="3" spellcheck="false"></textarea></label>
                    <div class="theme-list" style="margin-top:12px;">
                      <button class="theme-btn" id="penguin-theme-reset"><i class="fa-solid fa-rotate-left"></i> Reset advanced theme</button>
                      <button class="theme-btn" id="penguin-theme-default"><i class="fa-solid fa-wand-magic-sparkles"></i> Apply Liquid Glass preset</button>
                    </div>
                    <p class="penguin-theme-note" id="penguin-theme-status">Changes save automatically to IndexedDB, with localStorage fallback.</p>
                  </div>

              </div>
              <div class="settings-panel" id="settings-privacy">
                <div class="category-card">
                  <div class="category-header">
                    <i class="fa-solid fa-globe"></i>
                    <span>Proxy</span>
                  </div>
                  <div class="section-title">Server</div>
                  <div class="server-list" id="settings-server-list"></div>
                  <div class="section-title" style="margin-top:12px;">Custom Server</div>
                  <div class="custom-input-group">
                    <input type="text" id="settings-custom-wisp-input" placeholder="wss://your-server.com/wisp/" />
                    <button id="settings-save-custom-wisp">
                      <i class="fa-solid fa-plus"></i>
                    </button>
                  </div>
                </div>
                <div class="category-card">
                  <div class="category-header">
                    <i class="fa-solid fa-mask"></i>
                    <span>Cloaking</span>
                  </div>
                  <div class="section-title">Tab Cloak</div>
                  <div class="theme-list" id="settings-cloak-presets" style="flex-wrap:wrap;"></div>
                  <div id="settings-cloak-status" style="font-size:13px;color:var(--text-muted);margin:8px 0;font-family:var(--font-mono);"></div>
                  <div class="custom-input-group" style="margin-top:8px;">
                    <input type="text" id="cloak-title-input" placeholder="Custom page title..." />
                    <button id="cloak-apply-btn">
                      <i class="fa-solid fa-check"></i>
                    </button>
                  </div>
                  <div class="custom-input-group" style="margin-top:8px;">
                    <input type="text" id="cloak-icon-input" placeholder="Favicon URL (optional)" />
                  </div>
                  <div class="custom-input-group" style="margin-top:8px;">
                    <input type="file" id="cloak-icon-file" class="file-input" accept="image/*" />
                  </div>
                </div>
              </div>
              <div class="settings-panel" id="settings-general">
                <div class="category-card">
                  <div class="category-header">
                    <i class="fa-solid fa-cat"></i>
                    <span>Neko Desktop Pet</span>
                  </div>
                  <label style="display:flex;align-items:center;gap:10px;cursor:pointer;">
                    <input type="checkbox" id="neko-enabled-toggle" />
                    <span>Enable Neko</span>
                  </label>
                  <p style="font-size:13px;color:var(--text-dim);margin:10px 0 0;line-height:1.5;">
                    Show the Neko desktop pet in PenguinProxy. Neko is loaded from neko-x.pages.dev. Click the cat to pause or resume; right-click for its controls.
                  </p>
                </div>
                <div class="category-card">
                  <div class="category-header">
                    <i class="fa-solid fa-shuffle"></i>
                    <span>URL Shuffling</span>
                  </div>
                  <label style="display:flex;align-items:center;gap:10px;cursor:pointer;">
                    <input type="checkbox" id="url-shuffling-toggle" />
                    <span>Enable Scramjet URL Shuffling</span>
                  </label>
                  <p style="font-size:13px;color:var(--text-dim);margin:10px 0 0;line-height:1.5;">
                    Uses a per-browser randomized URL alphabet. Changing this setting reloads PenguinProxy. This obfuscates proxy paths; it is not encryption or a security boundary.
                  </p>
                </div>
                <div class="category-card">
                  <div class="category-header">
                    <i class="fa-solid fa-database"></i>
                    <span>Data</span>
                  </div>
                  <div class="theme-list" style="flex-direction:column;">
                    <button class="theme-btn" id="settings-export-btn" style="width:100%;">
                      <i class="fa-solid fa-file-export"></i> Export Settings
                    </button>
                    <button class="theme-btn" id="settings-import-btn" style="width:100%;">
                      <i class="fa-solid fa-file-import"></i> Import Settings
                    </button>
                    <button class="theme-btn" id="settings-reset-btn" style="width:100%;color:var(--error);border-color:var(--error);">
                      <i class="fa-solid fa-trash-can"></i> Reset All Data
                    </button>
                  </div>
                </div>
                <div class="category-card">
                  <div class="category-header">
                    <i class="fa-solid fa-shield"></i>
                    <span>Panic Button</span>
                  </div>
                  <div class="section-title">Key</div>
                  <div class="custom-input-group">
                    <input type="text" id="panic-key-input" placeholder="P" maxlength="1" style="text-transform:uppercase;text-align:center;font-size:20px;" />
                    <button id="panic-key-btn">
                      <i class="fa-solid fa-floppy-disk"></i>
                    </button>
                  </div>
                  <div id="panic-status" style="font-size:13px;color:var(--text-muted);margin-top:8px;font-family:var(--font-mono);"></div>
                  <p style="font-size:13px;color:var(--text-dim);margin-top:12px;line-height:1.5;">
                    Pressing the configured key will immediately navigate the current page to Google.com.
                  </p>
                </div>
              </div>
              <div class="settings-panel" id="settings-about">
                <div class="category-card">
                  <div class="category-header">
                    <i class="fa-solid fa-circle-info"></i>
                    <span>About</span>
                  </div>
                  <div class="about-links">
                    <a href="https://github.com/reeyuki" target="_blank" rel="noopener noreferrer" class="about-link">
                      <i class="fa-brands fa-github"></i>
                      made by reeyuki
                    </a>
                    <a href="https://discord.com/users/1384205871571271701" target="_blank" rel="noopener noreferrer" class="about-link">
                      <i class="fa-brands fa-discord"></i>
                      made by penguin nuggets
                    </a>
                    <a href="https://github.com/xclounkit234x" target="_blank" rel="noopener noreferrer" class="about-link">
                      <i class="fa-brands fa-github"></i>
                      modified by xclounkit234x
                    </a>
                  </div>
                </div>
              </div>
            </div>
          </div>
        `;
  contentArea.appendChild(browserView);
  contentArea.appendChild(simpleView);
  contentArea.appendChild(homeView);
  contentArea.appendChild(gamesView);
  contentArea.appendChild(settingsView);
  layout.appendChild(sidebar);
  layout.appendChild(contentArea);
  app.appendChild(layout);
  document.querySelectorAll(".sidebar-btn").forEach((btn) => {
    btn.onclick = () => setActiveView(btn.dataset.view);
  });
  initSidebarDrag();
  restoreSidebarOrder();

  const restoreBtn = document.createElement("div");
  restoreBtn.className = "restore-btn";
  restoreBtn.id = "restore-btn";
  restoreBtn.innerHTML = `
          <button class="sidebar-btn" data-tooltip="Expand sidebar">
            <i class="fa-solid fa-chevron-right"></i>
          </button>
        `;
  document.body.appendChild(restoreBtn);
  restoreBtn.querySelector(".sidebar-btn").onclick = toggleSidebar;

  document.getElementById("collapse-btn").onclick = toggleSidebar;

  document.getElementById("back-btn").onclick = () =>
    getActiveTab()?.frame.back();
  document.getElementById("fwd-btn").onclick = () =>
    getActiveTab()?.frame.forward();
  document.getElementById("reload-btn").onclick = () =>
    getActiveTab()?.frame.reload();
  document.getElementById("home-btn-nav").onclick = () =>
    getActiveTab()?.frame.reload();
  document.getElementById("star-btn").onclick = toggleBookmark;
  document.getElementById("devtools-btn").onclick = toggleDevTools;
  document.getElementById("wisp-settings-btn").onclick = openSettingsView;

  document.getElementById("zoom-in-btn").onclick = () => {
    zoomLevel = Math.min(3.0, parseFloat((zoomLevel + 0.1).toFixed(1)));
    applyZoom();
    savePrefs();
  };
  document.getElementById("zoom-out-btn").onclick = () => {
    zoomLevel = Math.max(0.3, parseFloat((zoomLevel - 0.1).toFixed(1)));
    applyZoom();
    savePrefs();
  };
  document.getElementById("darkmode-btn").onclick = toggleDarkMode;
  document.getElementById("save-page-btn").onclick = savePage;
  const offlineCaptureButton = document.getElementById("offline-capture-btn");
  let offlineCaptureActive = false;
  const sendOfflineMessage = (message) => new Promise((resolve) => {
    const worker = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (!worker || typeof MessageChannel === "undefined") {
      if (typeof Notify !== "undefined") Notify.error("Offline capture unavailable", "Reload PenguinProxy once so its service worker can take control.");
      resolve(false);
      return;
    }
    const channel = new MessageChannel();
    const timeout = setTimeout(() => resolve(false), 5000);
    channel.port1.onmessage = (event) => {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(Boolean(event.data && event.data.ok));
    };
    try { worker.postMessage(message, [channel.port2]); }
    catch { clearTimeout(timeout); resolve(false); }
  });
  offlineCaptureButton.onclick = async () => {
    const tab = getActiveTab();
    if (!tab || !tab.url || tab.url === "NT.html" || tab.url === "about:blank") {
      if (typeof Notify !== "undefined") Notify.warning("Nothing to capture", "Open a website first.");
      return;
    }
    offlineCaptureButton.disabled = true;
    try {
      if (offlineCaptureActive) {
        await sendOfflineMessage({ type: "penguin-offline-stop" });
        offlineCaptureActive = false;
        offlineCaptureButton.classList.remove("active");
        if (typeof Notify !== "undefined") Notify.success("Capture stopped", "Saved content is in your Offline Library.");
        return;
      }
      const started = await sendOfflineMessage({ type: "penguin-offline-start", url: tab.url, title: tab.title || tab.url });
      if (!started) throw new Error("The service worker did not acknowledge the capture request.");
      offlineCaptureActive = true;
      offlineCaptureButton.classList.add("active");
      if (typeof Notify !== "undefined") Notify.success("Offline capture started", "Reloading this page to capture its document and resources. Browse normally, then press again to finish.");
      tab.frame.go(tab.url);
    } catch (error) {
      if (typeof Notify !== "undefined") Notify.error("Capture failed", error.message || String(error));
    } finally { offlineCaptureButton.disabled = false; }
  };
  const installButton = document.getElementById("install-app-btn");
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    window.__penguinInstallPrompt = event;
    installButton.style.display = "";
  });
  installButton.onclick = async () => {
    const promptEvent = window.__penguinInstallPrompt;
    if (!promptEvent) return;
    promptEvent.prompt();
    await promptEvent.userChoice;
    window.__penguinInstallPrompt = null;
    installButton.style.display = "none";
  };
  document.getElementById("offline-library-btn").onclick = () => {
    window.open(appBasePath + "offline.html", "_blank", "noopener");
  };
  document.getElementById("bookmarks-btn").onclick = openBookmarksPanel;
  document.getElementById("history-btn").onclick = openHistoryPanel;
  document.getElementById("downloads-btn").onclick = openDownloadsPanel;
  document.getElementById("popout-btn").onclick = openPopoutPage;

  updateZoomLabel();

  const skipBtn = document.getElementById("skip-btn");
  if (skipBtn) {
    skipBtn.onclick = () => {
      const tab = getActiveTab();
      if (tab) {
        tab.loading = false;
        if (tab.navigationTimeout) clearTimeout(tab.navigationTimeout);
        tab.navigationTimeout = null;
        showIframeLoading(false);
      }
    };
  }

  const addrBar = document.getElementById("address-bar");
  addrBar.onkeyup = (e) => {
    if (e.key === "Enter") handleSubmit();
  };
  addrBar.onfocus = () => addrBar.select();

  window.addEventListener("message", (e) => {
    if (e.data?.type === "navigate") handleSubmit(e.data.url);
    if (e.data?.type === "hide-chrome") {
      document
        .querySelectorAll(".flex.tabs, .flex.nav, .loading-bar-container")
        .forEach((el) => el.remove());
    }
    if (e.data?.type === "browser-audio-playing") {
      const tab = getActiveTab();
      if (tab) {
        tab.isPlayingAudio = e.data.playing;
        updateTabsUI();
      }
    }
  });

  createTab(true);
  checkHashParameters();
  animateAppIntro();
}

const MUSIC_URL =
  "https://cdn.jsdelivr.net/gh/Reeyuki/shittifylol@master/shittify21.html";
const MOVIES_URL = "https://aether.bar/";
const ANIME_URL = "https://hianime.ms";

function isMusicUrl(url) {
  return String(url || "")
    .toLowerCase()
    .includes("shittify");
}

function isMoviesUrl(url) {
  return String(url || "")
    .toLowerCase()
    .includes("aether.bar");
}

function setActiveView(view) {
  if (view === "settings") {
    openSettingsView();
    return;
  }
  document.querySelectorAll(".sidebar-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === view);
  });
  const browserView = document.getElementById("browser-view");
  const simpleView = document.getElementById("simple-view");
  const homeView = document.getElementById("home-view");
  const settingsView = document.getElementById("settings-view");
  const tabsContainer = document.getElementById("tabs-container");
  const navBar = document.querySelector(".flex.nav");
  const simpleContent = document.getElementById("simple-content");
  const gamesView = document.getElementById("games-view");
  if (view === "home") {
    browserView.classList.remove("active");
    simpleView.classList.remove("active");
    homeView.classList.add("active");
    if (settingsView) settingsView.classList.remove("active");
    if (tabsContainer) tabsContainer.style.display = "";
    if (navBar) navBar.style.display = "";
    const moviesView = document.getElementById("movies-view");
    if (moviesView) moviesView.classList.remove("active");
  } else if (view === "browser") {
    browserView.classList.add("active");
    simpleView.classList.remove("active");
    homeView.classList.remove("active");
    if (settingsView) settingsView.classList.remove("active");
    if (tabsContainer) tabsContainer.style.display = "";
    if (navBar) navBar.style.display = "";
    const moviesView = document.getElementById("movies-view");
    if (moviesView) moviesView.classList.remove("active");
    createTab(true);
  } else if (view === "music") {
    browserView.classList.add("active");
    simpleView.classList.remove("active");
    homeView.classList.remove("active");
    if (settingsView) settingsView.classList.remove("active");
    if (tabsContainer) tabsContainer.style.display = "none";
    if (navBar) navBar.style.display = "none";
    const moviesView = document.getElementById("movies-view");
    if (moviesView) moviesView.classList.remove("active");
    const tab = getActiveTab();
    if (tab) {
      openShittify();
    } else {
      const t = createTab(true);
      setTimeout(() => openShittify(), 100);
    }
  } else if (view === "movies") {
    browserView.classList.add("active");
    simpleView.classList.remove("active");
    homeView.classList.remove("active");
    if (settingsView) settingsView.classList.remove("active");
    if (tabsContainer) tabsContainer.style.display = "none";
    if (navBar) navBar.style.display = "none";
    gamesView.classList.remove("active");
    const moviesView = document.getElementById("movies-view");
    if (moviesView) moviesView.classList.remove("active");
    const tab = getActiveTab();
    if (tab) {
      navigateWithWisp(tab, MOVIES_URL);
    } else {
      const t = createTab(true);
      setTimeout(() => navigateWithWisp(t, MOVIES_URL), 100);
    }
  } else if (view === "anime") {
    browserView.classList.add("active");
    simpleView.classList.remove("active");
    homeView.classList.remove("active");
    if (settingsView) settingsView.classList.remove("active");
    if (tabsContainer) tabsContainer.style.display = "none";
    if (navBar) navBar.style.display = "none";
    const moviesView = document.getElementById("movies-view");
    if (moviesView) moviesView.classList.remove("active");
    const tab = getActiveTab();
    if (tab) {
      navigateWithWisp(tab, ANIME_URL);
    } else {
      const t = createTab(true);
      setTimeout(() => navigateWithWisp(t, ANIME_URL), 100);
    }
  } else if (view === "games") {
    browserView.classList.remove("active");
    simpleView.classList.remove("active");
    homeView.classList.remove("active");
    if (settingsView) settingsView.classList.remove("active");
    if (tabsContainer) tabsContainer.style.display = "";
    if (navBar) navBar.style.display = "";
    const moviesView = document.getElementById("movies-view");
    if (moviesView) moviesView.classList.remove("active");
    gamesView.classList.add("active");
  } else if (view === "updates") {
    announceShow(0);
  }
  [
    "browser-view",
    "simple-view",
    "home-view",
    "games-view",
    "movies-view",
    "settings-view",
  ].forEach((id) => {
    const el = document.getElementById(id);
    if (el && el.classList.contains("active")) animateViewIn(el);
  });
}

function toggleSidebar() {
  const sidebar = document.getElementById("sidebar");
  const contentArea = document.getElementById("content-area");
  const restoreBtn = document.getElementById("restore-btn");
  sidebar.classList.toggle("collapsed");
  contentArea.classList.toggle("expanded");
  restoreBtn.classList.toggle("visible");
}

const THEME_VAR_KEYS = [
  "--bg",
  "--surface",
  "--surface-hover",
  "--surface-active",
  "--surface-glass",
  "--border",
  "--border-light",
  "--border-glow",
  "--text",
  "--text-muted",
  "--text-dim",
  "--accent",
  "--accent-dim",
  "--accent-glow",
  "--success",
  "--warning",
  "--error",
  "--info",
  "--penguin-glass-blur",
  "--penguin-glass-opacity",
  "--penguin-glass-saturation",
  "--penguin-glass-border",
  "--penguin-glass-radius",
  "--penguin-word-color",
  "--penguin-word-font",
  "--penguin-word-size",
  "--penguin-word-weight",
  "--penguin-word-spacing",
  "--penguin-word-shadow",
];

const THEME_NAMES = [
  "amber",
  "amber-terminal",
  "arctic",
  "aura",
  "aurora",
  "aurora-borealis",
  "brutalism",
  "catppuccin",
  "claymorphism",
  "coral",
  "cream",
  "crt",
  "cyber",
  "dracula",
  "eva-unit-01",
  "eva-unit-02",
  "frutiger-aero",
  "gameboy",
  "github-dark",
  "github-light",
  "glass",
  "hatsune-miku",
  "high-contrast",
  "light",
  "macos-fluent",
  "material-you",
  "matrix",
  "minimal-gray",
  "mint",
  "neumorphism",
  "nier",
  "nordic",
  "oled",
  "paper",
  "sakura",
  "sepia",
  "slate",
  "solarized-dark",
  "solarized-light",
  "star-wars-dark",
  "tokyo-night",
  "vaporwave",
  "vice-city",
  "windows-fluent",
  "y2k",
  "cyan",
  "dark",
  "amethyst",
  "forest",
  "ocean",
  "midnight",
];

const THEME_PREVIEWS = {
  amber: "#df6900",
  "amber-terminal": "#df6900",
  arctic: "#006283",
  aura: "#ed66e5",
  aurora: "#00bf76",
  "aurora-borealis": "#00c4a3",
  brutalism: "#d10054",
  catppuccin: "#bc8fdd",
  claymorphism: "#ff4f3b",
  coral: "#d35570",
  cream: "#7f5944",
  crt: "#00d32c",
  cyber: "#b96bff",
  dracula: "#cf58c8",
  "eva-unit-01": "#00ff41",
  "eva-unit-02": "#e82a35",
  "frutiger-aero": "#00add8",
  gameboy: "#3e8343",
  "github-dark": "#4393e1",
  "github-light": "#1f74bf",
  glass: "#00b2f9",
  "hatsune-miku": "#00b09e",
  "high-contrast": "#887fff",
  light: "#0078d7",
  "macos-fluent": "#0f92f7",
  "material-you": "#f9667a",
  matrix: "#11ad32",
  "minimal-gray": "#636363",
  mint: "#008954",
  neumorphism: "#3862a7",
  nier: "#0e0d0a",
  nordic: "#005459",
  oled: "#506fb2",
  paper: "#7a462e",
  sakura: "#bf558d",
  sepia: "#964d09",
  slate: "#517791",
  "solarized-dark": "#996700",
  "solarized-light": "#734e00",
  "star-wars-dark": "#e20000",
  "tokyo-night": "#5f97f4",
  vaporwave: "#dc3dd5",
  "vice-city": "#e844a6",
  "windows-fluent": "#0097b4",
  y2k: "#0085c0",
  cyan: "#00e5ff",
  dark: "#e8e8e8",
  amethyst: "#a855f7",
  forest: "#4ade80",
  ocean: "#38bdf8",
  midnight: "#6366f1",
};

function readThemeVars() {
  const cs = getComputedStyle(document.documentElement);
  const vars = {};
  for (const key of THEME_VAR_KEYS) {
    vars[key] = cs.getPropertyValue(key).trim();
  }
  return vars;
}

function applyTheme(themeName) {
  if (!THEME_NAMES.includes(themeName)) return;
  document.documentElement.dataset.theme = themeName;
  localStorage.setItem("selectedTheme", themeName);
  document.querySelectorAll(".theme-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.theme === themeName);
  });
  broadcastTheme();
}

function broadcastTheme() {
  const vars = readThemeVars();
  const customBg = document.documentElement.hasAttribute("data-custom-bg");
  document
    .querySelectorAll(
      ".iframe-container iframe, .home-view iframe, .games-view iframe, .movies-view iframe",
    )
    .forEach((iframe) => {
      try {
        iframe.contentWindow?.postMessage(
          { type: "theme", vars, customBg },
          "*",
        );
      } catch (e) {}
    });
}

const BgDB = {
  dbPromise: null,
  open() {
    if (!this.dbPromise) {
      this.dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open("penguin-media", 1);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains("media")) {
            req.result.createObjectStore("media");
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return this.dbPromise;
  },
  async put(key, value) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("media", "readwrite");
      tx.objectStore("media").put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },
  async get(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("media", "readonly");
      const req = tx.objectStore("media").get(key);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },
  async del(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("media", "readwrite");
      tx.objectStore("media").delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },
};

let customBgUrl = null;
let customBgIsObjectUrl = false;
let wallpaperPreviewUrls = {};
const ACTIVE_WALLPAPER_KEY = "activeWallpaper";

const PRESET_WALLPAPERS = [
  {
    id: "preset-jjk-landscape",
    name: "JJK Landscape",
    url: "wallpapers/thumb-1920-1405359.webp",
  },
  {
    id: "preset-choso-battle",
    name: "Choso Battle Stance",
    url: "wallpapers/choso-in-battle-stance.png",
  },
];

function getPresetWallpaper(id) {
  return PRESET_WALLPAPERS.find((p) => p.id === id) || null;
}

async function getWallpaperById(id) {
  if (!id) return null;
  const preset = getPresetWallpaper(id);
  if (preset) return { id: preset.id, name: preset.name, url: preset.url };
  const list = await getWallpapers();
  return list.find((w) => w.id === id) || null;
}

function initCustomBackground() {
  const wrap = document.createElement("div");
  wrap.id = "custom-bg";
  const tint = document.createElement("div");
  tint.id = "custom-bg-tint";
  const video = document.createElement("video");
  video.id = "custom-bg-video";
  video.muted = true;
  video.autoplay = true;
  video.loop = true;
  video.playsInline = true;
  video.style.display = "none";
  wrap.appendChild(tint);
  wrap.appendChild(video);
  document.body.appendChild(wrap);
  migrateBackground().then(applyActiveWallpaper);
}

async function migrateBackground() {
  try {
    const list = await BgDB.get("wallpapers");
    if (list && list.length) return;
    const old = await BgDB.get("background");
    if (old) {
      const id = "wp-" + Date.now().toString(36);
      await BgDB.put("wallpapers", [
        { id, name: old.name || "Wallpaper", blob: old },
      ]);
      localStorage.setItem(ACTIVE_WALLPAPER_KEY, id);
      await BgDB.del("background");
    }
  } catch (e) {
    console.error("Failed to migrate background:", e);
  }
}

async function getWallpapers() {
  try {
    const list = await BgDB.get("wallpapers");
    return Array.isArray(list) ? list : [];
  } catch (e) {
    return [];
  }
}

async function saveWallpapers(list) {
  await BgDB.put("wallpapers", list);
}

function getActiveWallpaperId() {
  return localStorage.getItem(ACTIVE_WALLPAPER_KEY);
}

async function applyActiveWallpaper() {
  const wp = await getWallpaperById(getActiveWallpaperId());
  if (wp) applyCustomBackground(wp.blob || wp.url);
  else clearCustomBackground();
  renderWallpaperList();
  updateBgStatus();
}

async function addWallpaper(blob, name) {
  const list = await getWallpapers();
  const id =
    "wp-" +
    Date.now().toString(36) +
    "-" +
    Math.random().toString(36).slice(2, 6);
  list.push({ id, name: name || "Wallpaper " + (list.length + 1), blob });
  await saveWallpapers(list);
  localStorage.setItem(ACTIVE_WALLPAPER_KEY, id);
  applyCustomBackground(blob);
  renderWallpaperList();
  updateBgStatus();
}

async function selectWallpaper(id) {
  const wp = await getWallpaperById(id);
  if (!wp) return;
  localStorage.setItem(ACTIVE_WALLPAPER_KEY, id);
  applyCustomBackground(wp.blob || wp.url);
  renderWallpaperList();
  updateBgStatus();
}

async function deleteWallpaper(id) {
  const list = await getWallpapers();
  const idx = list.findIndex((w) => w.id === id);
  if (idx === -1) return;
  list.splice(idx, 1);
  await saveWallpapers(list);
  if (getActiveWallpaperId() === id) {
    localStorage.removeItem(ACTIVE_WALLPAPER_KEY);
    clearCustomBackground();
  }
  renderWallpaperList();
  updateBgStatus();
}

function applyCustomBackground(source) {
  const wrap = document.getElementById("custom-bg");
  const video = document.getElementById("custom-bg-video");
  if (!wrap || !source) return;
  const isBlob = typeof source !== "string";
  const mimeType = isBlob ? source.type : "";
  if (customBgUrl && customBgIsObjectUrl) URL.revokeObjectURL(customBgUrl);
  customBgUrl = isBlob ? URL.createObjectURL(source) : source;
  customBgIsObjectUrl = isBlob;
  document.documentElement.setAttribute("data-custom-bg", "");
  localStorage.setItem("customBgActive", "1");
  wrap.style.display = "block";
  if (mimeType && mimeType.startsWith("video/")) {
    video.src = customBgUrl;
    video.style.display = "block";
    wrap.style.background = "";
    video.play().catch(() => {});
  } else {
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.style.display = "none";
    wrap.style.background = `url("${customBgUrl}") center / cover no-repeat fixed`;
  }
  broadcastTheme();
}

function clearCustomBackground() {
  const wrap = document.getElementById("custom-bg");
  const video = document.getElementById("custom-bg-video");
  if (customBgUrl && customBgIsObjectUrl) {
    URL.revokeObjectURL(customBgUrl);
  }
  customBgUrl = null;
  customBgIsObjectUrl = false;
  if (video) {
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.style.display = "none";
  }
  if (wrap) {
    wrap.style.background = "";
    wrap.style.display = "none";
  }
  document.documentElement.removeAttribute("data-custom-bg");
  localStorage.removeItem("customBgActive");
  localStorage.removeItem(ACTIVE_WALLPAPER_KEY);
  BgDB.del("background").catch(() => {});
  broadcastTheme();
}

function renderWallpaperPresets() {
  const grid = document.getElementById("settings-wallpaper-presets");
  if (!grid) return;
  const activeId = getActiveWallpaperId();
  grid.innerHTML = "";
  PRESET_WALLPAPERS.forEach((preset) => {
    const item = document.createElement("div");
    item.className =
      "wallpaper-item" + (preset.id === activeId ? " active" : "");
    item.setAttribute("tabindex", "0");
    item.title = preset.name;
    const thumb = document.createElement("div");
    thumb.className = "wallpaper-thumb";
    const img = document.createElement("img");
    img.src = preset.url;
    img.alt = preset.name;
    thumb.appendChild(img);
    const name = document.createElement("span");
    name.className = "wallpaper-name";
    name.textContent = preset.name;
    item.appendChild(thumb);
    item.appendChild(name);
    item.onclick = () => selectWallpaper(preset.id);
    item.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectWallpaper(preset.id);
      }
    };
    grid.appendChild(item);
  });
}

function renderWallpaperList() {
  renderWallpaperPresets();
  const grid = document.getElementById("settings-wallpaper-list");
  if (!grid) return;
  Object.values(wallpaperPreviewUrls).forEach((url) =>
    URL.revokeObjectURL(url),
  );
  wallpaperPreviewUrls = {};
  getWallpapers().then((list) => {
    const activeId = getActiveWallpaperId();
    grid.innerHTML = "";

    const noneTile = document.createElement("div");
    noneTile.className = "wallpaper-item" + (activeId ? "" : " active");
    noneTile.setAttribute("tabindex", "0");
    noneTile.title = "No custom background";
    noneTile.innerHTML = `<div class="wallpaper-thumb none"><i class="fa-solid fa-ban"></i></div><span class="wallpaper-name">None</span>`;
    noneTile.onclick = () => {
      localStorage.removeItem(ACTIVE_WALLPAPER_KEY);
      clearCustomBackground();
      renderWallpaperList();
      updateBgStatus();
    };
    noneTile.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        noneTile.click();
      }
    };
    grid.appendChild(noneTile);

    list.forEach((wp) => {
      const item = document.createElement("div");
      item.className = "wallpaper-item" + (wp.id === activeId ? " active" : "");
      item.setAttribute("tabindex", "0");
      item.title = wp.name;
      const thumb = document.createElement("div");
      thumb.className = "wallpaper-thumb";
      const url = URL.createObjectURL(wp.blob);
      wallpaperPreviewUrls[wp.id] = url;
      if (wp.blob.type && wp.blob.type.startsWith("video/")) {
        const v = document.createElement("video");
        v.muted = true;
        v.playsInline = true;
        v.preload = "metadata";
        v.src = url;
        thumb.appendChild(v);
        thumb.innerHTML += `<i class="fa-solid fa-play wallpaper-play"></i>`;
      } else {
        const img = document.createElement("img");
        img.src = url;
        img.alt = wp.name;
        thumb.appendChild(img);
      }
      const name = document.createElement("span");
      name.className = "wallpaper-name";
      name.textContent = wp.name;
      const del = document.createElement("button");
      del.className = "wallpaper-delete";
      del.title = "Delete wallpaper";
      del.setAttribute("aria-label", "Delete " + wp.name);
      del.innerHTML = `<i class="fa-solid fa-xmark"></i>`;
      del.onclick = (e) => {
        e.stopPropagation();
        deleteWallpaper(wp.id);
      };
      item.appendChild(thumb);
      item.appendChild(name);
      item.appendChild(del);
      item.onclick = () => selectWallpaper(wp.id);
      item.onkeydown = (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          selectWallpaper(wp.id);
        } else if (e.key === "Delete" || e.key === "Backspace") {
          e.preventDefault();
          deleteWallpaper(wp.id);
        }
      };
      grid.appendChild(item);
    });
  });
}

async function updateBgStatus() {
  const el = document.getElementById("settings-bg-status");
  if (!el) return;
  const preset = getPresetWallpaper(getActiveWallpaperId());
  if (preset) {
    el.textContent = "Showing: " + preset.name + " (image)";
    return;
  }
  const list = await getWallpapers();
  const wp = list.find((w) => w.id === getActiveWallpaperId());
  if (wp) {
    const kind = wp.blob.type.startsWith("video/") ? "video" : "image";
    el.textContent = "Showing: " + wp.name + " (" + kind + ")";
  } else {
    el.textContent = list.length
      ? list.length +
        " saved wallpaper" +
        (list.length === 1 ? "" : "s") +
        " · none active"
      : "No custom background";
  }
}

const ADVANCED_THEME_KEY = "penguin_advanced_theme";
const ADVANCED_THEME_DEFAULTS = {
  glassEnabled: true, blur: 24, opacity: 64, saturation: 180,
  borderOpacity: 35, radius: 24, wordColor: "#000000", wordOpacity: 52,
  fontFamily: "sans-serif", fontSize: 120, fontWeight: 800, letterSpacing: -0.075,
  textShadow: "2px 2px 20px blue, -2px -2px 2px red, 2px 2px 30px #ff0000a3"
};
let advancedTheme = { ...ADVANCED_THEME_DEFAULTS };

const AdvancedThemeStore = {
  dbPromise: null,
  open() {
    if (!("indexedDB" in window)) return Promise.reject(new Error("IndexedDB unavailable"));
    if (!this.dbPromise) this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open("penguin-theme-settings", 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains("settings")) req.result.createObjectStore("settings");
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error("Could not open theme database"));
      req.onblocked = () => reject(new Error("Theme database is blocked"));
    });
    return this.dbPromise;
  },
  async get() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("settings", "readonly");
      const req = tx.objectStore("settings").get(ADVANCED_THEME_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  },
  async put(value) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("settings", "readwrite");
      tx.objectStore("settings").put(value, ADVANCED_THEME_KEY);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("Theme save aborted"));
    });
  },
  async del() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("settings", "readwrite");
      tx.objectStore("settings").delete(ADVANCED_THEME_KEY);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  }
};

function normalizeAdvancedTheme(value) {
  const next = { ...ADVANCED_THEME_DEFAULTS, ...(value && typeof value === "object" ? value : {}) };
  next.blur = Math.max(0, Math.min(40, Number(next.blur) || 0));
  next.opacity = Math.max(10, Math.min(95, Number(next.opacity) || 64));
  next.saturation = Math.max(50, Math.min(250, Number(next.saturation) || 180));
  next.borderOpacity = Math.max(0, Math.min(100, Number(next.borderOpacity) || 0));
  next.radius = Math.max(6, Math.min(36, Number(next.radius) || 24));
  next.fontSize = Math.max(24, Math.min(160, Number(next.fontSize) || 120));
  next.wordOpacity = Math.max(0, Math.min(100, Number(next.wordOpacity ?? 52)));
  next.fontWeight = Math.max(100, Math.min(900, Math.round((Number(next.fontWeight) || 800) / 100) * 100));
  next.letterSpacing = Math.max(-0.15, Math.min(0.2, Number(next.letterSpacing ?? -0.075)));
  next.wordColor = /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(next.wordColor) ? next.wordColor : ADVANCED_THEME_DEFAULTS.wordColor;
  next.fontFamily = String(next.fontFamily || "sans-serif").slice(0, 100);
  next.textShadow = String(next.textShadow || "none").slice(0, 500);
  next.glassEnabled = next.glassEnabled !== false;
  return next;
}

async function loadAdvancedTheme() {
  let stored = null;
  try { stored = await AdvancedThemeStore.get(); }
  catch (error) {
    try { stored = JSON.parse(localStorage.getItem(ADVANCED_THEME_KEY) || "null"); }
    catch {}
  }
  if (!stored) {
    try { stored = JSON.parse(localStorage.getItem(ADVANCED_THEME_KEY) || "null"); } catch {}
    if (stored) AdvancedThemeStore.put(normalizeAdvancedTheme(stored)).catch(() => {});
  }
  advancedTheme = normalizeAdvancedTheme(stored);
  applyAdvancedTheme();
}

function saveAdvancedTheme() {
  advancedTheme = normalizeAdvancedTheme(advancedTheme);
  applyAdvancedTheme();
  const snapshot = { ...advancedTheme };
  AdvancedThemeStore.put(snapshot).then(() => {
    try { localStorage.setItem(ADVANCED_THEME_KEY, JSON.stringify(snapshot)); } catch {}
    const status = document.getElementById("penguin-theme-status");
    if (status) status.textContent = "Saved to IndexedDB · localStorage fallback synced";
  }).catch(() => {
    try {
      localStorage.setItem(ADVANCED_THEME_KEY, JSON.stringify(snapshot));
      const status = document.getElementById("penguin-theme-status");
      if (status) status.textContent = "Saved to localStorage fallback (IndexedDB unavailable)";
    } catch {
      const status = document.getElementById("penguin-theme-status");
      if (status) status.textContent = "Could not save: browser storage is unavailable";
    }
  });
}

function applyAdvancedTheme() {
  const root = document.documentElement;
  const t = normalizeAdvancedTheme(advancedTheme);
  root.style.setProperty("--penguin-glass-blur", t.blur + "px");
  root.style.setProperty("--penguin-glass-opacity", (t.opacity / 100).toString());
  root.style.setProperty("--penguin-glass-saturation", t.saturation + "%");
  root.style.setProperty("--penguin-glass-border", "rgba(255,255,255," + (t.borderOpacity / 100) + ")");
  root.style.setProperty("--penguin-glass-radius", t.radius + "px");
  root.dataset.liquidGlass = t.glassEnabled ? "true" : "false";
  root.style.setProperty("--penguin-word-color", "color-mix(in srgb, " + t.wordColor + " " + t.wordOpacity + "%, transparent)");
  root.style.setProperty("--penguin-word-font", t.fontFamily || "sans-serif");
  root.style.setProperty("--penguin-word-size", t.fontSize + "px");
  root.style.setProperty("--penguin-word-weight", String(t.fontWeight));
  root.style.setProperty("--penguin-word-spacing", t.letterSpacing + "em");
  root.style.setProperty("--penguin-word-shadow", t.textShadow || "none");
  const preview = document.getElementById("penguin-wordmark-preview");
  if (preview) preview.textContent = "Penguin";
  broadcastTheme();
}

function syncAdvancedThemeControls() {
  document.querySelectorAll("[data-theme-control]").forEach(input => {
    const key = input.dataset.themeControl;
    if (!(key in advancedTheme)) return;
    if (input.type === "checkbox") input.checked = !!advancedTheme[key];
    else input.value = advancedTheme[key];
    const output = document.querySelector('[data-theme-output="' + key + '"]');
    if (output) output.textContent = key === "opacity" || key === "saturation" || key === "borderOpacity" || key === "wordOpacity"
      ? advancedTheme[key] + "%"
      : key === "letterSpacing" ? advancedTheme[key].toFixed(3) + "em"
      : key === "fontWeight" ? String(advancedTheme[key])
      : advancedTheme[key] + "px";
  });
}

function initAdvancedThemeSettings() {
  const panel = document.getElementById("settings-appearance");
  if (!panel || panel.dataset.advancedThemeReady === "true") return;
  panel.dataset.advancedThemeReady = "true";
  syncAdvancedThemeControls();
  panel.querySelectorAll("[data-theme-control]").forEach(input => {
    const key = input.dataset.themeControl;
    const update = () => {
      advancedTheme[key] = input.type === "checkbox" ? input.checked :
        (["blur", "opacity", "saturation", "borderOpacity", "radius", "fontSize", "fontWeight", "letterSpacing", "wordOpacity"].includes(key) ? Number(input.value) : input.value);
      const output = panel.querySelector('[data-theme-output="' + key + '"]');
      if (output) output.textContent = ["opacity", "saturation", "borderOpacity", "wordOpacity"].includes(key)
        ? advancedTheme[key] + "%"
        : key === "letterSpacing" ? advancedTheme[key].toFixed(3) + "em"
        : key === "fontWeight" ? String(advancedTheme[key])
        : advancedTheme[key] + "px";
      saveAdvancedTheme();
    };
    input.addEventListener("input", update);
    input.addEventListener("change", update);
  });
  document.getElementById("penguin-theme-reset")?.addEventListener("click", async () => {
    advancedTheme = { ...ADVANCED_THEME_DEFAULTS };
    syncAdvancedThemeControls();
    saveAdvancedTheme();
  });
  document.getElementById("penguin-theme-default")?.addEventListener("click", () => {
    advancedTheme = { ...ADVANCED_THEME_DEFAULTS };
    syncAdvancedThemeControls();
    saveAdvancedTheme();
  });
}

const CUSTOM_COLORS_KEY = "customColors";
const CUSTOM_COLOR_KEYS = ["--accent", "--bg", "--surface", "--text", "--border"];

function applyCustomColors() {
  const saved = JSON.parse(localStorage.getItem(CUSTOM_COLORS_KEY) || "{}");
  for (const [key, value] of Object.entries(saved)) {
    document.documentElement.style.setProperty(key, value);
  }
}

function setCustomColor(key, value) {
  const saved = JSON.parse(localStorage.getItem(CUSTOM_COLORS_KEY) || "{}");
  saved[key] = value;
  localStorage.setItem(CUSTOM_COLORS_KEY, JSON.stringify(saved));
  document.documentElement.style.setProperty(key, value);
}

function resetCustomColors() {
  localStorage.removeItem(CUSTOM_COLORS_KEY);
  for (const key of CUSTOM_COLOR_KEYS) {
    document.documentElement.style.removeProperty(key);
  }
}

function toHex(color) {
  try {
    const probe = document.createElement("span");
    probe.style.color = color;
    document.body.appendChild(probe);
    const rgb = getComputedStyle(probe).color;
    probe.remove();
    const m = rgb.match(/\d+(\.\d+)?/g);
    if (!m) return "#000000";
    return (
      "#" +
      m
        .slice(0, 3)
        .map((n) =>
          Math.max(0, Math.min(255, Math.round(Number(n))))
            .toString(16)
            .padStart(2, "0"),
        )
        .join("")
    );
  } catch (e) {
    return "#000000";
  }
}

function refreshColorPickers() {
  const cs = getComputedStyle(document.documentElement);
  for (const key of CUSTOM_COLOR_KEYS) {
    const input = document.getElementById("color-" + key.slice(2));
    if (input) input.value = toHex(cs.getPropertyValue(key).trim());
  }
}

function toggleSnow(enabled) {
  if (enabled) {
    if (!snowInstance) {
      try {
        snowInstance = new Snowflakes({ color: "#e0f0f0", count: 60 });
      } catch (e) {
        snowInstance = null;
      }
    }
  } else {
    if (snowInstance) {
      try {
        snowInstance.destroy();
      } catch (e) {}
      snowInstance = null;
    }
  }
}

let draggedView = null;

function initSidebarDrag() {
  const nav = document.getElementById("sidebar-nav");
  if (!nav) return;

  nav.addEventListener("dragstart", (e) => {
    const btn = e.target.closest(".sidebar-btn");
    if (!btn) return;
    draggedView = btn.dataset.view;
    e.dataTransfer.effectAllowed = "move";
    btn.style.opacity = "0.4";
  });

  nav.addEventListener("dragend", (e) => {
    const btn = e.target.closest(".sidebar-btn");
    if (btn) btn.style.opacity = "";
    document
      .querySelectorAll(".sidebar-btn")
      .forEach((b) => b.classList.remove("drag-over", "drag-over-bottom"));
  });

  nav.addEventListener("dragover", (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const target = e.target.closest(".sidebar-btn");
    if (!target || target.dataset.view === draggedView) return;
    const rect = target.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    document
      .querySelectorAll(".sidebar-btn")
      .forEach((b) => b.classList.remove("drag-over", "drag-over-bottom"));
    if (e.clientY < midY) {
      target.classList.add("drag-over");
    } else {
      target.classList.add("drag-over-bottom");
    }
  });

  nav.addEventListener("dragleave", (e) => {
    const target = e.target.closest(".sidebar-btn");
    if (target) target.classList.remove("drag-over", "drag-over-bottom");
  });

  nav.addEventListener("drop", (e) => {
    e.preventDefault();
    document
      .querySelectorAll(".sidebar-btn")
      .forEach((b) => b.classList.remove("drag-over", "drag-over-bottom"));
    const target = e.target.closest(".sidebar-btn");
    if (!target || !draggedView || target.dataset.view === draggedView) return;
    const rect = target.getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    const insertAfter = e.clientY >= midY;
    const btns = Array.from(nav.querySelectorAll(".sidebar-btn"));
    const dragIdx = btns.findIndex((b) => b.dataset.view === draggedView);
    const targetIdx = btns.findIndex(
      (b) => b.dataset.view === target.dataset.view,
    );
    if (dragIdx === -1 || targetIdx === -1) return;
    const dragBtn = btns[dragIdx];
    dragBtn.remove();
    const insertIdx = insertAfter
      ? targetIdx + (dragIdx < targetIdx ? 0 : 1)
      : targetIdx - (dragIdx > targetIdx ? 0 : 0);
    const ref = nav.children[Math.min(insertIdx, nav.children.length - 1)];
    if (insertAfter) {
      if (target.nextSibling) {
        nav.insertBefore(dragBtn, target.nextSibling);
      } else {
        nav.appendChild(dragBtn);
      }
    } else {
      nav.insertBefore(dragBtn, target);
    }
    const order = Array.from(nav.querySelectorAll(".sidebar-btn")).map(
      (b) => b.dataset.view,
    );
    localStorage.setItem("sidebarOrder", JSON.stringify(order));
    draggedView = null;
  });
}

function restoreSidebarOrder() {
  try {
    const order = JSON.parse(localStorage.getItem("sidebarOrder"));
    if (!order || !Array.isArray(order)) return;
    const nav = document.getElementById("sidebar-nav");
    if (!nav) return;
    const btnMap = {};
    nav.querySelectorAll(".sidebar-btn").forEach((b) => {
      btnMap[b.dataset.view] = b;
    });
    order.forEach((view) => {
      if (btnMap[view]) nav.appendChild(btnMap[view]);
    });
  } catch (e) {}
}

function createTab(makeActive = true) {
  const frame = scramjet.createFrame();
  const tab = {
    id: nextTabId++,
    title: "New Tab",
    url: "NT.html",
    frame: frame,
    loading: false,
    favicon: null,
    skipTimeout: null,
    navigationTimeout: null,
    isPlayingAudio: false,
  };

  // Keep the internal tab sentinel as NT.html, but resolve the document from the site root.
  frame.frame.src = new URL("/NT.html", window.location.origin).href;

  frame.addEventListener("urlchange", (e) => {
    if (e.url.startsWith("blob:")) {
      updateAddressBar();
      return;
    }
    tab.url = e.url;
    tab.loading = true;

    if (tab.id === activeTabId) showIframeLoading(true, tab.url);

    try {
      const urlObj = new URL(e.url);
      tab.title = urlObj.hostname;
      tab.favicon = `https://www.google.com/s2/favicons?domain=${urlObj.hostname}&sz=32`;
      addToHistory(e.url, tab.title);
    } catch {
      tab.title = "Browsing";
      tab.favicon = null;
    }

    if (isMusicUrl(e.url)) {
      tab.title = "Penguins Music";
      tab.favicon = "shittify.webp";
    } else if (isMoviesUrl(e.url)) {
      tab.title = "Penguins Movies";
      tab.favicon = "logo.webp";
    }

    updateTabsUI();
    updateAddressBar();
    updateLoadingBar(tab, 10);

    if (tab.skipTimeout) clearTimeout(tab.skipTimeout);
    tab.skipTimeout = setTimeout(() => {
      if (tab.loading && tab.id === activeTabId) {
        const skipBtn = document.getElementById("skip-btn");
        if (skipBtn) skipBtn.style.display = "inline-block";
      }
    }, 1000);
  });

  frame.frame.addEventListener("load", () => {
    // Preload the same customized Eruda used by Pop Out, but keep its panel hidden.
    // The floating Eruda entry and the DevTools toolbar button are explicit open controls.
    try {
      if (tab.url && tab.url !== "NT.html") installPenguinEruda(frame.frame.contentDocument);
    } catch (error) {
      console.debug("[Penguin Eruda] Regular-tab setup deferred:", error);
    }
    tab.loading = false;
    if (tab.skipTimeout) clearTimeout(tab.skipTimeout);
    if (tab.navigationTimeout) clearTimeout(tab.navigationTimeout);
    tab.navigationTimeout = null;
    if (tab.id === activeTabId) showIframeLoading(false);

    injectAudioDetector(frame.frame);
    injectSandboxCloak(frame.frame);

    try {
      const href = String(
        frame.frame.contentWindow.location.href || "",
      ).toLowerCase();
      if (href.includes("shittify")) injectShittifyReplacer(frame.frame);
    } catch (e) {}

    if (darkModeEnabled) applyDarkModeToTab(tab);

    applyZoomToTab(tab);
    applyTranslationToTab(tab);

    try {
      const title = frame.frame.contentWindow.document.title;
      if (title) tab.title = title;
    } catch {}

    try {
      const currentUrl = String(frame.frame.contentWindow.location.href || "");
      if (isMusicUrl(currentUrl) || isMusicUrl(tab.url)) {
        tab.title = "Penguins Music";
        tab.favicon = "shittify.webp";
      } else if (isMoviesUrl(currentUrl) || isMoviesUrl(tab.url)) {
        tab.title = "Penguins Movies";
        tab.favicon = "logo.webp";
      }
    } catch {}

    try {
      if (frame.frame.contentWindow.location.href.includes("NT.html")) {
        tab.title = "New Tab";
        tab.url = "";
        tab.favicon = null;
      }
    } catch {
      // Cross-origin pages do not expose Location.href; leave their tab metadata intact.
    }

    updateTabsUI();
    updateAddressBar();
    updateLoadingBar(tab, 100);
  });

  tabs.push(tab);
  document.getElementById("iframe-container").appendChild(frame.frame);
  if (makeActive) switchTab(tab.id);
  return tab;
}

function showIframeLoading(show, url = "") {
  const loader = document.getElementById("loading");
  const title = document.getElementById("loading-title");
  const urlText = document.getElementById("loading-url");
  const skipBtn = document.getElementById("skip-btn");

  if (loader) {
    loader.style.display = show ? "flex" : "none";
    const tab = getActiveTab();
    if (tab) tab.frame.frame.classList.toggle("loading", show);
    animateLoadingIn(show);
    if (show) {
      const isMusic = url.includes("shittify");
      const isMovies = url.includes("aether.bar");
      title.textContent = isMusic
        ? "Penguins Music"
        : isMovies
          ? "Penguins Movies"
          : "Connecting";
      urlText.textContent = isMusic
        ? "Loading your music experience..."
        : isMovies
          ? "Loading your movies..."
          : url || "Loading content...";
      skipBtn.style.display = "none";
    }
  }
}

function switchTab(tabId) {
  activeTabId = tabId;
  const tab = getActiveTab();
  tabs.forEach((t) => t.frame.frame.classList.toggle("hidden", t.id !== tabId));
  if (tab) showIframeLoading(tab.loading, tab.url);
  updateTabsUI();
  updateAddressBar();
}

function closeTab(tabId) {
  const idx = tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  if (tabs[idx].skipTimeout) clearTimeout(tabs[idx].skipTimeout);
  if (tabs[idx].navigationTimeout) clearTimeout(tabs[idx].navigationTimeout);
  tabs[idx].frame.frame.remove();
  tabs.splice(idx, 1);
  if (activeTabId === tabId) {
    if (tabs.length > 0) switchTab(tabs[Math.max(0, idx - 1)].id);
    else createTab(true);
  } else {
    updateTabsUI();
  }
}

function updateTabsUI() {
  const container = document.getElementById("tab-strip");
  container.innerHTML = "";

  tabs.forEach((tab) => {
    const el = document.createElement("div");
    el.className = `tab ${tab.id === activeTabId ? "active" : ""}`;

    let iconHtml = "";
    if (tab.loading) {
      iconHtml = `<div class="tab-spinner"></div>`;
    } else if (tab.favicon) {
      iconHtml = `<img src="${tab.favicon}" class="tab-favicon" onerror="this.style.display='none'">`;
    }

    const audioIcon = tab.isPlayingAudio
      ? `<span class="tab-audio-icon" style="font-size:10px;margin-left:4px;">🔊</span>`
      : "";

    el.innerHTML = `
            ${iconHtml}
            <span class="tab-title">${tab.title}</span>
            ${audioIcon}
            <span class="tab-close">&times;</span>
          `;

    el.onclick = () => switchTab(tab.id);
    el.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        switchTab(tab.id);
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        closeTab(tab.id);
      }
    };
    el.setAttribute("tabindex", "0");
    el.querySelector(".tab-close").onclick = (e) => {
      e.stopPropagation();
      closeTab(tab.id);
    };
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      openTabContextMenu(tab, e);
    });
    container.appendChild(el);
  });

  const newBtn = document.createElement("button");
  newBtn.className = "new-tab";
  newBtn.innerHTML = "<i class='fa-solid fa-plus'></i>";
  newBtn.onclick = () => createTab(true);
  container.appendChild(newBtn);
}

function updateAddressBar() {
  const bar = document.getElementById("address-bar");
  const tab = getActiveTab();
  if (bar && tab) {
    let display = "";
    if (tab.url && !tab.url.includes("NT.html")) {
      if (isMusicUrl(tab.url)) display = "penguin://music";
      else if (isMoviesUrl(tab.url)) display = "penguin://movies";
      else display = tab.url;
    }
    bar.value = display;
  }
}

function getActiveTab() {
  return tabs.find((t) => t.id === activeTabId);
}

async function handleSubmit(url) {
  const tab = getActiveTab();
  const addressBar = document.getElementById("address-bar");
  let input = String(url ?? addressBar?.value ?? "").trim();
  if (!input || !tab) return;
  const previousError = document.getElementById("error");
  if (previousError) previousError.style.display = "none";

  if (input.toLowerCase() === "penguin://music") {
    openShittify();
    return;
  }
  if (input.toLowerCase() === "penguin://movies") input = MOVIES_URL;

  if (!/^https?:\/\//i.test(input)) {
    if (/^[\w-]+(?:\.[\w-]+)+(?:[/:?#].*)?$/i.test(input) && !/\s/.test(input)) {
      input = "https://" + input;
    } else {
      input = "https://search.brave.com/search?q=" + encodeURIComponent(input);
    }
  }

  try {
    await navigateWithWisp(tab, input);
  } catch (error) {
    console.error("[navigation]", error);
    tab.loading = false;
    if (tab.skipTimeout) clearTimeout(tab.skipTimeout);
    if (tab.navigationTimeout) clearTimeout(tab.navigationTimeout);
    tab.navigationTimeout = null;
    showIframeLoading(false);
    const errorPanel = document.getElementById("error");
    const errorMessage = document.getElementById("error-message");
    if (errorMessage) errorMessage.textContent = error?.message || "Navigation failed.";
    if (errorPanel) errorPanel.style.display = "flex";
  }
}

function updateLoadingBar(tab, percent) {
  if (tab.id !== activeTabId) return;
  const bar = document.getElementById("loading-bar");
  bar.style.width = percent + "%";
  bar.style.opacity = percent === 100 ? "0" : "1";
  if (percent === 100)
    setTimeout(() => {
      bar.style.width = "0%";
    }, 200);
}

function gsapAvailable() {
  return typeof window.gsap !== "undefined";
}

function animateAppIntro() {
  if (!gsapAvailable()) return;
  try {
    const tl = gsap.timeline({ defaults: { ease: "power2.out" } });
    tl.from(".app-layout", {
      opacity: 0,
      duration: 0.4,
      clearProps: "opacity",
    })
      .from(
        ".sidebar",
        {
          opacity: 0,
          duration: 0.45,
          clearProps: "opacity",
        },
        "-=0.2",
      )
      .from(
        ".content-area",
        {
          opacity: 0,
          duration: 0.4,
          clearProps: "opacity",
        },
        "-=0.35",
      )
      .from(
        ".flex.tabs",
        {
          opacity: 0,
          y: -6,
          duration: 0.3,
          clearProps: "transform,opacity",
        },
        "-=0.2",
      )
      .from(
        ".flex.nav",
        {
          opacity: 0,
          y: -6,
          duration: 0.3,
          clearProps: "transform,opacity",
        },
        "-=0.2",
      );
  } catch (e) {}
}

function animateViewIn(el) {
  if (!gsapAvailable() || !el) return;
  try {
    el.style.animation = "none";
    gsap.fromTo(
      el,
      { opacity: 0, filter: "blur(8px)" },
      {
        opacity: 1,
        filter: "blur(0px)",
        duration: 0.35,
        ease: "power2.out",
        clearProps: "transform,opacity,filter",
      },
    );
  } catch (e) {}
}

function animatePanelIn(panel) {
  if (!gsapAvailable() || !panel) return;
  try {
    const card = panel.firstElementChild;
    gsap.fromTo(
      panel,
      { opacity: 0, filter: "blur(6px)" },
      {
        opacity: 1,
        filter: "blur(0px)",
        duration: 0.2,
        ease: "power1.out",
        clearProps: "opacity,filter",
      },
    );
    if (card) {
      gsap.fromTo(
        card,
        { scale: 0.9, y: 18, opacity: 0 },
        {
          scale: 1,
          y: 0,
          opacity: 1,
          duration: 0.35,
          ease: "back.out(1.5)",
          clearProps: "transform",
        },
      );
    }
  } catch (e) {}
}

function animateLoadingIn(show) {
  if (!gsapAvailable()) return;
  try {
    const content = document.querySelector("#loading .message-content");
    if (!content) return;
    gsap.killTweensOf(content);
    if (show) {
      gsap.fromTo(
        content,
        { scale: 0.88, opacity: 0, y: 12 },
        {
          scale: 1,
          opacity: 1,
          y: 0,
          duration: 0.35,
          ease: "back.out(1.4)",
          clearProps: "transform",
        },
      );
    }
  } catch (e) {}
}

function animateAnnounceIn() {
  if (!gsapAvailable()) return;
  try {
    const overlay = document.getElementById("announceOverlay");
    const panel = document.querySelector(".announce-panel");
    if (!overlay || !panel) return;
    overlay.style.animation = "none";
    panel.style.animation = "none";
    gsap.fromTo(
      overlay,
      { opacity: 0 },
      {
        opacity: 1,
        duration: 0.25,
        ease: "power1.out",
        clearProps: "opacity",
      },
    );
    gsap.fromTo(
      panel,
      { scale: 0.85, y: 28, opacity: 0 },
      {
        scale: 1,
        y: 0,
        opacity: 1,
        duration: 0.4,
        ease: "back.out(1.6)",
        clearProps: "transform",
      },
    );
  } catch (e) {}
}

function openSettingsView() {
  const browserView = document.getElementById("browser-view");
  const simpleView = document.getElementById("simple-view");
  const homeView = document.getElementById("home-view");
  const gamesView = document.getElementById("games-view");
  const moviesView = document.getElementById("movies-view");
  const settingsView = document.getElementById("settings-view");
  [browserView, simpleView, homeView, gamesView, moviesView].forEach((v) =>
    v?.classList.remove("active"),
  );
  settingsView.classList.add("active");
  animateViewIn(settingsView);
  document.querySelectorAll(".sidebar-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === "settings");
  });

  document.querySelectorAll(".settings-tab").forEach((tab) => {
    tab.onclick = () => {
      document
        .querySelectorAll(".settings-tab")
        .forEach((t) => t.classList.remove("active"));
      document
        .querySelectorAll(".settings-panel")
        .forEach((p) => p.classList.remove("active"));
      tab.classList.add("active");
      const panel = document.getElementById("settings-" + tab.dataset.tab);
      if (panel) panel.classList.add("active");
      tab.focus();
    };
  });

  const activeTab = document.querySelector(".settings-tab.active");
  if (
    activeTab &&
    !settingsView.contains(document.activeElement) &&
    !document.activeElement?.closest(".settings-view")
  ) {
    activeTab.focus();
  }

  document.getElementById("settings-save-custom-wisp").onclick = () => {
    const input = document.getElementById("settings-custom-wisp-input");
    const url = input.value.trim();
    if (!url) return;
    if (!url.startsWith("ws://") && !url.startsWith("wss://")) {
      alert("URL must start with wss:// or ws://");
      return;
    }
    const customWisps = getStoredWisps();
    if (
      customWisps.some((w) => w.url === url) ||
      WISP_SERVERS.some((w) => w.url === url)
    ) {
      alert("This server is already in the list.");
      return;
    }
    customWisps.push({ name: `Custom ${customWisps.length + 1}`, url });
    localStorage.setItem("customWisps", JSON.stringify(customWisps));
    input.value = "";
    renderSettingsServerList();
  };

  renderSettingsServerList();
  renderSettingsThemeList();
  initAdvancedThemeSettings();
  const snowBtn = document.getElementById("settings-snow-toggle");
  const snowEnabled = localStorage.getItem("snowEnabled") === "true";
  snowBtn.classList.toggle("active", snowEnabled);
  snowBtn.onclick = () => {
    const current = localStorage.getItem("snowEnabled") === "true";
    const on = !current;
    localStorage.setItem("snowEnabled", String(on));
    snowBtn.classList.toggle("active", on);
    toggleSnow(on);
  };
  const bgFile = document.getElementById("settings-bg-file");
  if (bgFile) {
    bgFile.onchange = async () => {
      const file = bgFile.files[0];
      if (!file) return;
      if (!file.type.startsWith("image/") && !file.type.startsWith("video/")) {
        alert("Please upload an image, gif, or video file.");
        bgFile.value = "";
        return;
      }
      try {
        await addWallpaper(file, file.name || "Wallpaper");
      } catch (e) {
        console.error("Failed to save background:", e);
      }
      bgFile.value = "";
    };
  }
  renderWallpaperList();
  updateBgStatus();

  for (const key of CUSTOM_COLOR_KEYS) {
    const input = document.getElementById("color-" + key.slice(2));
    if (!input) continue;
    input.oninput = () => {
      setCustomColor(key, input.value);
      broadcastTheme();
    };
  }
  const colorsReset = document.getElementById("settings-colors-reset");
  if (colorsReset) {
    colorsReset.onclick = () => {
      resetCustomColors();
      refreshColorPickers();
      broadcastTheme();
    };
  }
  refreshColorPickers();

  renderCloakPresets();
  updateCloakStatus();

  const cloakInput = document.getElementById("cloak-title-input");
  const cloakApply = document.getElementById("cloak-apply-btn");
  if (cloakInput && cloakApply) {
    cloakInput.onkeyup = (e) => {
      if (e.key === "Enter") cloakApply.click();
    };
    cloakApply.onclick = () => {
      if (window.applyCloakCustom) window.applyCloakCustom();
      updateCloakStatus();
    };
  }
  const cloakIconInput = document.getElementById("cloak-icon-input");
  if (cloakIconInput) {
    cloakIconInput.onkeyup = (e) => {
      if (e.key === "Enter") {
        if (window.applyCloakIconUrl) window.applyCloakIconUrl();
        updateCloakStatus();
      }
    };
  }
  const cloakIconFile = document.getElementById("cloak-icon-file");
  if (cloakIconFile) {
    cloakIconFile.onchange = () => {
      if (window.applyCloakIconFromFile) window.applyCloakIconFromFile();
      updateCloakStatus();
    };
  }

  const nekoEnabledToggle = document.getElementById("neko-enabled-toggle");
  if (nekoEnabledToggle) {
    nekoEnabledToggle.checked = localStorage.getItem(NEKO_ENABLED_KEY) !== "false";
    nekoEnabledToggle.onchange = () => setNekoEnabled(nekoEnabledToggle.checked);
  }

  const urlShuffleToggle = document.getElementById("url-shuffling-toggle");
  if (urlShuffleToggle) {
    urlShuffleToggle.checked = localStorage.getItem(URL_SHUFFLE_ENABLED_KEY) === "true";
    urlShuffleToggle.onchange = () => {
      const enabled = urlShuffleToggle.checked;
      if (!confirm("Changing URL shuffling reloads PenguinProxy. Continue?")) {
        urlShuffleToggle.checked = !enabled;
        return;
      }
      localStorage.setItem(URL_SHUFFLE_ENABLED_KEY, String(enabled));
      location.reload();
    };
  }

  document.getElementById("settings-export-btn").onclick = exportSettings;
  document.getElementById("settings-import-btn").onclick = importSettings;
  document.getElementById("settings-reset-btn").onclick = resetAllData;

  renderPanicKey();
  const panicInput = document.getElementById("panic-key-input");
  const panicBtn = document.getElementById("panic-key-btn");
  if (panicInput && panicBtn) {
    panicBtn.onclick = () => {
      const key = panicInput.value.trim().toLowerCase() || "p";
      localStorage.setItem("panicKey", key);
      renderPanicKey();
    };
    panicInput.onkeyup = (e) => {
      if (e.key === "Enter") panicBtn.click();
    };
  }
}

function exportSettings() {
  const keys = [
    "proxServer",
    "customWisps",
    "selectedTheme",
    "snowEnabled",
    "tabCloak",
    "sidebarOrder",
    "panicKey",
    "scramjet_bookmarks",
    "scramjet_history",
    "scramjet_downloads",
    "scramjet_zoom",
    "scramjet_darkmode",
    "scramjet_darkexclusions",
    "shortcuts",
    "penguinTranslateLanguage",
    URL_SHUFFLE_ENABLED_KEY,
    URL_SHUFFLE_ALPHABET_KEY,
    NEKO_ENABLED_KEY,
    ADVANCED_THEME_KEY,
  ];
  const data = {};
  keys.forEach((k) => {
    const val = localStorage.getItem(k);
    if (val !== null) data[k] = val;
  });
  const blob = new Blob([JSON.stringify(data, null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "penguin-settings.json";
  a.click();
  URL.revokeObjectURL(url);
}

function importSettings() {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".json";
  input.onchange = () => {
    const file = input.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = JSON.parse(e.target.result);
        Object.keys(data).forEach((k) => {
          localStorage.setItem(k, data[k]);
        });
        if (data[ADVANCED_THEME_KEY]) {
          const importedTheme = normalizeAdvancedTheme(JSON.parse(data[ADVANCED_THEME_KEY]));
          AdvancedThemeStore.put(importedTheme).catch(() => {});
        }
        alert("Settings imported successfully. Reloading...");
        location.reload();
      } catch {
        alert("Invalid settings file.");
      }
    };
    reader.readAsText(file);
  };
  input.click();
}

function resetAllData() {
  if (
    !confirm(
      "This will erase all settings, bookmarks, history, and data. Are you sure?",
    )
  )
    return;
  if (!confirm("Really? This cannot be undone.")) return;
  const keys = [
    "proxServer",
    "customWisps",
    "selectedTheme",
    "snowEnabled",
    "tabCloak",
    "sidebarOrder",
    "panicKey",
    "announceSeen",
    "scramjet_bookmarks",
    "scramjet_history",
    "scramjet_downloads",
    "scramjet_zoom",
    "scramjet_darkmode",
    "scramjet_darkexclusions",
    "shortcuts",
    "penguinTranslateLanguage",
    URL_SHUFFLE_ENABLED_KEY,
    URL_SHUFFLE_ALPHABET_KEY,
    NEKO_ENABLED_KEY,
    ADVANCED_THEME_KEY,
  ];
  keys.forEach((k) => localStorage.removeItem(k));
  AdvancedThemeStore.del().catch(() => {});
  alert("All data reset. Reloading...");
  location.reload();
}

function renderPanicKey() {
  const saved = localStorage.getItem("panicKey") || "p";
  const input = document.getElementById("panic-key-input");
  const status = document.getElementById("panic-status");
  if (input) input.value = saved.toUpperCase();
  if (status) status.textContent = "Current key: " + saved.toUpperCase();
}

function renderCloakPresets() {
  const container = document.getElementById("settings-cloak-presets");
  if (!container) return;
  container.innerHTML = "";
  Object.keys(window.CLOAKS || {}).forEach((key) => {
    const preset = window.CLOAKS[key];
    const btn = document.createElement("button");
    btn.className = "theme-btn";
    btn.textContent = preset.title;
    btn.onclick = () => {
      window.applyCloakSelection(key);
      document
        .querySelectorAll("#settings-cloak-presets .theme-btn")
        .forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      updateCloakStatus();
    };
    container.appendChild(btn);
  });
}

function updateCloakStatus() {
  const el = document.getElementById("settings-cloak-status");
  if (!el) return;
  const saved = JSON.parse(localStorage.getItem("tabCloak") || "null");
  if (!saved) {
    el.textContent = "No cloak active";
    return;
  }
  const icon =
    saved.iconKind === "upload"
      ? " (uploaded icon)"
      : saved.iconKind === "url" && saved.key === "custom"
        ? " (custom icon)"
        : "";
  el.textContent = "Current: " + saved.title + icon;
}

function renderSettingsThemeList() {
  const list = document.getElementById("settings-theme-list");
  if (!list) return;
  const current = localStorage.getItem("selectedTheme") || "dark";
  list.innerHTML = "";
  THEME_NAMES.forEach((key) => {
    const btn = document.createElement("button");
    btn.className = "theme-card" + (key === current ? " active" : "");
    btn.dataset.theme = key;
    btn.title = key.charAt(0).toUpperCase() + key.slice(1);
    btn.style.setProperty(
      "--sw-accent",
      THEME_PREVIEWS[key] || "#888888",
    );
    btn.innerHTML = `
      <span class="theme-preview"></span>
      <span class="theme-card-name">${key}</span>`;
    btn.onclick = () => applyTheme(key);
    list.appendChild(btn);
  });
}

function renderSettingsServerList() {
  const list = document.getElementById("settings-server-list");
  if (!list) return;
  list.innerHTML = "";
  const currentUrl = localStorage.getItem("proxServer") || DEFAULT_WISP;
  const allWisps = [...WISP_SERVERS, ...getStoredWisps()];

  allWisps.forEach((server, index) => {
    const isActive = server.url === currentUrl;
    const isCustom = index >= WISP_SERVERS.length;
    const item = document.createElement("div");
    item.className = `wisp-option ${isActive ? "active" : ""}`;

    const deleteBtn = isCustom
      ? `<button class="delete-wisp-btn" onclick="event.stopPropagation(); settingsDeleteCustomWisp('${server.url}')"><i class="fa-solid fa-trash-can"></i></button>`
      : "";

    item.innerHTML = `
            <div class="wisp-option-header">
              <div class="wisp-option-name">
                ${server.name}
                ${isActive ? '<i class="fa-solid fa-check"></i>' : ""}
              </div>
              <div class="server-status">
                <span class="ping-text">-</span>
                <div class="status-indicator"></div>
                ${deleteBtn}
              </div>
            </div>
            <div class="wisp-option-url">${server.url}</div>
          `;

    item.onclick = () => setWisp(server.url);
    item.setAttribute("tabindex", "0");
    item.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        item.click();
      }
    };
    list.appendChild(item);
    checkServerHealth(server.url, item);
  });
}

window.settingsDeleteCustomWisp = function (urlToDelete) {
  if (!confirm("Remove this server?")) return;
  let customWisps = getStoredWisps().filter((w) => w.url !== urlToDelete);
  localStorage.setItem("customWisps", JSON.stringify(customWisps));
  if (localStorage.getItem("proxServer") === urlToDelete) setWisp(DEFAULT_WISP);
  else renderSettingsServerList();
};

function getStoredWisps() {
  try {
    return JSON.parse(localStorage.getItem("customWisps") || "[]");
  } catch {
    return [];
  }
}

function getWispUrls(preferred) {
  const all = [
    ...WISP_SERVERS.map((s) => s.url),
    ...getStoredWisps().map((w) => w.url),
  ].filter(Boolean);
  const seen = new Set();
  const result = [];
  if (preferred) {
    result.push(preferred);
    seen.add(preferred);
  }
  all.forEach((u) => {
    if (!seen.has(u)) {
      seen.add(u);
      result.push(u);
    }
  });
  return result;
}

async function checkServerHealth(url, element) {
  const dot = element.querySelector(".status-indicator");
  const text = element.querySelector(".ping-text");
  const start = Date.now();

  try {
    const socket = new WebSocket(url);
    const timeout = setTimeout(() => {
      if (socket.readyState !== WebSocket.OPEN) {
        socket.close();
        markOffline();
      }
    }, 3000);

    socket.onopen = () => {
      clearTimeout(timeout);
      const latency = Date.now() - start;
      socket.close();
      dot.classList.add("status-success");
      text.textContent = `${latency}ms`;
    };

    socket.onerror = () => {
      clearTimeout(timeout);
      markOffline();
    };
  } catch {
    markOffline();
  }

  function markOffline() {
    dot.classList.add("status-error");
    text.textContent = "offline";
    const currentWisp = localStorage.getItem("proxServer") || DEFAULT_WISP;
    if (url === currentWisp && typeof Notify !== "undefined") {
      Notify.error(
        "Connection Failed",
        "Current proxy server is offline. Try switching servers.",
      );
    }
  }
}

function setWisp(url) {
  const oldUrl = localStorage.getItem("proxServer");
  localStorage.setItem("proxServer", url);

  if (typeof Notify !== "undefined" && oldUrl !== url) {
    const serverName =
      [...WISP_SERVERS, ...getStoredWisps()].find((s) => s.url === url)?.name ||
      "Custom Server";
    Notify.success("Proxy Changed", `Switching to ${serverName}...`);
  }

  if (navigator.serviceWorker.controller) {
    navigator.serviceWorker.controller.postMessage({
      type: "config",
      wispurl: url,
      wispurls: getWispUrls(url),
    });
  }

  setTimeout(() => location.reload(), 600);
}

function toggleDevTools(targetWindow = null) {
  const win = targetWindow || getActiveTab()?.frame.frame.contentWindow;
  if (!win || !win.document) return;
  // Explicit toolbar click: use the same hidden-initialized, fully customized
  // Eruda instance as Pop Out, then reveal its panel only for this user action.
  installPenguinEruda(win.document, true);
}

async function checkHashParameters() {
  if (window.location.hash) {
    const hash = decodeURIComponent(window.location.hash.substring(1));
    if (hash) handleSubmit(hash);
    history.replaceState(null, null, location.pathname);
  }
}

function updateZoomLabel() {
  const label = document.getElementById("zoom-label");
  if (label) label.textContent = Math.round(zoomLevel * 100) + "%";
}

function applyZoom() {
  updateZoomLabel();
  const tab = getActiveTab();
  if (tab) applyZoomToTab(tab);
}

function applyZoomToTab(tab) {
  if (!tab || !tab.frame.frame) return;
  const transform = `scale(${zoomLevel})`;
  tab.frame.frame.style.transform = transform;
  tab.frame.frame.style.transformOrigin = "top left";
  const inverseScale = 1 / zoomLevel;
  tab.frame.frame.style.width = `${100 * inverseScale}%`;
  tab.frame.frame.style.height = `${100 * inverseScale}%`;
}

const TRANSLATION_LANGUAGES = {
  en: "English", es: "Spanish", fr: "French", de: "German",
  it: "Italian", pt: "Portuguese", ja: "Japanese", ko: "Korean",
  "zh-CN": "Chinese (Simplified)", "zh-TW": "Chinese (Traditional)",
  ru: "Russian", ar: "Arabic", hi: "Hindi", nl: "Dutch",
  pl: "Polish", tr: "Turkish", uk: "Ukrainian", vi: "Vietnamese",
  th: "Thai", id: "Indonesian", sv: "Swedish", el: "Greek",
};

function updateTranslationButton() {
  const button = document.getElementById("translate-btn");
  if (!button) return;
  const lang = localStorage.getItem("penguinTranslateLanguage");
  button.title = lang && TRANSLATION_LANGUAGES[lang]
    ? `Translate all pages to ${TRANSLATION_LANGUAGES[lang]}`
    : "Translate all pages to a language";
  button.classList.toggle("active", !!lang);
}

function chooseTranslationLanguage() {
  // Google Translate's translated-site proxy breaks too many sites when
  // routed through Penguin's iframe/Wisp stack. Keep normal navigation intact.
  localStorage.removeItem("penguinTranslateLanguage");
  updateTranslationButton();
  alert(
    "Page translation is currently disabled because Google's translated-site " +
      "proxy interferes with normal page loading. Use your browser's built-in " +
      "Translate option instead.",
  );
}

function updateTranslationButton() {
  const button = document.getElementById("translate-btn");
  if (!button) return;
  const lang = localStorage.getItem("penguinTranslateLanguage");
  button.title = lang && TRANSLATION_LANGUAGES[lang]
    ? `Translate all pages to ${TRANSLATION_LANGUAGES[lang]}`
    : "Translate all pages to a language";
  button.classList.toggle("active", !!lang);
}

function isGoogleTranslateUrl(value) {
  try {
    const url = new URL(String(value));
    const host = url.hostname.toLowerCase();
    return (
      (host === "translate.google.com" && url.pathname.startsWith("/translate")) ||
      host.endsWith(".translate.goog") ||
      host === "translate.googleusercontent.com"
    );
  } catch {
    return false;
  }
}

function applyTranslationToTab() {
  // Intentionally disabled: never rewrite a page URL through Google Translate.
}

/**
 * Open the active Scramjet frame in an about:blank shell.
 * The outer tab owns the shell; its inner iframe retains the Scramjet URL.
 */
function installPenguinEruda(doc, openPanel = false) {
  try {
    if (!doc || !doc.defaultView) return false;
    const win = doc.defaultView;
    if (openPanel) win.__penguinErudaOpenOnReady = true;
    if (win.__penguinErudaReady) {
      if (openPanel && win.eruda) {
        try { win.eruda.show(); win.__penguinErudaOpenOnReady = false; }
        catch (error) { console.warn("[Penguin Eruda] Could not open:", error); }
      }
      return true;
    }
    if (win.__penguinErudaLoading) return true;
    win.__penguinErudaLoading = true;

    const installMonacoInConsole = () => {
      if (!win.eruda || win.__penguinMonacoConsoleInstalled) return false;
      const consoleTool = win.eruda.get && win.eruda.get("console");
      // Eruda's Console owns the original textarea and Execute/Cancel buttons.
      // Keep those controls intact and mirror Monaco's text into that textarea,
      // so Eruda's own Execute handler continues to run the code as usual.
      const input = consoleTool && consoleTool._$input && consoleTool._$input.get(0);
      const inputContainer = consoleTool && consoleTool._$inputContainer &&
        consoleTool._$inputContainer.get(0);
      if (!input || !inputContainer || !input.parentNode) return false;

      win.__penguinMonacoConsoleInstalled = true;
      const host = doc.createElement("div");
      host.dataset.penguinMonacoConsole = "true";
      host.style.cssText = "display:none;width:100%;height:180px;min-height:120px;overflow:hidden;box-sizing:border-box;";
      input.parentNode.insertBefore(host, input);
      // Preserve Eruda's textarea as the collapsed Execute-area trigger and
      // as the value source consumed by its original Execute/Cancel handlers.
      const originalInputStyle = input.getAttribute("style");
      const syncVisibility = () => {
        const expanded = inputContainer.classList.contains("active");
        host.style.display = expanded ? "block" : "none";
        if (expanded) {
          input.style.opacity = "0";
          input.style.pointerEvents = "none";
        } else if (originalInputStyle == null) {
          input.removeAttribute("style");
        } else {
          input.setAttribute("style", originalInputStyle);
        }
        if (expanded && editor) win.requestAnimationFrame(() => editor.layout());
      };
      const observer = new win.MutationObserver(syncVisibility);
      observer.observe(inputContainer, { attributes: true, attributeFilter: ["class"] });

      let editor = null;
      const base = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/";
      const startEditor = () => {
        try {
          if (!win.require || !win.require.config) {
            throw new Error("Monaco AMD loader is unavailable");
          }
          win.MonacoEnvironment = {
            getWorkerUrl: function () {
              const workerCode =
                "self.MonacoEnvironment = {baseUrl: '" + base +
                "'}; importScripts('" + base + "vs/base/worker/workerMain.js');";
              return "data:text/javascript;charset=utf-8," + encodeURIComponent(workerCode);
            }
          };
          win.require.config({ paths: { vs: base + "vs" } });
          win.require(["vs/editor/editor.main"], () => {
            if (!host.isConnected) return;
            editor = win.monaco.editor.create(host, {
              value: input.value || "",
              language: "javascript",
              theme: "vs-dark",
              automaticLayout: true,
              minimap: { enabled: false },
              fontSize: 13,
              scrollBeyondLastLine: false,
              wordWrap: "on",
              lineNumbers: "on",
              tabSize: 2
            });
            editor.onDidChangeModelContent(() => {
              input.value = editor.getValue();
              input.dispatchEvent(new win.Event("input", { bubbles: true }));
            });
            host.addEventListener("pointerdown", () => {
              // Eruda expands its native Execute area on textarea focus.
              input.focus();
              editor.focus();
            });
            const execute = inputContainer.querySelector(".execute");
            if (execute) {
              editor.addCommand(win.monaco.KeyMod.CtrlCmd | win.monaco.KeyCode.Enter, () => {
                execute.click();
              });
            }
            syncVisibility();
          }, error => {
            console.warn("[Penguin] Monaco editor failed to initialize:", error);
            host.textContent = "Monaco failed to load. Eruda's original editor is still available.";
            host.style.color = "#fca5a5";
          });
        } catch (error) {
          console.warn("[Penguin] Monaco editor setup failed:", error);
          host.textContent = "Monaco unavailable: " + (error.message || error);
          host.style.color = "#fca5a5";
        }
      };

      if (win.monaco && win.monaco.editor) {
        startEditor();
      } else if (win.require && win.require.config) {
        startEditor();
      } else {
        let loader = doc.querySelector("script[data-penguin-monaco-loader]");
        if (loader) {
          loader.addEventListener("load", startEditor, { once: true });
        } else {
          loader = doc.createElement("script");
          loader.dataset.penguinMonacoLoader = "true";
          loader.src = base + "vs/loader.js";
          loader.async = true;
          loader.onload = startEditor;
          loader.onerror = () => {
            host.textContent = "Could not load Monaco. Eruda's original editor remains available.";
            host.style.color = "#fca5a5";
          };
          (doc.head || doc.documentElement).appendChild(loader);
        }
      }
      return true;
    };

    const installMonacoInSources = () => {
      if (!win.eruda || win.__penguinMonacoSourcesInstalled) return false;
      const sources = win.eruda.get && win.eruda.get("sources");
      const resources = win.eruda.get && win.eruda.get("resources");
      if (!sources || typeof sources._renderHtml !== "function") return false;

      win.__penguinMonacoSourcesInstalled = true;
      const base = "https://cdn.jsdelivr.net/npm/monaco-editor@0.52.2/min/";
      const loadMonaco = (ready, failed) => {
        if (win.monaco && win.monaco.editor) {
          ready();
          return;
        }
        if (win.__penguinMonacoSourcesCallbacks) {
          win.__penguinMonacoSourcesCallbacks.push({ ready, failed });
          return;
        }
        win.__penguinMonacoSourcesCallbacks = [{ ready, failed }];
        const finish = (error) => {
          const callbacks = win.__penguinMonacoSourcesCallbacks || [];
          win.__penguinMonacoSourcesCallbacks = null;
          callbacks.forEach((callback) => {
            try {
              if (error) callback.failed(error);
              else callback.ready();
            } catch (callbackError) {
              console.warn("[Penguin Sources] Monaco callback failed:", callbackError);
            }
          });
        };
        const start = () => {
          try {
            if (!win.require || !win.require.config) throw new Error("Monaco AMD loader is unavailable");
            win.MonacoEnvironment = {
              getWorkerUrl: function () {
                const workerCode = "self.MonacoEnvironment = {baseUrl: '" + base +
                  "'}; importScripts('" + base + "vs/base/worker/workerMain.js');";
                return "data:text/javascript;charset=utf-8," + encodeURIComponent(workerCode);
              }
            };
            win.require.config({ paths: { vs: base + "vs" } });
            win.require(["vs/editor/editor.main"], () => finish(), finish);
          } catch (error) {
            finish(error);
          }
        };
        if (win.require && win.require.config) {
          start();
          return;
        }
        let loader = doc.querySelector("script[data-penguin-monaco-loader]");
        if (loader) {
          if (loader.dataset.loaded === "true" && win.require) start();
          else {
            loader.addEventListener("load", () => {
              loader.dataset.loaded = "true";
              start();
            }, { once: true });
            loader.addEventListener("error", () => finish(new Error("Could not load Monaco's AMD loader")), { once: true });
          }
          return;
        }
        loader = doc.createElement("script");
        loader.dataset.penguinMonacoLoader = "true";
        loader.src = base + "vs/loader.js";
        loader.async = true;
        loader.onload = () => {
          loader.dataset.loaded = "true";
          start();
        };
        loader.onerror = () => finish(new Error("Could not download Monaco's AMD loader"));
        (doc.head || doc.documentElement).appendChild(loader);
      };

      // Remove only clearly identified Blocksi overlay nodes. Never scan arbitrary
      // page text, script source, or generic attributes: Google and other sites
      // legitimately contain words like "administrator" and "chrome-extension".
      // Running a broad text filter against the live DOM can delete site code and
      // leave otherwise healthy pages blank.
      const cleanBlockedMarkup = (root) => {
        if (!root) return 0;
        const elements = [];
        if (root.nodeType === 1) elements.push(root);
        if (root.querySelectorAll) elements.push(...root.querySelectorAll("*"));
        let removed = 0;
        for (const element of elements) {
          if (!element.isConnected && root === doc) continue;
          const tag = String(element.localName || element.tagName || "").toLowerCase();
          if (["script", "style", "link", "meta", "html", "head", "body"].includes(tag)) continue;
          const id = String(element.id || "").toLowerCase();
          const classValue = typeof element.className === "string"
            ? element.className.toLowerCase()
            : String(element.getAttribute && element.getAttribute("class") || "").toLowerCase();
          const marker = id + " " + classValue;
          const isKnownBlocksiOverlay =
            id === "__blocksi_iframe_blocked__" ||
            ((id.includes("blocksi") || classValue.includes("blocksi")) &&
              /(?:blocked|overlay)/.test(marker));
          if (isKnownBlocksiOverlay) {
            element.remove();
            removed++;
          }
        }
        return removed;
      };
      cleanBlockedMarkup(doc);
      if (!win.__penguinBlocksiMarkupObserver && doc.documentElement) {
        const blocksiObserver = new win.MutationObserver((records) => {
          if (win.__penguinBlocksiCleanupRunning) return;
          win.__penguinBlocksiCleanupRunning = true;
          try {
            // Scan only changed/inserted subtrees instead of rescanning the
            // entire page on every mutation (important on dynamic sites).
            const candidates = new Set();
            records.forEach((record) => {
              if (record.type === "childList") {
                record.addedNodes.forEach((node) => {
                  if (node.nodeType === 1) candidates.add(node);
                });
              } else {
                const target = record.target.nodeType === 1 ? record.target : record.target.parentElement;
                if (target) candidates.add(target);
              }
            });
            candidates.forEach((node) => cleanBlockedMarkup(node));
          } finally {
            win.__penguinBlocksiCleanupRunning = false;
          }
        });
        blocksiObserver.observe(doc.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
        win.__penguinBlocksiMarkupObserver = blocksiObserver;
      }

      const originalRenderDef = sources._renderDef;
      sources._renderDef = function () {
        if (this._data || this._isGettingHtml) return;
        // Eruda's default implementation refetches location.href and can fail
        // through a proxied origin. Use a live DOM snapshot instead.
        const doctype = doc.doctype
          ? "<!DOCTYPE " + doc.doctype.name +
            (doc.doctype.publicId ? ' PUBLIC "' + doc.doctype.publicId + '"' : "") +
            (doc.doctype.systemId ? ' "' + doc.doctype.systemId + '"' : "") + ">"
          : "";
        const snapshot = doc.documentElement ? doc.documentElement.cloneNode(true) : null;
        if (snapshot) cleanBlockedMarkup(snapshot);
        this._html = doctype + (snapshot ? snapshot.outerHTML : "");
        this._data = { type: "html", val: this._html, url: win.location.href, liveSnapshot: true };
        this._render();
      };

      sources._renderCode = function () {
        const data = this._data || {};
        if (this.__penguinSourceEditor) {
          try { this.__penguinSourceEditor.dispose(); } catch {}
          this.__penguinSourceEditor = null;
        }
        this._renderHtml(
          '<div class="penguin-source-editor" style="height:100%;min-height:260px;display:flex;flex-direction:column;overflow:hidden;position:relative">' +
            '<div class="penguin-source-toolbar" style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;padding:7px 9px;border-bottom:1px solid var(--border,#444);font:12px system-ui">' +
              '<span class="penguin-source-label" style="flex:1;min-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"></span>' +
              '<button type="button" data-action="apply" style="padding:5px 9px">Apply</button>' +
              '<button type="button" data-action="reset" style="padding:5px 9px">Reset</button>' +
              '<span class="penguin-source-status" role="status" style="width:100%;opacity:.75"></span>' +
            '</div>' +
            '<div class="penguin-source-monaco" style="flex:1;min-height:220px;height:calc(100% - 62px);width:100%;overflow:hidden;position:relative;cursor:text;pointer-events:auto"></div>' +
          '</div>',
          false
        );
        const root = this._$el && this._$el.get ? this._$el.get(0) : null;
        const host = root && root.querySelector(".penguin-source-monaco");
        const shadowRoot = root && root.getRootNode && root.getRootNode();
        if (shadowRoot && shadowRoot.nodeType === 11 && !shadowRoot.querySelector('link[data-penguin-monaco-css]')) {
          const css = doc.createElement("link");
          css.rel = "stylesheet";
          css.href = base + "vs/editor/editor.main.css";
          css.dataset.penguinMonacoCss = "true";
          shadowRoot.appendChild(css);
          const codicons = doc.createElement("link");
          codicons.rel = "stylesheet";
          codicons.href = base + "vs/base/browser/ui/codicons/codicon/codicon.css";
          codicons.dataset.penguinMonacoCss = "true";
          shadowRoot.appendChild(codicons);
          const shadowStyle = doc.createElement("style");
          shadowStyle.dataset.penguinMonacoCss = "true";
          shadowStyle.textContent = '.penguin-source-monaco,.penguin-source-monaco *{cursor:text!important;pointer-events:auto!important;user-select:text!important;-webkit-user-select:text!important}.penguin-source-monaco .monaco-editor,.penguin-source-monaco .monaco-editor *{box-sizing:content-box}.penguin-source-monaco .inputarea{cursor:text!important;opacity:0!important}.penguin-source-monaco .cursor{visibility:visible!important;opacity:1!important}.penguin-source-monaco .view-lines{cursor:text!important}.penguin-source-monaco .monaco-scrollable-element{overflow:hidden!important}';
          shadowRoot.appendChild(shadowStyle);
        }
        const label = root && root.querySelector(".penguin-source-label");
        const status = root && root.querySelector(".penguin-source-status");
        const applyButton = root && root.querySelector('[data-action="apply"]');
        const resetButton = root && root.querySelector('[data-action="reset"]');
        if (!host) return;
        const sourceUrl = data.url || win.location.href;
        const type = data.type || "raw";
        const language = type === "js" ? "javascript" : type === "css" ? "css" : type === "html" ? "html" : "plaintext";
        if (label) label.textContent = sourceUrl + (data.liveSnapshot ? "  •  live DOM snapshot" : "");
        if (status) status.textContent = "Loading Monaco…";
        let editor = null;
        let disposed = false;
        const originalValue = String(data.val == null ? "" : data.val);
        const setStatus = (message) => { if (status && status.isConnected) status.textContent = message; };
        const apply = () => {
          if (!editor) return;
          const value = editor.getValue();
          try {
            if (type === "css") {
              let style = Array.from(doc.querySelectorAll("style[data-penguin-source-override]"))
                .find((node) => node.dataset.penguinSourceOverride === sourceUrl);
              if (!style) {
                style = doc.createElement("style");
                style.dataset.penguinSourceOverride = sourceUrl;
                (doc.head || doc.documentElement).appendChild(style);
              }
              style.textContent = value;
              setStatus("CSS applied to the live page. Original stylesheet remains loaded; this override is layered after it.");
            } else if (type === "js") {
              const script = doc.createElement("script");
              script.dataset.penguinSourceEdit = "true";
              script.textContent = value + "\n//# sourceURL=" + sourceUrl.replace(/[\r\n]/g, "");
              (doc.head || doc.documentElement).appendChild(script);
              script.remove();
              setStatus("JavaScript executed again in the page. This does not replace the original downloaded script or persist after reload.");
            } else if (type === "html") {
              if (!win.confirm("Apply the edited HTML to the page body? The current head, loaded scripts, and Eruda panel will be preserved, but body event handlers and runtime state may be affected.")) return;
              const parsed = new win.DOMParser().parseFromString(value, "text/html");
              if (!parsed.body) throw new Error("The edited HTML could not be parsed.");
              cleanBlockedMarkup(parsed);
              const liveBody = doc.body;
              if (!liveBody) throw new Error("The current page has no body element.");

              // Patch the existing DOM in place instead of replacing body
              // children. Reusing nodes preserves event listeners, framework
              // references, focus, form state, and browser-managed resources.
              const isProtectedNode = (node) => {
                if (!node || node.nodeType !== 1) return false;
                const identity = ((node.id || "") + " " +
                  (typeof node.className === "string" ? node.className : "")).toLowerCase();
                return !!node.shadowRoot || identity.includes("eruda") ||
                  node.hasAttribute("data-eruda") || node.localName === "script";
              };
              const sameNodeKind = (live, target) => {
                if (!live || !target || live.nodeType !== target.nodeType) return false;
                if (live.nodeType === 1) {
                  return live.namespaceURI === target.namespaceURI &&
                    live.localName === target.localName;
                }
                return live.nodeType === 3 || live.nodeType === 8;
              };
              const syncElementAttributes = (live, target) => {
                Array.from(live.attributes).forEach((attr) => {
                  if (!target.hasAttributeNS(attr.namespaceURI, attr.localName)) {
                    live.removeAttributeNS(attr.namespaceURI, attr.localName);
                  }
                });
                Array.from(target.attributes).forEach((attr) => {
                  if (live.getAttributeNS(attr.namespaceURI, attr.localName) !== attr.value) {
                    live.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
                  }
                });
              };
              const patchNode = (live, target) => {
                if (!sameNodeKind(live, target)) return false;
                if (live.nodeType === 3 || live.nodeType === 8) {
                  if (live.nodeValue !== target.nodeValue) live.nodeValue = target.nodeValue;
                  return true;
                }
                if (isProtectedNode(live) || isProtectedNode(target)) return true;
                syncElementAttributes(live, target);
                // Keep live input/textarea/select properties. Updating their
                // attributes alone must not erase what the user has typed.
                if (["input", "textarea", "select"].includes(live.localName)) return true;
                const targetChildren = Array.from(target.childNodes).filter((node) =>
                  !(node.nodeType === 1 && node.localName === "script")
                );
                const liveChildren = Array.from(live.childNodes);
                let cursor = 0;
                for (const targetChild of targetChildren) {
                  while (cursor < liveChildren.length && isProtectedNode(liveChildren[cursor])) cursor++;
                  const current = liveChildren[cursor] || null;
                  if (current && sameNodeKind(current, targetChild)) {
                    patchNode(current, targetChild);
                    cursor++;
                  } else {
                    const inserted = doc.importNode(targetChild, true);
                    live.insertBefore(inserted, current);
                  }
                }
                // Remove stale ordinary nodes, but leave existing scripts and
                // debugger-owned nodes connected and untouched.
                while (cursor < liveChildren.length) {
                  const stale = liveChildren[cursor++];
                  if (stale.parentNode === live && !isProtectedNode(stale)) stale.remove();
                }
                return true;
              };
              patchNode(liveBody, parsed.body);
              cleanBlockedMarkup(doc);
              if (parsed.title) doc.title = parsed.title;
              setStatus("HTML applied in place. Existing nodes, event listeners, form state, loaded scripts, and Eruda UI were preserved where possible. New scripts are not executed.");
            } else {
              setStatus("This source type is editable, but has no live Apply operation.");
            }
          } catch (error) {
            setStatus("Apply failed: " + (error && error.message ? error.message : error));
            console.warn("[Penguin Sources] Apply failed:", error);
          }
        };
        if (applyButton) applyButton.addEventListener("click", apply);
        if (resetButton) resetButton.addEventListener("click", () => {
          if (editor) editor.setValue(originalValue);
          setStatus("Restored the source as originally loaded into this editor.");
        });
        loadMonaco(() => {
          if (disposed || !host.isConnected) return;
          try {
            const bounds = host.getBoundingClientRect();
            if (!bounds.height) host.style.height = "320px";
            editor = win.monaco.editor.create(host, {
              value: originalValue,
              language,
              theme: "vs-dark",
              automaticLayout: true,
              minimap: { enabled: false },
              fontSize: 13,
              scrollBeyondLastLine: false,
              wordWrap: "on",
              lineNumbers: "on",
              tabSize: 2,
              readOnly: false,
              domReadOnly: false,
              cursorBlinking: "blink",
              cursorStyle: "line",
              renderLineHighlight: "all",
              mouseWheelZoom: true,
              contextmenu: true
            });
            this.__penguinSourceEditor = editor;
            win.requestAnimationFrame(() => {
              try { editor.layout(); editor.focus(); } catch {}
            });
            editor.onDidChangeModelContent(() => setStatus("Unsaved edits"));
            host.addEventListener("pointerdown", () => {
              try { editor.focus(); } catch {}
            });
            // This custom Monaco renderer reads data.val directly, bypassing
            // Eruda's built-in beautify/raw preview truncation path entirely.
            setStatus(originalValue.length.toLocaleString() + " characters • full source • no preview truncation • editable");
            editor.addCommand(win.monaco.KeyMod.CtrlCmd | win.monaco.KeyCode.Enter, apply);
          } catch (error) {
            setStatus("Monaco editor creation failed: " + (error.message || error));
            console.warn("[Penguin Sources] Editor creation failed:", error);
          }
        }, (error) => {
          setStatus("Monaco could not load: " + (error.message || error));
        });
        const observer = new win.MutationObserver(() => {
          if (host.isConnected) return;
          disposed = true;
          if (editor) {
            try { editor.dispose(); } catch {}
            if (this.__penguinSourceEditor === editor) this.__penguinSourceEditor = null;
          }
          observer.disconnect();
        });
        observer.observe(root, { childList: true, subtree: true });
      };

      // Capture resource links before Eruda's own click handler. Fetch one
      // selected resource at a time; browser CORS and proxy rules still apply.
      if (resources && resources._$el && resources._$el.get && !resources.__penguinMonacoLinks) {
        const resourceRoot = resources._$el.get(0);
        if (resourceRoot) {
          resources.__penguinMonacoLinks = true;
          resourceRoot.addEventListener("click", async (event) => {
            const link = event.target && event.target.closest
              ? event.target.closest(".eruda-js-link,.eruda-css-link")
              : null;
            if (!link || !resourceRoot.contains(link)) return;
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            const url = link.href || link.getAttribute("href");
            const type = link.classList.contains("eruda-css-link") ? "css" : "js";
            const previousText = link.textContent;
            link.textContent = "Loading source…";
            try {
              const response = await win.fetch(url, { credentials: "include" });
              if (!response.ok) throw new Error("HTTP " + response.status + " " + response.statusText);
              const sourceText = await response.text();
              sources._data = { type, val: sourceText, url: response.url || url };
              sources._render();
              win.eruda.show("sources");
            } catch (error) {
              sources._data = {
                type: "raw",
                val: "Unable to read this resource in the page context.\n\nURL: " + url +
                  "\n\nReason: " + (error && error.message ? error.message : error) +
                  "\n\nThe browser's same-origin/CORS policy or the proxy may be blocking access. Monaco cannot bypass that restriction.",
                url
              };
              sources._render();
              win.eruda.show("sources");
            } finally {
              if (link.isConnected) link.textContent = previousText;
            }
          }, true);
        }
      }
      return true;
    };

    const initializeErudaHidden = () => {
      if (win.__penguinErudaInitPending) return true;
      const run = () => {
        win.__penguinErudaInitPending = false;
        try {
          // Eruda needs a real body. Pop-out srcdoc documents can still be
          // parsing when their injected scripts finish loading.
          if (!doc.body || !win.eruda) return false;
          if (!win.__penguinErudaInitialized) {
            win.eruda.init({
              tool: ["console", "elements", "network", "resources", "sources", "info", "snippets"],
              useShadowDom: true,
              autoScale: true,
              defaults: { displaySize: 100, transparency: 1 },
            });
            win.__penguinErudaInitialized = true;
          }
          // Deliberately do NOT call eruda.show(): the floating entry button
          // is the only control that should open the panel.
          installMonacoInConsole();
          installMonacoInSources();
          win.__penguinErudaReady = true;
          return true;
        } catch (error) {
          console.warn("[Penguin Pop Out] Eruda initialization failed:", error);
          return false;
        }
      };
      if (doc.body) return run();
      win.__penguinErudaInitPending = true;
      doc.addEventListener("DOMContentLoaded", run, { once: true });
      return true;
    };

    if (win.eruda) {
      win.__penguinErudaLoading = false;
      return initializeErudaHidden();
    }

    // Load Eruda as a classic blob script fetched by the Penguin shell.
    // A normal proxied CDN <script src> is rewritten by Scramjet and, in the
    // observed failure, Eruda's bundled CommonJS modules were treated as ESM.
    // Fetching outside the proxied page and injecting a blob avoids that
    // module rewrite and keeps the debugger from breaking the site itself.
    const loadErudaBundle = () => {
      // Cache the source text, never a Blob URL. Blob URLs are single-use
      // per-document resources and are revoked after each successful load.
      if (!window.__penguinErudaBundlePromise) {
        window.__penguinErudaBundlePromise = window.fetch("https://cdn.jsdelivr.net/npm/eruda@3.4.3/eruda.js", {
          mode: "cors",
          credentials: "omit",
          cache: "force-cache"
        }).then((response) => {
          if (!response.ok) throw new Error("Eruda CDN returned HTTP " + response.status);
          return response.text();
        }).then((source) => {
          if (!source || source.length < 10000) throw new Error("Eruda bundle response was empty or incomplete");
          return source;
        }).catch((error) => {
          window.__penguinErudaBundlePromise = null;
          throw error;
        });
      }
      return window.__penguinErudaBundlePromise;
    };

    loadErudaBundle().then((source) => {
      // Every target document receives a fresh URL. Reusing a revoked URL
      // caused Eruda to silently fail on subsequent pop-out frames/pages.
      const bundleUrl = window.URL.createObjectURL(new window.Blob([source], { type: "text/javascript" }));
      const script = doc.createElement("script");
      script.async = true;
      script.src = bundleUrl;
      const releaseBundleUrl = () => window.URL.revokeObjectURL(bundleUrl);
      script.onload = () => {
        win.__penguinErudaLoading = false;
        if (!initializeErudaHidden()) {
          console.warn("[Penguin Pop Out] Eruda loaded, but did not initialize in the page frame.");
        }
        window.setTimeout(releaseBundleUrl, 1000);
      };
      script.onerror = () => {
        win.__penguinErudaLoading = false;
        releaseBundleUrl();
        console.warn("[Penguin Pop Out] Eruda blob script could not execute in the page frame.");
      };
      const parent = doc.head || doc.documentElement;
      if (!parent) {
        win.__penguinErudaLoading = false;
        releaseBundleUrl();
        return;
      }
      parent.appendChild(script);
    }).catch((error) => {
      win.__penguinErudaLoading = false;
      console.warn("[Penguin Pop Out] Could not load Eruda bundle:", error);
    });
    return true;
  } catch (error) {
    console.debug("[Penguin Pop Out] Eruda injection unavailable in this frame:", error);
    return false;
  }
}

function openPopoutPage() {
  const tab = getActiveTab();
  if (!tab?.frame?.frame) {
    alert("There is no active page to pop out.");
    return;
  }

  const sourceFrame = tab.frame.frame;
  let proxiedUrl = sourceFrame.src;
  try {
    const current = sourceFrame.contentWindow.location.href;
    if (current && current !== "about:blank" && !current.startsWith("blob:")) proxiedUrl = current;
  } catch {}
  if (!proxiedUrl || proxiedUrl === "NT.html" || proxiedUrl.endsWith("/NT.html")) {
    alert("Open a website first, then use Pop Out Page.");
    return;
  }

  // The popup must be opened synchronously from the button gesture.
  const popup = window.open("about:blank", "_blank");
  if (!popup) {
    alert("Popup blocked. Allow popups for PenguinProxy and try again.");
    return;
  }

  const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[ch]);
  const initialTitle = tab.title || "Penguin";
  const fallbackIcon = (() => {
    try { return new URL(tab.favicon || "logo.webp", location.href).href; }
    catch { return new URL("logo.webp", location.href).href; }
  })();
  const SANDBOX = "allow-downloads allow-forms allow-modals allow-orientation-lock allow-pointer-lock allow-popups allow-popups-to-escape-sandbox allow-presentation allow-same-origin allow-scripts";
  const ALLOW = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen; microphone; camera; display-capture";

  function applyChrome(win, title, favicon) {
    try {
      if (!win || win.closed) return;
      const doc = win.document;
      if (title) doc.title = String(title);
      if (favicon) {
        let icon = doc.querySelector('link#popout-icon');
        if (!icon) {
          icon = doc.createElement("link");
          icon.id = "popout-icon";
          icon.rel = "icon";
          doc.head.appendChild(icon);
        }
        icon.href = favicon;
        let shortcut = doc.querySelector('link#popout-shortcut-icon');
        if (!shortcut) {
          shortcut = doc.createElement("link");
          shortcut.id = "popout-shortcut-icon";
          shortcut.rel = "shortcut icon";
          doc.head.appendChild(shortcut);
        }
        shortcut.href = favicon;
      }
    } catch (error) {
      console.debug("[Penguin Pop Out] chrome sync deferred:", error);
    }
  }

  // Apply chrome before document construction and again after the browser has
  // had time to create the about:blank tab's head/favicon entries.
  applyChrome(popup, initialTitle, fallbackIcon);
  try {
    popup.document.open();
    popup.document.write(
      '<!doctype html><html><head><meta charset="utf-8"><title>' + escapeHtml(initialTitle) + '</title>' +
      '<link id="popout-icon" rel="icon" href="' + escapeHtml(fallbackIcon) + '">' +
      '<link id="popout-shortcut-icon" rel="shortcut icon" href="' + escapeHtml(fallbackIcon) + '">' +
      '<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000}' +
      '#shell{position:fixed;inset:0;width:100%;height:100%;border:0;background:#000}</style>' +
      '</head><body><iframe id="shell" src="xd://" title="Penguin XD shell" ' +
      'sandbox="' + SANDBOX + '" allow="' + ALLOW + '" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe></body></html>'
    );
    popup.document.close();
  } catch (error) {
    try { popup.close(); } catch {}
    alert("Could not create the pop-out shell: " + (error?.message || error));
    return;
  }

  applyChrome(popup, initialTitle, fallbackIcon);
  setTimeout(() => applyChrome(popup, initialTitle, fallbackIcon), 120);
  setTimeout(() => applyChrome(popup, initialTitle, fallbackIcon), 400);

  function antiScript() {
    return '(function(){if(window.__penguinAntiScriptInstalled)return;window.__penguinAntiScriptInstalled=true;' +
      'function clean(){try{var n=document.getElementById("__blocksi_iframe_blocked__");if(n)n.remove();' +
      'document.querySelectorAll("[id*=blocksi]").forEach(function(el){var id=(el.id||"").toLowerCase();var cls=String(el.className||"").toLowerCase();' +
      'if(id.indexOf("blocked")!==-1||id.indexOf("overlay")!==-1||id==="__blocksi_iframe_blocked__"||(id.indexOf("blocksi")!==-1&&cls.indexOf("blocked")!==-1))el.remove();});' +
      '}catch(e){}}clean();setInterval(clean,250);try{new MutationObserver(clean).observe(document.documentElement,{childList:true,subtree:true});}catch(e){}})();';
  }

  function antiCloseScript() {
    return '(function(){if(window.__penguinAntiCloseInstalled)return;window.__penguinAntiCloseInstalled=true;' +
      'window.addEventListener("beforeunload",function(e){if(window.__penguinFormDirty){e.preventDefault();e.returnValue="This page may have unsaved changes.";}});' +
      'try{history.pushState({penguinGuard:true},"",location.href);}catch(e){}' +
      'window.addEventListener("popstate",function(){try{history.pushState({penguinGuard:true},"",location.href);}catch(e){}});' +
      'document.addEventListener("input",function(){window.__penguinFormDirty=true;},true);' +
      'document.addEventListener("change",function(){window.__penguinFormDirty=true;},true);' +
      'document.addEventListener("submit",function(e){window.__penguinFormDirty=true;var f=e.target;if(f&&String(f.method).toLowerCase()==="post")window.__penguinPostPending=true;},true);' +
      'window.addEventListener("pageshow",function(){window.__penguinPostPending=false;},true);})();';
  }

  function inject(doc, code) {
    try {
      if (!doc) return false;
      const script = doc.createElement("script");
      script.textContent = code;
      (doc.head || doc.documentElement || doc.body).appendChild(script);
      return true;
    } catch { return false; }
  }

  function installEruda(doc) {
    return installPenguinEruda(doc);
  }
  function syncChromeFrom(main, outerDoc) {
    try {
      const pageDoc = main.contentDocument;
      if (!pageDoc) return;
      const title = pageDoc.title || tab.title || initialTitle;
      let iconUrl = fallbackIcon;
      const icon = pageDoc.querySelector('link[rel~="icon"],link[rel="shortcut icon"]');
      if (icon) {
        try { iconUrl = new URL(icon.getAttribute("href") || icon.href, main.contentWindow.location.href).href; }
        catch {}
      }
      if (/^(https?:|data:image\/|blob:)/i.test(iconUrl)) {
        applyChrome(popup, title, iconUrl);
      } else {
        applyChrome(popup, title, fallbackIcon);
      }
    } catch {}
  }

  function buildMainDocument() {
    return '<!doctype html><html><head><meta charset="utf-8"><title>' + escapeHtml(initialTitle) + '</title>' +
      '<style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000}#main{position:fixed;inset:0;width:100%;height:100%;border:0}</style>' +
      '</head><body style="margin:0;background:#000">' +
      '<iframe id="main" src="' + escapeHtml(proxiedUrl) + '" title="Proxied page" sandbox="' + SANDBOX +
      '" allow="' + ALLOW + '" referrerpolicy="no-referrer" allowfullscreen loading="eager" ' +
      'style="position:fixed;inset:0;width:100%;height:100%;border:0;margin:0"></iframe></body></html>';
  }

  function buildSrcdocWrapper() {
    // A distinct srcdoc layer is intentional: XD shell -> srcdoc wrapper -> main iframe.
    const mainHtml = buildMainDocument();
    return '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden;background:#000}#wrapper{position:fixed;inset:0;width:100%;height:100%;border:0}</style></head>' +
      '<body style="margin:0"><iframe id="wrapper" title="Penguin nested document" sandbox="' + SANDBOX +
      '" allow="' + ALLOW + '" srcdoc="' + escapeHtml(mainHtml) +
      '" style="position:fixed;inset:0;width:100%;height:100%;border:0"></iframe></body></html>';
  }

  function installMainHooks(wrapperDoc) {
    try {
      const wrapper = wrapperDoc.getElementById("wrapper");
      if (!wrapper) return;
      const attachMain = () => {
        try {
          const mainDoc = wrapper.contentDocument;
          if (mainDoc) installEruda(mainDoc);
          const main = mainDoc && mainDoc.getElementById("main");
          if (!main) return;
          const onMainLoad = () => {
            try {
              const pageWin = main.contentWindow;
              const pageDoc = main.contentDocument;
              if (pageDoc) installEruda(pageDoc);
              if (pageWin && !pageWin.__penguinPopoutPatched) {
                pageWin.__penguinPopoutPatched = true;
                const nativeOpen = pageWin.open.bind(pageWin);
                pageWin.open = function(url) {
                  if (url) {
                    try { main.src = new URL(String(url), pageWin.location.href).href; }
                    catch { main.src = String(url); }
                  }
                  return pageWin;
                };
                pageDoc.addEventListener("click", (event) => {
                  const anchor = event.target?.closest?.("a[target]");
                  if (!anchor || !anchor.href || anchor.target === "_self") return;
                  event.preventDefault();
                  event.stopPropagation();
                  main.src = anchor.href;
                }, true);
                pageDoc.addEventListener("submit", (event) => {
                  const form = event.target;
                  if (form?.target && form.target !== "_self") {
                    event.preventDefault();
                    event.stopPropagation();
                    form.target = "_self";
                    form.submit();
                  }
                }, true);
                inject(pageDoc, antiScript());
                inject(pageDoc, antiCloseScript());
              }
            } catch {}
            syncChromeFrom(main, wrapperDoc);
          };
          main.addEventListener("load", onMainLoad);
          onMainLoad();
        } catch {}
      };
      wrapper.addEventListener("load", attachMain);
      attachMain();
    } catch {}
  }

  function fillShell(shellDoc) {
    if (!shellDoc || !shellDoc.documentElement) return false;
    try {
      const html = buildSrcdocWrapper();
      shellDoc.open();
      shellDoc.write(html);
      shellDoc.close();
      inject(shellDoc, antiScript());
      inject(shellDoc, antiCloseScript());
      const retryAttach = () => {
        const wrapper = shellDoc.getElementById("wrapper");
        if (wrapper) installMainHooks(shellDoc);
        else setTimeout(retryAttach, 25);
      };
      retryAttach();
      popup.focus();
      return true;
    } catch (error) {
      console.warn("[Penguin Pop Out] shell fill deferred:", error);
      return false;
    }
  }

  function gainShellDoc(shell, done) {
    let attempts = 0;
    const tryGain = () => {
      attempts++;
      try {
        const doc = shell.contentDocument || shell.contentWindow?.document;
        if (doc && doc.documentElement) {
          if (done(doc)) return;
        }
      } catch {}
      if (attempts < 40) {
        setTimeout(tryGain, 25);
        return;
      }
      // xd:// remains the intended initial src. about:blank is only the
      // recovery document if the custom-scheme navigation cannot be written.
      try {
        if (shell.getAttribute("src") === "xd://") {
          shell.src = "about:blank";
          shell.addEventListener("load", () => {
            try {
              const doc = shell.contentDocument || shell.contentWindow?.document;
              if (doc) done(doc);
            } catch {}
          }, { once: true });
        }
      } catch {}
    };
    tryGain();
  }

  function fillShellWhenReady() {
    const shell = popup.document.getElementById("shell");
    if (!shell) return;
    let filled = false;
    const fill = (doc) => {
      if (filled) return true;
      if (fillShell(doc)) {
        filled = true;
        return true;
      }
      return false;
    };
    shell.addEventListener("load", () => {
      if (!filled) gainShellDoc(shell, fill);
    });
    // Preserve the launcher's delayed fill cadence and repeated document
    // readiness checks instead of immediately replacing xd://.
    setTimeout(() => gainShellDoc(shell, fill), 80);
    let bodyAttempts = 0;
    const waitForBody = () => {
      bodyAttempts++;
      try {
        const doc = shell.contentDocument || shell.contentWindow?.document;
        if (doc && doc.body && !filled) {
          fill(doc);
          return;
        }
      } catch {}
      if (!filled && bodyAttempts < 40) setTimeout(waitForBody, 25);
    };
    setTimeout(waitForBody, 80);
  }

  fillShellWhenReady();
  applyChrome(popup, initialTitle, fallbackIcon);
  setTimeout(() => applyChrome(popup, initialTitle, fallbackIcon), 120);
  setTimeout(() => applyChrome(popup, initialTitle, fallbackIcon), 400);
}

function injectAudioDetector(iframe) {
  try {
    const doc = iframe.contentDocument;
    if (!doc) return;
    const script = doc.createElement("script");
    script.textContent = `(function(){
            function check() {
              var playing = Array.from(document.querySelectorAll('audio,video')).some(function(m){
                return !m.paused && !m.muted && m.volume > 0;
              });
              window.parent.postMessage({type:'browser-audio-playing',playing:playing},'*');
            }
            setInterval(check, 1500);
          })();`;
    (doc.head || doc.documentElement).appendChild(script);
  } catch (e) {}
}

const SANDBOX_CLOAK_SCRIPT = `(function(){
            function cloak() {
              try {
                if (!window.__scramjetCloaked) {
                  window.__scramjetCloaked = true;
                  var win = window;
                  try {
                    window.__scramjetRealParent = window.parent;
                    window.__scramjetParentHref = window.parent.location.href;
                  } catch (e) {}
                  function fix(prop, val) {
                    try {
                      Object.defineProperty(win, prop, { value: val, configurable: true, writable: true });
                    } catch (e) {}
                  }
                  fix('self', win);
                  fix('top', win);
                  fix('parent', win);
                  fix('frameElement', null);
                  fix('opener', null);
                  fix('name', '');
                  try {
                    Object.defineProperty(Navigator.prototype, 'webdriver', {
                      get: function() { return false; },
                      configurable: true,
                    });
                  } catch (e) {}
                  try {
                    Object.defineProperty(navigator, 'webdriver', {
                      get: function() { return false; },
                      configurable: true,
                    });
                  } catch (e) {}
                }
              } catch (e) {}
            }
            cloak();
            var observer = new MutationObserver(function() { cloak(); });
            observer.observe(document.documentElement, { childList: true, subtree: true });
          })();`;

function injectSandboxCloak(iframe) {
  try {
    const doc = iframe.contentDocument;
    if (!doc) return;
    if (doc.getElementById("scramjet-sandbox-cloak")) return;
    const script = doc.createElement("script");
    script.id = "scramjet-sandbox-cloak";
    script.textContent = SANDBOX_CLOAK_SCRIPT;
    (doc.head || doc.documentElement).appendChild(script);
  } catch (e) {}
}

const SHITTIFY_PATCH_SCRIPT = `(function(){
            function getIconUrl() {
              try {
                var parentHref = window.parent.location.href;
                parentHref = parentHref.split('?')[0].split('#')[0];
                return parentHref.substring(0, parentHref.lastIndexOf('/') + 1) + 'shittify.webp';
              } catch (e) {
                return 'shittify.webp';
              }
            }
            function patchTextNodes() {
              var root = document.body || document.documentElement;
              if (!root) return;
              var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
                acceptNode: function(node) {
                  if (node.parentElement && (
                    node.parentElement.tagName === 'SCRIPT' ||
                    node.parentElement.tagName === 'STYLE' ||
                    node.parentElement.tagName === 'NOSCRIPT'
                  )) {
                    return NodeFilter.FILTER_REJECT;
                  }
                  return NodeFilter.FILTER_ACCEPT;
                }
              });
              var nodes = [];
              while (walker.nextNode()) nodes.push(walker.currentNode);
              for (var i = 0; i < nodes.length; i++) {
                if (nodes[i].nodeValue && /shittify/i.test(nodes[i].nodeValue)) {
                  nodes[i].nodeValue = nodes[i].nodeValue.replace(/shittify/gi, 'Penguins Music');
                }
              }
            }
            function replaceImages() {
              var root = document.body || document.documentElement;
              if (!root) return;
              var iconUrl = getIconUrl();
              var imgs = root.querySelectorAll('img');
              for (var i = 0; i < imgs.length; i++) {
                var src = imgs[i].getAttribute('src') || imgs[i].getAttribute('data-src') || '';
                if (src.indexOf('shittify') !== -1) {
                  imgs[i].setAttribute('src', iconUrl);
                  if (imgs[i].hasAttribute('data-src')) imgs[i].setAttribute('data-src', iconUrl);
                }
              }
            }
            patchTextNodes();
            replaceImages();
            var observer = new MutationObserver(function() {
              patchTextNodes();
              replaceImages();
            });
            observer.observe(document.documentElement, {
              childList: true,
              subtree: true,
              characterData: true,
              attributes: true,
            });
          })();`;

function injectShittifyReplacer(iframe) {
  try {
    const doc = iframe.contentDocument;
    if (!doc) return;
    if (doc.getElementById("scramjet-shittify-replacer")) return;
    const script = doc.createElement("script");
    script.id = "scramjet-shittify-replacer";
    script.textContent = SHITTIFY_PATCH_SCRIPT;
    (doc.head || doc.documentElement).appendChild(script);
  } catch (e) {}
}

const SHITTIFY_CACHE_NAME = "penguin-apps";
const SHITTIFY_CACHE_KEY = "shittify21";
const SHITTIFY_CACHE_TTL = 10 * 60 * 1000;

async function shittifyCacheOpen() {
  if (!("caches" in window)) return null;
  return caches.open(SHITTIFY_CACHE_NAME);
}

async function shittifyCacheGet() {
  try {
    const cache = await shittifyCacheOpen();
    if (!cache) return null;
    const res = await cache.match(SHITTIFY_CACHE_KEY);
    if (!res) return null;
    const cached = await res.text();
    const ts = Number(res.headers.get("x-scramjet-ts")) || 0;
    if (Date.now() - ts > SHITTIFY_CACHE_TTL) return null;
    return cached;
  } catch (e) {
    return null;
  }
}

async function shittifyCacheSet(html) {
  try {
    const cache = await shittifyCacheOpen();
    if (!cache) return;
    await cache.put(
      SHITTIFY_CACHE_KEY,
      new Response(html, {
        headers: {
          "Content-Type": "text/html",
          "x-scramjet-ts": String(Date.now()),
        },
      }),
    );
  } catch (e) {}
}

async function openShittify() {
  const tab = getActiveTab();
  if (!tab) return;
  tab.loading = true;
  if (tab.id === activeTabId) showIframeLoading(true, MUSIC_URL);
  updateTabsUI();
  updateLoadingBar(tab, 10);
  try {
    let html = null;
    try {
      const cached = await shittifyCacheGet();
      if (cached) html = cached;
    } catch (e) {}
    if (!html) {
      const res = await fetch(MUSIC_URL);
      if (!res.ok) throw new Error("HTTP " + res.status);
      html = await res.text();
      shittifyCacheSet(html);
    }
    const injected = html.replace(
      /<\/head>/i,
      `<script id="scramjet-sandbox-cloak">${SANDBOX_CLOAK_SCRIPT}</script><script id="scramjet-shittify-replacer">${SHITTIFY_PATCH_SCRIPT}</script></head>`,
    );
    const blobUrl = URL.createObjectURL(
      new Blob([injected], { type: "text/html" }),
    );
    tab.url = MUSIC_URL;
    tab.title = "Penguins Music";
    tab.favicon = "shittify.webp";
    tab.frame.frame.src = blobUrl;
    updateTabsUI();
    updateAddressBar();
  } catch (err) {
    console.error("[Shittify]", err);
    tab.loading = false;
    showIframeLoading(false);
    navigateWithWisp(tab, MUSIC_URL);
  }
}

function applyDarkModeToTab(tab) {
  if (!tab || !tab.frame.frame || !tab.frame.frame.contentDocument) return;
  const styleId = "scramjet-darkmode-style";
  let styleEl = tab.frame.frame.contentDocument.getElementById(styleId);

  if (!darkModeEnabled) {
    if (styleEl) styleEl.remove();
    return;
  }

  let currentHost = "";
  try {
    currentHost = new URL(tab.frame.frame.contentWindow.location.href).hostname;
  } catch (e) {}

  if (darkModeExclusions[currentHost]) {
    if (styleEl) styleEl.remove();
    return;
  }

  if (!styleEl) {
    styleEl = tab.frame.frame.contentDocument.createElement("style");
    styleEl.id = styleId;
    tab.frame.frame.contentDocument.head.appendChild(styleEl);
  }

  styleEl.textContent = `
          html {
            filter: invert(90%) hue-rotate(180deg);
          }
          html img, html video, html canvas, html svg {
            filter: invert(100%) hue-rotate(180deg);
          }
        `;
}

function toggleDarkMode() {
  darkModeEnabled = !darkModeEnabled;
  savePrefs();
  const tab = getActiveTab();
  if (tab) applyDarkModeToTab(tab);
}

function savePage() {
  const tab = getActiveTab();
  if (!tab || !tab.url || tab.url === "NT.html" || tab.url === "") return;

  const existingIndex = bookmarks.findIndex((b) => b.url === tab.url);
  if (existingIndex === -1) {
    bookmarks.push({ name: tab.title || tab.url, url: tab.url });
    saveBookmarks();
    updateStarButton();
  }

  downloads.push({
    filename: tab.title || "Saved Page",
    url: tab.url,
    status: "done",
    time: Date.now(),
  });
  saveDownloads();
}

function openBookmarksPanel() {
  closePanel();
  const panel = createPanel(
    "Bookmarks",
    (filter) => renderBookmarksBody(filter),
    true,
  );
}

function renderBookmarksBody(filter) {
  let items = bookmarks;
  if (filter) {
    const q = filter.toLowerCase();
    items = items.filter(
      (b) =>
        b.name.toLowerCase().includes(q) || b.url.toLowerCase().includes(q),
    );
  }
  if (items.length === 0)
    return `<div class="panel-empty">No bookmarks${filter ? " matching search" : ""}.</div>`;
  return items
    .map(
      (b, i) => `
          <div class="panel-item" data-url="${b.url}">
            <span class="panel-item-icon">★</span>
            <div class="panel-item-content">
              <div class="panel-item-title">${b.name}</div>
              <div class="panel-item-sub">${b.url}</div>
            </div>
            <button class="panel-item-action" data-remove="${i}">✕</button>
          </div>
        `,
    )
    .join("");
}

function openHistoryPanel() {
  closePanel();
  const panel = createPanel(
    "History",
    (filter) => renderHistoryBody(filter),
    true,
  );
}

function renderHistoryBody(filter) {
  let items = [...history].reverse();
  if (filter) {
    const q = filter.toLowerCase();
    items = items.filter(
      (h) =>
        h.url.toLowerCase().includes(q) ||
        (h.title || "").toLowerCase().includes(q),
    );
  }
  if (items.length === 0)
    return `<div class="panel-empty">No history${filter ? " matching search" : ""}.</div>`;
  const groups = {};
  items.forEach((h) => {
    const d = new Date(h.time);
    const today = new Date();
    const isToday = d.toDateString() === today.toDateString();
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    const isYesterday = d.toDateString() === yesterday.toDateString();

    let key;
    if (isToday) key = "Today";
    else if (isYesterday) key = "Yesterday";
    else
      key = d.toLocaleDateString(undefined, {
        weekday: "long",
        month: "short",
        day: "numeric",
      });

    if (!groups[key]) groups[key] = [];
    groups[key].push(h);
  });
  return Object.entries(groups)
    .map(
      ([date, entries]) => `
          <div class="panel-section-label">${date}</div>
          <div class="panel-section-items">
            ${entries
              .map((h) => {
                const d = new Date(h.time);
                const timeStr = d.toLocaleTimeString(undefined, {
                  hour: "numeric",
                  minute: "2-digit",
                });
                return `
            <div class="panel-item" data-url="${h.url}">
              <div class="panel-item-favicon">
                <img src="https://www.google.com/s2/favicons?domain=${new URL(h.url).hostname}&sz=32" onerror="this.style.display='none'" />
              </div>
              <div class="panel-item-content">
                <div class="panel-item-title">${h.title || h.url}</div>
                <div class="panel-item-sub">${new URL(h.url).hostname} • ${timeStr}</div>
              </div>
              <button class="panel-item-action" data-url="${h.url}" title="Open">↗</button>
            </div>
          `;
              })
              .join("")}
          </div>
        `,
    )
    .join("");
}

function openDownloadsPanel() {
  closePanel();
  const panel = createPanel("Downloads", () => renderDownloadsBody());
}

function renderDownloadsBody() {
  if (downloads.length === 0)
    return `<div class="panel-empty">No downloads yet</div>`;
  return [...downloads]
    .reverse()
    .map(
      (d) => `
          <div class="panel-item">
            <span class="panel-item-icon">${d.status === "done" ? "📄" : d.status === "failed" ? "⚠️" : "⬇"}</span>
            <div class="panel-item-content">
              <div class="panel-item-title">${d.filename || "Unknown"}</div>
              <div class="panel-item-sub">${d.url || ""}</div>
            </div>
            <span class="panel-item-action" title="Open URL" data-url="${d.url}">↗</span>
          </div>
        `,
    )
    .join("");
}

function createPanel(title, bodyRenderer, hasSearch = false) {
  const root = document.getElementById("app");
  const panel = document.createElement("div");
  panel.className = "browser-panel";
  panel.style.cssText =
    "position:absolute;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.8);z-index:9999;display:flex;align-items:center;justify-content:center;";
  panel.innerHTML = `
          <div style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-lg);width:500px;max-width:90vw;max-height:80vh;display:flex;flex-direction:column;overflow:hidden;">
            <div style="padding:16px 20px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;align-items:center;">
              <span style="font-size:14px;font-weight:600;color:var(--text);">${title}</span>
              <button class="panel-close" style="background:transparent;border:none;color:var(--text-muted);font-size:15px;cursor:pointer;padding:5px;border-radius:var(--radius-sm);">✕</button>
            </div>
            ${hasSearch ? `<input class="panel-search" placeholder="Search ${title.toLowerCase()}..." style="margin:16px 20px;padding:8px 12px;background:var(--bg);border:1px solid var(--border);border-radius:var(--radius-md);color:var(--text);font-size:12px;outline:none;width:calc(100% - 40px);box-sizing:border-box;" />` : ""}
            <div class="panel-body" style="flex:1;overflow-y:auto;padding:0 20px 20px;"></div>
          </div>
        `;

  const body = panel.querySelector(".panel-body");
  const renderBody = (filter) => {
    body.innerHTML = bodyRenderer(filter);
    body.querySelectorAll("[data-url]").forEach((el) => {
      el.addEventListener("click", (e) => {
        if (e.target.dataset.remove !== undefined) return;
        const url = e.target.dataset.url || el.dataset.url;
        if (url) {
          handleSubmit(url);
          closePanel();
        }
      });
    });
    body.querySelectorAll("[data-remove]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const idx = parseInt(btn.dataset.remove);
        if (title === "Bookmarks") {
          bookmarks.splice(idx, 1);
          saveBookmarks();
          const searchInput = panel.querySelector(".panel-search");
          renderBody(searchInput ? searchInput.value : "");
        }
      });
    });
  };

  renderBody("");

  if (hasSearch) {
    const searchInput = panel.querySelector(".panel-search");
    searchInput.addEventListener("input", () => renderBody(searchInput.value));
  }

  panel.querySelector(".panel-close").addEventListener("click", closePanel);
  panel.addEventListener("click", (e) => {
    if (e.target === panel) closePanel();
  });

  root.appendChild(panel);
  animatePanelIn(panel);
  return panel;
}

function closePanel() {
  const panel = document.querySelector(".browser-panel");
  if (panel) panel.remove();
}

function arrowNavItems(container) {
  return Array.from(
    container.querySelectorAll(
      'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => {
    if (el.disabled) return false;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden") return false;
    return true;
  });
}

function arrowNavMove(container, active, key, strategy) {
  const items = arrowNavItems(container);
  const idx = items.indexOf(active);
  if (idx === -1 || items.length < 2) return null;
  if (key === "Home") return items[0];
  if (key === "End") return items[items.length - 1];
  const rect = active.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const eps = Math.max(4, Math.min(rect.height, rect.width) / 4);
  const others = [];
  for (let i = 0; i < items.length; i++) {
    if (i === idx) continue;
    const r = items[i].getBoundingClientRect();
    others.push({
      el: items[i],
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
    });
  }
  const pick = (list, cmp) => list.slice().sort(cmp)[0];

  if (strategy === "strict") {
    if (key === "ArrowRight") {
      const row = others.filter(
        (o) => Math.abs(o.y - cy) <= eps && o.x > cx + 1,
      );
      return row.length ? pick(row, (a, b) => a.x - b.x).el : null;
    }
    if (key === "ArrowLeft") {
      const row = others.filter(
        (o) => Math.abs(o.y - cy) <= eps && o.x < cx - 1,
      );
      return row.length ? pick(row, (a, b) => b.x - a.x).el : null;
    }
    if (key === "ArrowDown") {
      const below = others.filter((o) => o.y > cy + 1);
      return below.length
        ? pick(
            below,
            (a, b) => Math.abs(a.x - cx) - Math.abs(b.x - cx) || a.y - b.y,
          ).el
        : null;
    }
    const above = others.filter((o) => o.y < cy - 1);
    return above.length
      ? pick(
          above,
          (a, b) => Math.abs(a.x - cx) - Math.abs(b.x - cx) || b.y - a.y,
        ).el
      : null;
  }

  if (strategy === "direction") {
    if (key === "ArrowRight") {
      const right = others.filter((o) => o.x > cx + 1);
      return right.length
        ? pick(
            right,
            (a, b) => Math.abs(a.y - cy) - Math.abs(b.y - cy) || a.x - b.x,
          ).el
        : null;
    }
    if (key === "ArrowLeft") {
      const left = others.filter((o) => o.x < cx - 1);
      return left.length
        ? pick(
            left,
            (a, b) => Math.abs(a.y - cy) - Math.abs(b.y - cy) || b.x - a.x,
          ).el
        : null;
    }
    if (key === "ArrowDown") {
      const below = others.filter((o) => o.y > cy + 1);
      return below.length
        ? pick(
            below,
            (a, b) => Math.abs(a.x - cx) - Math.abs(b.x - cx) || a.y - b.y,
          ).el
        : null;
    }
    const above = others.filter((o) => o.y < cy - 1);
    return above.length
      ? pick(
          above,
          (a, b) => Math.abs(a.x - cx) - Math.abs(b.x - cx) || b.y - a.y,
        ).el
      : null;
  }

  if (key === "ArrowRight") {
    const row = others.filter((o) => Math.abs(o.y - cy) <= eps && o.x > cx + 1);
    return row.length
      ? pick(row, (a, b) => a.x - b.x).el
      : pick(others, (a, b) => a.y - b.y || a.x - b.x).el;
  }
  if (key === "ArrowLeft") {
    const row = others.filter((o) => Math.abs(o.y - cy) <= eps && o.x < cx - 1);
    return row.length
      ? pick(row, (a, b) => b.x - a.x).el
      : pick(others, (a, b) => b.y - a.y || b.x - a.x).el;
  }
  if (key === "ArrowDown") {
    const below = others.filter((o) => o.y > cy + 1);
    return below.length
      ? pick(
          below,
          (a, b) => Math.abs(a.x - cx) - Math.abs(b.x - cx) || a.y - b.y,
        ).el
      : pick(
          others,
          (a, b) => a.y - b.y || Math.abs(a.x - cx) - Math.abs(b.x - cx),
        ).el;
  }
  const above = others.filter((o) => o.y < cy - 1);
  return above.length
    ? pick(
        above,
        (a, b) => Math.abs(a.x - cx) - Math.abs(b.x - cx) || b.y - a.y,
      ).el
    : pick(
        others,
        (a, b) => b.y - a.y || Math.abs(a.x - cx) - Math.abs(b.x - cx),
      ).el;
}

function setupKeyboardShortcuts() {
  const listener = (e) => {
    const activeElement = document.activeElement;
    const inInput =
      activeElement &&
      (activeElement.tagName === "INPUT" ||
        activeElement.tagName === "TEXTAREA" ||
        activeElement.isContentEditable);
    if (inInput) return;

    if (
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      (e.key === "ArrowUp" ||
        e.key === "ArrowDown" ||
        e.key === "ArrowLeft" ||
        e.key === "ArrowRight" ||
        e.key === "Home" ||
        e.key === "End")
    ) {
      if (activeElement.tagName === "SELECT") return;

      const tabStrip = activeElement.closest("#tab-strip");
      if (tabStrip) {
        const tabEls = Array.from(tabStrip.querySelectorAll(".tab"));
        const idx = tabEls.indexOf(activeElement);
        if (idx !== -1) {
          e.preventDefault();
          let nextIdx = idx;
          if (e.key === "ArrowRight" || e.key === "ArrowDown")
            nextIdx = (idx + 1) % tabEls.length;
          else if (e.key === "ArrowLeft" || e.key === "ArrowUp")
            nextIdx = (idx - 1 + tabEls.length) % tabEls.length;
          else if (e.key === "Home") nextIdx = 0;
          else if (e.key === "End") nextIdx = tabEls.length - 1;
          switchTab(tabs[nextIdx].id);
          const focused = document.querySelector(".tab.active");
          if (focused) focused.focus();
          return;
        }
      }

      const container = activeElement.closest(
        ".flex.nav, .sidebar, .settings-tabs, .theme-grid, .theme-list, .server-list, .wallpaper-grid, [data-arrow-nav]",
      );
      const next =
        (container && arrowNavMove(container, activeElement, e.key, "strict")) ||
        arrowNavMove(document, activeElement, e.key, "direction") ||
        (container && arrowNavMove(container, activeElement, e.key, "wrap"));
      if (next) {
        e.preventDefault();
        next.focus();
      }
      return;
    }

    if (
      e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      /^[1-9]$/.test(e.key)
    ) {
      e.preventDefault();
      const index = parseInt(e.key, 10) - 1;
      const tab = tabs[index];
      if (tab) switchTab(tab.id);
      return;
    }

    if (e.ctrlKey && e.key === "l") {
      e.preventDefault();
      document.getElementById("address-bar").focus();
      document.getElementById("address-bar").select();
      return;
    }

    if (e.ctrlKey && e.key === "t") {
      e.preventDefault();
      createTab(true);
      return;
    }

    if (e.ctrlKey && e.key === "w") {
      e.preventDefault();
      const tab = getActiveTab();
      if (tab) closeTab(tab.id);
      return;
    }

    if (e.ctrlKey && e.shiftKey && e.key === "T") {
      e.preventDefault();
      reopenLastClosedTab();
      return;
    }

    if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
      const panicKey = (localStorage.getItem("panicKey") || "p").toLowerCase();
      if (e.key.toLowerCase() === panicKey) {
        e.preventDefault();
        window.location.replace("https://google.com");
        return;
      }
    }
  };

  document.addEventListener("keydown", listener);
}

function reopenLastClosedTab() {
  if (closedTabs.length === 0) return;
  const closed = closedTabs.pop();
  createTab(true);
  const tab = getActiveTab();
  if (tab) handleSubmit(closed.url);
}

function openTabContextMenu(tab, e) {
  e.preventDefault();
  closePanel();
  const menu = document.createElement("div");
  menu.className = "ctx-menu";
  menu.style.cssText =
    "position:fixed;top:" +
    e.clientY +
    "px;left:" +
    e.clientX +
    "px;background:var(--surface);border:1px solid var(--border);border-radius:var(--radius-md);padding:4px 0;min-width:180px;z-index:10000;box-shadow:var(--shadow-lg);";
  menu.innerHTML = `
          <div class="ctx-menu-item" data-action="new-tab" style="padding:8px 16px;cursor:pointer;color:var(--text);font-size:12px;display:flex;align-items:center;gap:8px;"><i class="fa-solid fa-plus" style="width:16px;opacity:0.6;"></i> New Tab</div>
          <div class="ctx-menu-item" data-action="reload" style="padding:8px 16px;cursor:pointer;color:var(--text);font-size:12px;display:flex;align-items:center;gap:8px;"><i class="fa-solid fa-sync-alt" style="width:16px;opacity:0.6;"></i> Reload</div>
          <div class="ctx-menu-item" data-action="duplicate" style="padding:8px 16px;cursor:pointer;color:var(--text);font-size:12px;display:flex;align-items:center;gap:8px;"><i class="fa-solid fa-copy" style="width:16px;opacity:0.6;"></i> Duplicate Tab</div>
          <div class="ctx-menu-sep" style="height:1px;background:var(--border);margin:4px 0;"></div>
          <div class="ctx-menu-item" data-action="close-tab" style="padding:8px 16px;cursor:pointer;color:var(--text);font-size:12px;display:flex;align-items:center;gap:8px;"><i class="fa-solid fa-times-circle" style="width:16px;opacity:0.6;"></i> Close Tab</div>
          <div class="ctx-menu-sep" style="height:1px;background:var(--border);margin:4px 0;"></div>
          <div class="ctx-menu-item" data-action="reopen-closed" style="padding:8px 16px;cursor:pointer;color:var(--text);font-size:12px;display:flex;align-items:center;gap:8px;"><i class="fa-solid fa-undo" style="width:16px;opacity:0.6;"></i> Reopen Closed Tab${closedTabs.length ? ` (${closedTabs.length})` : ""}</div>
        `;

  menu.querySelectorAll(".ctx-menu-item").forEach((item) => {
    item.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const action = item.dataset.action;
      if (action === "new-tab") createTab(true);
      else if (action === "reload") tab.frame.reload();
      else if (action === "duplicate") {
        createTab(true);
        const newTab = getActiveTab();
        if (newTab && tab.url) handleSubmit(tab.url);
      } else if (action === "close-tab") closeTab(tab.id);
      else if (action === "reopen-closed") reopenLastClosedTab();
      closePanel();
    });
    item.addEventListener(
      "mouseenter",
      () => (item.style.background = "var(--surface-hover)"),
    );
    item.addEventListener("mouseleave", () => (item.style.background = ""));
  });

  document.body.appendChild(menu);

  const close = (ev) => {
    if (!menu.contains(ev.target)) {
      menu.remove();
      document.removeEventListener("click", close);
    }
  };
  setTimeout(() => document.addEventListener("click", close), 0);
}

const originalCloseTab = closeTab;
closeTab = function (tabId) {
  const idx = tabs.findIndex((t) => t.id === tabId);
  if (idx === -1) return;
  const tab = tabs[idx];
  closedTabs.push({ url: tab.url, title: tab.title });
  if (closedTabs.length > 20) closedTabs.shift();
  originalCloseTab(tabId);
};

setupKeyboardShortcuts();

let announcePage = 0;

const announceTitles = [
  "🚀 Major Update",
  "🎵 Music Update",
  "🎬 Movies Update",
  "⚡ App Enhancements",
  "❤️ Thank You",
];

const announceTexts = [
  `🚀 MAJOR UPDATE

🎮 Add 7000+ games sources
🖼️ Add custom background wallpapers
🕵️ Add site disguise
🎭 Add tab cloaking`,

  `🎵 MUSIC UPDATE

🎧 Music is now powered by Shittify
😈 Rebranded as "Penguins Music"
📼 App icon swapped to shittify.webp
🎬 Movie-intro style loading splash`,

  `🎬 MOVIES UPDATE

🍿 Movies are now powered by Aether.bar
🎥 Streamed through the proxy
🔖 Tabs show "Penguins Movies"
🐧 No real site names leak anywhere`,

  `⚡ APP ENHANCEMENTS

🐧 penguin:// protocol hides real URLs
✨ GSAP animations across the whole app
🖌️ Brand-new intro loading screen
⚡ Faster, cleaner browsing`,

  `Thanks for supporting Penguin's Game!

More updates coming soon.
Stay tuned! 🐧`,
];

function announceShow(page) {
  const overlay = document.getElementById("announceOverlay");
  overlay.classList.add("show");
  animateAnnounceIn();
  announceRenderPage(page);
}

function announceRenderPage(page) {
  const title = document.getElementById("announceTitle");
  const text = document.getElementById("announceText");
  const counter = document.getElementById("announceCounter");
  if (!title || !text || !counter) return;
  counter.textContent = `Page ${page + 1} / ${announceTitles.length}`;
  const setText = () => {
    title.textContent = announceTitles[page];
    text.textContent = announceTexts[page];
  };
  if (gsapAvailable()) {
    try {
      gsap.to([title, text], {
        opacity: 0,
        y: -8,
        duration: 0.15,
        ease: "power1.in",
        onComplete: () => {
          setText();
          gsap.to([title, text], {
            opacity: 1,
            y: 0,
            duration: 0.3,
            ease: "power2.out",
          });
        },
      });
      return;
    } catch (e) {}
  }
  setText();
}

function announceNext() {
  if (announcePage < announceTitles.length - 1) {
    announcePage++;
    announceRenderPage(announcePage);
  }
}

function announcePrev() {
  if (announcePage > 0) {
    announcePage--;
    announceRenderPage(announcePage);
  }
}

function announceClose() {
  document.getElementById("announceOverlay").classList.remove("show");
}

if (!localStorage.getItem("announceSeen")) {
  document.addEventListener("DOMContentLoaded", () => {
    setTimeout(() => {
      announceShow(0);
      localStorage.setItem("announceSeen", "true");
    }, 800);
  });
}

function toggleBookmark() {
  const tab = getActiveTab();
  if (!tab || !tab.url || tab.url === "NT.html" || tab.url === "") return;

  const existingIndex = bookmarks.findIndex((b) => b.url === tab.url);
  if (existingIndex !== -1) {
    bookmarks.splice(existingIndex, 1);
  } else {
    bookmarks.push({ name: tab.title || tab.url, url: tab.url });
  }
  saveBookmarks();
  updateStarButton();
}

function updateStarButton() {
  const starBtn = document.getElementById("star-btn");
  if (!starBtn) return;
  const tab = getActiveTab();
  if (!tab || !tab.url) {
    starBtn.style.color = "var(--text-muted)";
    return;
  }
  const isBookmarked = bookmarks.some((b) => b.url === tab.url);
  starBtn.style.color = isBookmarked ? "var(--accent)" : "var(--text-muted)";
}

const originalSwitchTab = switchTab;
switchTab = function (tabId) {
  originalSwitchTab(tabId);
  updateStarButton();
};
(function () {
  window.CLOAKS = {
    drive: {
      title: "Google Drive",
      icon: "https://ssl.gstatic.com/docs/doclist/images/drive_2022q3_32dp.png",
    },
    khanacademy: {
      title: "Khan Academy",
      icon: "https://cdn.jsdelivr.net/gh/simple-icons/simple-icons/icons/khanacademy.svg",
    },
    quizlet: {
      title: "Quizlet",
      icon: "https://cdn.jsdelivr.net/gh/simple-icons/simple-icons/icons/quizlet.svg",
    },
    penguin: {
      title: "Penguin",
      icon: "logo.webp",
    },
  };

  window.DEFAULT_CLOAK = {
    title: "Google Drive",
    icon: "https://ssl.gstatic.com/docs/doclist/images/drive_2022q3_32dp.png",
  };

  function setFavicon(href) {
    var link =
      document.querySelector("link[rel='icon']") ||
      document.querySelector("link[rel='shortcut icon']");
    if (!link) {
      link = document.createElement("link");
      link.rel = "icon";
      document.head.appendChild(link);
    }
    link.href = href;
  }

  function setFaviconFromBlob(blob) {
    setFavicon(URL.createObjectURL(blob));
  }

  function applyTabCloak() {
    try {
      var saved = localStorage.getItem("tabCloak");
      if (!saved) return;
      var data = JSON.parse(saved);
      if (!data || !data.title) return;
      document.title = data.title;
      if (data.iconKind === "upload") {
        BgDB.get("cloak-icon").then(function (blob) {
          if (blob) setFaviconFromBlob(blob);
        });
      } else if (data.icon) {
        setFavicon(data.icon);
      }
    } catch (e) {}
  }

  applyTabCloak();

  window.applyCloakSelection = function (key, customTitle) {
    var preset = window.CLOAKS[key] || window.DEFAULT_CLOAK;
    var title = customTitle || preset.title;
    document.title = title;
    setFavicon(preset.icon);
    BgDB.del("cloak-icon").catch(function () {});
    localStorage.setItem(
      "tabCloak",
      JSON.stringify({
        key: key,
        title: title,
        iconKind: "url",
        icon: preset.icon,
      }),
    );
  };

  window.applyCloakCustom = function () {
    var input = document.getElementById("cloak-title-input");
    var iconInput = document.getElementById("cloak-icon-input");
    var fileInput = document.getElementById("cloak-icon-file");
    if (!input) return;
    var val = input.value.trim();
    if (!val) return;
    var iconUrl = iconInput ? iconInput.value.trim() : "";
    var file = fileInput && fileInput.files && fileInput.files[0];
    var key = "custom";
    document.title = val;

    if (file) {
      var saved = { key: key, title: val, iconKind: "upload", icon: "" };
      BgDB.put("cloak-icon", file)
        .then(function () {
          setFaviconFromBlob(file);
          localStorage.setItem("tabCloak", JSON.stringify(saved));
        })
        .catch(function (e) {
          console.error("Failed to save favicon:", e);
        });
    } else if (iconUrl) {
      setFavicon(iconUrl);
      BgDB.del("cloak-icon").catch(function () {});
      localStorage.setItem(
        "tabCloak",
        JSON.stringify({
          key: key,
          title: val,
          iconKind: "url",
          icon: iconUrl,
        }),
      );
    } else {
      var icon =
        "https://ssl.gstatic.com/docs/doclist/images/drive_2022q3_32dp.png";
      setFavicon(icon);
      BgDB.del("cloak-icon").catch(function () {});
      localStorage.setItem(
        "tabCloak",
        JSON.stringify({
          key: key,
          title: val,
          iconKind: "url",
          icon: icon,
        }),
      );
    }

    if (iconInput) iconInput.value = "";
    if (fileInput) fileInput.value = "";
    input.value = "";
  };

  window.applyCloakIconFromFile = function () {
    var fileInput = document.getElementById("cloak-icon-file");
    var titleInput = document.getElementById("cloak-title-input");
    var iconInput = document.getElementById("cloak-icon-input");
    if (!fileInput || !fileInput.files || !fileInput.files[0]) return;
    var file = fileInput.files[0];

    var saved = JSON.parse(localStorage.getItem("tabCloak") || "null");
    var title =
      (titleInput && titleInput.value.trim()) ||
      (saved && saved.title) ||
      document.title;
    var key = "custom";

    document.title = title;
    var payload = { key: key, title: title, iconKind: "upload", icon: "" };
    BgDB.put("cloak-icon", file)
      .then(function () {
        setFaviconFromBlob(file);
        localStorage.setItem("tabCloak", JSON.stringify(payload));
      })
      .catch(function (e) {
        console.error("Failed to save favicon:", e);
      });

    if (titleInput) titleInput.value = "";
    if (iconInput) iconInput.value = "";
    fileInput.value = "";
  };

  window.applyCloakIconUrl = function () {
    var iconInput = document.getElementById("cloak-icon-input");
    var titleInput = document.getElementById("cloak-title-input");
    var fileInput = document.getElementById("cloak-icon-file");
    if (!iconInput) return;
    var iconUrl = iconInput.value.trim();
    if (!iconUrl) return;

    var saved = JSON.parse(localStorage.getItem("tabCloak") || "null");
    var title =
      (titleInput && titleInput.value.trim()) ||
      (saved && saved.title) ||
      document.title;
    var key = "custom";

    document.title = title;
    setFavicon(iconUrl);
    BgDB.del("cloak-icon").catch(function () {});
    localStorage.setItem(
      "tabCloak",
      JSON.stringify({ key: key, title: title, iconKind: "url", icon: iconUrl }),
    );

    if (titleInput) titleInput.value = "";
    iconInput.value = "";
    if (fileInput) fileInput.value = "";
  };
})();
