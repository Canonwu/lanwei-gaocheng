/*
 * 览蔚高程 · 车机版 离线缓存（Service Worker）。
 * 目的：进山没信号时，页面刷新或重开仍然能打开，提示音照常能响。
 * 只管本目录下的静态文件；/api/ 的请求一律不碰。
 * VERSION 必须和 index.html、car.js 里的版本号一致（tests/core.test.js 会检查）。
 *
 * 提示音单独放在 MEDIA_CACHE，网址带的是按内容算的 VOICE_VERSION（core.js），
 * 发新版时不删、不重下；只有内容变了才下新的。
 * 装新版本时不从网上下音频（只从旧缓存里搬）；等页面发来 cache-media（页面空闲了，或开始跟随）再一个接一个地下。
 * 车机网络慢（实测有时每秒不到 2 KB），一边下载一边算路线，算路的回应就回不来。
 */
var VERSION = "0.17.2";
var CACHE = "car-" + VERSION;
var MEDIA_CACHE = "car-media"; // 不带版本号，跨版本保留
var SCOPE_PATH = new URL("./", self.location).pathname;
var PAGE = "./index.html";

importScripts("./core.js?v=" + VERSION); // VOICE_VERSION 取自 core.js

var CHIMES = ["ahead", "climb", "descent", "no-elevation", "offroute", "route-ready"];
var SHELL = [PAGE, "./car.css?v=" + VERSION, "./core.js?v=" + VERSION, "./car.js?v=" + VERSION, "./assets/icon-128.png"];
var VOICE_VERSION = self.CarCore.VOICE_VERSION;
// 开源版没有语音播报，只缓存提示音
var MEDIA = CHIMES.map(function (name) {
  return "./assets/audio/" + name + ".wav?v=" + VOICE_VERSION;
});
var MEDIA_URLS = MEDIA.map(function (url) {
  return new URL(url, self.location).href;
});

function isMedia(url) {
  return /\/assets\/(audio|voice)\//.test(new URL(url).pathname);
}

// 0.17.0 及以前，语音网址带的是程序版本号（提示音不带）。0.17.0 的音频和现在内容一样，
// 先从它的缓存里搬过来，搬不到的才下载，免得车机升级时再下一遍 3.5 MB。以后的版本不再需要这一步。
var REUSE_CACHE = "car-0.17.0";

function reusedFromOldCache(url) {
  var old = new URL(url);
  old.search = /\/voice\//.test(old.pathname) ? "?v=car-0.17.0" : "";
  return caches.match(old.href, { cacheName: REUSE_CACHE }).catch(function () {
    return undefined;
  });
}

// 音频一个接一个地存：已经存过的跳过，能从旧缓存搬的就搬；allowNetwork 为 false 时不从网上下。个别失败不要紧
function cacheMediaOneByOne(allowNetwork) {
  return caches.open(MEDIA_CACHE).then(function (cache) {
    return MEDIA_URLS.reduce(function (chain, url) {
      return chain.then(function () {
        return cache.match(url).then(function (hit) {
          if (hit) return null;
          return reusedFromOldCache(url).then(function (old) {
            if (old) return cache.put(url, old);
            if (!allowNetwork) return null;
            return cache.add(url).catch(function () {});
          });
        });
      });
    }, Promise.resolve());
  });
}

var mediaRun = null; // 正在下载时再收到 cache-media 不重复开

function downloadMedia() {
  if (!mediaRun) {
    mediaRun = cacheMediaOneByOne(true).then(
      function () {
        mediaRun = null;
      },
      function () {
        mediaRun = null;
      }
    );
  }
  return mediaRun;
}

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches
      .open(CACHE)
      .then(function (cache) {
        return cache.addAll(SHELL);
      })
      .then(function () {
        return cacheMediaOneByOne(false);
      })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches
      .keys()
      .then(function (names) {
        return Promise.all(
          names.map(function (name) {
            return name.indexOf("car-") === 0 && name !== CACHE && name !== MEDIA_CACHE ? caches.delete(name) : null;
          })
        );
      })
      .then(function () {
        // 音频缓存里只留这一版要用的（内容改过的旧片段删掉）
        return caches.open(MEDIA_CACHE).then(function (cache) {
          return cache.keys().then(function (requests) {
            return Promise.all(
              requests.map(function (request) {
                return MEDIA_URLS.indexOf(request.url) < 0 ? cache.delete(request) : null;
              })
            );
          });
        });
      })
      .then(function () {
        return self.clients.claim();
      })
  );
});

// 页面在不跟随的时候才会发这个消息，让新版本接管；行驶途中不换。
self.addEventListener("message", function (event) {
  if (event.data && event.data.type === "skip-waiting") self.skipWaiting();
  // 页面空闲了（或开始跟随），可以在后台下载提示音了
  if (event.data && event.data.type === "cache-media") event.waitUntil(downloadMedia());
});

// 页面本身：优先走网络（这样上线新版本后一打开就是新的），4 秒内拿不到就用缓存。
function pageNetworkFirst(request) {
  return caches.open(CACHE).then(function (cache) {
    var timer = null;
    var timeout = new Promise(function (resolve) {
      timer = setTimeout(function () {
        resolve(null);
      }, 4000);
    });
    var network = fetch(request).then(
      function (response) {
        if (response && response.ok) cache.put(PAGE, response.clone());
        return response;
      },
      function () {
        return null;
      }
    );
    return Promise.race([network, timeout]).then(function (response) {
      clearTimeout(timer);
      if (response && response.ok) return response;
      return cache.match(PAGE).then(function (cached) {
        if (cached) return cached;
        if (response) return response;
        return network.then(function (late) {
          return late || Response.error();
        });
      });
    });
  });
}

// 音频播放器会按片段请求（Range）。缓存里存的是整个文件，这里切出它要的那一段。
function sliceForRange(request, cached) {
  var range = request.headers.get("range");
  if (!range) return cached;
  return cached.arrayBuffer().then(function (buffer) {
    var size = buffer.byteLength;
    var match = /bytes=(\d*)-(\d*)/.exec(range);
    var start = 0;
    var end = size - 1;
    if (match && match[1]) {
      start = Number(match[1]);
      if (match[2]) end = Math.min(Number(match[2]), size - 1);
    } else if (match && match[2]) {
      start = Math.max(0, size - Number(match[2])); // “最后 N 个字节”
    }
    if (start > end || start >= size) {
      return new Response(null, { status: 416, headers: { "Content-Range": "bytes */" + size } });
    }
    return new Response(buffer.slice(start, end + 1), {
      status: 206,
      statusText: "Partial Content",
      headers: {
        "Content-Type": cached.headers.get("Content-Type") || "audio/wav",
        "Content-Range": "bytes " + start + "-" + end + "/" + size,
        "Content-Length": String(end - start + 1),
        "Accept-Ranges": "bytes",
      },
    });
  });
}

// 带版本号的脚本、样式和音频：内容不会变，先用缓存，没有再走网络并存下来（音频存进 MEDIA_CACHE）。
function assetCacheFirst(request) {
  return caches.open(isMedia(request.url) ? MEDIA_CACHE : CACHE).then(function (cache) {
    return cache.match(request.url).then(function (cached) {
      if (cached) return sliceForRange(request, cached);
      return fetch(request).then(function (response) {
        if (response && response.status === 200 && response.type === "basic") cache.put(request.url, response.clone());
        return response;
      });
    });
  });
}

self.addEventListener("fetch", function (event) {
  var request = event.request;
  if (request.method !== "GET") return;
  var url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.indexOf(SCOPE_PATH) !== 0) return;
  if (/\/(sw\.js|nettest\.html|version\.json)$/.test(url.pathname)) return; // 自检页和版本号文件不走缓存
  if (request.mode === "navigate" || /\/index\.html$/.test(url.pathname) || url.pathname === SCOPE_PATH) {
    event.respondWith(pageNetworkFirst(request));
    return;
  }
  event.respondWith(assetCacheFirst(request));
});
