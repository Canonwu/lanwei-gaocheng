/*
 * 览蔚高程 · 车机版 主程序。
 * 纯浏览器运行：接口走 fetch，定位走 navigator.geolocation，没有任何安卓原生桥依赖。
 * 为了兼容车机上可能偏旧的 Chromium，不用 ?. 和 ?? 语法。
 */
(function () {
  "use strict";

  var C = window.CarCore;
  var config = window.CAR_CONFIG || {};
  var API_BASE = String(config.API_BASE_URL || "").replace(/\/$/, "");
  var VERSION = "car-0.18.0";
  var STORE = { settings: "car:settings:v1", recent: "car:recentRoutes:v1", active: "car:activeRoute:v1", log: "car:log:v1", places: "car:places:v1", trips: "car:trips:v1", tracks: "car:tracks:v1" };
  // 方案分两批要：先要“高德推荐 / 躲避拥堵 / 高速优先”（高德一秒内能回完），算好就先显示；
  // “不走高速”同时去要，算好再补进列表。这样不用等最慢的那一批。
  var ROUTE_BATCHES = [[10, 12, 19], [13]];
  // 后一批晚这么久发，让先要的那批在服务器的限流器里排在前面。原来是 150 毫秒，线上量 14 轮有 4 轮被后一批抢了先
  //（第一批的第三种策略就得多等 1.1 秒）；500 毫秒时 14 轮里 1 轮。后一批反正要等高德的限流（第一批发出后 1.1 秒），晚发不耽误它。
  var ROUTE_BATCH_GAP_MS = 500;
  var MAX_OPTIONS_SHOWN = 8;
  var STORED_SAMPLE_LIMIT = 2400;
  var RECENT_LIMIT = 8;
  var GPS_WAIT_MS = 20000;
  var MAX_WAYPOINTS = 5; // 和路线接口、路线码接口的上限一致
  var LOG_LIMIT = 500; // 行车日志最多留这么多条
  var MOVE_WINDOW_MS = 20000; // 判断“车在不在动”看最近这么久的定位
  var MAP_LONG_SIDE = 540; // 方案预览底图长边的逻辑尺寸（高德按 2 倍像素出图）；540 时一张图约 130 KB，车机网络慢，不要再大
  var SAMPLE_ROUTE = {
    origin: { name: "春熙路步行街", district: "四川省成都市锦江区", lng: 104.077774, lat: 30.655544 },
    destination: { name: "都江堰景区", district: "四川省成都市都江堰市", lng: 103.610529, lat: 31.003363 },
  };

  // 调试参数：?sim=30 表示不用定位、按 30 倍速模拟行进。
  var simFactor = (function () {
    var match = /[?&]sim=([0-9.]+)/.exec(window.location.search);
    var value = match ? Number(match[1]) : 0;
    return isFinite(value) && value > 0 ? value : 0;
  })();

  var els = {};
  var state = {
    settings: { voice: true, theme: "dark", offRoute: "replan", chartFull: false, device: "auto", bottomInset: "none", bottomInsetPx: 0 }, // bottomInset：none / small / large / custom（校准得到的像素数在 bottomInsetPx） // device：auto 自动识别 / car 车机 / phone 手机
    device: "other", // 实际按哪种设备显示：car | phone | other（见 core.detectDevice）
    places: { home: null, work: null, others: [] }, // 常用地点，存在本机
    placePick: null, // 正在给哪一格挑地点：home | work | other | null
    placePickKeep: null, // 挑地点时借用了终点输入框，这里记着原来选好的终点
    lastRole: "destination", // 最后碰过的是起点框还是终点框；点常用地点时填到这一格
    pendingPick: null, // 路线码里带来的“手机上选的方案”，算完路后用它直接选定
    trip: null, // 正在进行的行程的累计数（见“行程记录”一节）
    trips: [], // 最近 20 次行程的复盘
    tracks: [], // 最近 TRACK_KEEP 次行程的行驶轨迹（导出到两步路用），和复盘按出发时间对应
    updateAvailable: "", // 检测到的新版本号
    updateDismissed: "", // 这次打开页面后点过“稍后”的版本号，不再重复问
    altitude: { profile: null, entries: [], announced: {} }, // 高海拔提醒：当前路线上的各个入口和播过的记录 // offRoute：alert 仅提醒 / replan 提醒并重新规划
    origin: null, // 当前路线的起终点
    destination: null,
    waypoints: [], // 当前路线还没经过的途经点
    waypointMarks: [], // 每个途经点落在路线的哪个里程上
    draft: { origin: null, destination: null, waypoints: [] }, // 规划页里正在编辑的起终点和途经点，和当前路线互不影响
    options: [],
    optionsLoading: false, // 方案页：还有一批没回来
    optionsMissing: 0, // 方案页：有几批再要一次还是没要到
    profile: null,
    samples: [],
    total: 0,
    currentM: 0,
    following: false,
    paused: false,
    mode: "idle", // idle | gps | estimate
    matchStatus: "none", // none | waiting | trusted | off_route | weak
    hasTrusted: false,
    lastTrustedAt: 0,
    lastFix: null,
    offRouteM: null,
    speedMps: null,
    chartWindow: "full",
    scrubM: null,
    lastAlertKey: "",
    arrived: false,
    geoError: "",
    geoPermission: "未知",
    sideMode: "recent", // recent | suggest | options | keypad | sendcode
    keypad: "", // 车机上正在输入的路线码
    keypadMessage: "",
    keypadError: false,
    linkBusy: false,
    sendCode: null, // 手机上生成的路线码 { code, expiresAt, title }
    suggestRole: "origin",
    suggestions: [],
    generating: false,
    wakeLock: null,
    wakeLockState: "未请求",
    online: true, // 最近一次请求是否连得上服务器
    pendingRetry: null, // 断网时没做成的操作，网络恢复后自动重做
    fixes: [], // 最近的定位点（只留一分多钟），用来判断车在不在动
    offRouteSince: null, // 从什么时候开始连续偏离路线
    offRouteAlerted: false, // 这次偏离是否已经提醒过
    gpsGap: false, // 是否正处在“很久没收到定位”的状态
    replan: { busy: false, failures: 0, lastAttemptAt: 0, why: "", retryInS: 0 },
    log: [], // 行车日志
    settingsTab: "general", // 设置页当前显示的分类：general | log | diag | data
    optionIndex: 0, // 路线方案里当前选中的是第几条
    logTicket: "", // 最近一次上传日志拿到的取件号
    logBusy: false,
    swState: "", // 离线缓存状态
    mediaAsked: false, // 已经让离线缓存在后台下载提示音了
  };
  var watchId = null;
  var gpsWaitTimer = null;
  var tickTimer = null;
  var lastTickAt = 0;
  var lastSavedAt = 0;
  var scrubHideTimer = null;
  var toastTimer = null;
  var searchTimer = null;
  var SEARCH_DELAY_MS = 600; // 打字停这么久才搜（原来 350 毫秒，车机上打字慢，几乎每个字都搜一次）
  var searchComposing = false; // 正在用拼音输入法打字（字还没上屏）时不搜
  var searchResults = []; // 这次打开页面后搜过的结果，同样的词再搜直接用（服务器上另有 7 天的缓存）
  var searchSeq = 0;
  var chartGeometry = null;

  // ---------- 小工具 ----------

  function $(id) {
    return document.getElementById(id);
  }

  function setText(el, text) {
    if (el && el.textContent !== text) el.textContent = text;
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  function readStore(key, fallback) {
    try {
      var raw = window.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (error) {
      return fallback;
    }
  }

  function writeStore(key, value) {
    try {
      window.localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (error) {
      return false;
    }
  }

  function removeStore(key) {
    try {
      window.localStorage.removeItem(key);
    } catch (error) {
      /* ignore */
    }
  }

  function toast(message, ms) {
    setText(els.toast, message);
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      els.toast.hidden = true;
    }, ms || 3200);
  }

  function errorDetail(detail, fallback) {
    if (!detail) return fallback;
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) {
      var lines = detail
        .map(function (item) {
          return errorDetail(item, "");
        })
        .filter(Boolean);
      return lines.length ? lines.join("；") : fallback;
    }
    if (typeof detail === "object") return String(detail.msg || detail.message || detail.error || fallback);
    return String(detail);
  }

  // ---------- 行车日志 ----------
  // 记下路上发生的事（定位中断、偏航、断网、切后台……），事后可以在设置里看，也可以上传给开发者。
  // 只记沿路线的里程，不记经纬度。

  var lastLogSavedAt = 0;

  function saveLog() {
    lastLogSavedAt = Date.now();
    writeStore(STORE.log, state.log);
  }

  function logEvent(kind, data) {
    var entry = { t: Date.now(), k: kind };
    if (data) entry.d = data;
    C.appendLog(state.log, entry, LOG_LIMIT);
    if (Date.now() - lastLogSavedAt > 10000) saveLog();
    if (state.settingsTab === "log" && els.settings && !els.settings.hidden) renderLog();
  }

  function km1(meters) {
    return Math.round(meters / 100) / 10;
  }

  // ---------- 网络 ----------

  var netProbeTimer = null;

  function setOnline(online, why) {
    if (state.online === online) return;
    state.online = online;
    logEvent(online ? "net-on" : "net-off", why ? { why: why } : null);
    if (els.netChip) els.netChip.hidden = online;
    if (online) {
      clearInterval(netProbeTimer);
      netProbeTimer = null;
      var retry = state.pendingRetry;
      state.pendingRetry = null;
      if (retry) {
        toast("网络已恢复，继续刚才的操作");
        retry();
      }
      maybeReplan();
    } else if (!netProbeTimer) {
      netProbeTimer = setInterval(probeNetwork, 15000);
    }
    renderStatus();
    renderInstrument();
  }

  // 断网后每 15 秒探一次，连上了就恢复（浏览器自己的 online 事件在车机上不一定可靠）
  function probeNetwork() {
    if (state.online) return;
    requestOnce("/api/health", {}, 8000).then(
      function () {
        setOnline(true, "probe");
      },
      function () {}
    );
  }

  // 发一次请求。失败时抛出的错误带 kind：network 连不上 / timeout 超时 / http 服务器返回错误码。
  function requestOnce(path, init, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var controller = typeof AbortController === "function" ? new AbortController() : null;
      var settled = false;
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        if (controller) controller.abort();
        var failure = new Error("请求超时，请检查车机网络后重试。");
        failure.kind = "timeout";
        reject(failure);
      }, timeoutMs);
      var options = {};
      Object.keys(init || {}).forEach(function (key) {
        options[key] = init[key];
      });
      if (controller) options.signal = controller.signal;
      fetch(API_BASE + path, options).then(
        function (response) {
          return response
            .json()
            .catch(function () {
              return {};
            })
            .then(function (data) {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              if (!response.ok) {
                var failure = new Error(errorDetail(data.detail, "请求失败：" + response.status));
                failure.kind = "http";
                failure.status = response.status;
                failure.detail = data.detail;
                failure.data = data; // 整个回应
                reject(failure);
                return;
              }
              resolve(data);
            });
        },
        function () {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          var failure = new Error("网络连接失败，请检查车机网络。");
          failure.kind = "network";
          reject(failure);
        }
      );
    });
  }

  // 带超时和自动重试的请求。options 里除了 fetch 的 method/headers/body，还可以带：
  //   timeoutMs 超时（默认 20 秒）、retries 最多重试几次（默认 2）、retryTimeout 超时也重试（只给很轻的请求用）
  var lastApiAt = Date.now(); // 最近一次发请求或收到回应的时间（打开页面也算），空闲了才在后台下载提示音

  function api(path, options) {
    lastApiAt = Date.now();
    var opts = options || {};
    var init = {};
    ["method", "headers", "body"].forEach(function (key) {
      if (opts[key] !== undefined) init[key] = opts[key];
    });
    var timeoutMs = opts.timeoutMs || 20000;
    var maxRetries = opts.retries === undefined ? 2 : opts.retries;
    var attempt = 0;
    function run() {
      return requestOnce(path, init, timeoutMs).then(
        function (data) {
          lastApiAt = Date.now();
          setOnline(true, "request");
          return data;
        },
        function (failure) {
          var delay = attempt < maxRetries ? C.requestRetryDelayMs(failure, attempt, { retryTimeout: Boolean(opts.retryTimeout) }) : null;
          if (delay === null) {
            if (failure.kind === "network") setOnline(false, "request");
            else if (failure.kind === "http") setOnline(true, "request"); // 服务器有回应，说明网络是通的
            if (!C.isExpectedFailure(failure, opts.expectedStatuses)) logEvent("api-fail", { path: path.split("?")[0], kind: failure.kind, status: failure.status || 0 });
            throw failure;
          }
          attempt += 1;
          return new Promise(function (resolve) {
            setTimeout(resolve, delay);
          }).then(run);
        }
      );
    }
    return run();
  }

  // 车机专用的搜索、逆地理、底图接口（搜索有服务器缓存，省高德额度）。后端还是旧版、没有它们时退回原接口，以后不再试
  var carEndpoints = { search: true, regeo: true, map: true };

  function carApi(kind, carPath, oldPath, options) {
    if (!carEndpoints[kind]) return api(oldPath, options);
    return api(carPath, options).then(null, function (error) {
      if (!C.isMissingEndpoint(error)) throw error;
      carEndpoints[kind] = false;
      logEvent("route-api", { car: kind, missing: 1 });
      return api(oldPath, options);
    });
  }

  function placeLabel(place) {
    if (!place) return "";
    return place.name || place.address || place.lng.toFixed(4) + "," + place.lat.toFixed(4);
  }

  function routeTitle(origin, destination, waypoints) {
    var via = C.viaText(waypoints);
    return placeLabel(origin) + " → " + placeLabel(destination) + (via ? "（" + via + "）" : "");
  }

  // ---------- 设置与主题 ----------

  function loadSettings() {
    var saved = readStore(STORE.settings, {});
    state.settings.voice = saved.voice !== false;
    state.settings.theme = ["dark", "light", "auto"].indexOf(saved.theme) >= 0 ? saved.theme : "dark";
    // 0.5.0 存的是 autoReplan 开关
    state.settings.offRoute = saved.offRoute === "alert" || saved.offRoute === "replan" ? saved.offRoute : saved.autoReplan === false ? "alert" : "replan";
    state.settings.chartFull = saved.chartFull === true;
    state.settings.device = saved.device === "car" || saved.device === "phone" ? saved.device : "auto";
    state.settings.bottomInsetPx = Math.max(0, Math.min(400, Math.round(Number(saved.bottomInsetPx) || 0)));
    state.settings.bottomInset =
      saved.bottomInset === "small" || saved.bottomInset === "large" ? saved.bottomInset : saved.bottomInset === "custom" && state.settings.bottomInsetPx > 0 ? "custom" : "none";
  }

  // ---------- 弹窗 ----------
  // 样子照蔚来车机的系统弹窗：居中的圆角卡片，下面一排按钮，左边灰色的“取消”，右边强调色的确认。
  // 同时只开一个，后来的排队。options：{ title, message, body（自己拼的节点）, okText, cancelText（传 null 就只有一个按钮）, wide, onOk, onCancel }

  var dialogCurrent = null;
  var dialogQueue = [];

  function showDialog(options) {
    if (dialogCurrent) {
      dialogQueue.push(options);
      return;
    }
    dialogCurrent = options;
    setText(els.dialogTitle, options.title || "");
    els.dialogBody.textContent = "";
    if (options.message) els.dialogBody.appendChild(el("p", "", options.message));
    if (options.body) els.dialogBody.appendChild(options.body);
    setText(els.dialogOk, options.okText || "确定");
    els.dialogCancel.hidden = options.cancelText === null;
    setText(els.dialogCancel, options.cancelText || "取消");
    els.dialog.classList.toggle("is-wide", Boolean(options.wide));
    els.dialog.hidden = false;
    if (options.onShown) setTimeout(options.onShown, 0);
  }

  function closeDialog(confirmed) {
    var current = dialogCurrent;
    dialogCurrent = null;
    els.dialog.hidden = true;
    if (current) {
      if (confirmed && current.onOk) current.onOk();
      if (!confirmed && current.onCancel) current.onCancel();
    }
    var next = dialogQueue.shift();
    if (next) showDialog(next);
  }

  // ---------- 检测更新 ----------
  // 每次部署会改 version.json 里的版本号（这个文件不走离线缓存）。页面打开几秒后查一次，之后每半小时、
  // 以及从后台回到前台时再查。发现新版本就弹窗；正在跟随时不打扰，等行程结束再问。

  var UPDATE_CHECK_MS = 30 * 60 * 1000;
  var lastUpdateCheckAt = 0;

  function checkForUpdate(manual) {
    if (!window.fetch) return;
    lastUpdateCheckAt = Date.now();
    fetch("./version.json?t=" + Date.now(), { cache: "no-store" })
      .then(function (response) {
        return response.ok ? response.json() : null;
      })
      .then(
        function (data) {
          var latest = data && data.version;
          if (!C.isNewerVersion(latest, VERSION)) {
            if (manual) toast("已经是最新版本 " + VERSION.replace("car-", ""));
            return;
          }
          state.updateAvailable = String(latest);
          logEvent("update-found", { v: state.updateAvailable });
          promptUpdate(manual);
        },
        function () {
          if (manual) toast("检查更新失败，请稍后再试");
        }
      );
  }

  function promptUpdate(force) {
    var latest = state.updateAvailable;
    if (!latest || state.following) return;
    if (!force && state.updateDismissed === latest) return;
    showDialog({
      title: "发现新版本",
      message: "当前是 " + VERSION.replace("car-", "") + "，新版本是 " + latest + "。更新只要几秒，当前路线、常用地点和设置都会保留。",
      okText: "立即更新",
      cancelText: "稍后",
      onOk: applyUpdate,
      onCancel: function () {
        state.updateDismissed = latest;
      },
    });
  }

  function applyUpdate() {
    saveActiveRoute();
    saveLog();
    toast("正在更新…", 10000);
    var reload = function () {
      window.location.reload();
    };
    try {
      if (navigator.serviceWorker && navigator.serviceWorker.getRegistration) {
        navigator.serviceWorker
          .getRegistration()
          .then(function (registration) {
            return registration ? registration.update() : null;
          })
          .then(reload, reload);
        return;
      }
    } catch (error) {
      /* 直接刷新 */
    }
    reload();
  }

  // ---------- 行程记录 ----------
  // 从“开始跟随”到结束算一次行程。过程中累计：开了多少公里、行驶和休息各多久、爬升下降、到过的最高海拔，
  // 以及一条走势线。结束时（到达、手动结束、换路线）整理成复盘存下来，最多留 20 次。
  // 行程跟着当前路线一起存在本机，页面刷新后 6 小时内点“继续跟随”会接着算。

  var TRIP_RESUME_MS = 6 * 3600 * 1000;

  function newTrip() {
    return {
      title: routeTitle(state.origin, state.destination, state.waypoints),
      from: placeLabel(state.origin),
      to: placeLabel(state.destination),
      startedAt: Date.now(),
      lastAt: Date.now(),
      drivenM: 0,
      movingS: 0,
      restS: 0,
      ascentM: 0,
      descentM: 0,
      maxElevationM: null,
      line: [],
      legStartM: state.currentM, // 当前这条路线上，这一段是从哪儿开始算的（重新规划后会换路线）
      lastM: state.currentM,
      plannedM: Math.max(0, state.total - state.currentM),
      said: {},
      track: C.newTrack(),
    };
  }

  // 把“当前路线上从 legStartM 到现在”这一段的爬升、最高点、走势线并进行程里
  function tripCloseLeg() {
    var trip = state.trip;
    if (!trip || !state.profile) return;
    var from = Math.min(trip.legStartM, state.currentM);
    var to = state.currentM;
    if (to - from >= 50) {
      var stats = C.forwardStats(state.samples, from, to);
      if (stats.ascentM !== null) {
        trip.ascentM += stats.ascentM;
        trip.descentM += stats.descentM;
      }
      if (stats.highest && C.num(stats.highest.elevation_m) !== null) {
        trip.maxElevationM = trip.maxElevationM === null ? Number(stats.highest.elevation_m) : Math.max(trip.maxElevationM, Number(stats.highest.elevation_m));
      }
      var baseKm = trip.line.length ? trip.line[trip.line.length - 1][0] : 0;
      var part = state.samples.filter(function (sample) {
        var d = Number(sample.distance_m);
        return d >= from && d <= to && C.hasElevation(sample);
      });
      C.thinSamples(part, 60).forEach(function (sample) {
        trip.line.push([Math.round((baseKm + (Number(sample.distance_m) - from) / 1000) * 10) / 10, Math.round(sample.elevation_m)]);
      });
      if (trip.line.length > 180) {
        trip.line = trip.line.filter(function (_, index) {
          return index % 2 === 0 || index === trip.line.length - 1;
        });
      }
    }
    trip.legStartM = state.currentM;
  }

  // 位置更新时：累计里程，顺便看有没有到值得说一声的地方
  function tripAdvance() {
    var trip = state.trip;
    if (!trip || !state.following) return;
    var delta = state.currentM - trip.lastM;
    if (delta > 0 && delta < 5000) trip.drivenM += delta;
    trip.lastM = state.currentM;
    trip.lastAt = Date.now();
    if (Date.now() - lastTrackFixAt > TRACK_FIX_FRESH_MS) {
      // 没有新的定位点（按时间估算、模拟、进了隧道）：记规划路线上的对应位置
      var point = C.wgs84AtDistance(state.samples, state.currentM);
      if (point) C.trackAdd(trip.track, point.lng, point.lat, C.elevationAtDistance(state.samples, state.currentM), tripSeconds(trip));
    }
    tripMilestones(trip);
  }

  // ---------- 行驶轨迹（导出到两步路） ----------
  // 跟随时记下实际走过的位置（WGS84），行程结束后和复盘一起存在本机，最多留 TRACK_KEEP 次。
  // 有定位时用定位点（偏离路线、绕路也照实记）；按时间估算时用规划路线上的位置补上。
  // 导出时传到服务器做成 GPX 文件，车机上显示二维码，手机扫码下载后用两步路打开。

  var TRACK_KEEP = 10;
  var TRACK_FIX_FRESH_MS = 30000;
  var lastTrackFixAt = 0;

  function tripSeconds(trip) {
    return (Date.now() - trip.startedAt) / 1000;
  }

  // 定位点：精度太差的不记；对上路线时海拔用路线上的高程（比定位给的海拔准），偏离时用定位给的
  function trackFix(fix) {
    var trip = state.trip;
    if (!trip || !state.following || state.paused) return;
    if (fix.accuracy !== null && fix.accuracy > C.MATCH_MAX_ACCURACY_M) return;
    var elevation = state.matchStatus === "trusted" ? C.elevationAtDistance(state.samples, state.currentM) : fix.altitude;
    C.trackAdd(trip.track, fix.lng, fix.lat, elevation, tripSeconds(trip));
    lastTrackFixAt = Date.now();
  }

  function saveTrackOf(trip, summary) {
    if (!trip.track || !trip.track.pts || trip.track.pts.length < 2) return;
    var record = { startedAt: summary.startedAt, title: summary.title, from: trip.from || "", to: trip.to || "", arrived: summary.arrived, pts: trip.track.pts };
    state.tracks = C.saveTrackRecord(state.tracks, record, TRACK_KEEP);
    // 本机存储满了就少留几条旧的
    while (!writeStore(STORE.tracks, state.tracks) && state.tracks.length > 1) state.tracks = state.tracks.slice(0, -1);
  }

  function exportTrack(record) {
    if (!record) return;
    var box = el("div", "track-export");
    var status = el("p", "track-export-status", "正在生成下载二维码…");
    box.appendChild(status);
    var options = { title: "导出到两步路", body: box, okText: "完成", cancelText: null, wide: true };
    showDialog(options);
    logEvent("track-export", { n: record.pts.length });
    var payload = C.trackPayload(record, window.location.origin);
    api("/api/car/track", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), timeoutMs: 30000, retries: 1 }).then(
      function (data) {
        if (dialogCurrent !== options) return;
        box.textContent = "";
        var qr = el("img", "track-qr");
        qr.alt = "轨迹下载二维码";
        qr.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(String(data.qr_svg || ""));
        box.appendChild(qr);
        var text = el("div", "track-export-text");
        text.appendChild(el("b", "", "用手机扫码，下载轨迹文件"));
        text.appendChild(el("p", "", "下载后用两步路打开，或在两步路里导入这个 .gpx 文件。"));
        text.appendChild(el("p", "", record.title + " · " + data.km + " km · " + data.points + " 个轨迹点"));
        text.appendChild(el("p", "track-export-note", "微信扫码后要点右上角，选“在浏览器打开”才能下载。链接 7 天内有效。"));
        box.appendChild(text);
      },
      function (error) {
        if (dialogCurrent !== options) return;
        var missing = C.isMissingEndpoint(error);
        status.textContent = missing ? "服务器还没有开通轨迹导出，请更新服务器后再试。" : "导出失败：" + ((error && error.message) || "请稍后重试");
      }
    );
  }

  // 每秒一次：累计行驶和休息的时间。车速不到 5 km/h 算休息；按时间估算位置时一直算行驶
  function tripTick(dt) {
    var trip = state.trip;
    if (!trip || !state.following) return;
    var seconds = dt * (state.mode === "estimate" && simFactor ? simFactor : 1);
    var moving = !state.paused && (state.mode === "estimate" || (state.speedMps !== null && state.speedMps * 3.6 >= 5));
    if (moving) trip.movingS += seconds;
    else trip.restS += seconds;
  }

  var routeTopCache = { profile: null, top: null };

  // 这条路线的最高点，以及它比起点高出多少
  function routeTop() {
    if (routeTopCache.profile !== state.profile) {
      var highest = state.profile ? C.forwardStats(state.samples, 0).highest : null;
      var startElevation = state.profile ? C.elevationAtDistance(state.samples, 0) : null;
      routeTopCache = {
        profile: state.profile,
        top: highest && startElevation !== null ? { distanceM: Number(highest.distance_m), elevationM: Number(highest.elevation_m), aboveStartM: Number(highest.elevation_m) - startElevation } : null,
      };
    }
    return routeTopCache.top;
  }

  // 路上值得说一声的时刻：行程过半（只弹提示）、到达全程最高点（提示加提示音）。每次行程各说一次
  function tripMilestones(trip) {
    if (!trip.said.half && trip.plannedM >= 50000 && trip.drivenM >= trip.plannedM / 2) {
      trip.said.half = true;
      logEvent("milestone", { k: "half" });
      toast("行程过半，还剩 " + C.fmtDistance(Math.max(0, state.total - state.currentM)) + "，继续加油", 6000);
      return;
    }
    var top = routeTop();
    if (!trip.said.top && top && top.aboveStartM >= 300 && state.currentM >= top.distanceM && state.currentM - top.distanceM < 3000) {
      if (Date.now() - lastSpokenAt < 6000 / (simFactor || 1)) return; // 刚播过别的话，下一次位置更新再说
      trip.said.top = true;
      logEvent("milestone", { k: "top", m: Math.round(top.elevationM) });
      toast("已到全程最高点，海拔 " + Math.round(top.elevationM) + " 米", 7000);
      say("ahead", "highest");
    }
  }

  // reason：arrived 到达 / manual 手动结束 / switch 换了路线或清了数据（不弹复盘）
  function finishTrip(reason) {
    var trip = state.trip;
    if (!trip) return;
    tripCloseLeg();
    state.trip = null;
    var summary = C.tripSummary(trip, Date.now(), reason === "arrived");
    if (summary.km < 1) return; // 没怎么开，不记
    state.trips = [summary].concat(state.trips).slice(0, 20);
    writeStore(STORE.trips, state.trips);
    saveTrackOf(trip, summary);
    logEvent("trip", { km: summary.km, min: summary.totalMin, arrived: summary.arrived ? 1 : 0 });
    if (reason !== "switch") showTripRecap(summary);
  }

  function minutesText(minutes) {
    return minutes >= 60 ? Math.floor(minutes / 60) + " 小时 " + (minutes % 60) + " 分" : minutes + " 分钟";
  }

  function recapTile(label, value) {
    var tile = el("div", "recap-tile");
    tile.appendChild(el("span", "", label));
    tile.appendChild(el("b", "", value));
    return tile;
  }

  function showTripRecap(summary) {
    var body = el("div", "recap");
    var when = new Date(summary.startedAt);
    body.appendChild(el("p", "recap-route", summary.title));
    body.appendChild(el("p", "recap-when", when.getMonth() + 1 + " 月 " + when.getDate() + " 日 " + C.fmtClock(when) + " 出发，" + C.fmtClock(new Date(summary.endedAt)) + (summary.arrived ? " 到达" : " 结束")));
    var grid = el("div", "recap-grid");
    grid.appendChild(recapTile("里程", summary.km + " km"));
    grid.appendChild(recapTile("总用时", minutesText(summary.totalMin)));
    grid.appendChild(recapTile("行驶", minutesText(summary.movingMin)));
    grid.appendChild(recapTile("休息", minutesText(summary.restMin)));
    grid.appendChild(recapTile("平均时速", summary.avgKmh + " km/h"));
    grid.appendChild(recapTile("最高海拔", summary.maxElevationM === null ? "--" : summary.maxElevationM + " m"));
    grid.appendChild(recapTile("累计爬升", summary.ascentM + " m"));
    grid.appendChild(recapTile("累计下降", summary.descentM + " m"));
    body.appendChild(grid);
    var canvas = null;
    if (summary.line && summary.line.length >= 2) {
      canvas = el("canvas", "recap-line");
      body.appendChild(canvas);
    }
    C.tripRemarks(summary).forEach(function (line) {
      body.appendChild(el("p", "recap-remark", line));
    });
    var track = C.findTrackRecord(state.tracks, summary.startedAt);
    if (track) {
      var exportBtn = el("button", "btn recap-export", "导出到两步路");
      exportBtn.type = "button";
      exportBtn.addEventListener("click", function () {
        closeDialog(false);
        exportTrack(track);
      });
      body.appendChild(exportBtn);
    }
    showDialog({
      title: summary.arrived ? "到了，一路辛苦" : "行程结束",
      body: body,
      okText: "好的",
      cancelText: null,
      wide: true,
      onShown: function () {
        if (!canvas) return;
        drawSparkline(
          canvas,
          summary.line.map(function (point) {
            return { distance_m: point[0] * 1000, elevation_m: point[1] };
          })
        );
      },
      // 复盘看完了，如果路上发现过新版本，这时候再问
      onOk: function () {
        promptUpdate(false);
      },
    });
  }

  function renderTrips() {
    var list = els.tripList;
    list.textContent = "";
    if (!state.trips.length) {
      list.appendChild(el("p", "list-empty", "还没有行程记录。开始跟随，到达或结束后会出现在这里。"));
      return;
    }
    state.trips.forEach(function (summary) {
      var item = el("button", "item");
      item.type = "button";
      var when = new Date(summary.startedAt);
      item.appendChild(el("b", "", summary.title || "行程"));
      item.appendChild(el("span", "", when.getMonth() + 1 + " 月 " + when.getDate() + " 日 " + C.fmtClock(when) + " · " + summary.km + " km · " + minutesText(summary.totalMin) + (summary.arrived ? "" : " · 中途结束") + (C.findTrackRecord(state.tracks, summary.startedAt) ? " · 有轨迹" : "")));
      item.addEventListener("click", function () {
        showTripRecap(summary);
      });
      list.appendChild(item);
    });
  }

  // ---------- 页面实际能用的高度 ----------
  // 车机浏览器报告的“视口高度”有时比真正看得见的区域高（地址栏、系统栏压在上面），
  // 直接用它排版，最下面一行会被挡住。所以取窗口高度和“可见视口”高度里较小的一个，
  // 写进 CSS 变量 --vh，字号和整页高度都按它算。还挡的话，设置里可以再手动往上收一点。

  var BOTTOM_INSETS = { none: 0, small: 0.03, large: 0.06 };
  var viewportUsedPx = 0;

  function viewportHeights() {
    var visual = window.visualViewport && window.visualViewport.height ? Math.round(window.visualViewport.height) : null;
    return { inner: window.innerHeight, visual: visual, client: document.documentElement.clientHeight };
  }

  function isTyping() {
    return Boolean(els.planner && els.planner.classList.contains("is-typing"));
  }

  function applyViewport() {
    var heights = viewportHeights();
    var height = heights.inner || heights.client || 0;
    var keyboardOpen = false;
    if (heights.visual) {
      // 正在输入、可见高度又明显变矮：是输入法弹出来了，整页不跟着缩，只把输入区收到输入法上面
      if (isTyping() && heights.visual < height * 0.8) keyboardOpen = true;
      else height = Math.min(height, heights.visual);
    }
    if (state.settings.bottomInset === "custom") height -= state.settings.bottomInsetPx;
    else height = Math.round(height * (1 - (BOTTOM_INSETS[state.settings.bottomInset] || 0)));
    if (!height || height < 200) return;
    viewportUsedPx = height;
    var root = document.documentElement;
    root.style.setProperty("--vh", (height / 100).toFixed(3) + "px");
    root.style.setProperty("--typing-h", (keyboardOpen ? heights.visual : Math.round(height * 0.5)) + "px");
  }

  // 校准底部留白：车机报告的页面高度可能比真正看得见的高，而且没有哪个数能告诉网页差多少。
  // 所以在页面最底下画一摞带编号的横条（0 号在最底），让人说出能完整看到的最小编号，被挡住的高度就知道了。
  var CAL_BAND_PX = 12;
  var CAL_BANDS = 12;

  function openInsetCal() {
    var bands = els.insetCalBands;
    bands.textContent = "";
    for (var n = CAL_BANDS - 1; n >= 0; n -= 1) {
      var band = el("div", "cal-band" + (n % 2 ? " is-odd" : ""));
      band.style.height = CAL_BAND_PX + "px";
      for (var copy = 0; copy < 10; copy += 1) band.appendChild(el("span", "", String(n)));
      bands.appendChild(band);
    }
    var keys = els.insetCalKeys;
    keys.textContent = "";
    for (var k = 0; k < CAL_BANDS; k += 1) {
      (function (number) {
        var key = el("button", "btn small", String(number));
        key.type = "button";
        key.addEventListener("click", function () {
          // 能看到的最小编号是 number，说明它下面的 number 条都被挡住了
          state.settings.bottomInsetPx = number * CAL_BAND_PX;
          state.settings.bottomInset = number > 0 ? "custom" : "none";
          saveSettings();
          logEvent("setting", { insetPx: state.settings.bottomInsetPx });
          els.insetCal.hidden = true;
          applyViewport();
          renderSettingsControls();
          render();
          toast(number > 0 ? "已校准：页面底部留出 " + state.settings.bottomInsetPx + " 像素" : "底部没有被挡，不留白");
        });
        keys.appendChild(key);
      })(k);
    }
    els.insetCal.hidden = false;
  }

  // ---------- 输入时不被输入法挡住 ----------
  // 车机的输入法是盖在页面上的，会挡住输入框和下面的搜索结果。
  // 所以一点进输入框，就只留这个输入框和搜索结果，挪到屏幕上半部；选好或点“完成”再恢复。手机浏览器自己会处理，不用这样。

  var typingTimer = null;

  function setTyping(role) {
    clearTimeout(typingTimer);
    if (isPhone()) return;
    if (role) {
      els.planner.classList.add("is-typing");
      els.planner.setAttribute("data-typing", role);
    } else {
      els.planner.classList.remove("is-typing");
      els.planner.removeAttribute("data-typing");
    }
    applyViewport();
  }

  function typingBlurSoon() {
    clearTimeout(typingTimer);
    typingTimer = setTimeout(function () {
      var active = document.activeElement;
      if (active !== els.originInput && active !== els.destInput && active !== els.waypointInput) setTyping(null);
    }, 250);
  }

  // 给诊断页用：几种字体各把同一行字排成多宽。宽度一样说明其实是同一种字体。
  function fontProbe() {
    try {
      var ctx = document.createElement("canvas").getContext("2d");
      var text = "蔚来高程 Aa 1234";
      var measure = function (family) {
        ctx.font = "40px " + family;
        return Math.round(ctx.measureText(text).width);
      };
      var serif = measure("serif");
      var named = function (name) {
        var width = measure('"' + name + '", serif');
        return name + " " + (width === serif ? "没有" : width);
      };
      return ["界面 " + measure(getComputedStyle(document.body).fontFamily), "system-ui " + measure("system-ui"), "sans-serif " + measure("sans-serif"), "serif " + serif, named("Noto Sans SC"), named("HarmonyOS Sans SC")].join(" · ");
    } catch (error) {
      return "量不了";
    }
  }

  // ---------- 设备：车机 / 手机 ----------
  // 手机上只做一件事：选好起终点（可以先对比方案和高程），发到车机。跟随、播报、仪表都不出现。
  // 车机上不显示“发到车机”。认不出来的设备（电脑、平板）和原来一样，两边的功能都有。

  function deviceEnv() {
    return { userAgent: navigator.userAgent, touchPoints: navigator.maxTouchPoints || 0, screenWidth: window.screen.width, screenHeight: window.screen.height };
  }

  function isPhone() {
    return state.device === "phone";
  }

  function generateLabel() {
    return isPhone() ? "查看方案和高程" : "生成路线";
  }

  function deviceText(kind) {
    return kind === "car" ? "车机" : kind === "phone" ? "手机" : "电脑或平板";
  }

  function applyDevice() {
    state.device = C.deviceKind(state.settings.device, deviceEnv());
    document.documentElement.setAttribute("data-device", state.device);
    setText(
      els.linkHint,
      isPhone()
        ? "车上打开同一个网页，点“输入手机路线码”，输入这里给出的 6 位数字。"
        : state.device === "car"
          ? "手机上打开这个网页选好路线，点“发到车机”得到路线码。"
          : "手机上点“发到车机”，车上点“输入手机路线码”。"
    );
    setText(els.optionConfirm, isPhone() ? "发到车机" : "开始使用");
    if (!state.generating) setText(els.generateBtn, generateLabel());
    var guess = C.detectDevice(deviceEnv());
    setText(els.deviceHint, state.settings.device === "auto" ? "自动识别为：" + deviceText(guess) + "。认错了可以在这里改" : "已手动指定。自动识别的结果是：" + deviceText(guess));
    syncSeg(els.deviceSeg, state.settings.device);
    // 手机上没有行车页，规划页一直开着
    if (isPhone()) openPlanner();
    else if (!els.planner.hidden) renderSide();
  }

  function saveSettings() {
    writeStore(STORE.settings, state.settings);
  }

  var darkQuery = null;
  try {
    darkQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  } catch (error) {
    darkQuery = null;
  }

  function systemPrefersDark() {
    return Boolean(darkQuery && darkQuery.matches);
  }

  // 判断天黑用的位置：最近一次定位，没有就用当前路线的起点。
  function themeLocation() {
    if (state.lastFix) return { lat: state.lastFix.lat, lng: state.lastFix.lng };
    if (state.samples.length) {
      var first = state.samples[0];
      var lat = C.num(first.wgs84_lat !== undefined ? first.wgs84_lat : first.lat);
      var lng = C.num(first.wgs84_lng !== undefined ? first.wgs84_lng : first.lng);
      if (lat !== null && lng !== null) return { lat: lat, lng: lng };
    }
    return null;
  }

  // 自动：系统是深色就用深色；系统说浅色（或车机不提供）时，天黑了也用深色。
  function autoThemeReason() {
    if (systemPrefersDark()) return { theme: "dark", why: "系统深色模式" };
    var where = themeLocation();
    if (C.isNight(new Date(), where ? where.lat : null, where ? where.lng : null)) {
      return { theme: "dark", why: where ? "当地已日落" : "按时间判断为夜间" };
    }
    return { theme: "light", why: "白天" };
  }

  function resolvedTheme() {
    if (state.settings.theme !== "auto") return state.settings.theme;
    return autoThemeReason().theme;
  }

  function applyTheme() {
    var theme = resolvedTheme();
    if (document.documentElement.getAttribute("data-theme") !== theme) {
      document.documentElement.setAttribute("data-theme", theme);
      drawChart();
    }
  }

  function syncSeg(container, value) {
    var buttons = container.querySelectorAll("button");
    for (var i = 0; i < buttons.length; i += 1) {
      var match = (buttons[i].getAttribute("data-value") || buttons[i].getAttribute("data-window")) === value;
      buttons[i].classList.toggle("is-active", match);
    }
  }

  function renderSettingsControls() {
    els.voiceSwitch.setAttribute("aria-checked", state.settings.voice ? "true" : "false");
    syncSeg(els.themeSeg, state.settings.theme);
    syncSeg(els.replanSeg, state.settings.offRoute);
    syncSeg(els.insetSeg, state.settings.bottomInset);
    setText(
      els.insetHint,
      state.settings.bottomInset === "custom"
        ? "已按校准结果留出 " + state.settings.bottomInsetPx + " 像素。屏幕形状变了（全屏 / 半屏切换）可以重新校准"
        : "页面最下面一行被车机挡住时用。点“校准”最准，也可以直接选少许或较多"
    );
    setText(els.logCount, state.log.length ? "已记录 " + state.log.length + " 条，路上出问题时上传给开发者" : "还没有记录，开始跟随后自动记录");
    els.voiceBtn.setAttribute("aria-pressed", state.settings.voice ? "true" : "false");
    els.voiceBtn.setAttribute("aria-label", state.settings.voice ? "提示音：开" : "提示音：关");
  }

  function setVoice(enabled) {
    state.settings.voice = Boolean(enabled);
    saveSettings();
    renderSettingsControls();
  }

  // ---------- 提示音 ----------

  var audioCache = {};

  function playChime(name) {
    try {
      var audio = audioCache[name] || (audioCache[name] = new Audio("./assets/audio/" + name + ".wav?v=" + C.VOICE_VERSION));
      audio.currentTime = 0;
      audio.volume = 0.9;
      var result = audio.play();
      if (result && result.catch) result.catch(function () {});
    } catch (error) {
      /* 车机不支持音频时静默 */
    }
  }

  var voicePreloaded = false;

  // 让离线缓存在后台一个接一个地下载提示音（页面空闲了，或开始跟随时）。没有离线缓存时什么也不做
  function askMediaCache(force) {
    if (state.mediaAsked) return;
    var due =
      force ||
      C.mediaCacheDue({
        loggedIn: true, // 开源版没有登录：打开页面后空闲一会儿就下
        loginShown: false,
        sinceActivityS: (Date.now() - lastApiAt) / 1000,
        alreadyAsked: state.mediaAsked,
        following: state.following,
      });
    if (!due) return;
    var controller = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (!controller) return;
    try {
      controller.postMessage({ type: "cache-media" });
      state.mediaAsked = true;
      logEvent("media-cache", { force: force ? 1 : 0 });
    } catch (error) {
      /* 下次再试 */
    }
  }

  // 开始跟随时让离线缓存把提示音存好，进山没信号也能响。开源版没有语音播报，只有提示音
  function preloadVoices() {
    if (voicePreloaded) return;
    voicePreloaded = true;
    askMediaCache(true);
  }

  var lastVoiceAt = {}; // 片段名 -> 上次播报的时间

  function announce(alert) {
    if (!alert || alert.key === state.lastAlertKey) return;
    state.lastAlertKey = alert.key;
    if (!state.following || !state.settings.voice || !alert.voice) return;
    // 同一句话两分钟内不重复，免得起伏路段反复念叨（模拟行进时按倍速缩短）
    var now = Date.now();
    var minGap = 120000 / (simFactor || 1);
    if (alert.level !== "arrived" && lastVoiceAt[alert.voice] && now - lastVoiceAt[alert.voice] < minGap) return;
    lastVoiceAt[alert.voice] = now;
    say(alert.level === "climb" ? "climb" : alert.level === "descent" ? "descent" : alert.level === "arrived" ? "route-ready" : "", alert.voice);
  }

  // ---------- 高海拔提醒 ----------
  // 路线升到 3000、4000、5000 米以上之前约 2 公里，响一声并播报一次。规则见 core.altitudeEntries / altitudeAlertDue。

  var lastSpokenAt = 0;

  function altitudeState() {
    if (state.altitude.profile !== state.profile) {
      state.altitude = { profile: state.profile, entries: C.altitudeEntries(state.samples), announced: {} };
    }
    return state.altitude;
  }

  function maybeAltitudeAlert() {
    if (!state.following || !state.profile) return;
    var altitude = altitudeState();
    var due = C.altitudeAlertDue(altitude.entries, state.currentM, altitude.announced);
    if (!due) return;
    // 刚播过别的话就等一等，下一次位置更新时再播（模拟行进时按倍速缩短）
    if (Date.now() - lastSpokenAt < 6000 / (simFactor || 1)) return;
    C.altitudeAnnounced(altitude.entries, due, altitude.announced);
    var ahead = due.distanceM - state.currentM;
    toast("前方" + (ahead > 300 ? "约 " + C.fmtDistance(ahead) + " " : "") + "进入海拔 " + due.level + " 米以上路段", 8000);
    logEvent("altitude", { level: due.level, km: km1(due.distanceM) });
    say("ahead", "altitude-" + due.level);
  }

  // 这条路有多少在高海拔上，例如“3000 米以上 86 km，4000 米以上 12 km”；没有就是空字符串
  function altitudeNote(samples) {
    var parts = [];
    C.ALTITUDE_LEVELS.forEach(function (level) {
      var above = C.distanceAbove(samples, level);
      if (above >= 500) parts.push(level + " 米以上 " + C.fmtDistance(above));
    });
    return parts.join("，");
  }

  // 响一声提示音。开源版没有语音播报：voiceId 只记进行车日志，说明这是哪一类提醒
  function say(chime, voiceId) {
    if (!state.settings.voice) return;
    lastSpokenAt = Date.now();
    if (chime) playChime(chime);
    logEvent("voice", { id: voiceId });
  }

  // ---------- 屏幕常亮 ----------

  function requestWakeLock() {
    if (!navigator.wakeLock || typeof navigator.wakeLock.request !== "function") {
      state.wakeLockState = "不支持";
      return;
    }
    navigator.wakeLock.request("screen").then(
      function (lock) {
        state.wakeLock = lock;
        state.wakeLockState = "已开启";
        lock.addEventListener("release", function () {
          state.wakeLockState = "已释放";
          if (state.following) logEvent("wake", { state: "released" });
        });
      },
      function () {
        state.wakeLockState = "被拒绝";
        logEvent("wake", { state: "denied" });
      }
    );
  }

  function releaseWakeLock() {
    if (state.wakeLock && state.wakeLock.release) state.wakeLock.release().catch(function () {});
    state.wakeLock = null;
  }

  // ---------- 路线数据 ----------

  function compactProfile(profile) {
    var route = profile.route || {};
    return {
      samples: C.thinSamples(profile.samples || [], STORED_SAMPLE_LIMIT).map(function (sample) {
        var out = {
          distance_m: sample.distance_m,
          lng: sample.lng,
          lat: sample.lat,
          wgs84_lng: sample.wgs84_lng,
          wgs84_lat: sample.wgs84_lat,
          elevation_m: sample.elevation_m,
        };
        if (sample.estimated_elevation_m !== undefined) out.estimated_elevation_m = sample.estimated_elevation_m;
        if (sample.elevation_source && sample.elevation_source !== "surface_dem") out.elevation_source = sample.elevation_source;
        if (sample.tunnel_name) out.tunnel_name = sample.tunnel_name;
        return out;
      }),
      summary: profile.summary || {},
      analysis: profile.analysis || {},
      route: { distance_m: route.distance_m, duration_s: route.duration_s },
      strategy_label: profile.strategy_label || "",
      recommendation_tags: profile.recommendation_tags || [],
    };
  }

  function saveActiveRoute() {
    if (!state.profile) return;
    lastSavedAt = Date.now();
    var ok = writeStore(STORE.active, {
      origin: state.origin,
      destination: state.destination,
      waypoints: state.waypoints,
      profile: state.profile,
      currentM: Math.round(state.currentM),
      savedAt: lastSavedAt,
      trip: state.trip,
    });
    if (!ok) removeStore(STORE.active);
  }

  function restoreActiveRoute() {
    var saved = readStore(STORE.active, null);
    if (!saved || !saved.profile || !saved.profile.samples || saved.profile.samples.length < 2) return false;
    state.origin = saved.origin || null;
    state.destination = saved.destination || null;
    state.profile = saved.profile;
    state.samples = saved.profile.samples;
    state.total = C.totalDistance(state.samples);
    state.waypoints = cleanWaypoints(saved.waypoints); // 旧版本存的路线没有这个字段
    state.waypointMarks = C.locateWaypoints(state.samples, state.waypoints);
    state.currentM = C.clamp(Number(saved.currentM) || 0, 0, state.total);
    // 上次没结束的行程：6 小时内接着算，更久的就当已经结束了
    var trip = saved.trip;
    if (trip && typeof trip === "object" && Number(trip.startedAt) > 0 && Date.now() - Number(trip.lastAt || 0) < TRIP_RESUME_MS) {
      trip.said = trip.said || {};
      trip.line = Array.isArray(trip.line) ? trip.line : [];
      trip.track = trip.track && Array.isArray(trip.track.pts) ? trip.track : C.newTrack(); // 0.18.0 以前的行程没有轨迹
      state.trip = trip;
    }
    return true;
  }

  function cleanWaypoints(list) {
    return (Array.isArray(list) ? list : [])
      .map(linkPlace)
      .filter(Boolean)
      .slice(0, MAX_WAYPOINTS);
  }

  function recentKey(item) {
    return (
      routeTitle(item.origin, item.destination) +
      "|" +
      cleanWaypoints(item.waypoints)
        .map(placeLabel)
        .join("|")
    );
  }

  function rememberRecent(origin, destination, waypoints) {
    var list = readStore(STORE.recent, []);
    var entry = { origin: origin, destination: destination, waypoints: waypoints || [], savedAt: Date.now() };
    var key = recentKey(entry);
    list = list.filter(function (item) {
      return item && item.origin && item.destination && recentKey(item) !== key;
    });
    list.unshift(entry);
    writeStore(STORE.recent, list.slice(0, RECENT_LIMIT));
  }

  function activateProfile(profile, origin, destination, waypoints) {
    stopFollow("switch");
    finishTrip("switch"); // 上次没结束、也没在跟随的行程
    state.profile = compactProfile(profile);
    state.samples = state.profile.samples;
    state.total = C.totalDistance(state.samples);
    state.origin = origin;
    state.destination = destination;
    state.waypoints = cleanWaypoints(waypoints);
    state.waypointMarks = C.locateWaypoints(state.samples, state.waypoints);
    state.replan.failures = 0;
    state.replan.lastAttemptAt = 0;
    logEvent("route", { km: km1(state.total), stops: state.waypoints.length });
    state.currentM = 0;
    state.arrived = false;
    state.lastAlertKey = "";
    state.chartWindow = "full";
    state.scrubM = null;
    syncSeg(els.windowSeg, "full");
    rememberRecent(origin, destination, state.waypoints);
    saveActiveRoute();
    closeSheet(els.planner);
    render();
    toast("路线已就绪：全程 " + C.fmtDistance(state.total) + "，点“开始跟随”出发");
  }

  // ---------- 规划：地点 ----------

  function setPlace(role, place) {
    state.draft[role] = place;
    var input = role === "origin" ? els.originInput : els.destInput;
    var hint = role === "origin" ? els.originHint : els.destHint;
    input.value = place ? placeLabel(place) : "";
    setText(hint, place ? "已选：" + (place.district || place.address || "坐标点") : "");
    hint.classList.toggle("is-set", Boolean(place));
  }

  function waypointButton(text, label, disabled, onClick) {
    var button = el("button", "waypoint-btn", text);
    button.type = "button";
    button.setAttribute("aria-label", label);
    button.disabled = disabled;
    button.addEventListener("click", onClick);
    return button;
  }

  function renderWaypoints() {
    var box = els.waypointList;
    var list = state.draft.waypoints;
    box.textContent = "";
    list.forEach(function (place, index) {
      var row = el("div", "waypoint");
      row.appendChild(el("span", "waypoint-no", String(index + 1)));
      row.appendChild(el("b", "", placeLabel(place)));
      row.appendChild(
        waypointButton("↑", "上移", index === 0, function () {
          moveWaypoint(index, -1);
        })
      );
      row.appendChild(
        waypointButton("↓", "下移", index === list.length - 1, function () {
          moveWaypoint(index, 1);
        })
      );
      row.appendChild(
        waypointButton("×", "删除", false, function () {
          setWaypoints(
            list.filter(function (_, at) {
              return at !== index;
            })
          );
        })
      );
      box.appendChild(row);
    });
    var full = list.length >= MAX_WAYPOINTS;
    els.waypointInput.disabled = full;
    els.waypointInput.placeholder = full ? "途经点已满 " + MAX_WAYPOINTS + " 个" : list.length ? "再加一个途经点" : "添加途经点（可选）";
  }

  function setWaypoints(list) {
    state.draft.waypoints = cleanWaypoints(list);
    renderWaypoints();
  }

  function moveWaypoint(index, delta) {
    var list = state.draft.waypoints.slice();
    var target = index + delta;
    if (target < 0 || target >= list.length) return;
    var moved = list.splice(index, 1)[0];
    list.splice(target, 0, moved);
    setWaypoints(list);
  }

  function addWaypoint(place) {
    if (state.draft.waypoints.length >= MAX_WAYPOINTS) return;
    setWaypoints(state.draft.waypoints.concat([place]));
    els.waypointInput.value = "";
  }

  function nearPoint() {
    if (state.lastFix) return C.wgs84ToGcj02(state.lastFix.lng, state.lastFix.lat);
    if (state.draft.origin) return state.draft.origin;
    if (state.origin) return state.origin;
    return null;
  }

  function searchPlaces(role, keyword) {
    var text = String(keyword || "").trim();
    state.suggestRole = role;
    if (!text) {
      state.sideMode = "recent";
      renderSide();
      return;
    }
    var keyword = C.searchKeyword(text, false);
    if (!keyword) {
      // 不到两个字：提示一下，不搜；汉字后面跟着没打完的拼音：什么都不做，等打完
      if (text.replace(/\s+/g, "").length < 2) {
        state.sideMode = "suggest";
        state.suggestions = [];
        state.suggestError = "再多输一个字";
        renderSide();
      }
      return;
    }
    var seq = ++searchSeq;
    var near = nearPoint();
    var cacheKey = C.searchCacheKey(keyword, near);
    var cached = C.recentCacheGet(searchResults, cacheKey);
    state.sideMode = "suggest";
    state.pendingRetry = null;
    if (cached !== undefined) {
      state.suggestions = cached.list.slice();
      state.suggestError = cached.error;
      renderSide();
      return;
    }
    var query = "?limit=8&keyword=" + encodeURIComponent(keyword);
    if (near) query += "&lng=" + near.lng + "&lat=" + near.lat;
    state.suggestions = null; // null 表示加载中
    renderSide();
    carApi("search", "/api/car/place-suggestions" + query, "/api/place-suggestions" + query, { retryTimeout: true, expectedStatuses: [404] }).then(
      function (data) {
        if (seq !== searchSeq) return;
        state.suggestions = (data.suggestions || [])
          .map(function (item) {
            var location = item.location || item;
            var lng = C.num(location.lng);
            var lat = C.num(location.lat);
            if (lng === null || lat === null) return null;
            return { name: item.name || "", district: item.district || "", address: item.address || "", lng: lng, lat: lat };
          })
          .filter(Boolean);
        C.recentCachePut(searchResults, cacheKey, { list: state.suggestions.slice(), error: "" }, 60);
        renderSide();
      },
      function (error) {
        if (seq !== searchSeq) return;
        state.suggestions = [];
        state.suggestError = error.message;
        if (error.kind === "http" && error.status === 404) C.recentCachePut(searchResults, cacheKey, { list: [], error: error.message }, 60);
        if (error.kind === "network") {
          state.suggestError = "当前没有网络，恢复后自动继续搜索。";
          state.pendingRetry = function () {
            if (seq === searchSeq) searchPlaces(role, text);
          };
        }
        renderSide();
      }
    );
  }

  function onPlaceInput(role, input) {
    // 手动改了文字就作废之前选中的地点
    if (state.draft[role] && input.value !== placeLabel(state.draft[role])) {
      state.draft[role] = null;
      var hint = role === "origin" ? els.originHint : els.destHint;
      setText(hint, "");
      hint.classList.remove("is-set");
    }
    clearTimeout(searchTimer);
    if (searchComposing) return; // 拼音还没上屏，等选好字（compositionend）再搜
    state.suggestError = "";
    if (!input.value.trim()) return searchPlaces(role, ""); // 清空了：马上回到最近路线，不用等
    searchTimer = setTimeout(function () {
      searchPlaces(role, input.value);
    }, SEARCH_DELAY_MS);
  }

  // 拼音输入法：开始打拼音时不搜，选好字以后搜一次。
  // Chrome 选字后不一定再发 input 事件，所以在 compositionend 里主动触发一次。
  function watchComposition(input, onDone) {
    input.addEventListener("compositionstart", function () {
      searchComposing = true;
      clearTimeout(searchTimer);
    });
    input.addEventListener("compositionend", function () {
      searchComposing = false;
      onDone();
    });
    // 打拼音打到一半收起了键盘、没有 compositionend 时，别让搜索一直停着
    input.addEventListener("blur", function () {
      searchComposing = false;
    });
  }

  function geoErrorText(error) {
    if (!error) return "定位失败";
    if (error.code === 1) return "定位权限被拒绝";
    if (error.code === 2) return "车机暂时拿不到位置";
    if (error.code === 3) return "定位超时";
    return "定位失败";
  }

  // 要一次当前位置：先要精确的，超时或拿不到就退一步要粗略的（规则见 core.geoRequestOptions）。
  // where 只用来记日志，说明是哪里要的定位。
  function requestPosition(where, onOk, onFail) {
    function attempt(index, lastCode) {
      var options = C.geoRequestOptions(index, lastCode);
      navigator.geolocation.getCurrentPosition(
        function (position) {
          if (index > 0) logEvent("geo-coarse", { where: where });
          onOk(position);
        },
        function (error) {
          var code = (error && error.code) || 0;
          if (C.geoRequestOptions(index + 1, code)) {
            attempt(index + 1, code);
            return;
          }
          logEvent("geo-fail", { where: where, code: code, tries: index + 1 });
          onFail(error);
        },
        options
      );
    }
    attempt(0, null);
  }

  function useCurrentLocationAsOrigin() {
    if (!navigator.geolocation) {
      setPlannerStatus("这台车机的浏览器不提供定位，请手动搜索起点。", true);
      return;
    }
    els.originHere.disabled = true;
    setText(els.originHere, "定位中");
    function done() {
      els.originHere.disabled = false;
      setText(els.originHere, "当前位置");
    }
    requestPosition(
      "origin",
      function (position) {
        state.geoPermission = "已允许";
        var fix = fixFromPosition(position);
        state.lastFix = fix;
        if (fix.accuracy !== null && fix.accuracy > C.MATCH_MAX_ACCURACY_M) {
          done();
          setPlannerStatus("定位精度只有约 " + Math.round(fix.accuracy) + " 米，请手动搜索起点。", true);
          return;
        }
        var regeo = "?coord=wgs84&lng=" + fix.lng + "&lat=" + fix.lat;
        carApi("regeo", "/api/car/reverse-geocode" + regeo, "/api/reverse-geocode" + regeo).then(
          function (data) {
            done();
            var location = data.location || {};
            var gcj = C.num(location.lng) !== null ? { lng: Number(location.lng), lat: Number(location.lat) } : C.wgs84ToGcj02(fix.lng, fix.lat);
            setPlace("origin", { name: data.name || "当前位置", district: data.district || "", address: data.address || "", lng: gcj.lng, lat: gcj.lat });
            setPlannerStatus("起点已设为当前位置。", false);
          },
          function () {
            done();
            var gcj = C.wgs84ToGcj02(fix.lng, fix.lat);
            setPlace("origin", { name: "当前位置", district: "", address: "", lng: gcj.lng, lat: gcj.lat });
            setPlannerStatus("起点已设为当前位置（地名解析失败）。", false);
          }
        );
      },
      function (error) {
        done();
        state.geoError = geoErrorText(error);
        if (error && error.code === 1) state.geoPermission = "已拒绝";
        setPlannerStatus(state.geoError + "，请手动搜索起点。", true);
      }
    );
  }

  // ---------- 规划：生成路线 ----------

  function setPlannerStatus(message, isError) {
    setText(els.plannerStatus, message || "");
    els.plannerStatus.classList.toggle("is-error", Boolean(isError));
  }

  function routeRequestBody(origin, destination, waypoints, strategies) {
    var body = {
      origin: { lng: origin.lng, lat: origin.lat },
      destination: { lng: destination.lng, lat: destination.lat },
      sample_interval_m: C.sampleIntervalFor(origin, destination),
      strategies: strategies,
    };
    if (waypoints && waypoints.length) {
      body.waypoints = waypoints.map(function (place) {
        return { lng: place.lng, lat: place.lat };
      });
    }
    return body;
  }

  // 算路。优先用精简接口（回应小七倍左右，车机网络慢时原接口的回应经常收不完）；
  // 后端还没升级到带精简接口的版本时，自动退回原接口。返回的方案里 samples 都是普通列表。
  var compactRouteApi = true;

  function requestRouteOptions(body, timeoutMs, retries) {
    var init = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), timeoutMs: timeoutMs };
    if (retries !== undefined) init.retries = retries;
    var startedAt = Date.now();
    function usable(data) {
      var timing = (data && data.timing) || {};
      logEvent("route-time", {
        ms: Date.now() - startedAt,
        fetch: C.num(timing.fetch_ms) === null ? -1 : timing.fetch_ms,
        wait: C.num(timing.wait_ms) === null ? -1 : timing.wait_ms, // 在服务器上排队等着算高程
        build: C.num(timing.build_ms) === null ? -1 : timing.build_ms,
        step: body.sample_interval_m,
      });
      return usableOptions(data);
    }
    function usableOptions(data) {
      return (data.options || [])
        .map(function (option) {
          if (option && option.samples) option.samples = C.expandSamples(option.samples);
          return option;
        })
        .filter(function (option) {
          return option && option.samples && option.samples.length >= 2;
        });
    }
    if (!compactRouteApi) return api("/api/amap-driving-options", init).then(usable);
    return api("/api/car/route-options", init).then(usable, function (error) {
      if (C.isMissingEndpoint(error)) {
        compactRouteApi = false;
        logEvent("route-api", { compact: "missing" });
        return api("/api/amap-driving-options", init).then(usable);
      }
      throw error;
    });
  }

  function generateRoute() {
    if (state.generating) return;
    if (!state.draft.origin) {
      setPlannerStatus("请先从列表里选一个起点。", true);
      if (els.originInput.value.trim()) searchPlaces("origin", els.originInput.value);
      return;
    }
    if (!state.draft.destination) {
      setPlannerStatus("请先从列表里选一个终点。", true);
      if (els.destInput.value.trim()) searchPlaces("destination", els.destInput.value);
      return;
    }
    var origin = state.draft.origin;
    var destination = state.draft.destination;
    var waypoints = state.draft.waypoints.slice();
    state.generating = true;
    state.pendingRetry = null;
    els.generateBtn.disabled = true;
    setText(els.generateBtn, "生成中…");
    setPlannerStatus("正在算路线和全程海拔，长途可能要等几秒。", false);

    var seq = ++generateSeq; // 期间又点了一次生成、或者已经选定了方案，这一轮后到的结果就不要了
    var gotAny = false;
    var finished = false;

    function finish() {
      if (finished) return;
      finished = true;
      state.generating = false;
      state.optionsLoading = false;
      els.generateBtn.disabled = false;
      setText(els.generateBtn, generateLabel());
    }

    // failures：重试过后还是失败的批，每项 { index, error }
    function allDone(failures) {
      var current = seq === generateSeq;
      finish();
      if (!current) return;
      if (!gotAny) {
        // 两批都失败时，报第一批（主要的那批）的原因
        var main = failures.filter(function (failure) {
          return failure.index === 0;
        })[0];
        var error = (main || failures[0] || {}).error || new Error("没有返回可用路线，请换一个起点或终点。");
        if (error.kind === "network") {
          setPlannerStatus("当前没有网络，恢复后自动继续生成。", true);
          state.pendingRetry = generateRoute;
        } else {
          state.pendingPick = null;
          setPlannerStatus(error.message || "路线生成失败，请稍后重试。", true);
        }
        if (state.sideMode === "keypad") {
          state.sideMode = "recent";
          renderSide();
        }
        return;
      }
      if (state.pendingPick && !isPhone()) {
        state.pendingPick = null;
        toast("车上算出的方案和手机上选的不完全一样，请重新选一条", 6000);
      }
      // 有一批再要一次还是没要到：方案页标题下面提示一句，不然只看到少了几条、不知道为什么
      var missing = failures.filter(function (failure) {
        return C.isBatchMissing(failure.error);
      });
      state.optionsMissing = missing.length;
      if (missing.length) logEvent("route-batch", { batch: missing[0].index, missing: missing.length, kind: missing[0].error.kind || "", status: missing[0].error.status || 0 });
      renderSide();
      // 方案都到齐了，按最终的范围要一次底图；在这之前地图上先只画路线
      if (!els.planner.hidden && state.sideMode === "options") requestOptionsMap(state.options);
    }

    function onPart(options, index, pending) {
      if (seq !== generateSeq || !options.length) return;
      if (!gotAny) {
        gotAny = true;
        state.options = [];
        state.optionsMissing = 0;
        state.optionsOrigin = origin;
        state.optionsDestination = destination;
        state.optionsWaypoints = waypoints;
        state.sideMode = "options";
        state.optionIndex = 0;
        setPlannerStatus("", false);
      }
      var selected = state.options[state.optionIndex];
      state.options = C.retagOptions(C.mergeOptions(state.options, options, MAX_OPTIONS_SHOWN));
      state.optionIndex = Math.max(0, state.options.indexOf(selected));
      // 路线码里带着“手机上选的方案”：找到同一条就直接用，不用在车上再选一次
      var picked = state.pendingPick && !isPhone() ? C.matchPickedOption(state.options, state.pendingPick) : -1;
      if (picked >= 0) {
        state.pendingPick = null;
        state.optionIndex = picked;
        generateSeq += 1; // 已经选定，后到的那批不用了
        finish();
        logEvent("pick", { index: picked, of: state.options.length });
        confirmOption();
        toast("已按手机上选的方案 " + (picked + 1) + " 准备好路线，点“开始跟随”出发", 6000);
        return;
      }
      state.optionsLoading = pending > 0; // 还有一批没回来（或者失败了正在再要一次）
      // 底图要等方案到齐再取；先放一个只有范围的占位，地图上能先画出路线
      state.optionsMap = {
        key: ++optionsMapSeq,
        bounds: C.routeBounds(
          state.options.map(function (option) {
            return option.samples;
          })
        ),
        status: "loading",
        src: "",
        view: null,
        width: 0,
        height: 0,
      };
      renderSide();
    }

    C.runBatches({
      batches: ROUTE_BATCHES,
      gapMs: ROUTE_BATCH_GAP_MS,
      request: function (strategies) {
        return requestRouteOptions(routeRequestBody(origin, destination, waypoints, strategies), 90000);
      },
      active: function () {
        return seq === generateSeq;
      },
      onPart: onPart,
      onRetry: function (index, error) {
        logEvent("route-batch", { batch: index, again: 1, kind: error.kind || "", status: error.status || 0 });
      },
      onError: function (error, index) {
        logEvent("route-batch", { batch: index, show: String((error && error.message) || error).slice(0, 80) });
      },
      onDone: allDone,
    });
  }

  var generateSeq = 0;

  // ---------- 规划：右侧列表 ----------

  function drawSparkline(canvas, samples, lineColor) {
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    var width = canvas.clientWidth || 200;
    var height = canvas.clientHeight || 64;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    var list = C.thinSamples(samples, 160).filter(C.hasElevation);
    if (list.length < 2) return;
    var total = Number(list[list.length - 1].distance_m) || 1;
    var min = Infinity;
    var max = -Infinity;
    list.forEach(function (sample) {
      min = Math.min(min, sample.elevation_m);
      max = Math.max(max, sample.elevation_m);
    });
    var span = Math.max(40, max - min);
    var styles = getComputedStyle(document.documentElement);
    var smoothed = C.smoothElevations(list, 2);
    ctx.beginPath();
    curveThrough(
      ctx,
      list.map(function (sample, index) {
        return { x: (Number(sample.distance_m) / total) * width, y: height - 3 - ((smoothed[index] - min) / span) * (height - 8) };
      })
    );
    ctx.lineWidth = Math.max(1.5, height / 28);
    ctx.lineJoin = "round";
    ctx.strokeStyle = lineColor || styles.getPropertyValue("--accent").trim();
    ctx.stroke();
    ctx.lineTo(width, height);
    ctx.lineTo(0, height);
    ctx.closePath();
    var gradient = ctx.createLinearGradient(0, 0, 0, height);
    gradient.addColorStop(0, styles.getPropertyValue("--chart-fill-top").trim());
    gradient.addColorStop(1, styles.getPropertyValue("--chart-fill-bottom").trim());
    ctx.fillStyle = gradient;
    ctx.fill();
  }

  // ---------- 规划：路线方案 ----------
  // 版式照蔚来导航的路线规划页：左边面板竖排各方案（用时大字，选中的用强调色），
  // 右边是一张大地图（所有方案画在一起，选中的加粗）和选中方案的高程走势。点一条是选中，点“开始使用”才生效。

  var optionsMapSeq = 0;

  // 向后端要一张不带路线的高德底图。map 里先放好 bounds、width、height；
  // stillWanted() 返回 false 说明这张图已经用不上了（换了路线），结果直接丢掉。
  function loadBaseMap(map, stillWanted, redraw) {
    var bounds = map.bounds;
    if (!bounds) {
      map.status = "fail";
      return;
    }
    map.status = "loading";
    carApi("map", "/api/car/static-map", "/api/amap-static-route-map", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        points: [
          { lng: bounds.minLng, lat: bounds.minLat },
          { lng: bounds.maxLng, lat: bounds.maxLat },
        ],
        coord: "gcj02",
        draw_route: false,
        draw_markers: false,
        draw_highlight: false,
        map_style: "standard",
        width: map.width,
        height: map.height,
      }),
      timeoutMs: 20000,
      retries: 1,
    }).then(
      function (data) {
        if (!stillWanted()) return;
        var view = data && data.map_view;
        var ok = data && /^data:image\//.test(String(data.image_data_url || "")) && view && view.center && isFinite(Number(view.zoom));
        map.status = ok ? "ok" : "fail";
        if (ok) {
          map.src = data.image_data_url;
          map.view = { center: { lng: Number(view.center.lng), lat: Number(view.center.lat) }, zoom: Number(view.zoom) };
          // 以服务器实际出图的尺寸为准（一般就是我们要的尺寸）
          if (Number(view.width) > 0 && Number(view.height) > 0) {
            map.width = Number(view.width);
            map.height = Number(view.height);
          }
        } else {
          map.failedAt = Date.now();
        }
        redraw();
      },
      function (error) {
        if (!stillWanted()) return;
        map.status = "fail";
        map.failedAt = Date.now();
        logEvent("map-fail", { kind: error.kind || "", status: error.status || 0 });
        redraw();
      }
    );
  }

  function requestOptionsMap(options) {
    var key = ++optionsMapSeq;
    var bounds = C.routeBounds(
      options.map(function (option) {
        return option.samples;
      })
    );
    // 底图按预览框现在的宽高比去要；调用前预览框必须已经显示出来
    var size = C.mapRequestSize(els.previewMap.clientWidth, els.previewMap.clientHeight, MAP_LONG_SIDE);
    var map = { key: key, bounds: bounds, status: "loading", src: "", view: null, width: size.width, height: size.height };
    state.optionsMap = map;
    loadBaseMap(
      map,
      function () {
        return state.optionsMap === map;
      },
      drawPreviewMap
    );
  }

  function strokeRoute(ctx, samples, project) {
    ctx.beginPath();
    C.thinSamples(samples, 400).forEach(function (sample, index) {
      var p = project(sample);
      if (index === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    });
    ctx.stroke();
  }

  function dot(ctx, p, radius, fill) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
    ctx.beginPath();
    ctx.arc(p.x, p.y, radius * 0.66, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
  }

  // 在一个地图框里画底图、路线和圆点。方案预览和“按住曲线看位置”共用。
  //   target：{ canvas, img, note }
  //   routes：[{ samples, color, dim }]，dim 的画细、画淡，其余的加粗加白边
  //   marks： [{ point, radius, fill }]，按顺序画，radius 以 420 宽的图为基准
  function paintRouteMap(target, map, routes, marks) {
    var canvas = target.canvas;
    var img = target.img;
    var width = canvas.clientWidth;
    var height = canvas.clientHeight;
    if (!map || !map.bounds || !width || !height) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    var project;
    if (map.status === "ok") {
      // 底图等比铺满地图框。高德只给整数缩放级别，路线常常只占图的一半，
      // 所以再把底图最多放大 2 倍，让路线占满约 84%；投影用同样的（小数）级别，路线和底图仍然对得上。
      var baseW = map.width;
      var baseH = map.height;
      var cover = C.coverScale(baseW, baseH, width, height);
      var fitted = C.fitMapView(map.bounds, width / cover, height / cover, 0.84).zoom;
      var zoom = Math.max(map.view.zoom, Math.min(map.view.zoom + 1, fitted));
      var view = { center: map.view.center, zoom: zoom };
      if (img.getAttribute("src") !== map.src) img.setAttribute("src", map.src);
      img.style.width = baseW + "px";
      img.style.height = baseH + "px";
      img.style.left = ((width - baseW) / 2).toFixed(1) + "px";
      img.style.top = ((height - baseH) / 2).toFixed(1) + "px";
      img.style.transform = "scale(" + (cover * Math.pow(2, zoom - map.view.zoom)).toFixed(4) + ")";
      img.hidden = false;
      project = function (point) {
        var p = C.mercatorProject(point, view, baseW, baseH);
        return { x: (p.x - baseW / 2) * cover + width / 2, y: (p.y - baseH / 2) * cover + height / 2 };
      };
    } else {
      var plain = C.fitMapView(map.bounds, width, height, 0.84);
      img.hidden = true;
      project = function (point) {
        return C.mercatorProject(point, plain, width, height);
      };
    }
    target.note.hidden = map.status === "ok";
    setText(target.note, map.status === "loading" ? "地图加载中" : "底图不可用");

    var unit = Math.max(1, width / 420); // 线宽、圆点跟着图的大小走
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    routes.forEach(function (route) {
      if (!route.dim) return;
      ctx.globalAlpha = 0.5;
      ctx.strokeStyle = route.color;
      ctx.lineWidth = 2.2 * unit;
      strokeRoute(ctx, route.samples, project);
    });
    ctx.globalAlpha = 1;
    routes.forEach(function (route) {
      if (route.dim) return;
      ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
      ctx.lineWidth = 6 * unit;
      strokeRoute(ctx, route.samples, project);
      ctx.strokeStyle = route.color;
      ctx.lineWidth = 3.6 * unit;
      strokeRoute(ctx, route.samples, project);
    });
    (marks || []).forEach(function (mark) {
      if (mark.point) dot(ctx, project(mark.point), mark.radius * unit, mark.fill);
    });
  }

  function drawPreviewMap() {
    var mine = state.options[state.optionIndex];
    if (!mine) return;
    var routes = state.options.map(function (option, index) {
      return { samples: option.samples, color: C.routeColor(index), dim: index !== state.optionIndex };
    });
    var marks = (state.optionsWaypoints || []).map(function (place) {
      return { point: place, radius: 4.5, fill: "#3fb5ff" };
    });
    marks.push({ point: mine.samples[0], radius: 6, fill: "#2fd38a" });
    marks.push({ point: mine.samples[mine.samples.length - 1], radius: 6, fill: "#ff5d6c" });
    paintRouteMap({ canvas: els.previewMapRoute, img: els.previewMapBase, note: els.previewMapNote }, state.optionsMap, routes, marks);
  }

  // ---------- 按住高程曲线：在地图上看这个位置 ----------
  // 手指按在曲线上时，弹出一张全程地图，上面一个圆点跟着手指走；松手就收起。
  // 底图每条路线只取一次：刚从方案里选的路线直接沿用方案预览那张，其余情况第一次按下时再取（约 65 KB）。

  var SCRUB_MAP_W = 360;
  var SCRUB_MAP_H = 240;

  function ensureRouteMap() {
    var map = state.routeMap;
    if (map && map.profile === state.profile) {
      // 上次没取到（多半是没网），隔 30 秒再试
      if (map.status !== "fail" || Date.now() - (map.failedAt || 0) < 30000) return;
    }
    map = { profile: state.profile, bounds: C.routeBounds([state.samples]), status: "loading", src: "", view: null, width: SCRUB_MAP_W, height: SCRUB_MAP_H };
    state.routeMap = map;
    loadBaseMap(
      map,
      function () {
        return state.routeMap === map;
      },
      drawScrubMap
    );
  }

  // 刚从方案列表里选定路线时，方案预览的底图已经盖住这条路线，直接拿来用，省一次请求
  function adoptOptionsMap() {
    var from = state.optionsMap;
    if (!from || from.status !== "ok" || !state.profile) return;
    state.routeMap = { profile: state.profile, bounds: from.bounds, status: "ok", src: from.src, view: from.view, width: from.width, height: from.height };
  }

  function drawScrubMap() {
    if (els.scrubMap.hidden || state.scrubM === null || !state.routeMap || state.routeMap.profile !== state.profile) return;
    var samples = state.samples;
    var marks = [
      { point: samples[0], radius: 5, fill: "#2fd38a" },
      { point: samples[samples.length - 1], radius: 5, fill: "#ff5d6c" },
    ];
    if (state.following) marks.push({ point: C.positionAtDistance(samples, displayedPosition()), radius: 5, fill: cssColor("--accent") });
    marks.push({ point: C.positionAtDistance(samples, state.scrubM), radius: 8.5, fill: cssColor("--up") });
    paintRouteMap({ canvas: els.scrubMapRoute, img: els.scrubMapBase, note: els.scrubMapNote }, state.routeMap, [{ samples: samples, color: cssColor("--accent") }], marks);
  }

  function showScrubMap(clientX) {
    if (!state.profile || state.samples.length < 2) return;
    // 地图放在手指的另一侧，不挡住正在看的那段曲线
    var rect = els.chartWrap.getBoundingClientRect();
    els.scrubMap.classList.toggle("is-left", clientX - rect.left > rect.width / 2);
    els.scrubMap.hidden = false;
    ensureRouteMap();
    drawScrubMap();
  }

  function hideScrubMap() {
    els.scrubMap.hidden = true;
  }

  function cssColor(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  }

  function drawOptionPreview() {
    var option = state.options[state.optionIndex];
    if (!option || els.routePreview.hidden) return;
    var summary = option.summary || {};
    var range = C.elevationRange(option.samples);
    setText(
      els.previewMeta,
      "方案 " + (state.optionIndex + 1) + " · 爬升 " + Math.round(summary.total_ascent_m || 0) + " m · 下降 " + Math.round(summary.total_descent_m || 0) + " m"
    );
    setText(els.previewMax, range ? "最高 " + Math.round(range.max) + " m" : "");
    setText(els.previewMin, range ? "最低 " + Math.round(range.min) + " m" : "");
    drawSparkline(els.previewChart, option.samples, C.routeColor(state.optionIndex));
    drawPreviewMap();
  }

  function selectOption(index) {
    if (!state.options[index]) return;
    state.optionIndex = index;
    var rows = els.routeList.children;
    for (var i = 0; i < rows.length; i += 1) {
      rows[i].classList.toggle("is-selected", i === index);
      rows[i].setAttribute("aria-pressed", i === index ? "true" : "false");
    }
    drawOptionPreview();
  }

  function renderRouteRow(option, index) {
    var summary = option.summary || {};
    var route = option.route || {};
    var analysis = option.analysis || {};
    var row = el("button", "route-row" + (index === state.optionIndex ? " is-selected" : ""));
    row.type = "button";
    row.setAttribute("aria-pressed", index === state.optionIndex ? "true" : "false");

    var head = el("div", "route-row-head");
    var swatch = el("i", "option-swatch");
    swatch.style.background = C.routeColor(index);
    head.appendChild(swatch);
    head.appendChild(el("span", "route-row-name", "方案 " + (index + 1) + " · " + (option.strategy_label || "路线")));
    var seen = {};
    (option.recommendation_tags || []).slice(0, 2).forEach(function (tag) {
      if (seen[tag]) return;
      seen[tag] = true;
      head.appendChild(el("span", "tag", tag));
    });
    row.appendChild(head);

    row.appendChild(el("b", "route-row-time", C.fmtDuration(route.duration_s)));

    var meta = [C.fmtDistance(route.distance_m || summary.distance_m)];
    // 和行车页一样用箭头表示爬升、下降，四项才能在一行里放下
    meta.push("↑" + Math.round(summary.total_ascent_m || 0) + " m");
    meta.push("↓" + Math.round(summary.total_descent_m || 0) + " m");
    if (C.num(summary.max_elevation_m) !== null) meta.push("最高 " + Math.round(summary.max_elevation_m) + " m");
    var metaLine = el("p", "route-row-meta");
    meta.forEach(function (text) {
      metaLine.appendChild(el("span", "", text));
    });
    row.appendChild(metaLine);

    var coverage = C.num(summary.coverage_ratio);
    var note = analysis.difficulty_label || "";
    if (coverage !== null && coverage < 0.95) note += (note ? " · " : "") + "高程覆盖 " + Math.round(coverage * 100) + "%";
    if (note) row.appendChild(el("p", "route-row-note", note));
    var high = altitudeNote(option.samples);
    if (high) row.appendChild(el("p", "route-row-note is-high", high));

    row.addEventListener("click", function () {
      selectOption(index);
    });
    return row;
  }

  function renderRoutePane() {
    var list = els.routeList;
    list.textContent = "";
    if (!state.options[state.optionIndex]) state.optionIndex = 0;
    state.options.forEach(function (option, index) {
      list.appendChild(renderRouteRow(option, index));
    });
    // 等版式排好再画，画布才量得到尺寸
    setTimeout(drawOptionPreview, 0);
  }

  function confirmOption() {
    var option = state.options[state.optionIndex];
    if (!option) return;
    if (isPhone()) {
      // 手机上不在本机使用路线：把起终点、途经点和选中的是哪一条发到车机
      sendToCar(option);
      return;
    }
    activateProfile(option, state.optionsOrigin, state.optionsDestination, state.optionsWaypoints);
    adoptOptionsMap();
  }

  // 从方案列表回到填起终点
  function backToForm() {
    state.sideMode = "recent";
    renderSide();
  }

  function renderSide() {
    var list = els.sideList;
    list.textContent = "";
    // 有方案可挑时，左边面板换成方案列表，右边换成预览；其余情况是表单 + 右边列表
    var picking = state.sideMode === "options" && state.options.length > 0;
    els.planner.setAttribute("data-mode", picking ? "options" : "form");
    els.plannerForm.hidden = picking;
    els.routePane.hidden = !picking;
    els.optionBack.hidden = !picking;
    els.sideBox.hidden = picking;
    els.routePreview.hidden = !picking;
    setText(els.plannerTitle, picking ? routeTitle(state.optionsOrigin, state.optionsDestination, state.optionsWaypoints) : "选择路线");
    setText(
      els.plannerTip,
      picking
        ? C.optionsTip({ count: state.options.length, loading: state.optionsLoading, missing: state.optionsMissing, phone: isPhone() })
        : isPhone()
          ? "选好起终点，发到车机"
          : "建议停车时操作"
    );
    // 有一组方案没取到时这行字用提示色，和平常的说明区分开
    els.plannerTip.classList.toggle("is-warn", picking && !state.optionsLoading && state.optionsMissing > 0);
    if (picking) {
      renderRoutePane();
      return;
    }
    if (state.sideMode === "suggest") {
      setText(
        els.sideTitle,
        state.placePick ? "点选一个地点，" + placeSlotVerb(state.placePick) : state.suggestRole === "origin" ? "选择起点" : state.suggestRole === "waypoint" ? "选择途经点" : "选择终点"
      );
      if (state.suggestions === null) {
        list.appendChild(el("p", "list-empty", "搜索中…"));
        return;
      }
      if (!state.suggestions.length) {
        list.appendChild(el("p", "list-empty", state.suggestError || "没有找到，换个更具体的地名试试"));
        return;
      }
      state.suggestions.forEach(function (place) {
        var item = el("button", "item");
        item.type = "button";
        item.appendChild(el("b", "", place.name));
        item.appendChild(el("span", "", (place.district || "") + (place.address ? " " + place.address : "")));
        item.addEventListener("click", function () {
          if (state.placePick) {
            finishPlacePick(place);
            return;
          }
          if (state.suggestRole === "waypoint") addWaypoint(place);
          else setPlace(state.suggestRole, place);
          state.sideMode = "recent";
          setPlannerStatus("", false);
          renderSide();
          if (state.suggestRole === "origin" && !state.draft.destination) els.destInput.focus();
          else if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
        });
        list.appendChild(item);
      });
      return;
    }
    if (state.sideMode === "keypad") {
      setText(els.sideTitle, "输入手机上显示的 6 位路线码");
      list.appendChild(buildKeypad());
      return;
    }
    if (state.sideMode === "sendcode" && state.sendCode) {
      setText(els.sideTitle, "路线码 · " + state.sendCode.title);
      list.appendChild(buildSendCodeView());
      return;
    }
    setText(els.sideTitle, "常用地点和最近路线");
    list.appendChild(renderPlaces());
    var recent = readStore(STORE.recent, []);
    recent.forEach(function (item) {
      if (!item || !item.origin || !item.destination) return;
      var node = el("button", "item");
      node.type = "button";
      node.appendChild(el("b", "", routeTitle(item.origin, item.destination, item.waypoints)));
      node.appendChild(el("span", "", "点一下填入起终点并生成路线"));
      node.addEventListener("click", function () {
        setPlace("origin", item.origin);
        setPlace("destination", item.destination);
        setWaypoints(item.waypoints);
        generateRoute();
      });
      list.appendChild(node);
    });
    var sample = el("button", "item");
    sample.type = "button";
    sample.appendChild(el("b", "", "示例：" + routeTitle(SAMPLE_ROUTE.origin, SAMPLE_ROUTE.destination)));
    sample.appendChild(el("span", "", "没想好去哪？先用这条看看效果"));
    sample.addEventListener("click", function () {
      setPlace("origin", SAMPLE_ROUTE.origin);
      setPlace("destination", SAMPLE_ROUTE.destination);
      setWaypoints([]);
      generateRoute();
    });
    list.appendChild(sample);
  }

  // ---------- 常用地点 ----------
  // 家、公司和最多 6 个其他地点，存在本机。点一下填进起点或终点（最后碰过哪个输入框就填哪个，默认终点）。
  // 设置的办法：点空着的格子（或“改”），然后搜索并点选一个地点。

  function placeSlotVerb(slot) {
    return slot === "home" ? "设为“家”" : slot === "work" ? "设为“公司”" : "加入常用地点";
  }

  function savePlaces() {
    writeStore(STORE.places, state.places);
  }

  function usePlace(place, label) {
    var role = state.lastRole === "origin" ? "origin" : "destination";
    setPlace(role, place);
    setPlannerStatus((role === "origin" ? "起点" : "终点") + "已填入" + label + "。", false);
  }

  function startPlacePick(slot) {
    if (state.placePick === slot) {
      cancelPlacePick();
      return;
    }
    // 借终点输入框来搜；原来选好的终点先记着，挑完放回去
    if (!state.placePick) state.placePickKeep = state.draft.destination;
    state.placePick = slot;
    state.draft.destination = null;
    els.destInput.value = "";
    setText(els.destHint, "");
    els.destHint.classList.remove("is-set");
    setPlannerStatus("在“终点”框里搜索一个地点，点选后" + placeSlotVerb(slot) + "。", false);
    renderSide();
    els.destInput.focus();
  }

  function endPlacePick() {
    state.placePick = null;
    setPlace("destination", state.placePickKeep);
    state.placePickKeep = null;
    state.sideMode = "recent";
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  }

  function cancelPlacePick() {
    if (!state.placePick) return;
    endPlacePick();
    setPlannerStatus("", false);
    renderSide();
  }

  function finishPlacePick(place) {
    var slot = state.placePick;
    state.places = C.savePlace(state.places, slot, place);
    savePlaces();
    endPlacePick();
    setPlannerStatus("已把“" + placeLabel(place) + "”" + placeSlotVerb(slot) + "。", false);
    renderSide();
  }

  function placeCard(slot, index, label, place) {
    var picking = state.placePick === slot && (slot !== "other" || index < 0);
    var card = el("div", "place-card" + (place ? "" : " is-empty") + (picking ? " is-picking" : ""));
    var main = el("button", "place-main");
    main.type = "button";
    main.appendChild(el("b", "", label));
    main.appendChild(el("span", "", picking ? "搜索后点选，再点这里取消" : place ? (slot === "other" ? place.district || place.address || "" : placeLabel(place)) : "点一下设置"));
    main.addEventListener("click", function () {
      if (picking || !place) startPlacePick(slot);
      else usePlace(place, slot === "other" ? "“" + label + "”" : label);
    });
    card.appendChild(main);
    if (place) {
      var act = el("button", "place-act", slot === "other" ? "×" : "改");
      act.type = "button";
      act.setAttribute("aria-label", slot === "other" ? "删除 " + label : "重新设置" + label);
      act.addEventListener("click", function () {
        if (slot === "other") {
          state.places = C.removePlace(state.places, "other", index);
          savePlaces();
          renderSide();
        } else {
          startPlacePick(slot);
        }
      });
      card.appendChild(act);
    }
    return card;
  }

  function renderPlaces() {
    var box = el("div", "places");
    box.appendChild(placeCard("home", -1, "家", state.places.home));
    box.appendChild(placeCard("work", -1, "公司", state.places.work));
    state.places.others.forEach(function (place, index) {
      box.appendChild(placeCard("other", index, placeLabel(place), place));
    });
    if (state.places.others.length < C.MAX_OTHER_PLACES) box.appendChild(placeCard("other", -1, "＋ 添加", null));
    return box;
  }

  // ---------- 手机 → 车机 路线码 ----------

  function linkErrorText(error, fallback) {
    // 后端还没升级时，FastAPI 会返回默认的 Not Found
    if (error && error.status === 404 && error.detail === "Not Found") return "服务器还没有开通路线码功能。";
    return (error && error.message) || fallback;
  }

  function codeSlots(code) {
    var slots = el("div", "code-slots");
    for (var i = 0; i < 6; i += 1) {
      var slot = el("span", i < code.length ? "is-filled" : "", i < code.length ? code.charAt(i) : "");
      slots.appendChild(slot);
    }
    return slots;
  }

  function linkPlace(raw) {
    if (!raw) return null;
    var lng = C.num(raw.lng);
    var lat = C.num(raw.lat);
    if (lng === null || lat === null) return null;
    return {
      name: String(raw.name || "").slice(0, 80),
      district: String(raw.district || "").slice(0, 80),
      address: String(raw.address || "").slice(0, 160),
      lng: lng,
      lat: lat,
    };
  }

  function buildKeypad() {
    var view = el("div", "keypad-view");
    var slotsHolder = el("div");
    var message = el("p", "keypad-message");
    var pad = el("div", "keypad");
    function refresh() {
      slotsHolder.textContent = "";
      slotsHolder.appendChild(codeSlots(state.keypad));
      setText(message, state.keypadMessage || "在手机上点“发到车机”就能看到路线码");
      message.classList.toggle("is-error", state.keypadError);
    }
    function press(key) {
      if (state.linkBusy) return;
      if (key === "clear") state.keypad = "";
      else if (key === "back") state.keypad = state.keypad.slice(0, -1);
      else if (state.keypad.length < 6) state.keypad += key;
      state.keypadMessage = "";
      state.keypadError = false;
      refresh();
      if (state.keypad.length === 6) redeemCode(refresh);
    }
    ["1", "2", "3", "4", "5", "6", "7", "8", "9", "clear", "0", "back"].forEach(function (key) {
      var button = el("button", key.length > 1 ? "is-action" : "", key === "clear" ? "清空" : key === "back" ? "退格" : key);
      button.type = "button";
      button.addEventListener("click", function () {
        press(key);
      });
      pad.appendChild(button);
    });
    view.appendChild(slotsHolder);
    view.appendChild(message);
    view.appendChild(pad);
    refresh();
    return view;
  }

  function redeemCode(refresh) {
    var code = state.keypad;
    state.linkBusy = true;
    state.keypadMessage = "正在取路线…";
    state.keypadError = false;
    refresh();
    api("/api/car-link/redeem", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: code }) }).then(
      function (data) {
        state.linkBusy = false;
        var origin = linkPlace(data.origin);
        var destination = linkPlace(data.destination);
        if (!origin || !destination) {
          state.keypad = "";
          state.keypadMessage = "这个路线码里的起终点不完整，请在手机上重新生成。";
          state.keypadError = true;
          refresh();
          return;
        }
        var stops = cleanWaypoints(data.waypoints);
        state.keypad = "";
        state.keypadMessage = "已取到：" + routeTitle(origin, destination, stops) + "，正在生成路线…";
        refresh();
        setPlace("origin", origin);
        setPlace("destination", destination);
        setWaypoints(stops);
        state.pendingPick = data.pick && C.num(data.pick.distance_m) !== null ? data.pick : null;
        generateRoute();
      },
      function (error) {
        state.linkBusy = false;
        state.keypad = "";
        state.keypadMessage = linkErrorText(error, "取路线失败，请重试。");
        state.keypadError = true;
        refresh();
      }
    );
  }

  function openKeypad() {
    state.keypad = "";
    state.keypadMessage = "";
    state.keypadError = false;
    state.sideMode = "keypad";
    setPlannerStatus("", false);
    renderSide();
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  }

  function buildSendCodeView() {
    var view = el("div", "code-view");
    view.appendChild(codeSlots(state.sendCode.code));
    var tip = el("p");
    tip.appendChild(document.createTextNode("到车机上点"));
    tip.appendChild(el("b", "", "“输入手机路线码”"));
    tip.appendChild(document.createTextNode("，输入这 6 位数字。" + C.fmtClock(new Date(state.sendCode.expiresAt)) + " 前有效，只能用一次。"));
    if (state.sendCode.picked) tip.appendChild(document.createTextNode("车机会直接用你选的方案 " + state.sendCode.picked + "。"));
    view.appendChild(tip);
    return view;
  }

  // pickedOption：在方案页点“发到车机”时是选中的那条方案，车机收到后会直接用它；
  // 在表单上直接点“发到车机”时没有，车机收到后自己选。
  function sendToCar(pickedOption) {
    if (state.linkBusy) return;
    var origin = linkPlace(pickedOption ? state.optionsOrigin : state.draft.origin);
    var destination = linkPlace(pickedOption ? state.optionsDestination : state.draft.destination);
    if (!origin || !destination) {
      setPlannerStatus("请先选好起点和终点，再发到车机。", true);
      return;
    }
    state.linkBusy = true;
    els.sendToCarBtn.disabled = true;
    setPlannerStatus("正在生成路线码…", false);
    var stops = cleanWaypoints(pickedOption ? state.optionsWaypoints : state.draft.waypoints);
    var body = { origin: origin, destination: destination, waypoints: stops };
    var pickedRoute = (pickedOption && pickedOption.route) || {};
    if (C.num(pickedRoute.distance_m) !== null && Number(pickedRoute.distance_m) > 0) {
      body.pick = { distance_m: Math.round(Number(pickedRoute.distance_m)) };
      if (C.num(pickedRoute.duration_s) !== null) body.pick.duration_s = Math.round(Number(pickedRoute.duration_s));
      if (C.num(pickedOption.strategy_value) !== null) body.pick.strategy_value = Number(pickedOption.strategy_value);
    }
    api("/api/car-link", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
      .then(
        function (data) {
          var code = String(data.code || "");
          if (!/^[0-9]{6}$/.test(code)) throw new Error("服务器返回的路线码不正确。");
          state.sendCode = {
            code: code,
            expiresAt: Date.now() + (Number(data.expires_in_s) || 1800) * 1000,
            title: routeTitle(origin, destination, stops),
            picked: body.pick ? state.optionIndex + 1 : 0,
          };
          state.sideMode = "sendcode";
          setPlannerStatus("路线码已生成，去车机上输入。", false);
          renderSide();
          // 手机屏幕小，路线码在表单下面，滚过去让它露出来
          if (isPhone() && els.sideBox.scrollIntoView) els.sideBox.scrollIntoView({ block: "start" });
        },
        function (error) {
          setPlannerStatus(linkErrorText(error, "路线码生成失败，请重试。"), true);
        }
      )
      .then(function () {
        state.linkBusy = false;
        els.sendToCarBtn.disabled = false;
      });
  }

  // ---------- 弹层 ----------

  function openPlanner() {
    // 输入框空着时，用当前路线的起终点预填
    var blank = !state.draft.origin && !els.originInput.value && !state.draft.destination && !els.destInput.value && !state.draft.waypoints.length;
    if (!state.draft.origin && !els.originInput.value && state.origin) setPlace("origin", state.origin);
    if (!state.draft.destination && !els.destInput.value && state.destination) setPlace("destination", state.destination);
    if (blank && state.waypoints.length) setWaypoints(state.waypoints);
    if (state.sideMode !== "sendcode") state.sideMode = state.options.length ? "options" : "recent";
    renderSide();
    els.planner.hidden = false;
  }

  // 设置页左边的分类菜单：切到哪一类，就只画哪一类的内容
  function setSettingsTab(tab) {
    state.settingsTab = tab;
    var buttons = els.settingsMenu.querySelectorAll("[data-settings-tab]");
    for (var i = 0; i < buttons.length; i += 1) {
      buttons[i].classList.toggle("is-active", buttons[i].getAttribute("data-settings-tab") === tab);
    }
    var pages = els.settings.querySelectorAll("[data-settings-pane]");
    for (var j = 0; j < pages.length; j += 1) {
      pages[j].hidden = pages[j].getAttribute("data-settings-pane") !== tab;
    }
    renderSettingsControls();
    if (tab === "diag") renderDiagnostics();
    if (tab === "log") renderLog();
    if (tab === "trips") renderTrips();
    setText(els.versionText, "当前版本 " + VERSION.replace("car-", ""));
  }

  function openSettings() {
    els.settings.hidden = false;
    setSettingsTab(state.settingsTab);
  }

  function closeSheet(sheet) {
    if (sheet === els.planner && isPhone()) return; // 手机上规划页就是主页面，不关
    if (sheet === els.planner) {
      cancelPlacePick();
      setTyping(null);
    }
    sheet.hidden = true;
    if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    drawChart();
  }

  // ---------- 定位与跟随 ----------

  function fixFromPosition(position) {
    var coords = position.coords || {};
    return {
      lng: Number(coords.longitude),
      lat: Number(coords.latitude),
      accuracy: C.num(coords.accuracy),
      speed: C.num(coords.speed),
      altitude: C.num(coords.altitude),
      time: Number(position.timestamp) || Date.now(),
    };
  }

  function startWatch() {
    if (watchId !== null || !navigator.geolocation) return;
    watchId = navigator.geolocation.watchPosition(onFix, onFixError, { enableHighAccuracy: true, maximumAge: 3000, timeout: 30000 });
  }

  function stopWatch() {
    if (watchId !== null && navigator.geolocation) navigator.geolocation.clearWatch(watchId);
    watchId = null;
  }

  function onFix(position) {
    var fix = fixFromPosition(position);
    if (!isFinite(fix.lng) || !isFinite(fix.lat)) return;
    var previous = state.lastFix;
    var now = Date.now();
    state.lastFix = fix;
    state.geoPermission = "已允许";
    state.geoError = "";

    // 最近一分多钟的定位点，用来判断车在不在动
    state.fixes.push({ time: now, lng: fix.lng, lat: fix.lat });
    while (state.fixes.length && now - state.fixes[0].time > 90000) state.fixes.shift();
    if (state.gpsGap) {
      state.gpsGap = false;
      if (previous) logEvent("gps-back", { gapS: Math.round((now - previous.receivedAt) / 1000) });
    }
    fix.receivedAt = now;

    if (fix.speed !== null && fix.speed >= 0) {
      state.speedMps = fix.speed;
    } else if (previous) {
      var dt = (fix.time - previous.time) / 1000;
      if (dt >= 1 && dt <= 30) state.speedMps = C.haversineM(previous, fix) / dt;
    }

    if (!state.following || state.paused || !state.profile || simFactor) {
      render();
      return;
    }
    matchFix(fix);
    trackFix(fix);
    maybeAlertOffRoute();
    maybeReplan();
    afterPositionChange();
  }

  // 把一个定位点对到当前路线上，更新跟随状态。
  function matchFix(fix) {
    var before = state.matchStatus;
    if (fix.accuracy !== null && fix.accuracy > C.MATCH_MAX_ACCURACY_M) {
      if (state.mode === "gps") state.matchStatus = "weak";
      noteMatchChange(before);
      return;
    }

    var threshold = C.matchThresholdM(fix.accuracy);
    var sinceTrusted = (Date.now() - state.lastTrustedAt) / 1000;
    var window_ = state.hasTrusted && state.mode === "gps" ? C.continuityWindow(state.currentM, sinceTrusted, state.total) : null;
    var match = C.matchLocation(state.samples, fix, window_ ? { window: window_ } : null);
    var globalMatch = window_ ? C.matchLocation(state.samples, fix) : match;
    // 连续性窗口里找不到、但全局能匹配上且已经丢了半分钟以上：允许重新捕获
    if ((!match || match.offsetM > threshold) && window_ && globalMatch && globalMatch.offsetM <= threshold && sinceTrusted > 30) match = globalMatch;

    if (match && match.offsetM <= threshold) {
      if (state.mode !== "gps") toast("已拿到车辆定位，切回实时跟随");
      state.mode = "gps";
      state.matchStatus = "trusted";
      state.hasTrusted = true;
      state.lastTrustedAt = Date.now();
      state.offRouteM = null;
      state.currentM = match.distanceM;
      state.replan.failures = 0;
      clearTimeout(gpsWaitTimer);
    } else if (state.mode === "gps" && window_ && globalMatch && globalMatch.offsetM <= threshold) {
      // 人在路线上，但离上次位置太远（比如出长隧道后定位跳变）：先不动，半分钟后接受
      state.matchStatus = "rematch";
    } else if (state.mode === "gps") {
      state.matchStatus = "off_route";
      state.offRouteM = globalMatch ? globalMatch.offsetM : null;
    }
    noteMatchChange(before);
  }

  function noteMatchChange(before) {
    if (state.matchStatus === before) return;
    var data = { from: before, to: state.matchStatus, km: km1(state.currentM) };
    if (state.matchStatus === "off_route" && state.offRouteM !== null) data.offM = Math.round(state.offRouteM);
    logEvent("match", data);
    state.offRouteSince = state.matchStatus === "off_route" ? Date.now() : null;
    if (state.matchStatus === "trusted") state.offRouteAlerted = false; // 回到路线上，下次偏离再提醒
  }

  function maybeAlertOffRoute() {
    var now = Date.now();
    var due = C.offRouteAlertDue({
      following: state.following && !state.paused,
      mode: state.mode,
      matchStatus: state.matchStatus,
      now: now,
      offRouteSince: state.offRouteSince,
      offRouteM: state.offRouteM,
      movedM: C.recentDisplacementM(state.fixes, now, MOVE_WINDOW_MS),
      alreadyAlerted: state.offRouteAlerted,
    });
    if (!due) return;
    state.offRouteAlerted = true;
    var replanning = state.settings.offRoute === "replan";
    logEvent("off-alert", { km: km1(state.currentM), offM: state.offRouteM === null ? -1 : Math.round(state.offRouteM) });
    say("offroute", replanning ? "off-route-replan" : "off-route");
    toast(replanning ? "已偏离规划路线，稍后自动重新规划" : "已偏离规划路线", 4000);
  }

  // ---------- 偏航自动重新规划 ----------

  function maybeReplan() {
    if (!state.profile || !state.following) return;
    var now = Date.now();
    var decision = C.replanDecision({
      enabled: state.settings.offRoute === "replan",
      following: state.following && !state.paused,
      mode: state.mode,
      matchStatus: state.matchStatus,
      busy: state.replan.busy,
      online: state.online,
      now: now,
      offRouteSince: state.offRouteSince,
      offRouteM: state.offRouteM,
      movedM: C.recentDisplacementM(state.fixes, now, MOVE_WINDOW_MS),
      lastAttemptAt: state.replan.lastAttemptAt,
      failures: state.replan.failures,
    });
    state.replan.why = decision.why;
    state.replan.retryInS = decision.retryInS || 0;
    if (decision.go) replan();
  }

  function replan() {
    var fix = state.lastFix;
    if (!fix || !state.destination || C.num(state.destination.lng) === null) return;
    var startedWith = state.profile;
    var here = C.wgs84ToGcj02(fix.lng, fix.lat);
    // 偏航前走到哪了，以最后一次对上路线的里程为准；已经过的途经点不再绕回去
    var stops = C.remainingWaypoints(state.waypoints, state.waypointMarks, state.currentM);
    state.replan.busy = true;
    state.replan.lastAttemptAt = Date.now();
    logEvent("replan-start", { km: km1(state.currentM), offM: state.offRouteM === null ? -1 : Math.round(state.offRouteM), stops: stops.length });
    renderInstrument();
    // 只快速补一次；再失败就交给 replanDecision 的退避
    requestRouteOptions(routeRequestBody(here, state.destination, stops, [C.strategyFromLabel(state.profile.strategy_label)]), 60000, 1).then(
      function (options) {
        state.replan.busy = false;
        var option = options[0];
        if (!option) {
          replanFailed({ kind: "empty", message: "没有返回可用路线" });
          return;
        }
        // 等结果的这段时间里情况可能变了
        if (!state.following || state.profile !== startedWith) {
          logEvent("replan-drop", { why: "route-changed" });
          return;
        }
        if (state.matchStatus === "trusted") {
          logEvent("replan-drop", { why: "back-on-route" });
          renderInstrument();
          return;
        }
        applyReplan(option, stops);
      },
      function (error) {
        state.replan.busy = false;
        replanFailed(error);
      }
    );
  }

  function replanFailed(error) {
    state.replan.failures += 1;
    logEvent("replan-fail", { kind: error.kind || "", n: state.replan.failures, msg: String(error.message || "").slice(0, 40) });
    renderInstrument();
  }

  // 用新路线替换当前路线，跟随不中断。
  function applyReplan(option, stops) {
    tripCloseLeg();
    state.profile = compactProfile(option);
    state.samples = state.profile.samples;
    state.total = C.totalDistance(state.samples);
    state.waypoints = stops;
    state.waypointMarks = C.locateWaypoints(state.samples, stops);
    state.currentM = 0;
    if (state.trip) {
      state.trip.legStartM = 0;
      state.trip.lastM = 0;
    }
    state.hasTrusted = false;
    state.lastTrustedAt = 0;
    state.matchStatus = "waiting";
    state.offRouteM = null;
    state.offRouteSince = null;
    state.offRouteAlerted = false;
    state.lastAlertKey = "";
    state.arrived = false;
    state.scrubM = null;
    state.replan.failures = 0;
    logEvent("replan-ok", { km: km1(state.total), stops: stops.length });
    if (state.lastFix) matchFix(state.lastFix); // 马上在新路线上对位，不等下一个定位点
    saveActiveRoute();
    toast("已按当前位置重新规划路线，剩余 " + C.fmtDistance(state.total), 4000);
    say("route-ready", "rerouted");
    afterPositionChange();
  }

  function onFixError(error) {
    state.geoError = geoErrorText(error);
    if (error && error.code === 1) {
      state.geoPermission = "已拒绝";
      if (state.following && state.mode === "gps" && !state.hasTrusted) enterEstimate("定位权限被拒绝，已改为按时间估算位置");
    }
    render();
  }

  function enterEstimate(reason) {
    state.mode = "estimate";
    state.matchStatus = "none";
    state.offRouteSince = null;
    clearTimeout(gpsWaitTimer);
    logEvent("estimate", { why: simFactor ? "sim" : !navigator.geolocation ? "no-geo" : state.geoPermission === "已拒绝" ? "denied" : "no-fix" });
    if (reason) toast(reason, 5000);
    render();
  }

  function startFollow() {
    if (!state.profile) {
      openPlanner();
      return;
    }
    if (state.following) return;
    if (state.arrived || state.total - state.currentM <= C.ARRIVAL_DISTANCE_M) state.currentM = 0;
    state.following = true;
    state.paused = false;
    state.arrived = false;
    state.hasTrusted = false;
    state.matchStatus = "waiting";
    state.offRouteM = null;
    state.offRouteSince = null;
    state.offRouteAlerted = false;
    state.gpsGap = false;
    state.fixes = [];
    state.replan.busy = false;
    state.replan.failures = 0;
    state.replan.lastAttemptAt = 0;
    state.lastAlertKey = "";
    lastTickAt = Date.now();
    var freshTrip = !state.trip;
    if (freshTrip) {
      state.trip = newTrip();
    } else {
      // 接着上次的行程：中间断开的这段时间算休息
      state.trip.restS += Math.max(0, Math.min(TRIP_RESUME_MS, Date.now() - Number(state.trip.lastAt || Date.now()))) / 1000;
      state.trip.lastAt = Date.now();
      state.trip.lastM = state.currentM;
    }
    logEvent("follow-start", { km: km1(state.currentM), total: km1(state.total), stops: state.waypoints.length });
    preloadVoices();
    requestWakeLock();
    if (simFactor) {
      enterEstimate("模拟行进 ×" + simFactor);
    } else if (!navigator.geolocation) {
      enterEstimate("这台车机的浏览器不提供定位，已改为按时间估算位置");
    } else {
      state.mode = "gps";
      startWatch();
      clearTimeout(gpsWaitTimer);
      gpsWaitTimer = setTimeout(function () {
        // 一个定位点都没收到才退到估算；收到了但不在路线上则继续等
        if (state.following && state.mode === "gps" && !state.hasTrusted && (!state.lastFix || Date.now() - state.lastFix.time > GPS_WAIT_MS)) {
          enterEstimate("20 秒没有拿到车辆定位，已改为按时间估算位置");
        }
      }, GPS_WAIT_MS);
    }
    afterPositionChange();
    if (freshTrip && state.following) {
      toast("出发，全程 " + C.fmtDistance(Math.max(0, state.total - state.currentM)) + "，一路平安", 5000);
      say("route-ready", "depart");
    }
  }

  function stopFollow(reason) {
    if (!state.following) return;
    logEvent("follow-stop", { why: reason || "", km: km1(state.currentM) });
    state.following = false;
    state.paused = false;
    state.mode = "idle";
    state.matchStatus = "none";
    state.offRouteSince = null;
    clearTimeout(gpsWaitTimer);
    stopWatch();
    releaseWakeLock();
    if (reason === "arrived") {
      state.arrived = true;
      state.currentM = state.total;
    }
    saveActiveRoute();
    saveLog();
    promoteOfflineCache(); // 行驶途中不换新版本，结束跟随后再换
    render();
    finishTrip(reason === "arrived" ? "arrived" : reason === "manual" ? "manual" : "switch");
    if (!dialogCurrent) promptUpdate(false); // 路上发现过新版本的话，这时候再问
  }

  // 退出当前路线：回到“还没有路线”的样子。最近路线、行程记录、常用地点、规划页里填的起终点都保留，
  // 只是不再有“当前路线”（刷新页面也不会恢复）。照手机版的“退出路线”做。
  function confirmExitRoute() {
    if (!state.profile || state.following) return;
    showDialog({
      title: "退出当前路线？",
      message: "退出后回到选择路线的页面。最近路线、行程记录和填好的起终点都会保留，可以马上重新生成。",
      okText: "退出路线",
      cancelText: "继续使用",
      onOk: exitRoute,
    });
  }

  function exitRoute() {
    stopFollow("exit");
    finishTrip("switch"); // 刷新页面后还挂着的行程，照常记进行程记录，不弹复盘
    logEvent("route-exit", { km: km1(state.currentM) });
    removeStore(STORE.active);
    state.profile = null;
    state.samples = [];
    state.total = 0;
    state.currentM = 0;
    state.arrived = false;
    state.origin = null;
    state.destination = null;
    state.waypoints = [];
    state.waypointMarks = [];
    state.options = []; // 不然规划页会直接显示刚才那条路线的方案
    state.altitude = { profile: null, entries: [], announced: {} };
    render();
    toast("已退出路线");
    if (!isPhone()) openPlanner();
  }

  function nudge(deltaM) {
    if (!state.profile) return;
    state.currentM = C.clamp(state.currentM + deltaM, 0, state.total);
    afterPositionChange();
  }

  function afterPositionChange() {
    if (state.following && state.total - state.currentM <= C.ARRIVAL_DISTANCE_M && (state.mode === "estimate" || state.matchStatus === "trusted")) {
      announce(C.buildAlert(state.profile, state.total));
      tripAdvance();
      stopFollow("arrived"); // 里面会弹出行程复盘
      return;
    }
    if (state.following && (state.mode === "estimate" || state.matchStatus === "trusted")) {
      announce(C.buildAlert(state.profile, state.currentM));
      maybeAltitudeAlert();
      tripAdvance();
    }
    if (Date.now() - lastSavedAt > 15000) saveActiveRoute();
    render();
  }

  function tick() {
    var now = Date.now();
    var dt = Math.min(5, (now - lastTickAt) / 1000);
    lastTickAt = now;
    setText(els.clock, C.fmtClock(new Date()));
    if (state.settings.theme === "auto") applyTheme();
    tripTick(dt);
    if (now - lastUpdateCheckAt > UPDATE_CHECK_MS) checkForUpdate(false);
    askMediaCache(false);
    if (state.following && !state.paused && state.mode === "estimate" && state.profile) {
      var speed = C.averageSpeedMps(state.profile) * (simFactor || 1);
      state.speedMps = simFactor ? speed / simFactor : null;
      state.currentM = C.advanceEstimate(state.currentM, dt, speed, state.total);
      afterPositionChange();
    } else if (state.following) {
      if (state.mode === "gps" && !state.paused) {
        var last = state.lastFix;
        if (last && last.receivedAt && !state.gpsGap && now - last.receivedAt > 15000) {
          state.gpsGap = true;
          logEvent("gps-gap", { km: km1(state.currentM) });
        }
        if (state.matchStatus === "off_route") {
          maybeAlertOffRoute();
          maybeReplan();
          renderInstrument();
        }
      }
      renderStatus();
    }
  }

  // ---------- 渲染：仪表 ----------

  function displayedPosition() {
    // 没开始跟随时从起点预览；跟随中显示当前位置
    return C.clamp(state.currentM, 0, state.total);
  }

  function positionIsLive() {
    return state.following && (state.mode === "estimate" || state.matchStatus === "trusted" || state.hasTrusted);
  }

  function renderStatus() {
    var chip = "idle";
    var text = "未跟随";
    var note = "";
    if (state.following) {
      if (state.paused) {
        chip = "waiting";
        text = "已暂停";
        note = "已暂停，位置不再推进。";
      } else if (state.mode === "estimate") {
        chip = "estimate";
        text = simFactor ? "模拟行进" : "估算位置";
        note = simFactor ? "模拟模式：按 " + simFactor + " 倍速沿路线推进。" : "没有车辆定位：按路线平均车速估算，可用 ±1 km 校正。";
      } else if (state.matchStatus === "trusted") {
        chip = "trusted";
        text = "实时定位";
        var accuracy = state.lastFix && state.lastFix.accuracy !== null ? " · 精度 ±" + Math.round(state.lastFix.accuracy) + " m" : "";
        note = "正在按车辆定位跟随" + accuracy;
      } else if (state.matchStatus === "off_route") {
        chip = "off";
        text = state.replan.busy ? "重新规划中" : "不在路线上";
        note = state.offRouteM !== null ? "当前位置离路线约 " + C.fmtDistance(state.offRouteM) + "。" : "当前位置不在这条路线上。";
      } else if (state.matchStatus === "rematch") {
        chip = "waiting";
        text = "重新匹配";
        note = "定位跳变较大，正在确认。";
      } else if (state.matchStatus === "weak") {
        chip = "weak";
        text = "定位信号弱";
        note = "定位精度不足，进度暂时保持不变。";
      } else {
        chip = "waiting";
        text = "等待定位";
        note = "正在等待车辆定位…" + (state.geoError ? "（" + state.geoError + "）" : "");
      }
    } else if (state.arrived) {
      text = "已到达";
      note = "已到达终点。";
    } else if (state.profile && state.currentM > 0) {
      note = "上次跟随到这里，点“继续跟随”接着走。";
    } else if (state.profile) {
      note = "点“开始跟随”后按车辆位置显示。";
    }
    els.locChip.setAttribute("data-state", chip);
    setText(els.locChipText, text);
    setText(els.followNote, note);
  }

  function offRouteMessage() {
    if (state.settings.offRoute !== "replan") return "回到路线后自动恢复；要换路线请点上方路线名重新规划。";
    if (state.replan.busy) return "正在按当前位置重新规划路线，原路线先保留。";
    if (!state.online) return "当前没有网络，恢复后自动重新规划；回到原路线也会自动恢复。";
    if (state.replan.failures) return "重新规划没成功，" + (state.replan.retryInS ? state.replan.retryInS + " 秒后" : "稍后") + "再试；回到原路线也会自动恢复。";
    if (state.replan.why === "not-moving") return "车停着时不会重新规划；开动后持续偏离会自动重新规划。";
    return "持续偏离约 20 秒后自动重新规划；回到原路线也会自动恢复。";
  }

  function renderInstrument() {
    var hasRoute = Boolean(state.profile);
    setText(els.routeTitle, hasRoute ? routeTitle(state.origin, state.destination, state.waypoints) : "点这里选择路线");
    setText(els.routeTitleLabel, hasRoute ? "当前路线 · 点击更换" : "当前路线");

    els.followBtn.classList.toggle("is-stop", state.following);
    setText(
      els.followBtn,
      !hasRoute ? "选择路线" : state.following ? "结束跟随" : state.arrived ? "重新跟随" : state.currentM > 0 ? "继续跟随" : "开始跟随"
    );
    var estimating = state.following && state.mode === "estimate";
    els.pauseBtn.hidden = !estimating;
    els.exitRouteBtn.hidden = !C.exitRouteVisible(hasRoute, state.following);
    els.nudgeBackBtn.hidden = !estimating;
    els.nudgeFwdBtn.hidden = !estimating;
    setText(els.pauseBtn, state.paused ? "继续" : "暂停");

    if (!hasRoute) {
      setText(els.elevLabel, "当前海拔");
      setText(els.elevValue, "--");
      els.elevValue.parentNode.classList.remove("is-estimated", "is-wide");
      setText(els.gradeValue, "--");
      els.gradeBox.classList.remove("is-climb", "is-descent");
      setText(els.speedValue, "--");
      setText(els.remainDistance, "--");
      setText(els.etaValue, "--");
      setText(els.remainAscent, "--");
      setText(els.remainDescent, "--");
      els.progressBar.style.width = "0%";
      els.nextStop.hidden = true;
      els.nextStop.parentNode.classList.remove("has-stop");
      els.alertCard.setAttribute("data-level", "idle");
      setText(els.alertTitle, C.greeting(new Date()));
      setText(els.alertMessage, "今天想去哪儿？点上方的路线框，选好起点和终点。");
      els.alertBadge.hidden = true;
      return;
    }

    var position = displayedPosition();
    var live = positionIsLive();
    setText(
      els.elevLabel,
      live ? (state.mode === "estimate" ? "估算位置海拔" : "当前海拔") : state.arrived ? "终点海拔" : position > 0 ? "上次位置海拔" : "起点海拔"
    );
    var shown = C.displayElevation(C.sampleAtDistance(state.samples, position));
    var interpolated = C.elevationAtDistance(state.samples, position);
    var elevation = interpolated !== null ? interpolated : shown.value;
    setText(els.elevValue, elevation === null ? "--" : String(Math.round(elevation)));
    els.elevValue.parentNode.classList.toggle("is-wide", elevation !== null && Math.round(elevation) >= 1000);
    els.elevValue.parentNode.classList.toggle("is-estimated", interpolated === null && shown.estimated);

    var grade = C.gradePercent(state.samples, position, 1000);
    setText(els.gradeValue, C.fmtGrade(grade));
    els.gradeBox.classList.toggle("is-climb", grade !== null && grade >= 1.5);
    els.gradeBox.classList.toggle("is-descent", grade !== null && grade <= -1.5);

    var speed = state.following && state.speedMps !== null ? Math.round(state.speedMps * 3.6) : null;
    setText(els.speedValue, speed === null ? "--" : String(speed));

    var remaining = Math.max(0, state.total - position);
    setText(els.remainDistance, C.fmtDistance(remaining));
    var route = state.profile.route || {};
    var totalDuration = C.num(route.duration_s);
    setText(els.etaLabel, state.following ? "预计到达" : "预计用时");
    // 开了一段之后，按“实际开得比计划快还是慢”修正后面的用时（规则见 core.paceFactor）。
    // 休息不用另外处理：到达时间是“现在 + 剩余用时”，停着的时候它自己就往后推。
    var pace = 1;
    if (state.following && state.trip && totalDuration !== null && state.total > 0) {
      pace = C.paceFactor(state.trip.drivenM, state.trip.movingS, totalDuration * (state.trip.drivenM / state.total));
    }
    if (totalDuration !== null && state.total > 0) {
      var remainingSeconds = totalDuration * (remaining / state.total) * pace;
      setText(els.etaValue, state.following ? C.fmtClock(new Date(Date.now() + remainingSeconds * 1000)) : C.fmtDurationShort(remainingSeconds));
    } else {
      setText(els.etaValue, "--");
    }

    // 下一个途经点：还有多远、几点到（没开始跟随时显示大约要开多久）。算法和到终点的一样，按里程比例摊总用时
    var stop = C.nextWaypoint(state.waypoints, state.waypointMarks, position);
    els.nextStop.hidden = !stop;
    els.nextStop.parentNode.classList.toggle("has-stop", Boolean(stop));
    if (stop) {
      // “途经点 1”这几个字永远完整，后面的地名放不下时才截断
      setText(els.nextStopNo, "途经点 " + (stop.index + 1));
      setText(els.nextStopName, placeLabel(stop.place));
      var stopText = C.fmtDistance(stop.remainingM);
      if (totalDuration !== null && state.total > 0) {
        var stopSeconds = totalDuration * (stop.remainingM / state.total) * pace;
        stopText += " · " + (state.following ? C.fmtClock(new Date(Date.now() + stopSeconds * 1000)) + " 到" : "约 " + C.fmtDurationShort(stopSeconds));
      }
      setText(els.nextStopValue, stopText);
    }
    var forward = C.forwardStats(state.samples, position);
    setText(els.remainAscent, forward.ascentM === null ? "--" : forward.ascentM + " m");
    setText(els.remainDescent, forward.descentM === null ? "--" : forward.descentM + " m");
    els.progressBar.style.width = (state.total > 0 ? (position / state.total) * 100 : 0).toFixed(1) + "%";

    var alert;
    if (state.following && state.mode === "gps" && state.matchStatus === "off_route") {
      alert = { level: "off", title: state.replan.busy ? "正在重新规划" : "不在这条路线上", badge: state.offRouteM !== null ? "偏离 " + C.fmtDistance(state.offRouteM) : "", message: offRouteMessage() };
    } else if (state.following && state.mode === "gps" && !state.hasTrusted) {
      alert = { level: "idle", title: "等待车辆定位", badge: "", message: "拿到定位后自动匹配到路线上。20 秒拿不到会改为估算。" };
    } else {
      alert = C.buildAlert(state.profile, position);
    }
    els.alertCard.setAttribute("data-level", alert.hard ? "hard" : alert.level);
    setText(els.alertTitle, alert.title);
    setText(els.alertMessage, alert.message);
    els.alertBadge.hidden = !alert.badge;
    setText(els.alertBadge, alert.badge || "");
  }

  function renderAhead() {
    var row = els.aheadRow;
    row.textContent = "";
    if (!state.profile) return;
    var position = displayedPosition();
    var aheadEnd = Math.min(state.total, position + 10000);
    if (aheadEnd - position >= 500) {
      var stats = C.forwardStats(state.samples, position, aheadEnd);
      var box = el("div", "ahead");
      box.appendChild(el("span", "label", "前方 " + (aheadEnd - position < 9999 ? C.fmtDistance(aheadEnd - position) : "10 km")));
      var value = el("b");
      if (stats.ascentM === null) {
        value.textContent = "数据不足";
      } else {
        value.appendChild(el("span", "up", "↑" + stats.ascentM));
        value.appendChild(document.createTextNode(" "));
        value.appendChild(el("span", "down", "↓" + stats.descentM));
        value.appendChild(document.createTextNode(" m"));
      }
      box.appendChild(value);
      row.appendChild(box);
    }
    var segments = C.upcomingSegments(state.profile, position, 2);
    segments.forEach(function (segment) {
      var box = el("div", "ahead segment");
      box.setAttribute("data-type", segment.hard ? "hard" : segment.type);
      var name = segment.type === "climb" ? "长上坡" : "长下坡";
      box.appendChild(el("span", "label", segment.active ? "正在经过 · " + name : C.fmtDistanceTight(segment.distanceToStartM) + " 后 · " + name));
      box.appendChild(
        el(
          "b",
          "",
          (segment.active ? "剩 " + C.fmtDistanceTight(segment.remainingM) : C.fmtDistanceTight(segment.lengthM)) +
            " · " +
            (segment.type === "climb" ? "↑" : "↓") +
            Math.round(segment.changeM) +
            " m"
        )
      );
      row.appendChild(box);
    });
    if (!segments.length) {
      var calm = el("div", "ahead segment");
      calm.appendChild(el("span", "label", "后续路段"));
      calm.appendChild(el("b", "", "没有长坡"));
      row.appendChild(calm);
    }
  }

  // ---------- 渲染：高程图 ----------

  function windowRange() {
    if (state.chartWindow === "full" || !state.total) return { start: 0, end: state.total };
    var span = Math.min(state.total, Number(state.chartWindow) * 1000);
    var start = Math.max(0, displayedPosition() - span * 0.08);
    if (start + span > state.total) start = Math.max(0, state.total - span);
    return { start: start, end: start + span };
  }

  function niceStep(span, targetLines) {
    var raw = span / targetLines;
    var magnitude = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var normalized = raw / magnitude;
    var step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
    return step * magnitude;
  }

  // 圆滑后的海拔算一次存着：路线和圆滑范围都没变时直接用
  var smoothCache = { samples: null, radius: -1, values: [] };

  function smoothedElevations(samples, radius) {
    if (smoothCache.samples !== samples || smoothCache.radius !== radius) {
      smoothCache = { samples: samples, radius: radius, values: C.smoothElevations(samples, radius) };
    }
    return smoothCache.values;
  }

  // 用一条圆滑的曲线穿过这些点：每个点当控制点，相邻两点的中点当落脚点
  function curveThrough(ctx, points) {
    ctx.moveTo(points[0].x, points[0].y);
    for (var i = 1; i < points.length - 1; i += 1) {
      ctx.quadraticCurveTo(points[i].x, points[i].y, (points[i].x + points[i + 1].x) / 2, (points[i].y + points[i + 1].y) / 2);
    }
    var last = points[points.length - 1];
    ctx.lineTo(last.x, last.y);
  }

  function drawChart() {
    var canvas = els.chart;
    if (!canvas) return;
    var wrap = els.chartWrap;
    var width = wrap.clientWidth;
    var height = wrap.clientHeight;
    els.chartEmpty.hidden = Boolean(state.profile);
    if (!width || !height) return;
    var dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    var ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    chartGeometry = null;
    if (!state.profile || state.samples.length < 2) return;

    var styles = getComputedStyle(document.documentElement);
    function color(name) {
      return styles.getPropertyValue(name).trim();
    }
    var rem = parseFloat(styles.fontSize) || 16;
    var fontFamily = getComputedStyle(document.body).fontFamily;
    // 纵轴的数字写在图里面（压在网格线上方），左边不再单独留一条空白，曲线能多占些宽度
    var pad = { left: 0.5 * rem, right: 0.9 * rem, top: 1.7 * rem, bottom: 1.7 * rem };
    var plotW = width - pad.left - pad.right;
    var plotH = height - pad.top - pad.bottom;
    if (plotW <= 10 || plotH <= 10) return;

    var range = windowRange();
    var span = Math.max(1, range.end - range.start);
    var samples = state.samples;
    // 画线用圆滑过的海拔：看全程时每个像素里挤着好几个点，原样连起来全是尖角。
    // 圆滑的范围大约是半个字宽，放大看近处时点本来就稀，基本不动。
    var perSamplePx = plotW / Math.max(1, (span / Math.max(1, state.total)) * samples.length);
    var smoothRadius = Math.max(0, Math.min(12, Math.round((0.45 * rem) / Math.max(0.05, perSamplePx))));
    var smooth = smoothedElevations(samples, smoothRadius);
    // 曲线上某个里程处的高度（按圆滑后的线取，这样圆点和标记都落在线上）
    function lineElevationAt(distance) {
      var hi = C.lowerBound(samples, distance);
      if (hi <= 0) return smooth[0];
      if (hi >= samples.length) return smooth[samples.length - 1];
      var a = smooth[hi - 1];
      var b = smooth[hi];
      if (a === null || b === null) return null;
      var d0 = Number(samples[hi - 1].distance_m);
      var d1 = Number(samples[hi].distance_m);
      return d1 > d0 ? a + ((b - a) * (distance - d0)) / (d1 - d0) : a;
    }
    var visible = [];
    var visibleIndex = [];
    for (var i = 0; i < samples.length; i += 1) {
      var d = Number(samples[i].distance_m);
      var next = i + 1 < samples.length ? Number(samples[i + 1].distance_m) : d;
      var prev = i > 0 ? Number(samples[i - 1].distance_m) : d;
      if (next >= range.start && prev <= range.end) {
        visible.push(samples[i]);
        visibleIndex.push(i);
      }
    }
    var min = Infinity;
    var max = -Infinity;
    visible.forEach(function (sample) {
      var value = C.displayElevation(sample).value;
      if (value === null) return;
      min = Math.min(min, value);
      max = Math.max(max, value);
    });
    if (!isFinite(min) || !isFinite(max)) return;
    var elevationSpan = Math.max(80, max - min);
    var yMin = min - elevationSpan * 0.12;
    var yMax = max + elevationSpan * 0.2;

    function xOf(distance) {
      return pad.left + ((distance - range.start) / span) * plotW;
    }
    function yOf(elevation) {
      return pad.top + (1 - (elevation - yMin) / (yMax - yMin)) * plotH;
    }
    chartGeometry = { left: pad.left, width: plotW, start: range.start, span: span };

    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, 0, plotW, height);
    ctx.clip();

    // 长坡色带
    C.keySegments(state.profile).forEach(function (segment) {
      if (segment.endM < range.start || segment.startM > range.end) return;
      ctx.globalAlpha = 0.11;
      ctx.fillStyle = color(segment.hard ? "--red" : segment.type === "climb" ? "--up" : "--down");
      var x1 = xOf(Math.max(segment.startM, range.start));
      var x2 = xOf(Math.min(segment.endM, range.end));
      ctx.fillRect(x1, pad.top, Math.max(1, x2 - x1), plotH);
      ctx.globalAlpha = 1;
    });
    ctx.restore();

    // 横向网格和海拔刻度
    var axisLabels = [];
    var step = niceStep(yMax - yMin, 5);
    ctx.font = "500 " + 0.78 * rem + "px " + fontFamily;
    ctx.textBaseline = "bottom";
    ctx.textAlign = "left";
    for (var level = Math.ceil(yMin / step) * step; level < yMax; level += step) {
      var gy = yOf(level);
      if (gy < pad.top + 1.1 * rem || gy > pad.top + plotH) continue;
      ctx.strokeStyle = color("--chart-grid");
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.left, gy);
      ctx.lineTo(pad.left + plotW, gy);
      ctx.stroke();
      axisLabels.push({ text: Math.round(level) + "", y: gy });
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(pad.left, 0, plotW, height);
    ctx.clip();

    // 连续有高程的分段
    // 每个点是 { x, y }：x 按里程，y 按圆滑后的海拔。点太密时隔几个取一个，线更顺也画得更快
    var keepEvery = Math.max(1, Math.ceil(visible.length / Math.max(40, plotW / (0.22 * rem))));
    var runs = [];
    var run = [];
    visible.forEach(function (sample, at) {
      var value = smooth[visibleIndex[at]];
      if (value === null) {
        if (run.length) {
          runs.push(run);
          run = [];
        }
        return;
      }
      var gapNext = at + 1 >= visible.length || smooth[visibleIndex[at + 1]] === null;
      if (run.length && at % keepEvery !== 0 && !gapNext) return; // 抽稀，但每一段的头尾都留着
      run.push({ x: xOf(Number(sample.distance_m)), y: yOf(value) });
    });
    if (run.length) runs.push(run);

    var gradient = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
    gradient.addColorStop(0, color("--chart-fill-top"));
    gradient.addColorStop(1, color("--chart-fill-bottom"));
    runs.forEach(function (list) {
      if (list.length < 2) return;
      ctx.beginPath();
      curveThrough(ctx, list);
      ctx.lineWidth = Math.max(2, 0.16 * rem);
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      ctx.strokeStyle = color("--accent");
      ctx.stroke();
      ctx.lineTo(list[list.length - 1].x, pad.top + plotH);
      ctx.lineTo(list[0].x, pad.top + plotH);
      ctx.closePath();
      ctx.fillStyle = gradient;
      ctx.fill();
    });

    // 隧道等高程缺口：虚线相连，表示不是实测
    ctx.setLineDash([0.35 * rem, 0.35 * rem]);
    ctx.lineWidth = Math.max(1.5, 0.11 * rem);
    ctx.strokeStyle = color("--muted");
    for (var r = 0; r < runs.length - 1; r += 1) {
      var from = runs[r][runs[r].length - 1];
      var to = runs[r + 1][0];
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
    }
    ctx.setLineDash([]);

    // 已走过的部分压暗
    var position = displayedPosition();
    var showMarker = state.following || state.arrived || position > 0;
    if (showMarker && position > range.start) {
      ctx.fillStyle = color("--chart-passed");
      ctx.fillRect(pad.left, pad.top - 2, Math.min(plotW, xOf(position) - pad.left), plotH + 2);
    }
    ctx.restore();

    // 前方最高点
    var highest = C.forwardStats(samples, Math.max(position, range.start), range.end).highest;
    if (highest && !(showMarker && Math.abs(xOf(Number(highest.distance_m)) - xOf(position)) < 1.5 * rem)) {
      var hx = xOf(Number(highest.distance_m));
      var highestOnLine = lineElevationAt(Number(highest.distance_m));
      var hy = yOf(highestOnLine === null ? Number(highest.elevation_m) : highestOnLine);
      ctx.fillStyle = color("--up");
      ctx.beginPath();
      ctx.moveTo(hx, hy - 0.25 * rem);
      ctx.lineTo(hx - 0.4 * rem, hy - 0.95 * rem);
      ctx.lineTo(hx + 0.4 * rem, hy - 0.95 * rem);
      ctx.closePath();
      ctx.fill();
      ctx.font = "700 " + 0.85 * rem + "px " + fontFamily;
      ctx.textBaseline = "bottom";
      var label = "最高 " + Math.round(highest.elevation_m) + " m";
      var labelW = ctx.measureText(label).width;
      ctx.textAlign = "left";
      var lx = C.clamp(hx - labelW / 2, pad.left, pad.left + plotW - labelW);
      ctx.fillText(label, lx, hy - 1.05 * rem);
    }

    // 途经点：曲线上的菱形小标记，里面是序号
    (state.waypointMarks || []).forEach(function (mark, index) {
      if (!mark || mark.distanceM < range.start || mark.distanceM > range.end) return;
      var wx = xOf(mark.distanceM);
      var elevationHere = lineElevationAt(mark.distanceM);
      var wy = elevationHere === null ? pad.top + plotH * 0.5 : yOf(elevationHere);
      var half = 0.62 * rem;
      ctx.fillStyle = color("--down");
      ctx.beginPath();
      ctx.moveTo(wx, wy - half);
      ctx.lineTo(wx + half, wy);
      ctx.lineTo(wx, wy + half);
      ctx.lineTo(wx - half, wy);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = color("--bg");
      ctx.font = "800 " + 0.72 * rem + "px " + fontFamily;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(index + 1), wx, wy + 0.03 * rem);
    });

    // 当前位置
    function marker(distance, lineColor, text) {
      if (distance < range.start || distance > range.end) return;
      var x = xOf(distance);
      var elevation = lineElevationAt(distance);
      ctx.strokeStyle = lineColor;
      ctx.lineWidth = Math.max(1.5, 0.1 * rem);
      ctx.beginPath();
      ctx.moveTo(x, pad.top);
      ctx.lineTo(x, pad.top + plotH);
      ctx.stroke();
      if (elevation !== null) {
        ctx.fillStyle = lineColor;
        ctx.beginPath();
        ctx.arc(x, yOf(elevation), 0.42 * rem, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = color("--panel");
        ctx.beginPath();
        ctx.arc(x, yOf(elevation), 0.18 * rem, 0, Math.PI * 2);
        ctx.fill();
      }
      if (text) {
        ctx.font = "700 " + 0.8 * rem + "px " + fontFamily;
        ctx.textBaseline = "top";
        var textW = ctx.measureText(text).width;
        ctx.textAlign = "left";
        ctx.fillStyle = lineColor;
        ctx.fillText(text, C.clamp(x - textW / 2, pad.left, pad.left + plotW - textW), pad.top + plotH + 0.4 * rem);
      }
    }
    if (showMarker) marker(position, color("--text"), state.following ? "当前" : "");
    if (state.scrubM !== null) marker(state.scrubM, color("--up"), "");

    // 纵轴的海拔数字：写在图里靠左，压在网格线上方
    ctx.font = "500 " + 0.78 * rem + "px " + fontFamily;
    ctx.textBaseline = "bottom";
    ctx.textAlign = "left";
    axisLabels.forEach(function (label) {
      var labelWidth = ctx.measureText(label.text).width;
      ctx.globalAlpha = 0.78;
      ctx.fillStyle = color("--panel");
      ctx.fillRect(pad.left + 0.25 * rem, label.y - 1.08 * rem, labelWidth + 0.5 * rem, 0.98 * rem);
      ctx.globalAlpha = 1;
      ctx.fillStyle = color("--muted");
      ctx.fillText(label.text, pad.left + 0.5 * rem, label.y - 0.14 * rem);
    });

    // 里程刻度
    ctx.font = "600 " + 0.8 * rem + "px " + fontFamily;
    ctx.textBaseline = "top";
    ctx.fillStyle = color("--muted");
    var labelY = pad.top + plotH + 0.4 * rem;
    var kmStep = niceStep(span / 1000, 5);
    for (var km = Math.ceil(range.start / 1000 / kmStep) * kmStep; km * 1000 <= range.end + 1; km += kmStep) {
      var tx = xOf(km * 1000);
      // 给"当前"标签让位
      if (showMarker && state.following && Math.abs(tx - xOf(position)) < 2.6 * rem) continue;
      ctx.textAlign = tx < pad.left + rem ? "left" : tx > pad.left + plotW - rem ? "right" : "center";
      ctx.fillText((kmStep < 1 ? km.toFixed(1) : Math.round(km)) + " km", tx, labelY);
    }
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillText("海拔 m", 0.2 * rem, 0.2 * rem);
  }

  function renderChartMeta() {
    if (!state.profile) {
      setText(els.chartMeta, "");
      return;
    }
    var summary = state.profile.summary || {};
    var parts = ["全程 " + C.fmtDistance(state.total)];
    if (C.num(summary.max_elevation_m) !== null) parts.push("最高 " + Math.round(summary.max_elevation_m) + " m");
    if (C.num(summary.total_ascent_m) !== null) parts.push("累计爬升 " + Math.round(summary.total_ascent_m) + " m");
    var high = altitudeNote(state.samples);
    if (high) parts.push(high);
    if (state.profile.strategy_label) parts.push(state.profile.strategy_label);
    setText(els.chartMeta, parts.join(" · "));
  }

  function render() {
    renderStatus();
    renderInstrument();
    renderAhead();
    renderChartMeta();
    renderChartLive();
    drawChart();
  }

  // ---------- 高程曲线全屏 ----------
  // 全屏时左边的仪表收起，曲线铺满；标题旁边用一行字顶替仪表上最要紧的几个数。

  function renderChartLive() {
    var full = state.settings.chartFull;
    els.chartLive.hidden = !full;
    if (!full) return;
    if (!state.profile) {
      setText(els.chartLive, "");
      return;
    }
    var parts = ["海拔 " + els.elevValue.textContent + " m", "坡度 " + els.gradeValue.textContent, "剩 " + els.remainDistance.textContent];
    if (!els.nextStop.hidden) parts.push(els.nextStopNo.textContent + " " + els.nextStopValue.textContent);
    var level = els.alertCard.getAttribute("data-level");
    if (level === "climb" || level === "hard" || level === "descent" || level === "off") parts.push(els.alertTitle.textContent);
    setText(els.chartLive, parts.join("   "));
    els.chartLive.setAttribute("data-level", level || "");
  }

  function applyChartFull() {
    var full = state.settings.chartFull;
    els.driveView.classList.toggle("is-chart-full", full);
    els.chartFullBtn.setAttribute("aria-pressed", full ? "true" : "false");
    els.chartFullBtn.setAttribute("aria-label", full ? "退出全屏" : "曲线全屏");
    render();
  }

  // ---------- 图表点按查看 ----------

  function distanceFromClientX(clientX) {
    if (!chartGeometry) return null;
    var rect = els.chart.getBoundingClientRect();
    var ratio = C.clamp((clientX - rect.left - chartGeometry.left) / chartGeometry.width, 0, 1);
    return chartGeometry.start + ratio * chartGeometry.span;
  }

  function updateScrub(clientX) {
    var distance = distanceFromClientX(clientX);
    if (distance === null) return;
    state.scrubM = distance;
    var elevation = C.elevationAtDistance(state.samples, distance);
    var delta = distance - displayedPosition();
    var text = "距起点 " + C.fmtDistance(distance) + " · 海拔 " + (elevation === null ? "暂无" : Math.round(elevation) + " m");
    if (state.following && Math.abs(delta) > 100) text += " · " + (delta > 0 ? "前方 " : "后方 ") + C.fmtDistance(Math.abs(delta));
    var nearStop = -1;
    (state.waypointMarks || []).forEach(function (mark, index) {
      if (mark && chartGeometry && Math.abs(mark.distanceM - distance) < chartGeometry.span * 0.02) nearStop = index;
    });
    if (nearStop >= 0 && state.waypoints[nearStop]) text = "途经点 " + (nearStop + 1) + " · " + placeLabel(state.waypoints[nearStop]) + " · " + text;
    setText(els.scrubText, text);
    els.scrubSetBtn.hidden = !(state.following && state.mode === "estimate");
    els.scrubTip.hidden = false;
    clearTimeout(scrubHideTimer);
    drawChart();
  }

  function endScrub() {
    clearTimeout(scrubHideTimer);
    scrubHideTimer = setTimeout(clearScrub, 5000);
  }

  function clearScrub() {
    state.scrubM = null;
    els.scrubTip.hidden = true;
    drawChart();
  }

  function bindChart() {
    var canvas = els.chart;
    var active = false;
    function pointX(event) {
      if (event.touches && event.touches.length) return event.touches[0].clientX;
      return event.clientX;
    }
    function down(event) {
      if (!state.profile) return;
      active = true;
      updateScrub(pointX(event));
      showScrubMap(pointX(event));
      if (event.cancelable) event.preventDefault();
    }
    function move(event) {
      if (!active) return;
      updateScrub(pointX(event));
      showScrubMap(pointX(event));
      if (event.cancelable) event.preventDefault();
    }
    function up() {
      if (!active) return;
      active = false;
      hideScrubMap();
      endScrub();
    }
    if (window.PointerEvent) {
      canvas.addEventListener("pointerdown", down);
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", up);
    } else {
      canvas.addEventListener("touchstart", down, { passive: false });
      canvas.addEventListener("touchmove", move, { passive: false });
      canvas.addEventListener("touchend", up);
      canvas.addEventListener("mousedown", down);
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    }
    els.chartFullBtn.addEventListener("click", function () {
      state.settings.chartFull = !state.settings.chartFull;
      saveSettings();
      applyChartFull();
    });
    els.scrubSetBtn.addEventListener("click", function () {
      if (state.scrubM === null) return;
      state.currentM = C.clamp(state.scrubM, 0, state.total);
      clearScrub();
      afterPositionChange();
      toast("已把当前位置校正到 " + C.fmtDistance(state.currentM) + " 处");
    });
  }

  // ---------- 诊断 ----------

  function diagRow(list, name, value, tone) {
    list.appendChild(el("dt", "", name));
    list.appendChild(el("dd", tone || "", value));
  }

  function renderDiagnostics() {
    var list = els.diagList;
    list.textContent = "";
    var dpr = window.devicePixelRatio || 1;
    diagRow(list, "设备类型", deviceText(state.device) + (state.settings.device === "auto" ? "（自动识别）" : "（手动指定）"));
    diagRow(list, "网页可用区域", window.innerWidth + " × " + window.innerHeight + "（比例 " + (window.innerWidth / window.innerHeight).toFixed(2) + "）");
    diagRow(list, "屏幕", window.screen.width + " × " + window.screen.height + " · 像素比 " + dpr);
    var heights = viewportHeights();
    diagRow(list, "页面高度", "窗口 " + heights.inner + " · 可见 " + (heights.visual === null ? "不提供" : heights.visual) + " · 文档 " + heights.client + " · 排版用 " + viewportUsedPx);
    diagRow(list, "字体", fontProbe());
    diagRow(list, "定位接口", navigator.geolocation ? "支持" : "不支持", navigator.geolocation ? "ok" : "bad");
    diagRow(list, "定位权限", state.geoPermission, state.geoPermission === "已允许" ? "ok" : state.geoPermission === "已拒绝" ? "bad" : "");
    if (state.lastFix) {
      var age = Math.round((Date.now() - state.lastFix.time) / 1000);
      diagRow(
        list,
        "最近定位",
        state.lastFix.lng.toFixed(5) + ", " + state.lastFix.lat.toFixed(5) + " · 精度 ±" + (state.lastFix.accuracy === null ? "?" : Math.round(state.lastFix.accuracy)) + " m · " + age + " 秒前",
        "ok"
      );
      diagRow(list, "车速 / 海拔", (state.lastFix.speed === null ? "不提供车速" : Math.round(state.lastFix.speed * 3.6) + " km/h") + " · " + (state.lastFix.altitude === null ? "不提供海拔" : Math.round(state.lastFix.altitude) + " m"));
    } else {
      diagRow(list, "最近定位", state.geoError || "还没有");
    }
    diagRow(list, "提示音", "预先录好的提示音（不依赖车机语音引擎）", "ok");
    var darkSupported = Boolean(darkQuery && darkQuery.media !== "not all");
    diagRow(list, "系统明暗", darkSupported ? (systemPrefersDark() ? "深色" : "浅色（也可能是车机没有告诉网页）") : "车机不提供");
    var auto = autoThemeReason();
    diagRow(list, "自动主题判定", (auto.theme === "dark" ? "深色" : "浅色") + " · " + auto.why);
    diagRow(list, "屏幕常亮", navigator.wakeLock ? "支持 · " + state.wakeLockState : "不支持");
    diagRow(list, "网络", state.online ? "正常" : "连不上服务器", state.online ? "ok" : "bad");
    diagRow(list, "离线缓存", offlineCacheText(), offlineCacheReady() ? "ok" : "");
    diagRow(list, "偏航后", state.settings.offRoute === "replan" ? "提醒并重新规划" + (state.following && state.replan.why ? " · 当前判断：" + state.replan.why : "") : "仅提醒");
    diagRow(list, "本机存储", writeStore("car:probe", 1) ? "可用" : "不可用", writeStore("car:probe", 1) ? "ok" : "bad");
    diagRow(list, "页面地址", window.location.protocol + "//" + window.location.host, window.location.protocol === "https:" || /^(localhost|127\.)/.test(window.location.hostname) ? "ok" : "bad");
    diagRow(list, "版本", VERSION);
    diagRow(list, "浏览器", navigator.userAgent);
  }

  // ---------- 行车日志界面 ----------

  var LOG_LABELS = {
    boot: "页面启动",
    route: "启用路线",
    "follow-start": "开始跟随",
    "follow-stop": "结束跟随",
    match: "定位匹配",
    estimate: "改为估算",
    "gps-gap": "定位中断",
    "gps-back": "定位恢复",
    hidden: "页面切到后台",
    visible: "页面回到前台",
    wake: "屏幕常亮",
    "net-off": "断网",
    "net-on": "网络恢复",
    "api-fail": "接口失败",
    "geo-fail": "定位失败",
    "geo-coarse": "改用粗略定位",
    "replan-start": "开始重新规划",
    "replan-ok": "重新规划成功",
    "replan-fail": "重新规划失败",
    "replan-drop": "放弃重新规划",
    "off-alert": "偏航提醒",
    setting: "改设置",
    "map-fail": "方案地图失败",
    "route-api": "算路接口",
    voice: "播报",
    altitude: "高海拔提醒",
    milestone: "行程节点",
    trip: "行程结束",
    "update-found": "发现新版本",
    "route-time": "算路用时",
    error: "脚本错误",
  };

  function two(value) {
    return (value < 10 ? "0" : "") + value;
  }

  function logLine(entry) {
    var at = new Date(entry.t);
    var text = two(at.getHours()) + ":" + two(at.getMinutes()) + ":" + two(at.getSeconds()) + "  " + (LOG_LABELS[entry.k] || entry.k);
    if (entry.d) {
      text +=
        "  " +
        Object.keys(entry.d)
          .map(function (key) {
            return key + "=" + entry.d[key];
          })
          .join(" ");
    }
    return text;
  }

  function renderLog() {
    if (state.settingsTab !== "log") return;
    setText(els.logTicket, state.logTicket ? "取件号 " + state.logTicket + "（把这 6 位数字告诉开发者）" : "");
    els.logTicket.hidden = !state.logTicket;
    var list = els.logList;
    list.textContent = "";
    if (!state.log.length) {
      list.appendChild(el("p", "list-empty", "还没有记录。开始跟随后会自动记录定位、网络、重新规划等情况。"));
      return;
    }
    state.log
      .slice(-60)
      .reverse()
      .forEach(function (entry) {
        list.appendChild(el("p", entry.k === "error" || entry.k === "replan-fail" || entry.k === "api-fail" || entry.k === "geo-fail" ? "is-bad" : "", logLine(entry)));
      });
  }

  function uploadLog() {
    if (state.logBusy) return;
    if (!state.log.length) {
      toast("还没有行车日志可上传");
      return;
    }
    state.logBusy = true;
    els.logUploadBtn.disabled = true;
    toast("正在上传行车日志…", 20000);
    var payload = {
      version: VERSION,
      uploadedAt: new Date().toISOString(),
      userAgent: navigator.userAgent,
      viewport: [window.innerWidth, window.innerHeight],
      settings: state.settings,
      offlineCache: offlineCacheText(),
      wakeLock: navigator.wakeLock ? state.wakeLockState : "不支持",
      geoPermission: state.geoPermission,
      route: state.profile ? { km: km1(state.total), stops: state.waypoints.length, strategy: state.profile.strategy_label || "" } : null,
      events: state.log,
    };
    api("/api/car/diag", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), timeoutMs: 30000 })
      .then(
        function (data) {
          state.logTicket = String(data.ticket || "");
          setSettingsTab("log");
          toast("上传成功，取件号 " + state.logTicket, 8000);
        },
        function (error) {
          var missing = error && error.status === 404 && error.detail === "Not Found";
          toast(missing ? "服务器还没有开通日志上传。" : "上传失败：" + ((error && error.message) || "请稍后重试"), 6000);
        }
      )
      .then(function () {
        state.logBusy = false;
        els.logUploadBtn.disabled = false;
      });
  }

  // ---------- 离线缓存 ----------

  var offlineReg = null;

  function offlineCacheReady() {
    return Boolean(navigator.serviceWorker && navigator.serviceWorker.controller);
  }

  function offlineCacheText() {
    if (state.swState) return state.swState;
    if (!("serviceWorker" in navigator)) return "车机不支持";
    return offlineCacheReady() ? "已启用（没信号时也能打开页面和播报）" : "准备中";
  }

  // 有新版本在等待时让它接管。只在不跟随的时候做，行驶途中不换。
  function promoteOfflineCache() {
    if (!offlineReg || !offlineReg.waiting || state.following) return;
    try {
      offlineReg.waiting.postMessage({ type: "skip-waiting" });
    } catch (error) {
      /* ignore */
    }
  }

  function setupOfflineCache() {
    if (!("serviceWorker" in navigator)) return;
    if (/[?&]nosw=1/.test(window.location.search)) {
      // 调试用：关掉离线缓存
      state.swState = "已关闭（调试参数 nosw=1）";
      navigator.serviceWorker.getRegistrations().then(function (list) {
        list.forEach(function (registration) {
          registration.unregister();
        });
      });
      return;
    }
    navigator.serviceWorker.register("./sw.js?v=" + VERSION.replace("car-", "")).then(
      function (registration) {
        offlineReg = registration;
        promoteOfflineCache();
        registration.addEventListener("updatefound", function () {
          var worker = registration.installing;
          if (!worker) return;
          worker.addEventListener("statechange", function () {
            if (worker.state === "installed") promoteOfflineCache();
          });
        });
      },
      function (error) {
        state.swState = "启用失败：" + String((error && error.message) || error).slice(0, 60);
      }
    );
  }

  function testGeolocation() {
    if (!navigator.geolocation) {
      toast("这台车机的浏览器不提供定位");
      renderDiagnostics();
      return;
    }
    toast("正在请求定位，最多等 20 秒…", 20000);
    requestPosition(
      "test",
      function (position) {
        state.lastFix = fixFromPosition(position);
        state.geoPermission = "已允许";
        state.geoError = "";
        toast("定位成功，精度约 ±" + (state.lastFix.accuracy === null ? "?" : Math.round(state.lastFix.accuracy)) + " 米");
        renderDiagnostics();
      },
      function (error) {
        state.geoError = geoErrorText(error);
        if (error && error.code === 1) state.geoPermission = "已拒绝";
        toast("定位失败：" + state.geoError);
        renderDiagnostics();
      }
    );
  }

  function testVoice() {
    playChime("climb");
    toast("应该听到一声提示音", 3000);
  }

  // ---------- 启动 ----------

  function bindEvents() {
    els.routeTitleBtn.addEventListener("click", openPlanner);
    els.settingsBtn.addEventListener("click", openSettings);
    els.plannerSettingsBtn.addEventListener("click", openSettings);
    els.exitRouteBtn.addEventListener("click", confirmExitRoute);
    els.deviceSeg.addEventListener("click", function (event) {
      var value = event.target && event.target.getAttribute && event.target.getAttribute("data-value");
      if (!value) return;
      state.settings.device = value;
      saveSettings();
      applyDevice();
      logEvent("setting", { device: value, shown: state.device });
    });
    els.plannerClose.addEventListener("click", function () {
      closeSheet(els.planner);
    });
    els.settingsClose.addEventListener("click", function () {
      closeSheet(els.settings);
    });
    els.voiceBtn.addEventListener("click", function () {
      setVoice(!state.settings.voice);
      toast(state.settings.voice ? "提示音已打开" : "提示音已关闭", 1800);
    });
    els.followBtn.addEventListener("click", function () {
      if (state.following) {
        stopFollow("manual");
        toast("已结束跟随");
      } else {
        startFollow();
      }
    });
    els.pauseBtn.addEventListener("click", function () {
      state.paused = !state.paused;
      lastTickAt = Date.now();
      render();
    });
    els.nudgeBackBtn.addEventListener("click", function () {
      nudge(-1000);
    });
    els.nudgeFwdBtn.addEventListener("click", function () {
      nudge(1000);
    });
    els.windowSeg.addEventListener("click", function (event) {
      var value = event.target && event.target.getAttribute && event.target.getAttribute("data-window");
      if (!value) return;
      state.chartWindow = value;
      syncSeg(els.windowSeg, value);
      clearScrub();
    });

    els.originInput.addEventListener("input", function () {
      onPlaceInput("origin", els.originInput);
    });
    els.destInput.addEventListener("input", function () {
      onPlaceInput("destination", els.destInput);
    });
    els.typingDone.addEventListener("click", function () {
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      setTyping(null);
    });
    [els.originInput, els.destInput, els.waypointInput].forEach(function (input) {
      input.addEventListener("blur", typingBlurSoon);
    });
    els.insetCalBtn.addEventListener("click", openInsetCal);
    els.insetCalCancel.addEventListener("click", function () {
      els.insetCal.hidden = true;
    });
    els.insetSeg.addEventListener("click", function (event) {
      var value = event.target && event.target.getAttribute && event.target.getAttribute("data-value");
      if (!value) return;
      state.settings.bottomInset = value;
      state.settings.bottomInsetPx = 0;
      saveSettings();
      applyViewport();
      renderSettingsControls();
      render();
    });
    els.originInput.addEventListener("focus", function () {
      setTyping("origin");
      state.lastRole = "origin";
      cancelPlacePick(); // 挑常用地点借的是终点框，转去碰起点框就算不挑了
      if (!state.draft.origin && els.originInput.value.trim()) searchPlaces("origin", els.originInput.value);
    });
    els.destInput.addEventListener("focus", function () {
      setTyping("destination");
      state.lastRole = "destination";
      if (!state.draft.destination && els.destInput.value.trim()) searchPlaces("destination", els.destInput.value);
    });
    function onWaypointInput() {
      clearTimeout(searchTimer);
      if (searchComposing) return;
      state.suggestError = "";
      if (!els.waypointInput.value.trim()) return searchPlaces("waypoint", "");
      searchTimer = setTimeout(function () {
        searchPlaces("waypoint", els.waypointInput.value);
      }, SEARCH_DELAY_MS);
    }
    els.waypointInput.addEventListener("input", onWaypointInput);
    watchComposition(els.waypointInput, onWaypointInput);
    watchComposition(els.originInput, function () {
      onPlaceInput("origin", els.originInput);
    });
    watchComposition(els.destInput, function () {
      onPlaceInput("destination", els.destInput);
    });
    els.waypointInput.addEventListener("focus", function () {
      setTyping("waypoint");
      if (els.waypointInput.value.trim()) searchPlaces("waypoint", els.waypointInput.value);
    });
    els.originHere.addEventListener("click", useCurrentLocationAsOrigin);
    els.codeEntryBtn.addEventListener("click", openKeypad);
    els.sendToCarBtn.addEventListener("click", function () {
      sendToCar(null);
    });
    els.swapBtn.addEventListener("click", function () {
      var origin = state.draft.origin;
      var destination = state.draft.destination;
      var originText = els.originInput.value;
      var destText = els.destInput.value;
      setPlace("origin", destination);
      setPlace("destination", origin);
      if (!destination) els.originInput.value = destText;
      if (!origin) els.destInput.value = originText;
      setWaypoints(state.draft.waypoints.slice().reverse()); // 回程：途经点顺序也倒过来
    });
    els.plannerForm.addEventListener("submit", function (event) {
      event.preventDefault();
      var focused = document.activeElement;
      // 在输入框里按回车：还没选中地点时当作搜索
      if (focused === els.originInput && !state.draft.origin) return searchPlaces("origin", els.originInput.value);
      if (focused === els.destInput && !state.draft.destination) return searchPlaces("destination", els.destInput.value);
      if (focused === els.waypointInput && els.waypointInput.value.trim()) return searchPlaces("waypoint", els.waypointInput.value);
      generateRoute();
    });

    els.voiceSwitch.addEventListener("click", function () {
      setVoice(!state.settings.voice);
    });
    els.settingsMenu.addEventListener("click", function (event) {
      var node = event.target;
      while (node && node !== els.settingsMenu && !(node.getAttribute && node.getAttribute("data-settings-tab"))) node = node.parentNode;
      var tab = node && node.getAttribute && node.getAttribute("data-settings-tab");
      if (tab) setSettingsTab(tab);
    });
    els.themeSeg.addEventListener("click", function (event) {
      var value = event.target && event.target.getAttribute && event.target.getAttribute("data-value");
      if (!value) return;
      state.settings.theme = value;
      saveSettings();
      renderSettingsControls();
      applyTheme();
    });
    els.replanSeg.addEventListener("click", function (event) {
      var value = event.target && event.target.getAttribute && event.target.getAttribute("data-value");
      if (!value) return;
      state.settings.offRoute = value === "alert" ? "alert" : "replan";
      logEvent("setting", { offRoute: state.settings.offRoute });
      saveSettings();
      renderSettingsControls();
      render();
    });
    els.optionBack.addEventListener("click", backToForm);
    els.optionEdit.addEventListener("click", backToForm);
    els.optionConfirm.addEventListener("click", confirmOption);
    els.logUploadBtn.addEventListener("click", uploadLog);
    els.dialogOk.addEventListener("click", function () {
      closeDialog(true);
    });
    els.dialogCancel.addEventListener("click", function () {
      closeDialog(false);
    });
    els.updateCheckBtn.addEventListener("click", function () {
      checkForUpdate(true);
    });
    els.logClearBtn.addEventListener("click", function () {
      if (!state.log.length) {
        toast("行车日志本来就是空的");
        return;
      }
      showDialog({
        title: "清空行车日志？",
        message: "已记录的 " + state.log.length + " 条会全部删除，不能恢复。",
        okText: "清空",
        onOk: function () {
          state.log = [];
          state.logTicket = "";
          saveLog();
          renderSettingsControls();
          renderLog();
          toast("行车日志已清空");
        },
      });
    });
    els.testGeoBtn.addEventListener("click", testGeolocation);
    els.testVoiceBtn.addEventListener("click", testVoice);
    els.clearDataBtn.addEventListener("click", function () {
      showDialog({
        title: "清除路线数据？",
        message: "当前路线、最近路线、行程记录和轨迹会全部删除，不能恢复。常用地点和设置保留。",
        okText: "清除",
        onOk: clearRouteData,
      });
    });
    function clearRouteData() {
      stopFollow("clear");
      state.trip = null;
      state.trips = [];
      removeStore(STORE.trips);
      state.tracks = [];
      removeStore(STORE.tracks);
      removeStore(STORE.recent);
      removeStore(STORE.active);
      state.profile = null;
      state.samples = [];
      state.total = 0;
      state.currentM = 0;
      state.options = [];
      state.arrived = false;
      state.origin = null;
      state.destination = null;
      state.waypoints = [];
      state.waypointMarks = [];
      state.sideMode = "recent";
      setPlace("origin", null);
      setPlace("destination", null);
      setWaypoints([]);
      renderSide();
      render();
      if (state.settingsTab === "trips") renderTrips();
      toast("本机的路线数据已清除");
    }

    if (darkQuery) {
      var onSystemThemeChange = function () {
        applyTheme();
      };
      if (darkQuery.addEventListener) darkQuery.addEventListener("change", onSystemThemeChange);
      else if (darkQuery.addListener) darkQuery.addListener(onSystemThemeChange);
    }
    if (window.visualViewport && window.visualViewport.addEventListener) {
      window.visualViewport.addEventListener("resize", function () {
        applyViewport();
        if (!isTyping()) drawChart();
      });
    }
    window.addEventListener("resize", function () {
      applyViewport();
      drawChart();
      if (!els.planner.hidden && state.sideMode === "options") renderSide();
    });
    window.addEventListener("orientationchange", drawChart);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState !== "visible") {
        if (state.following) logEvent("hidden");
        saveActiveRoute();
        saveLog();
        return;
      }
      if (state.following) logEvent("visible");
      if (Date.now() - lastUpdateCheckAt > 10 * 60 * 1000) checkForUpdate(false);
      lastTickAt = Date.now();
      if (state.following) requestWakeLock();
      render();
    });
    window.addEventListener("pagehide", function () {
      saveActiveRoute();
      saveLog();
    });
    window.addEventListener("online", function () {
      probeNetwork();
    });
    window.addEventListener("offline", function () {
      setOnline(false, "browser");
    });
    window.addEventListener("error", function (event) {
      logEvent("error", { msg: String((event && event.message) || "").slice(0, 80), line: (event && event.lineno) || 0 });
    });
  }

  function init() {
    [
      "routeTitleBtn", "routeTitle", "routeTitleLabel", "locChip", "locChipText", "clock", "voiceBtn", "settingsBtn",
      "elevLabel", "elevValue", "gradeBox", "gradeValue", "speedValue", "alertCard", "alertTitle", "alertBadge", "alertMessage",
      "remainDistance", "etaLabel", "etaValue", "remainAscent", "remainDescent", "progressBar", "followBtn", "pauseBtn", "nudgeBackBtn", "nudgeFwdBtn", "followNote",
      "chartMeta", "windowSeg", "chartWrap", "chart", "chartEmpty", "scrubTip", "scrubText", "scrubSetBtn", "aheadRow",
      "driveView", "chartFullBtn", "chartLive", "scrubMap", "scrubMapBase", "scrubMapRoute", "scrubMapNote",
      "linkHint", "plannerSettingsBtn", "deviceSeg", "deviceHint", "dialog", "dialogTitle", "dialogBody", "dialogOk", "dialogCancel", "tripList", "versionText", "updateCheckBtn",
      "insetSeg", "typingDone", "nextStop", "nextStopNo", "nextStopName", "nextStopValue", "insetHint", "insetCalBtn", "insetCal", "insetCalBands", "insetCalKeys", "insetCalCancel",
      "planner", "plannerClose", "plannerForm", "originInput", "originHere", "originHint", "swapBtn", "waypointList", "waypointInput", "destInput", "destHint", "generateBtn", "plannerStatus", "codeEntryBtn", "sendToCarBtn", "sideTitle", "sideList",
      "settings", "settingsClose", "settingsMenu", "voiceSwitch", "themeSeg", "replanSeg", "testGeoBtn", "testVoiceBtn", "clearDataBtn", "diagList", "toast",
      "netChip", "logCount", "logUploadBtn", "logClearBtn", "logTicket", "logList",
      "plannerTitle", "plannerTip", "optionBack", "routePane", "routeList", "optionConfirm", "optionEdit", "sideBox", "routePreview",
      "previewMap", "previewMapBase", "previewMapRoute", "previewMapNote", "previewMeta", "previewChart", "previewMax", "previewMin",
      "exitRouteBtn",
    ].forEach(function (id) {
      els[id] = $(id);
    });

    loadSettings();
    var savedLog = readStore(STORE.log, []);
    state.log = Array.isArray(savedLog) ? savedLog.slice(-LOG_LIMIT) : [];
    applyViewport();
    state.places = C.normalizePlaces(readStore(STORE.places, null));
    var savedTrips = readStore(STORE.trips, []);
    state.trips = Array.isArray(savedTrips) ? savedTrips.slice(0, 20) : [];
    var savedTracks = readStore(STORE.tracks, []);
    state.tracks = Array.isArray(savedTracks) ? savedTracks.slice(0, TRACK_KEEP) : [];
    state.device = C.deviceKind(state.settings.device, deviceEnv());
    document.documentElement.setAttribute("data-device", state.device);
    logEvent("boot", { v: VERSION, device: state.device });
    document.documentElement.setAttribute("data-theme", resolvedTheme());
    renderSettingsControls();
    renderWaypoints();
    bindEvents();
    bindChart();
    setupOfflineCache();
    if (navigator.onLine === false) setOnline(false, "browser");
    var restored = restoreActiveRoute();
    setText(els.clock, C.fmtClock(new Date()));
    applyChartFull();
    lastTickAt = Date.now();
    tickTimer = setInterval(tick, 1000);
    applyDevice();
    if (!restored && !isPhone()) openPlanner();

    if (navigator.permissions && navigator.permissions.query) {
      try {
        navigator.permissions.query({ name: "geolocation" }).then(
          function (status) {
            state.geoPermission = status.state === "granted" ? "已允许" : status.state === "denied" ? "已拒绝" : "未询问";
          },
          function () {}
        );
      } catch (error) {
        /* 老浏览器不支持按名字查询 */
      }
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
