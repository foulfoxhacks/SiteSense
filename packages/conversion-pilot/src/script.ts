/**
 * The tracking script websites load from SiteSense (GET /api/collect/script.js). Dependency-free,
 * about 2 KB. What it does and does not do (docs/conversions.md):
 * - Sends nothing at all when the browser signals Do Not Track or Global Privacy Control, or is
 *   automated (navigator.webdriver).
 * - Sets no cookies. With data-identity="none" (the default) it stores nothing on the device. With
 *   "session" or "local", which the website owner chooses, it keeps one random id in sessionStorage
 *   or localStorage (renewed after 30 days) so funnels and experiments can link a visitor's events.
 * - Sends the page path only (no query string or fragment) and the referrer's host only.
 * - Reads no device characteristics (no fingerprinting).
 * - Requests use credentials: "omit", so the browser sends no cookies with them.
 *
 * The assignment hash must stay identical to mix32(fnv1a()) in index.ts; a test runs this script and
 * compares.
 */
export const TRACKING_SCRIPT = String.raw`/* SiteSense tracking script. Docs: docs/conversions.md */
(function () {
  "use strict";
  var w = window, d = document, n = navigator, s = d.currentScript;
  if (!s || (w.sitesense && w.sitesense.v)) return;
  var key = s.getAttribute("data-site") || "";
  var mode = s.getAttribute("data-identity") || "none";
  var endpoint = new URL("/api/collect", s.src).href;
  var off = !key || n.doNotTrack === "1" || w.doNotTrack === "1" || n.globalPrivacyControl === true || n.webdriver === true;
  function hash(str) { var h = 0x811c9dc5; for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16; return h >>> 0; }
  function rid() { var a = new Uint8Array(16), x = ""; w.crypto.getRandomValues(a); for (var i = 0; i < a.length; i++) x += (a[i] < 16 ? "0" : "") + a[i].toString(16); return x; }
  var vid = null;
  function visitor() {
    if (vid || off || (mode !== "session" && mode !== "local")) return vid;
    try {
      var store = mode === "local" ? w.localStorage : w.sessionStorage, now = Date.now(), raw = store.getItem("sitesense_vid"), v = raw ? JSON.parse(raw) : null;
      if (!v || typeof v.id !== "string" || (mode === "local" && now - v.t > 2592000000)) { v = { id: rid(), t: now }; store.setItem("sitesense_vid", JSON.stringify(v)); }
      vid = v.id;
    } catch (e) { vid = null; }
    return vid;
  }
  function send(body) {
    if (off) return;
    body.k = key; body.u = w.location.pathname.slice(0, 512);
    var v = visitor(); if (v) body.v = v;
    var data = JSON.stringify(body);
    try { w.fetch(endpoint, { method: "POST", body: data, keepalive: true, mode: "cors", credentials: "omit", headers: { "content-type": "text/plain" } }).catch(function () {}); }
    catch (e) { try { if (n.sendBeacon) n.sendBeacon(endpoint, data); } catch (e2) {} }
  }
  var last = null;
  function pageview() {
    var p = w.location.pathname; if (p === last) return;
    var first = last === null; last = p;
    var b = { t: "pageview" };
    // document.referrer does not change on in-page navigations, so only the first pageview carries it.
    try { if (first && d.referrer) { var r = new URL(d.referrer); if (r.host !== w.location.host) b.r = r.host; } } catch (e) {}
    send(b);
  }
  var api = {
    v: 1,
    track: function (name) { if (typeof name === "string" && name) send({ t: "event", n: name.slice(0, 64) }); },
    variant: function (experiment, variants) {
      if (!variants || !variants.length) return null;
      var id = visitor();
      if (!id) return variants[0];
      var pick = variants[hash(experiment + ":" + id) % variants.length];
      send({ t: "exposure", x: experiment, n: pick });
      return pick;
    }
  };
  w.sitesense = api;
  var push = w.history.pushState;
  w.history.pushState = function () { var r = push.apply(this, arguments); pageview(); return r; };
  w.addEventListener("popstate", pageview);
  d.addEventListener("click", function (e) {
    var t = e.target, el = t && t.closest ? t.closest("[data-sitesense-event]") : null;
    if (el) api.track(el.getAttribute("data-sitesense-event"));
  }, true);
  pageview();
})();
`;
