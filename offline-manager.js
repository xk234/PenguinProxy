(() => {
  const DB_NAME = "penguin-offline-library";
  const DB_VERSION = 2;
  const $ = (id) => document.getElementById(id);
  const escapeHtml = (value) => String(value || "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  function openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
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
  async function listPages() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const request = db.transaction("pages", "readonly").objectStore("pages").getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error);
    });
  }
  async function deletePage(id) {
    const registration = await navigator.serviceWorker.ready;
    const worker = navigator.serviceWorker.controller || registration.active;
    if (!worker) throw new Error("Offline service worker is not active.");
    const channel = new MessageChannel();
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Delete timed out.")), 8000);
      channel.port1.onmessage = (event) => { clearTimeout(timer); event.data && event.data.ok ? resolve() : reject(new Error(event.data && event.data.error || "Delete failed")); };
    });
    worker.postMessage({ type: "penguin-offline-delete", id }, [channel.port2]);
    return result;
  }
  function render(pages) {
    const root = $("pages");
    if (!pages.length) {
      root.innerHTML = '<div class="empty">No offline pages yet. Capture a page from the browser to add it here.</div>';
      $("status").textContent = "0 saved pages";
      return;
    }
    pages.sort((a,b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt));
    $("status").textContent = pages.length + " saved page" + (pages.length === 1 ? "" : "s") + " · stored on this device";
    root.innerHTML = pages.map((page) => {
      const openUrl = "penguin.html#" + encodeURIComponent(page.url);
      return '<article class="item"><div class="info"><div class="name">' + escapeHtml(page.title) + (page.active ? ' <span style="color:#e6b84e;font-size:12px">· capturing</span>' : '') + '</div><div class="url">' + escapeHtml(page.url) + '</div><div class="meta">' + (page.resources || 0) + ' resources · saved ' + new Date(page.createdAt).toLocaleString() + '</div></div><div class="actions"><a class="open" href="' + escapeHtml(openUrl) + '">Open offline</a><button data-delete="' + escapeHtml(page.id) + '">Delete</button></div></article>';
    }).join("");
    root.querySelectorAll("[data-delete]").forEach((button) => button.addEventListener("click", async () => {
      button.disabled = true;
      try { await deletePage(button.dataset.delete); await refresh(); }
      catch (error) { $("status").textContent = error.message || String(error); button.disabled = false; }
    }));
  }
  async function refresh() {
    try { render(await listPages()); }
    catch (error) { $("status").textContent = "Could not read the offline library: " + (error.message || error); }
  }
  $("refresh").addEventListener("click", refresh);
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js", { scope: "./", updateViaCache: "none" }).catch(() => {});
  refresh();
})();