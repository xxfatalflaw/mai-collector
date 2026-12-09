/* mAI collXion service worker — offline app shell.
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
   never shows notifications. Squad pings (Push 2.0.1) ride Firebase
   Cloud Messaging: the Firebase compat messaging pieces are
   imported at the bottom of this file (guarded, so a failed import
   can never take the offline shell down with it) and background
   pings surface through onBackgroundMessage. */
var CACHE = 'mai-collector-shell-v101'; // Push 2.7.13 shell bump.
/* Push 2.7.8: the scanner-eyes assets (model + per-game packs,
   ~35MB) and the ONNX runtime live in their OWN runtime cache,
   deliberately separate from the shell cache above. Before this
   push they rode the shell cache, so every shell-version bump
   wiped them at activate and the eyes "re-downloaded" after any
   update — and even a plain reload could re-show download
   progress. This cache's name only changes when the eyes assets
   themselves change, and activate never deletes it. */
var EYES_CACHE = 'mai-collector-eyes-v1';
var SHELL = [
  './',
  './index.html',
  './mai-collector.html',
  './manifest.json',
  './assets/favicon.png',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/icon-maskable-512.png',
  './assets/apple-touch-icon.png',
  './assets/sets/manifest.json',
  './assets/index/manifest.json',
  './assets/index/pokemon.json',
  './assets/index/magic.json',
  './assets/index/yugioh.json',
  './assets/index/onepiece.json',
  './assets/index/lorcana.json',
  './assets/index/digimon.json',
  './assets/index/dragonball-super.json',
  './assets/index/dragonball.json',
  './assets/index/gundam.json',
  './assets/index/flesh-and-blood.json',
  './assets/index/riftbound.json',
  // Push 1.9.1: the OCR engine ships with the app and is precached
  // here, so the scanner's reader (engine + core + English data)
  // loads from this cache on every open — no CDN warm-up wait.
  './assets/ocr/tesseract.min.js',
  './assets/ocr/worker.min.js',
  './assets/ocr/tesseract-core-simd-lstm.wasm.js',
  './assets/ocr/eng.traineddata.gz',
  // Push 1.13.0: the sealed scanner ships with the app too — the
  // ZXing barcode reader (fallback when the browser has no built-in
  // BarcodeDetector) plus the sealed catalog and the UPC seed, so
  // barcode scanning works offline with no CDN round-trip.
  './assets/barcode/zxing.min.js',
  './assets/sealed/catalog.json',
  './assets/sealed/upc-seed.json',
  // Push 1.14.0: PiP's prompt pack ships with the app — the
  // versioned system prompt for bring-your-own brains, available
  // offline like everything else in the shell.
  './assets/pip/prompt-pack.json'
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
    // Push 2.7.9: BEFORE any old cache is deleted, rescue every
    // eyes / ONNX-runtime entry stranded in an older cache into
    // the dedicated eyes cache. The 2.7.7-era worker had no eyes
    // cache, so a user's downloaded eyes rode the old shell
    // cache — the 2.7.8 activate wiped that cache and the eyes
    // "re-downloaded" after the update, percentages and all.
    // Migration runs first, deletion second, so a shell-version
    // bump can never cost the user the ~35MB eyes download.
    caches.open(EYES_CACHE).then(function (eyes) {
      return caches.keys().then(function (keys) {
        return Promise.all(keys.map(function (key) {
          if (key === EYES_CACHE) return null;
          return caches.open(key).then(function (old) {
            return old.keys().then(function (reqs) {
              return Promise.all(reqs.map(function (req) {
                var u = req.url;
                var isEyes = u.indexOf('/assets/scanner-eyes/') > -1 || u.indexOf('/assets/ort/') > -1 || u.indexOf('onnxruntime-web') > -1;
                if (!isEyes) return null;
                return eyes.match(req).then(function (hit) {
                  if (hit) return null;
                  return old.match(req).then(function (res) { return res ? eyes.put(req, res) : null; });
                });
              }));
            });
          }).catch(function () { return null; });
        }));
      });
    }).then(function () {
      return caches.keys().then(function (keys) {
        return Promise.all(keys.map(function (key) {
          // Push 1.9.3: the activation wipe is scoped to THIS app's
          // own caches — other apps sharing the origin keep theirs.
          // Push 2.7.8: the eyes runtime cache is kept across shell
          // bumps — wiping it was the re-download defect.
          return (key === CACHE || key === EYES_CACHE || key.indexOf('mai-collector') !== 0) ? null : caches.delete(key);
        }));
      });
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

  // Same-origin files (icons, manifests, index shards, and — Push
  // 1.4 — the hosted set data under assets/sets/**): serve from
  // cache, refresh in the background (stale-while-revalidate).
  // Hosted set JSONs are NOT pre-cached in the shell (there are
  // ~1800 of them once the daily build lands); they enter this
  // cache on first fetch and are revalidated the same way, and on
  // the page side the parsed products join the durable set cache's
  // LRU / IndexedDB budget. Everything cross-origin (live prices,
  // card images, fonts) goes straight to the network untouched.
  // Push 1.9.1: if the bundled OCR engine ever falls back to the
  // Tesseract CDN build, cache those assets cache-first too, so
  // even the fallback path is instant on repeat opens.
  if (url.hostname === 'cdn.jsdelivr.net' && url.pathname.indexOf('tesseract') > -1) {
    event.respondWith(
      caches.match(req).then(function (hit) {
        if (hit) return hit;
        return fetch(req).then(function (res) {
          if (res && (res.ok || res.type === 'opaque')) {
            var copy = res.clone();
            caches.open(CACHE).then(function (cache) { cache.put(req, copy); });
          }
          return res;
        });
      })
    );
    return;
  }

  // Push 2.7.8: scanner-eyes assets (same-origin, under
  // assets/scanner-eyes/) and the ONNX runtime (jsdelivr) are
  // cache-first from the dedicated EYES_CACHE: a reload serves
  // them straight from cache — no network, no download progress
  // — and only a genuine first download (or an EYES_CACHE name
  // bump, which is how changed eyes assets ship) goes to the
  // network and populates the cache.
  // Push 2.7.9: the ONNX runtime is vendored same-origin under
  // assets/ort/ and rides the same eyes cache; and on a miss in
  // the dedicated cache the worker falls back to ANY existing
  // cache (an older worker may have stored the bytes under the
  // shell cache) — serving the hit and copying it into
  // EYES_CACHE — before ever touching the network.
  var isEyesAsset = (url.origin === self.location.origin && (url.pathname.indexOf('/assets/scanner-eyes/') > -1 || url.pathname.indexOf('/assets/ort/') > -1)) ||
    (url.hostname === 'cdn.jsdelivr.net' && url.pathname.indexOf('onnxruntime-web') > -1);
  if (isEyesAsset) {
    event.respondWith(
      caches.open(EYES_CACHE).then(function (cache) {
        return cache.match(req).then(function (hit) {
          if (hit) return hit;
          return caches.match(req).then(function (anyHit) {
            if (anyHit) {
              var rescued = anyHit.clone();
              cache.put(req, rescued).catch(function () { /* quota — served anyway */ });
              return anyHit;
            }
            return fetch(req).then(function (res) {
              if (res && (res.ok || res.type === 'opaque')) {
                var copy = res.clone();
                cache.put(req, copy).catch(function () { /* quota — eyes still work this session */ });
              }
              return res;
            });
          });
        });
      })
    );
    return;
  }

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
   pulls fresh prices for those sets (staggered; hosted same-origin
   data first, then a direct tcgcsv fetch — never third-party
   proxies) and stashes them in IndexedDB as 'pending'. A service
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
function swFetchText(url, ms, outerSignal) {
  var ctl = new AbortController();
  var timer = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, ms);
  var onOuter = function () { try { ctl.abort(); } catch (e) {} };
  if (outerSignal) {
    if (outerSignal.aborted) onOuter();
    else if (outerSignal.addEventListener) outerSignal.addEventListener('abort', onOuter, { once: true });
  }
  function cleanup() { clearTimeout(timer); if (outerSignal && outerSignal.removeEventListener) outerSignal.removeEventListener('abort', onOuter); }
  return fetch(url, { signal: ctl.signal }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.text();
  }).then(function (t) { cleanup(); return t; }, function (e) { cleanup(); throw e; });
}
function swRouteRace(url, validate, MS, pass) {
  // Direct fetch only — same policy as the page (Push 1.4.11): no
  // third-party CORS proxies, so the tracked-set list in the URLs
  // is never handed to outside proxy operators. tcgcsv's missing
  // CORS header means this usually fails in a browser context;
  // the hosted same-origin set data above is the primary path and
  // a failed direct attempt just keeps the last good prices.
  var tries = [
    { name: 'direct', run: function (s) { return swFetchText(url, MS, s); } }
  ];
  return new Promise(function (resolve, reject) {
    var settled = false, failures = 0, lastErr = null;
    var controllers = tries.map(function () { return new AbortController(); });
    tries.forEach(function (route, i) {
      var started = Date.now();
      route.run(controllers[i].signal).then(function (text) {
        if (!text || !text.trim()) throw new Error('Empty response');
        if (validate && !validate(text)) throw new Error('Unexpected response format');
        if (settled) return;
        settled = true;
        try { console.info('[tcgFetch:sw] route=' + route.name + ' WINNER ms=' + (Date.now() - started) + ' bytes=' + text.length + ' pass=' + pass + ' url=' + url); } catch (e) {}
        tries.forEach(function (other, j) { if (j !== i) { try { console.info('[tcgFetch:sw] route=' + other.name + ' aborted (lost race) pass=' + pass + ' url=' + url); } catch (e) {} try { controllers[j].abort(); } catch (e) {} } });
        resolve(text);
      }).catch(function (e) {
        if (settled) return;
        if (controllers[i].signal.aborted) return;
        lastErr = e; failures++;
        try { console.warn('[tcgFetch:sw] route=' + route.name + ' FAIL ms=' + (Date.now() - started) + ' pass=' + pass + ' url=' + url + ' error=' + String((e && e.message) || e)); } catch (e2) {}
        if (failures >= tries.length) reject(lastErr || new Error('network error'));
      });
    });
  });
}
async function swTcgText(url, validate) {
  var MS = 12000;
  var lastErr = null;
  for (var pass = 1; pass <= 2; pass++) {
    try { return await swRouteRace(url, validate, MS, pass); }
    catch (e) {
      lastErr = e;
      if (pass < 2) await new Promise(function (r) { setTimeout(r, 1200); });
    }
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
/* Push 1.4: the worker tries the hosted same-origin set JSON FIRST
   (the path that survives Tailscale and hostile networks), and
   only falls back to a direct tcgcsv fetch for sets with no
   hosted file. Hosted rows are the builder's compact arrays:
   [productId, subType, name, number, rarity, marketPrice, imageUrl,
   cleanName, power, cost, traits]. */
var SW_HOSTED_SLUGS = { '3': 'pokemon', '1': 'magic', '2': 'yugioh', '68': 'onepiece', '71': 'lorcana', '63': 'digimon', '27': 'dragonball-super', '80': 'dragonball', '86': 'gundam', '62': 'flesh-and-blood', '89': 'riftbound' };
function swFetchHostedSet(catId, groupId) {
  var slug = SW_HOSTED_SLUGS[String(catId)];
  if (!slug) return Promise.resolve(null);
  return fetch('./assets/sets/' + slug + '/' + encodeURIComponent(String(groupId)) + '.json').then(function (r) {
    if (!r.ok) return null;
    return r.json();
  }).then(function (j) {
    if (!j || !Array.isArray(j.rows) || !j.rows.length) return null;
    var products = j.rows.map(function (r) {
      return { productId: r[0], subType: r[1] || '', name: r[2] || '', number: r[3] || '', rarity: r[4] || '', marketPrice: +r[5] || 0, imageUrl: r[6] || '', cleanName: r[7] || '', power: r[8] || '', cost: r[9] || '', traits: r[10] || '' };
    }).filter(function (p) { return p.productId != null && p.name; });
    products.sort(function (a, b) {
      var na = a.number || 'ZZZZ', nb = b.number || 'ZZZZ';
      return na.localeCompare(nb, undefined, { numeric: true }) || a.name.localeCompare(b.name);
    });
    return products.length ? products : null;
  }).catch(function () { return null; });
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
      var hostedProducts = await swFetchHostedSet(t.catId, t.groupId);
      if (hostedProducts) { sets.push({ key: t.key, catId: t.catId, groupId: t.groupId, products: hostedProducts }); continue; }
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

/* Push 2.0.1 (SW v51) — squad pings via Firebase Cloud Messaging.
   The mai-pings Worker sends FCM messages to this device's token
   (topics: sightings / matches / test — squad-generated content
   only). The page passes THIS worker's registration to getToken,
   so the Firebase messaging handler must live here, not in a
   separate firebase-messaging-sw.js. The import is guarded: if
   the CDN is unreachable when this worker evaluates, the offline
   shell below/above is untouched and only background pings wait
   for a later worker update. Foreground pings are the page's job
   (onMessage → toast + PiP note). */
try {
  importScripts(
    'https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js',
    'https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js'
  );
  firebase.initializeApp({
    apiKey: 'AIzaSyBWePP76QLpQnQJ-1HdWxsqDwHKWVFwDkY',
    authDomain: 'mai-collector.firebaseapp.com',
    projectId: 'mai-collector',
    storageBucket: 'mai-collector.firebasestorage.app',
    messagingSenderId: '192419768162',
    appId: '1:192419768162:web:7857386bad3a7ee611ee3b'
  });
  var fcmSwMessaging = firebase.messaging();
  fcmSwMessaging.onBackgroundMessage(function (payload) {
    var n = (payload && payload.notification) || {};
    var d = (payload && payload.data) || {};
    var title = n.title || d.title || 'mAI collXion';
    var opts = {
      body: n.body || d.body || '',
      icon: d.icon || './assets/icon-192.png',
      badge: './assets/icon-192.png',
      tag: 'mai-ping-' + (d.topic || 'note'),
      data: { topic: d.topic || '', url: d.link || d.url || '' }
    };
    return self.registration.showNotification(title, opts);
  });
} catch (e) { /* Firebase unreachable in this worker pass — shell unaffected */ }
self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var target = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil(
    self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then(function (cls) {
      for (var i = 0; i < cls.length; i++) {
        if ('focus' in cls[i]) return cls[i].focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(target);
    })
  );
});
