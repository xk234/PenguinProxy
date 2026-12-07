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
importScripts(
  "https://cdn.jsdelivr.net/npm/@mercuryworkshop/bare-mux/dist/index.js",
);

const { ScramjetServiceWorker } = $scramjetLoadWorker();
const scramjet = new ScramjetServiceWorker({ prefix: basePath + "sjx/" });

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
        const keep = new Set([APP_HTML_CACHE, "penguin-apps"]);
        await Promise.all(
          names.map((n) => (keep.has(n) ? Promise.resolve() : caches.delete(n))),
        );
      } catch {}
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
      // Keep old saved /scramjet/ links working during the route migration.
      // Redirect them to the canonical /sjx/ prefix before Scramjet routing.
      try {
        const requestUrl = new URL(event.request.url);
        const legacyPrefix = basePath + "scramjet/";
        if (requestUrl.pathname.startsWith(legacyPrefix)) {
          requestUrl.pathname =
            basePath + "sjx/" + requestUrl.pathname.slice(legacyPrefix.length);
          return Response.redirect(requestUrl.href, 308);
        }
      } catch (error) {
        console.warn("[Scramjet SW] Legacy route redirect failed:", error);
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
        return await fetch(event.request);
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

let wispConfig = {};
let resolveConfigReady;
const configReadyPromise = new Promise(
  (resolve) => (resolveConfigReady = resolve),
);

const DEFAULT_WISPS = [
  "wss://anura.pro/",
  "wss://hurt-agata-liventcord-api-7072e9a6.koyeb.app/",
  "wss://reeyukiwisp.onrender.com/",
  "wss://wisp.mercurywork.shop/",
  "wss://dash.goip.de/wisp/",
];

let wispPool = [];
let wispIndex = 0;

function dedupeWispUrls(urls) {
  const seen = new Set();
  return (urls || []).filter(
    (u) => u && typeof u === "string" && !seen.has(u) && seen.add(u),
  );
}

function currentWisp() {
  if (!wispPool.length) return null;
  return wispPool[wispIndex % wispPool.length];
}

async function connectWisp(wisp) {
  const connection = new BareMux.BareMuxConnection(basePath + "bareworker.js");
  await connection.setTransport(
    "https://cdn.jsdelivr.net/npm/@mercuryworkshop/epoxy-transport@2.1.28/dist/index.mjs",
    [{ wisp }],
  );
scramjet.client = new BareMux.BareClient();
  return connection;
}

self.addEventListener("message", ({ data }) => {
  if (data.type === "config" && data.wispurl) {
    const urls =
      Array.isArray(data.wispurls) && data.wispurls.length
        ? data.wispurls
        : [data.wispurl];
    wispPool = dedupeWispUrls([...urls, ...DEFAULT_WISPS]);
    wispIndex = 0;
    wispConfig.wispurl = data.wispurl;
    if (resolveConfigReady) {
      resolveConfigReady();
      resolveConfigReady = null;
    }
  }
});

setTimeout(() => {
  if (!wispPool.length && resolveConfigReady) {
    wispPool = dedupeWispUrls(DEFAULT_WISPS);
    wispConfig.wispurl = wispPool[0];
    resolveConfigReady();
    resolveConfigReady = null;
  }
}, 1000);

scramjet.addEventListener("request", async (e) => {
  e.response = (async () => {
    const cacheable = isAppHtmlRequest(e.url, e.method);
    if (cacheable) {
      const cached = await appCacheMatch(e.url);
      if (cached) {
        appCacheRevalidate(e.url);
        return cached;
      }
    }

    if (!scramjet.client) {
      await configReadyPromise;
      const wisp = currentWisp();
      if (!wisp) return new Response("WISP URL missing", { status: 500 });
      await connectWisp(wisp);
    }

    const MAX_RETRIES = Math.max(wispPool.length, 1);
    let lastErr;

    for (let i = 0; i <= MAX_RETRIES; i++) {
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
        if (!isRetryable || i === MAX_RETRIES || e.method !== "GET") break;
        wispIndex++;
        if (wispPool.length > 1) {
          try {
            await connectWisp(currentWisp());
          } catch (e) {}
        }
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
