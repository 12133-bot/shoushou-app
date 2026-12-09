/* 收售利润表 PWA：只缓存页面壳，导航网络优先（每次尽量拿最新版） */
const CACHE = 'ss-profit-shell-v2';
const OCR_CACHE = 'ss-profit-ocr-v1';
const SHELL = ['/', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE).then(function (c) {
      return Promise.all(SHELL.map(function (u) {
        return fetch(u, { cache: 'no-store' }).then(function (r) {
          if (r && r.ok) return c.put(u, r.clone());
        }).catch(function () {});
      }));
    }).then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      const keep = [CACHE, OCR_CACHE, 'ss_profit_cfg'];   // 配置缓存和 OCR 组件不能被清掉
      return Promise.all(keys.filter(function (k) { return keep.indexOf(k) < 0; })
        .map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (e) {
  const req = e.request;
  if (req.method !== 'GET') return;
  let u;
  try { u = new URL(req.url); } catch (err) { return; }
  if (u.origin !== self.location.origin) return;   // GitHub API 等跨域请求不缓存

  // OCR 组件：第一次联网取，之后走本地 Cache，不再受 CDN/网络波动影响
  if (u.pathname.indexOf('/ocr/') === 0) {
    e.respondWith(
      caches.match(req).then(function (hit) {
        if (hit) return hit;
        return fetch(req).then(function (r) {
          if (r && r.ok) {
            const cp = r.clone();
            caches.open(OCR_CACHE).then(function (c) { c.put(req, cp); });
          }
          return r;
        });
      })
    );
    return;
  }

  if (req.mode === 'navigate') {
    // 启动优先用本地壳：先秒开，再后台拉新版本；避免弱网/冷启动一直等网络。
    e.respondWith(
      caches.match('/').then(function (hit) {
        var network = fetch(req).then(function (r) {
          if (r && r.ok) {
            const cp = r.clone();
            caches.open(CACHE).then(function (c) { c.put('/', cp); });
          }
          return r;
        }).catch(function () { return hit; });
        return hit || network;
      })
    );
    return;
  }

  e.respondWith(
    caches.match(req).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (r) {
        if (r && r.ok && /\.(png|webmanifest|ico)$/.test(u.pathname)) {
          const cp = r.clone();
          caches.open(CACHE).then(function (c) { c.put(req, cp); });
        }
        return r;
      });
    })
  );
});

// build 2026-12-09 16:49:41
