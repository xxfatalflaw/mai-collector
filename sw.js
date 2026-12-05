/* mAI collector service worker — offline app shell.
   This file lives beside the app page (repo root, next to
   mai-collector.html) so its scope covers the page — a worker under
   assets/ could only control pages inside assets/ and Chrome would
   never offer the install prompt. All paths below are relative to
   this file. Navigations are network-first so a new version shows
   up as soon as it is published; the cache is only the offline
   fallback. Collection data lives in the page's own storage and is
   never cached here. The one exception is background prices: the
   worker can pull fresh prices while the app is closed (see the
   bottom of this file) and stashes them in IndexedDB for the page
   to adopt — it cannot write the page's own storage. Price refresh
   never shows notifications; mAI pings push notifications are a
   separate feature handled at the bottom of this file. */
var CACHE = 'mai-collector-shell-v4';
var SHELL = [
  './',
  './index.html',
  './mai-collector.html',
  './manifest.json',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/icon-maskable-512.png',
  './assets/apple-touch-icon.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (cache) {
      // Cache each shell file on its own so one missing path can't
      // fail the whole install.
      return Promise.all(SHELL.map(function (url) {
        return cache.add(url).catch(function () { /* optional entry */ });
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        return key === CACHE ? null : caches.delete(key);
      }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);

  // Page loads: freshest copy wins, cache is the offline fallback.
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then(function (res) {
        var copy = res.clone();
        caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
        return res;
      }).catch(function () {
        return caches.match(req).then(function (hit) {
          return hit || caches.match('./').then(function (root) {
            return root || caches.match('./index.html').then(function (idx) {
              return idx || caches.match('./mai-collector.html');
            });
          });
        });
      })
    );
    return;
  }

  // Same-origin files (icons, manifest): serve from cache, refresh
  // in the background. Everything cross-origin (prices, card images,
  // fonts) goes straight to the network untouched.
  if (url.origin === self.location.origin) {
    event.respondWith(
      caches.match(req).then(function (hit) {
        var refresh = fetch(req).then(function (res) {
          if (res && res.ok) {
            var copy = res.clone();
            caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
          }
          return res;
        }).catch(function () { return hit; });
        return hit || refresh;
      })
    );
  }
});

/* ---------- Background price refresh (best effort) ----------
   The page hands this worker the list of tracked sets (the
   'mai-price-targets' message below) and the worker keeps it in
   IndexedDB. On background sync / periodic sync — Chrome, an
   installed PWA, and only where the browser grants it — the worker
   pulls fresh prices for those sets (staggered, through the same
   CORS-proxy chain the page uses, since tcgcsv sends no CORS
   header) and stashes them in IndexedDB as 'pending'. A service
   worker cannot read or write the page's localStorage /
   sessionStorage, so it cannot push prices into the collection
   itself: the page adopts the pending prices (prices only) on its
   next launch or foreground return, or immediately if it is open
   (the 'mai-prices-updated' message). No notification is ever
   shown for prices. If sync never fires, nothing is lost — the
   page's own launch / foreground / set-open daily check still
   pulls the same prices. */
var PRICE_TAG = 'mai-price-refresh';
var PRICE_DB = 'mai-collector-prices';

function swIdbOpen() {
  return new Promise(function (res) {
    try {
      var rq = indexedDB.open(PRICE_DB, 1);
      rq.onupgradeneeded = function () { try { rq.result.createObjectStore('kv'); } catch (e) {} };
      rq.onsuccess = function () { res(rq.result); };
      rq.onerror = function () { res(null); };
    } catch (e) { res(null); }
  });
}
function swIdbGet(key) {
  return swIdbOpen().then(function (db) {
    if (!db) return null;
    return new Promise(function (res) {
      try {
        var rq = db.transaction('kv', 'readonly').objectStore('kv').get(key);
        rq.onsuccess = function () { res(rq.result || null); };
        rq.onerror = function () { res(null); };
      } catch (e) { res(null); }
    });
  });
}
function swIdbSet(key, val) {
  return swIdbOpen().then(function (db) {
    if (!db) return false;
    return new Promise(function (res) {
      try {
        var rq = db.transaction('kv', 'readwrite').objectStore('kv').put(val, key);
        rq.onsuccess = function () { res(true); };
        rq.onerror = function () { res(false); };
      } catch (e) { res(false); }
    });
  });
}
function swStripJina(text) {
  var marker = 'Markdown Content:';
  var i = text.indexOf(marker);
  if (i === -1) return text;
  return text.slice(i + marker.length).replace(/^\s+/, '');
}
function swFetchText(url, ms) {
  var ctl = new AbortController();
  var timer = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, ms);
  return fetch(url, { signal: ctl.signal }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.text();
  }).then(function (t) { clearTimeout(timer); return t; }, function (e) { clearTimeout(timer); throw e; });
}
async function swTcgText(url, validate) {
  var jina = function () { return swFetchText('https://r.jina.ai/' + url, 10000).then(swStripJina); };
  var tries = [
    jina,
    function () { return swFetchText('https://api.allorigins.win/raw?url=' + encodeURIComponent(url), 10000); },
    function () { return swFetchText('https://api.codetabs.com/v1/proxy?quest=' + encodeURIComponent(url), 10000); },
    function () { return new Promise(function (res) { setTimeout(res, 1500); }).then(jina); },
    function () { return swFetchText(url, 10000); }
  ];
  var lastErr = null;
  for (var a = 0; a < tries.length; a++) {
    try {
      var text = await tries[a]();
      if (!text || !text.trim()) throw new Error('Empty response');
      if (validate && !validate(text)) throw new Error('Unexpected response format');
      return text;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('network error');
}
function swParseCSV(text) {
  var rows = []; var row = [], field = '', inQ = false, i = 0;
  function pf() { row.push(field); field = ''; }
  function pr() { pf(); rows.push(row); row = []; }
  while (i < text.length) {
    var ch = text[i];
    if (inQ) { if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i += 2; continue; } inQ = false; i++; continue; } field += ch; i++; continue; }
    if (ch === '"') { inQ = true; i++; continue; }
    if (ch === ',') { pf(); i++; continue; }
    if (ch === '\n') { pr(); i++; continue; }
    if (ch === '\r') { i++; continue; }
    field += ch; i++;
  }
  if (field.length || row.length) pr();
  if (!rows.length) return [];
  var head = rows[0];
  return rows.slice(1).filter(function (r) { return r.length > 1 || (r[0] && r[0].trim()); }).map(function (r) {
    var o = {}; head.forEach(function (h, idx) { o[h] = r[idx] || ''; }); return o;
  });
}
function swParseProducts(t) {
  var rows = swParseCSV(t);
  var products = rows.filter(function (r) { return r.productId && r.name; }).map(function (r) {
    return { productId: r.productId, name: r.name, cleanName: r.cleanName || '', imageUrl: r.imageUrl || '', marketPrice: parseFloat(r.marketPrice) || parseFloat(r.midPrice) || 0, subType: r.subTypeName || '', rarity: r.extRarity || '', number: r.extNumber || '', power: r.extPower || '', cost: r.extCost || '', traits: r.extCharacterTraits || '' };
  });
  products.sort(function (a, b) {
    var na = a.number || 'ZZZZ', nb = b.number || 'ZZZZ';
    return na.localeCompare(nb, undefined, { numeric: true }) || a.name.localeCompare(b.name);
  });
  return products;
}
function swPricesStale(ts) {
  if (!ts) return true;
  var now = new Date(), then = new Date(ts);
  if (then.getFullYear() !== now.getFullYear() || then.getMonth() !== now.getMonth() || then.getDate() !== now.getDate()) return true;
  return (Date.now() - ts) > 24 * 60 * 60 * 1000;
}
async function swRefreshPrices() {
  var targets = await swIdbGet('targets');
  var pricesAt = await swIdbGet('pricesAt') || 0;
  if (!targets || !targets.length) return;
  if (!swPricesStale(pricesAt)) return;
  var sets = [];
  for (var i = 0; i < targets.length; i++) {
    var t = targets[i];
    if (i > 0) await new Promise(function (r) { setTimeout(r, 650); }); // staggered, same as the page
    try {
      var txt = await swTcgText('https://tcgcsv.com/tcgplayer/' + t.catId + '/' + t.groupId + '/ProductsAndPrices.csv', function (x) { return x.split('\n', 1)[0].indexOf('productId') > -1; });
      sets.push({ key: t.key, catId: t.catId, groupId: t.groupId, products: swParseProducts(txt) });
    } catch (e) { /* a failed set is skipped — the page keeps its last good prices for it */ }
  }
  if (!sets.length) return;
  var at = Date.now();
  await swIdbSet('pending', { at: at, sets: sets });
  await swIdbSet('pricesAt', at);
  var cls = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
  cls.forEach(function (c) { try { c.postMessage({ type: 'mai-prices-updated' }); } catch (e) {} });
}
self.addEventListener('sync', function (event) {
  if (event.tag === PRICE_TAG) event.waitUntil(swRefreshPrices());
});
self.addEventListener('periodicsync', function (event) {
  if (event.tag === PRICE_TAG) event.waitUntil(swRefreshPrices());
});
self.addEventListener('message', function (event) {
  var d = event.data || {};
  if (d.type === 'mai-price-targets') {
    event.waitUntil(Promise.all([swIdbSet('targets', d.targets || []), swIdbSet('pricesAt', d.pricesAt || 0)]));
  }
});

/* ---------- mAI pings (Firebase Cloud Messaging) ----------
   The same worker also receives push for mAI pings, via the
   Firebase compat SDK loaded below. The config values are public
   client values (same ones the page uses). The sender Worker sends
   notification messages, which the browser displays on its own in
   the background; the handler here only displays data-only
   messages itself, so nothing ever shows twice. A tapped ping is
   stashed in the 'mai-pings-db' IndexedDB inbox (a worker cannot
   write the page's localStorage) and the page files it into the
   in-app ping history on its next open / foreground. If the
   Firebase scripts can't load (offline first install), everything
   above — shell cache and price sync — keeps working untouched. */
try {
  importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js');
  importScripts('https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js');
  if (typeof firebase !== 'undefined' && firebase.messaging) {
    if (!firebase.apps || !firebase.apps.length) {
      firebase.initializeApp({
        apiKey: 'AIzaSyBWePP76QLpQnQJ-1HdWxsqDwHKWVFwDkY',
        authDomain: 'mai-collector.firebaseapp.com',
        projectId: 'mai-collector',
        storageBucket: 'mai-collector.firebasestorage.app',
        messagingSenderId: '192419768162',
        appId: '1:192419768162:web:7857386bad3a7ee611ee3b'
      });
    }
    var maiMessaging = firebase.messaging();
    maiMessaging.onBackgroundMessage(function (payload) {
      // Notification messages are displayed by the browser/FCM
      // automatically — only data-only payloads need a manual show.
      if (payload && payload.notification) return;
      var d = (payload && payload.data) || {};
      return self.registration.showNotification(d.title || 'mAI pings', {
        body: d.body || '',
        icon: './assets/icon-192.png',
        badge: './assets/icon-192.png',
        data: { topic: d.topic || '', url: d.url || '' }
      });
    });
  }
} catch (e) { /* pings unavailable in this worker — prices/shell unaffected */ }

var PING_DB = 'mai-pings-db';
function pingIdbOpen() {
  return new Promise(function (res) {
    try {
      var rq = indexedDB.open(PING_DB, 1);
      rq.onupgradeneeded = function () { try { rq.result.createObjectStore('kv'); } catch (e) {} };
      rq.onsuccess = function () { res(rq.result); };
      rq.onerror = function () { res(null); };
    } catch (e) { res(null); }
  });
}
function pingInboxAdd(entry) {
  return pingIdbOpen().then(function (db) {
    if (!db) return false;
    return new Promise(function (res) {
      try {
        var store = db.transaction('kv', 'readwrite').objectStore('kv');
        var get = store.get('inbox');
        get.onsuccess = function () {
          var arr = Array.isArray(get.result) ? get.result : [];
          arr.push(entry);
          var put = store.put(arr.slice(-50), 'inbox');
          put.onsuccess = function () { res(true); };
          put.onerror = function () { res(false); };
        };
        get.onerror = function () { res(false); };
      } catch (e) { res(false); }
    });
  });
}
self.addEventListener('notificationclick', function (event) {
  var n = event.notification;
  var d = n.data || {};
  var entry = {
    title: n.title || 'mAI pings',
    body: n.body || '',
    topic: d.topic || (d.FCM_MSG && d.FCM_MSG.data && d.FCM_MSG.data.topic) || '',
    url: d.url || (d.FCM_MSG && d.FCM_MSG.data && d.FCM_MSG.data.url) || '',
    at: Date.now()
  };
  try { n.close(); } catch (e) {}
  event.waitUntil(
    pingInboxAdd(entry).then(function () {
      return self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then(function (cls) {
        for (var i = 0; i < cls.length; i++) {
          try { cls[i].postMessage({ type: 'mai-ping-click', ping: entry }); } catch (e) {}
          if ('focus' in cls[i]) return cls[i].focus();
        }
        var target = entry.url || './#pings';
        if (self.clients.openWindow) return self.clients.openWindow(target);
        return null;
      });
    })
  );
});
