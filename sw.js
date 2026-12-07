const PENGUIN_SHELL_CACHE = "penguin-pwa-shell-v4";
const PENGUIN_OFFLINE_CACHE = "penguin-offline-pages-v1";
const PENGUIN_OFFLINE_DB = "penguin-offline-library";
const PENGUIN_OFFLINE_DB_VERSION = 2;
let PENGUIN_ACTIVE_CAPTURE = undefined;
const PENGUIN_SHELL_FILES = [
  "./", "./index.html", "./penguin.html", "./script.js", "./style.css",
  "./themes.css", "./NT", "./scramjet.all.js", "./scramjet.sync.js", "./scramjet.wasm.wasm",
  "./bareworker.js", "./sw.js", "./manifest.webmanifest", "./icon.svg",
  "./offline.html", "./offline-manager.js", "./logo.webp"
];
function penguinOfflineDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(PENGUIN_OFFLINE_DB, PENGUIN_OFFLINE_DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      const store = db.objectStoreNames.contains("pages")
        ? request.transaction.objectStore("pages")
        : db.createObjectStore("pages", { keyPath: "id" });
      if (!store.indexNames.contains("byUrl")) store.createIndex("byUrl", "url", { unique: false });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function penguinOfflineAllPages() {
  const db = await penguinOfflineDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction("pages", "readonly").objectStore("pages").getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
}
async function penguinOfflinePutPage(page) {
  const db = await penguinOfflineDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction("pages", "readwrite").objectStore("pages").put(page);
    request.onsuccess = resolve;
    request.onerror = () => reject(request.error);
  });
}
async function penguinOfflineGetPage(id) {
  const db = await penguinOfflineDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction("pages", "readonly").objectStore("pages").get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}
function penguinOfflineCanonicalUrl(url) {
  try { const parsed = new URL(url); parsed.hash = ""; return parsed.href; } catch { return String(url || ""); }
}
function penguinOfflineKey(url, pageId) {
  url = penguinOfflineCanonicalUrl(url);
  return new Request(new URL("__penguin_offline_resource__?page=" + encodeURIComponent(pageId) + "&url=" + encodeURIComponent(url), self.registration.scope));
}
async function penguinOfflineCached(url) {
  try {
    const page = await penguinOfflineFindPage(url);
    if (!page) return null;
    return await (await caches.open(PENGUIN_OFFLINE_CACHE)).match(penguinOfflineKey(url, page.id));
  } catch { return null; }
}
async function penguinOfflineFindPage(url) {
  try {
    const db = await penguinOfflineDb();
    return await new Promise((resolve, reject) => {
      const request = db.transaction("pages", "readonly").objectStore("pages").index("byUrl").get(penguinOfflineCanonicalUrl(url));
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  } catch { return null; }
}
async function penguinOfflineActivePage() {
  if (PENGUIN_ACTIVE_CAPTURE !== undefined) return PENGUIN_ACTIVE_CAPTURE;
  try {
    PENGUIN_ACTIVE_CAPTURE = (await penguinOfflineAllPages()).find((page) => page.active) || null;
    return PENGUIN_ACTIVE_CAPTURE;
  } catch { PENGUIN_ACTIVE_CAPTURE = null; return null; }
}
async function penguinOfflineCapture(url, response) {
  try {
    url = penguinOfflineCanonicalUrl(url);
    const page = await penguinOfflineActivePage();
    if (!page || response.status !== 200 || response.type === "opaque") return;
    const type = response.headers.get("content-type") || "";
    if (/^(audio|video)\//i.test(type) || /\.(mp4|m3u8|m4s|webm|mp3|ogg|zip|wasm)(\?|$)/i.test(url)) return;
    const size = Number(response.headers.get("content-length") || 0);
    if (size > 12582912) return;
    const cache = await caches.open(PENGUIN_OFFLINE_CACHE);
    await cache.put(penguinOfflineKey(url, page.id), response.clone());
    if (!page.resourceUrls.includes(url)) {
      page.resourceUrls.push(url);
      page.resources = page.resourceUrls.length;
      page.updatedAt = Date.now();
      await penguinOfflinePutPage(page);
    }
  } catch (error) { console.warn("[Penguin offline] Resource save failed:", error); }
}
self.addEventListener("message", (event) => {
  const data = event.data || {};
  const port = event.ports && event.ports[0];
  const reply = (value) => { try { if (port) port.postMessage(value); } catch {} };
  event.waitUntil((async () => {
    if (data.type === "penguin-offline-start") {
      const pages = await penguinOfflineAllPages();
      for (const old of pages.filter((page) => page.active)) {
        old.active = false;
        await penguinOfflinePutPage(old);
      }
      const page = {
        id: "page-" + Date.now() + "-" + Math.random().toString(36).slice(2, 8),
        url: penguinOfflineCanonicalUrl(data.url),
        title: String(data.title || data.url || "Saved page"),
        createdAt: Date.now(), updatedAt: Date.now(),
        resources: 0, resourceUrls: [], active: true
      };
      await penguinOfflinePutPage(page);
      PENGUIN_ACTIVE_CAPTURE = page;
      reply({ ok: true, page });
    } else if (data.type === "penguin-offline-stop") {
      const page = await penguinOfflineActivePage();
      if (page) { page.active = false; page.updatedAt = Date.now(); await penguinOfflinePutPage(page); }
      PENGUIN_ACTIVE_CAPTURE = null;
      reply({ ok: true });
    } else if (data.type === "penguin-offline-list") {
      reply({ ok: true, pages: await penguinOfflineAllPages() });
    } else if (data.type === "penguin-offline-has-page") {
      const page = await penguinOfflineFindPage(String(data.url || ""));
      reply({ ok: !!page, active: !!(page && page.active) });
    } else if (data.type === "penguin-offline-delete") {
      const page = await penguinOfflineGetPage(String(data.id || ""));
      if (page) {
        if (PENGUIN_ACTIVE_CAPTURE && PENGUIN_ACTIVE_CAPTURE.id === page.id) PENGUIN_ACTIVE_CAPTURE = null;
        const cache = await caches.open(PENGUIN_OFFLINE_CACHE);
        await Promise.all((page.resourceUrls || []).map((url) => cache.delete(penguinOfflineKey(url, page.id))));
        const db = await penguinOfflineDb();
        await new Promise((resolve, reject) => {
          const request = db.transaction("pages", "readwrite").objectStore("pages").delete(page.id);
          request.onsuccess = resolve;
          request.onerror = () => reject(request.error);
        });
      }
      reply({ ok: true });
    }
  })().catch((error) => reply({ ok: false, error: error && error.message || String(error) })));
});
const swPath = self.location.pathname;
const basePath = swPath.substring(0, swPath.lastIndexOf("/") + 1);
self.basePath = self.basePath || basePath;

self.$scramjet = {
  files: {
    wasm: basePath + "scramjet.wasm.wasm",
    sync: basePath + "scramjet.sync.js",
  },
};

importScripts(basePath + "scramjet.all.js");

const { ScramjetServiceWorker } = $scramjetLoadWorker();
const scramjet = new ScramjetServiceWorker({ prefix: basePath + "scramjet/" });

// Scramjet's built-in loadConfig message handler updates this.config, but
// does not rebuild its module-level codec functions. If the worker loaded an
// older config before the page broadcasts a new codec, those functions stay
// stale even though this.config looks current. Force the next fetch to reload
// the persisted config through Scramjet's loadConfig() path, which also
// reinitializes the codec functions used by URL decoding.
self.addEventListener("message", ({ data }) => {
  if (data?.scramjet$type === "loadConfig") {
    scramjet.config = null;
  }
});

try {
  const origAddAll = Cache.prototype.addAll;
  Cache.prototype.addAll = function (requests) {
    return origAddAll.call(this, requests).catch(() =>
      Promise.all(Array.from(requests, (r) => this.add(r).catch(() => null))).then(
        () => undefined,
      ),
    );
  };
} catch {}

self.addEventListener("install", (e) => {
  e.waitUntil(
    (async () => {
      try {
        const names = await caches.keys();
        const keep = new Set([APP_HTML_CACHE, "penguin-apps", PENGUIN_SHELL_CACHE, PENGUIN_OFFLINE_CACHE]);
        await Promise.all(
          names.map((n) => (keep.has(n) ? Promise.resolve() : caches.delete(n))),
        );
      } catch {}
      const shell = await caches.open(PENGUIN_SHELL_CACHE);
      await Promise.all(PENGUIN_SHELL_FILES.map(async (path) => {
        try {
          const request = new Request(new URL(path, self.registration.scope));
          const response = await fetch(request, { cache: "reload" });
          if (response.ok) await shell.put(request, response);
        } catch (error) { console.warn("[Penguin PWA] Precache skipped:", path, error); }
      }));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (e) =>
  e.waitUntil(
    (async () => {
      try {
        await self.clients.claim();
      } catch {}
    })(),
  ),
);

self.addEventListener("fetch", (event) => {
  event.respondWith(
    (async () => {
      if (event.request.method === "GET" && new URL(event.request.url).origin === self.location.origin) {
        try {
          const shell = await caches.open(PENGUIN_SHELL_CACHE);
          const cached = await shell.match(event.request);
          if (cached) return cached;
        } catch {}
      }
      // Cloudflare Pages canonicalizes *.html documents to extensionless URLs.
      // Redirect the legacy path explicitly instead of returning Pages' redirected
      // response from respondWith(), which can fail as ERR_FAILED in Chrome.
      const requestUrl = new URL(event.request.url);
      const legacyNewTabPath = new URL("NT.html", self.registration.scope).pathname;
      const newTabPath = new URL("NT", self.registration.scope).pathname;
      if (event.request.method === "GET" && requestUrl.origin === self.location.origin && requestUrl.pathname === legacyNewTabPath) {
        return Response.redirect(new URL("NT", self.registration.scope).href, 308);
      }
      // Serve the canonical New Tab document directly, without Scramjet/BareMux.
      if (event.request.method === "GET" && requestUrl.origin === self.location.origin && requestUrl.pathname === newTabPath) {
        try {
          const shell = await caches.open(PENGUIN_SHELL_CACHE);
          const cachedNewTab = await shell.match(event.request, { ignoreSearch: true });
          if (cachedNewTab) return cachedNewTab;
          return await fetch(event.request, { redirect: "follow" });
        } catch (error) {
          console.error("[Penguin SW] New Tab document fetch failed:", error);
          return new Response("Penguin New Tab could not be loaded.", {
            status: 503,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          });
        }
      }

      try {
        await scramjet.loadConfig();
      } catch (error) {
        console.error("[Scramjet SW] Could not load config:", error);
        return new Response("PenguinProxy could not initialize Scramjet: " + (error?.message || error), {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }

      if (scramjet.route(event)) {
        try {
          // Await this promise inside the try block so proxy failures are
          // caught here instead of escaping as unhandled fetch rejections.
          return await scramjet.fetch(event);
        } catch (error) {
          console.error("[Scramjet SW] Proxied request failed:", error);
          return new Response("PenguinProxy request failed: " + (error?.message || error), {
            status: 502,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          });
        }
      }

      try {
        return await fetch(event.request, { redirect: "follow" });
      } catch (error) {
        console.error("[Scramjet SW] Direct request failed:", error);
        return new Response("Network request failed: " + (error?.message || error), {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
    })(),
  );
});

scramjet.addEventListener("request", async (e) => {
  e.response = (async () => {
    const offlineCopy = e.method === "GET" ? await penguinOfflineCached(e.url) : null;
    if (offlineCopy) return offlineCopy;
    const cacheable = isAppHtmlRequest(e.url, e.method);
    if (cacheable) {
      const cached = await appCacheMatch(e.url);
      if (cached) {
        appCacheRevalidate(e.url);
        return cached;
      }
    }

    // One retry is enough for a transient failure; Wisp selection is owned by the page.
    let lastErr;

    for (let i = 0; i <= 1; i++) {
      try {
        const response = await scramjet.client.fetch(e.url, {
          method: e.method,
          body: e.body,
          headers: e.requestHeaders,
          credentials: "include",
          mode: e.mode === "cors" ? e.mode : "same-origin",
          cache: e.cache,
          redirect: "manual",
          duplex: "half",
        });
        if (
          cacheable &&
          response.status === 200 &&
          /text\/html/i.test(response.headers.get("content-type") || "")
        ) {
          appCachePut(e.url, response.clone());
        }
        if (e.method === "GET") await penguinOfflineCapture(e.url, response.clone());
        return response;
      } catch (err) {
        lastErr = err;
        const errMsg = String(err?.message || err || "").toLowerCase();
        const isRetryable =
          errMsg.includes("connect") ||
          errMsg.includes("eof") ||
          errMsg.includes("handshake") ||
          errMsg.includes("reset") ||
          errMsg.includes("network");
        if (!isRetryable || i === 1 || e.method !== "GET") break;
        await new Promise((r) => setTimeout(r, 500 * (i + 1)));
      }
    }

    if (cacheable) {
      const stale = await appCacheMatch(e.url);
      if (stale) return stale;
    }

    return new Response("Scramjet Fetch Error: " + lastErr.message, {
      status: 502,
    });
  })();
});

const APP_HTML_CACHE = "penguin-app-html";
const APP_HTML_TTL = 10 * 60 * 1000;
const APP_HTML_HOSTS = ["aether.bar", "hianime.ms"];
const APP_HTML_SKIP_RE =
  /\.(m3u8|m4s|mp4|ts|webm|ogg|oga|mp3|aac|flac|m3u|jpg|jpeg|png|webp|gif|avif|svg|css|js|woff2?|ttf|eot)(\?|$)/i;

const SANDBOX_CLOAK_SCRIPT = `(function(){
            function cloak() {
              try {
                if (!window.__scramjetCloaked) {
                  window.__scramjetCloaked = true;
                  var win = window;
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

async function appInjectCloak(response) {
  try {
    const html = await response.text();
    if (!html || !/<\/head>/i.test(html)) return response;
    const injected = html.replace(
      /<\/head>/i,
      `<script id="scramjet-sandbox-cloak">${SANDBOX_CLOAK_SCRIPT}</script></head>`,
    );
    return new Response(injected, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (e) {
    return response;
  }
}

function isAppHtmlRequest(url, method) {
  if (method !== "GET") return false;
  try {
    const u = new URL(url);
    if (!APP_HTML_HOSTS.includes(u.hostname)) return false;
    return !APP_HTML_SKIP_RE.test(u.pathname);
  } catch {
    return false;
  }
}

async function appCacheOpen() {
  return caches.open(APP_HTML_CACHE);
}

async function appCacheMatch(url) {
  try {
    const cache = await appCacheOpen();
    const res = await cache.match(url);
    if (!res) return null;
    const ts = Number(res.headers.get("x-scramjet-ts")) || 0;
    if (Date.now() - ts > APP_HTML_TTL) return null;
    return res;
  } catch {
    return null;
  }
}

async function appCachePut(url, response) {
  try {
    const cache = await appCacheOpen();
    const headers = new Headers(response.headers);
    headers.set("x-scramjet-ts", String(Date.now()));
    await cache.put(
      url,
      new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      }),
    );
  } catch {}
}

async function appCacheRevalidate(url) {
  try {
    if (!scramjet.client) return;
    const fresh = await scramjet.client.fetch(url, {
      method: "GET",
      credentials: "include",
      mode: "same-origin",
      redirect: "manual",
      duplex: "half",
    });
    if (
      fresh.status === 200 &&
      /text\/html/i.test(fresh.headers.get("content-type") || "")
    ) {
      const cloaked = await appInjectCloak(fresh);
      await appCachePut(url, cloaked);
    }
  } catch {}
}
