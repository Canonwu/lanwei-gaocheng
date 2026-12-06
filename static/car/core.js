/*
 * 览蔚高程 · 车机版 核心逻辑（纯函数，无 DOM 依赖）。
 * 浏览器里挂在 window.CarCore，Node 里通过 module.exports 给测试用。
 * 为了兼容车机上可能偏旧的 Chromium，这里不用 ?. 和 ?? 语法。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.CarCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // 相邻采样点的起伏小于这个值视为噪声。规则和服务端 summarize_profile 一致，
  // 这样"剩余爬升"在起点处正好等于服务端给出的全程累计爬升。
  function noiseThresholdM(distanceM) {
    return Math.max(2.5, Math.min(3, Math.max(0, distanceM) * 0.015));
  }
  var MATCH_MAX_ACCURACY_M = 150;
  var MATCH_DEFAULT_THRESHOLD_M = 500;
  var ARRIVAL_DISTANCE_M = 50;

  function num(value) {
    if (value === null || value === undefined || value === "") return null;
    var n = Number(value);
    return isFinite(n) ? n : null;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  // ---------- 坐标 ----------

  function outOfChina(lng, lat) {
    return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
  }

  function transformLat(x, y) {
    var ret = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
    ret += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
    ret += ((20 * Math.sin(y * Math.PI) + 40 * Math.sin((y / 3) * Math.PI)) * 2) / 3;
    ret += ((160 * Math.sin((y / 12) * Math.PI) + 320 * Math.sin((y * Math.PI) / 30)) * 2) / 3;
    return ret;
  }

  function transformLng(x, y) {
    var ret = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
    ret += ((20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2) / 3;
    ret += ((20 * Math.sin(x * Math.PI) + 40 * Math.sin((x / 3) * Math.PI)) * 2) / 3;
    ret += ((150 * Math.sin((x / 12) * Math.PI) + 300 * Math.sin((x / 30) * Math.PI)) * 2) / 3;
    return ret;
  }

  // 浏览器定位给的是 WGS84，高德用 GCJ-02。
  function wgs84ToGcj02(lng, lat) {
    if (outOfChina(lng, lat)) return { lng: lng, lat: lat };
    var a = 6378245.0;
    var ee = 0.00669342162296594323;
    var dLat = transformLat(lng - 105.0, lat - 35.0);
    var dLng = transformLng(lng - 105.0, lat - 35.0);
    var radLat = (lat / 180.0) * Math.PI;
    var magic = Math.sin(radLat);
    magic = 1 - ee * magic * magic;
    var sqrtMagic = Math.sqrt(magic);
    dLat = (dLat * 180.0) / (((a * (1 - ee)) / (magic * sqrtMagic)) * Math.PI);
    dLng = (dLng * 180.0) / ((a / sqrtMagic) * Math.cos(radLat) * Math.PI);
    return { lng: lng + dLng, lat: lat + dLat };
  }

  // 高德坐标反算回 WGS84：没有公式，迭代几次，误差不到 1 厘米。
  function gcj02ToWgs84(lng, lat) {
    var wgs = { lng: lng, lat: lat };
    for (var i = 0; i < 4; i += 1) {
      var back = wgs84ToGcj02(wgs.lng, wgs.lat);
      wgs = { lng: wgs.lng + (lng - back.lng), lat: wgs.lat + (lat - back.lat) };
    }
    return wgs;
  }

  function haversineM(a, b) {
    var R = 6371008.8;
    var lat1 = (a.lat * Math.PI) / 180;
    var lat2 = (b.lat * Math.PI) / 180;
    var dLat = lat2 - lat1;
    var dLng = ((b.lng - a.lng) * Math.PI) / 180;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  // 采样点的 WGS84 坐标；老数据没有 wgs84 字段时返回 null。
  function sampleWgs84(sample) {
    var lng = num(sample && sample.wgs84_lng);
    var lat = num(sample && sample.wgs84_lat);
    return lng === null || lat === null ? null : { lng: lng, lat: lat };
  }

  function sampleGcj02(sample) {
    var lng = num(sample && sample.lng);
    var lat = num(sample && sample.lat);
    return lng === null || lat === null ? null : { lng: lng, lat: lat };
  }

  // ---------- 采样点基础 ----------

  function hasElevation(sample) {
    return num(sample && sample.elevation_m) !== null;
  }

  // 桥面估算高程只用于显示，不参与坡度和爬升统计。
  function displayElevation(sample) {
    var elevation = num(sample && sample.elevation_m);
    if (elevation !== null) return { value: elevation, estimated: false };
    var estimated = num(sample && sample.estimated_elevation_m);
    if (estimated !== null) return { value: estimated, estimated: true };
    return { value: null, estimated: false };
  }

  function totalDistance(samples) {
    if (!samples || !samples.length) return 0;
    return Math.max(0, num(samples[samples.length - 1].distance_m) || 0);
  }

  // 距离不小于 distance 的第一个采样点下标（samples 按 distance_m 升序）。
  function lowerBound(samples, distance) {
    var lo = 0;
    var hi = samples.length;
    while (lo < hi) {
      var mid = (lo + hi) >> 1;
      if (Number(samples[mid].distance_m) < distance) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  function sampleAtDistance(samples, distance) {
    if (!samples || !samples.length) return null;
    var i = lowerBound(samples, distance);
    if (i <= 0) return samples[0];
    if (i >= samples.length) return samples[samples.length - 1];
    var before = samples[i - 1];
    var after = samples[i];
    return Math.abs(Number(before.distance_m) - distance) <= Math.abs(Number(after.distance_m) - distance) ? before : after;
  }

  // 路线上某个里程处的坐标（两个采样点之间按比例取），超出两端时取端点；空路线返回 null。
  function positionAtDistance(samples, distance) {
    if (!samples || !samples.length) return null;
    var i = lowerBound(samples, distance);
    if (i <= 0) return { lng: Number(samples[0].lng), lat: Number(samples[0].lat) };
    if (i >= samples.length) return { lng: Number(samples[samples.length - 1].lng), lat: Number(samples[samples.length - 1].lat) };
    var a = samples[i - 1];
    var b = samples[i];
    var span = Number(b.distance_m) - Number(a.distance_m);
    var ratio = span > 0 ? clamp((distance - Number(a.distance_m)) / span, 0, 1) : 0;
    return { lng: Number(a.lng) + (Number(b.lng) - Number(a.lng)) * ratio, lat: Number(a.lat) + (Number(b.lat) - Number(a.lat)) * ratio };
  }

  // 线性插值的海拔；落在高程缺口里返回 null。
  function elevationAtDistance(samples, distance) {
    if (!samples || !samples.length) return null;
    var i = lowerBound(samples, distance);
    if (i <= 0) return num(samples[0].elevation_m);
    if (i >= samples.length) return num(samples[samples.length - 1].elevation_m);
    var a = samples[i - 1];
    var b = samples[i];
    if (!hasElevation(a) || !hasElevation(b)) return null;
    var span = Number(b.distance_m) - Number(a.distance_m);
    if (span <= 0) return Number(a.elevation_m);
    var ratio = (distance - Number(a.distance_m)) / span;
    return Number(a.elevation_m) + (Number(b.elevation_m) - Number(a.elevation_m)) * ratio;
  }

  function continuousBetween(samples, startDistance, endDistance) {
    var lo = Math.min(startDistance, endDistance);
    var hi = Math.max(startDistance, endDistance);
    var i = Math.max(0, lowerBound(samples, lo) - 1);
    var seen = 0;
    for (; i < samples.length; i += 1) {
      var d = Number(samples[i].distance_m);
      if (d > hi && seen > 0) {
        if (!hasElevation(samples[i])) return false;
        break;
      }
      if (!hasElevation(samples[i])) return false;
      seen += 1;
    }
    return seen >= 2;
  }

  // ---------- 位置匹配 ----------

  function projectOnSegment(start, end, target) {
    var latRef = (((start.lat + end.lat + target.lat) / 3) * Math.PI) / 180;
    var mLat = 111320;
    var mLng = mLat * Math.cos(latRef);
    var bx = (end.lng - start.lng) * mLng;
    var by = (end.lat - start.lat) * mLat;
    var px = (target.lng - start.lng) * mLng;
    var py = (target.lat - start.lat) * mLat;
    var lengthSq = bx * bx + by * by;
    var ratio = lengthSq <= 0 ? 0 : clamp((px * bx + py * by) / lengthSq, 0, 1);
    var dx = px - bx * ratio;
    var dy = py - by * ratio;
    return { ratio: ratio, distance: Math.sqrt(dx * dx + dy * dy) };
  }

  /*
   * 把一个 WGS84 定位点投影到路线上。
   * options.window = {start, end}：只在这段里程内找，避免折返或并行路段跳点。
   * 返回 { distanceM: 路线里程, offsetM: 离路线的垂直距离 }，找不到返回 null。
   */
  function matchLocation(samples, wgs84Location, options) {
    if (!samples || samples.length < 2 || !wgs84Location) return null;
    var win = options && options.window ? options.window : null;
    var useWgs = sampleWgs84(samples[0]) !== null;
    var target = useWgs ? wgs84Location : wgs84ToGcj02(wgs84Location.lng, wgs84Location.lat);
    var pick = useWgs ? sampleWgs84 : sampleGcj02;
    var best = null;
    for (var i = 0; i < samples.length - 1; i += 1) {
      var startD = Number(samples[i].distance_m);
      var endD = Number(samples[i + 1].distance_m);
      if (win && (endD < win.start || startD > win.end)) continue;
      var a = pick(samples[i]);
      var b = pick(samples[i + 1]);
      if (!a || !b) continue;
      var projection = projectOnSegment(a, b, target);
      if (best && projection.distance >= best.offsetM) continue;
      var routeDistance = startD + (endD - startD) * projection.ratio;
      if (win && (routeDistance < win.start || routeDistance > win.end)) continue;
      best = { distanceM: routeDistance, offsetM: projection.distance };
    }
    return best;
  }

  // 上次可信匹配之后，车可能出现在哪段里程里。时间越久窗口越大。
  function continuityWindow(currentDistanceM, elapsedSeconds, totalM) {
    var elapsed = Math.max(0, Number(elapsedSeconds) || 0);
    var behind = clamp(1000 + elapsed * 10, 1000, 5000);
    var ahead = clamp(3000 + elapsed * 55, 3000, Math.max(3000, totalM || 0));
    return { start: Math.max(0, currentDistanceM - behind), end: currentDistanceM + ahead };
  }

  function matchThresholdM(accuracy) {
    var meters = num(accuracy) || 0;
    return Math.max(MATCH_DEFAULT_THRESHOLD_M, Math.min(800, meters * 4));
  }

  // ---------- 前方统计 ----------

  // 从 fromDistance 到 toDistance（缺省为终点）的累计爬升、下降和最高点。
  function forwardStats(samples, fromDistance, toDistance) {
    var from = Math.max(0, Number(fromDistance) || 0);
    var to = toDistance === undefined || toDistance === null ? Infinity : Number(toDistance);
    var ascent = 0;
    var descent = 0;
    var comparable = 0;
    var previous = null;
    var highest = null;
    var startElevation = null;
    var endElevation = null;
    for (var i = lowerBound(samples || [], from); i < (samples || []).length; i += 1) {
      var sample = samples[i];
      if (Number(sample.distance_m) > to) break;
      if (!hasElevation(sample)) {
        previous = null;
        continue;
      }
      var elevation = Number(sample.elevation_m);
      if (startElevation === null) startElevation = elevation;
      endElevation = elevation;
      if (!highest || elevation > Number(highest.elevation_m)) highest = sample;
      if (previous) {
        var delta = elevation - Number(previous.elevation_m);
        var threshold = noiseThresholdM(Number(sample.distance_m) - Number(previous.distance_m));
        if (delta >= threshold) ascent += delta;
        else if (-delta >= threshold) descent += -delta;
        comparable += 1;
      }
      previous = sample;
    }
    if (!comparable) return { ascentM: null, descentM: null, netM: null, highest: highest };
    return {
      ascentM: Math.round(ascent),
      descentM: Math.round(descent),
      netM: Math.round(endElevation - startElevation),
      highest: highest,
    };
  }

  // 前方 lookaheadM 米的平均坡度（百分比）；数据不连续返回 null。
  function gradePercent(samples, distance, lookaheadM) {
    var total = totalDistance(samples);
    if (!samples || samples.length < 2 || total <= 0) return null;
    var start = clamp(Number(distance) || 0, 0, total);
    var end = Math.min(total, start + (lookaheadM || 1000));
    var run = end - start;
    if (run < 50) return null;
    if (!continuousBetween(samples, start, end)) return null;
    var a = elevationAtDistance(samples, start);
    var b = elevationAtDistance(samples, end);
    if (a === null || b === null) return null;
    return clamp(((b - a) / run) * 100, -30, 30);
  }

  // ---------- 关键坡段 ----------

  // 陡长上坡（界面上标红）：连续上坡超过 5 公里，或者其中任意 1 公里升了 100 米以上
  var HARD_CLIMB_LENGTH_M = 5000;
  var HARD_CLIMB_GAIN_PER_KM_M = 100;

  // 一段路里，任意连续 1 公里的最大升高（每 200 米挪一次窗口）；高程不连续的窗口跳过
  function maxGainPerKm(samples, startM, endM) {
    var best = 0;
    if (!samples || !samples.length) return best;
    var window = Math.min(1000, endM - startM);
    if (window <= 0) return best;
    for (var from = startM; from + window <= endM + 1; from += 200) {
      var a = elevationAtDistance(samples, from);
      var b = elevationAtDistance(samples, from + window);
      if (a === null || b === null) continue;
      best = Math.max(best, (b - a) * (1000 / window));
    }
    return best;
  }

  function keySegments(profile) {
    var analysis = (profile && profile.analysis) || {};
    var samples = (profile && profile.samples) || [];
    var list = [];
    function push(items, type) {
      (items || []).forEach(function (segment) {
        var start = num(segment.start_distance_m);
        var end = num(segment.end_distance_m);
        if (start === null || end === null || end <= start) return;
        var startElevation = num(segment.start_elevation_m);
        var endElevation = num(segment.end_elevation_m);
        var change = num(type === "climb" ? segment.elevation_gain_m : segment.elevation_loss_m);
        if (change === null && startElevation !== null && endElevation !== null) change = endElevation - startElevation;
        list.push({
          type: type,
          startM: start,
          endM: end,
          lengthM: end - start,
          changeM: Math.abs(change || 0),
          avgGradePct: num(segment.avg_grade_pct),
          hard: type === "climb" && (end - start > HARD_CLIMB_LENGTH_M || maxGainPerKm(samples, start, end) > HARD_CLIMB_GAIN_PER_KM_M),
        });
      });
    }
    push(analysis.climb_segments, "climb");
    push(analysis.descent_segments, "descent");
    list.sort(function (a, b) {
      return a.startM - b.startM;
    });
    return list;
  }

  // 还没走完的坡段，带上"正在经过 / 前方多远"。
  function upcomingSegments(profile, currentDistance, limit) {
    var current = Math.max(0, Number(currentDistance) || 0);
    return keySegments(profile)
      .filter(function (segment) {
        return segment.endM > current;
      })
      .slice(0, limit || 3)
      .map(function (segment) {
        var active = current >= segment.startM;
        return {
          type: segment.type,
          startM: segment.startM,
          endM: segment.endM,
          lengthM: segment.lengthM,
          hard: Boolean(segment.hard),
          changeM: segment.changeM,
          active: active,
          distanceToStartM: active ? 0 : segment.startM - current,
          remainingM: segment.endM - current,
        };
      });
  }

  // ---------- 行车提醒 ----------

  function terrainThresholdM(runM) {
    return clamp(Math.max(300, runM || 1000) * 0.012, 12, 30);
  }

  /*
   * 当前位置的行车提醒。level: climb / descent / steady / ahead / no-elevation / arrived。
   * key 用来做提醒去重：key 没变就不重复提醒。
   * voice 是提醒的名字（见 VOICE_IDS），空字符串表示不响提示音。
   */
  function buildAlert(profile, currentDistance) {
    var samples = (profile && profile.samples) || [];
    var total = totalDistance(samples);
    var current = clamp(Number(currentDistance) || 0, 0, total);
    var remaining = Math.max(0, total - current);
    if (remaining <= ARRIVAL_DISTANCE_M) {
      return { level: "arrived", key: "arrived", title: "已到达终点", badge: "终点", message: "已到达路线终点。", voice: "arrived" };
    }
    var here = sampleAtDistance(samples, current);
    if (!here || !hasElevation(here)) {
      var estimated = displayElevation(here).estimated;
      return {
        level: "no-elevation",
        key: "no-elevation",
        title: estimated ? "桥面高程待确认" : "当前路段暂无高程",
        badge: "坡度不可用",
        message: estimated ? "当前显示的是桥面估算海拔，不参与坡度提醒。" : "隧道或数据缺口路段，过后自动恢复。",
        voice: "",
      };
    }

    var upcoming = upcomingSegments(profile, current, 1)[0];
    if (upcoming && (upcoming.active || upcoming.distanceToStartM <= 5000)) {
      var climb = upcoming.type === "climb";
      var where = upcoming.active ? "剩余 " + fmtDistance(upcoming.remainingM) : "前方 " + fmtDistance(upcoming.distanceToStartM);
      var verb = climb ? "升" : "降";
      return {
        level: upcoming.type,
        key: upcoming.type + ":" + Math.round(upcoming.startM) + ":" + (upcoming.active ? "active" : "approach"),
        title: (upcoming.active ? "正在连续" : "前方连续") + (climb ? "爬升" : "下降"),
        badge: where,
        message: "全长 " + fmtDistance(upcoming.lengthM) + "，" + verb + " " + Math.round(upcoming.changeM) + " 米。" + (climb ? "注意电量和动力。" : "提前控制车速。"),
        voice: upcoming.type + (upcoming.active ? "-active" : "-approach-" + voiceDistanceKey(upcoming.distanceToStartM)),
        hard: Boolean(upcoming.hard),
      };
    }

    var run = Math.min(1000, remaining);
    if (run < 50 || !continuousBetween(samples, current, current + run)) {
      return { level: "ahead", key: "ahead-gap", title: "前方数据不足", badge: "观察", message: "前方 1 公里高程不完整。", voice: "" };
    }
    var a = elevationAtDistance(samples, current);
    var b = elevationAtDistance(samples, current + run);
    var delta = b - a;
    var threshold = terrainThresholdM(run);
    if (delta >= threshold) {
      return {
        level: "climb",
        key: "climb-1km",
        title: "前方爬升",
        badge: "1 公里升 " + Math.round(delta) + " 米",
        message: "前方海拔明显升高。",
        voice: "climb-1km",
        hard: run >= 900 && delta > HARD_CLIMB_GAIN_PER_KM_M,
      };
    }
    if (delta <= -threshold) {
      return {
        level: "descent",
        key: "descent-1km",
        title: "前方下降",
        badge: "1 公里降 " + Math.round(-delta) + " 米",
        message: "前方海拔明显下降，提前控制车速。",
        voice: "descent-1km",
      };
    }
    return { level: "steady", key: "steady", title: "前方平稳", badge: "起伏较小", message: "前方 1 公里高程变化不大。", voice: "" };
  }

  // ---------- 提醒的名字 ----------

  // 开源版没有语音播报（录音的授权不能公开分发），只响提示音。
  // 下面这些名字仍然用来区分是哪一类提醒（去重、写行车日志）；距离归到最近的一档。
  var VOICE_DISTANCE_KEYS = ["500m", "1km", "2km", "3km", "4km", "5km"];

  function voiceDistanceKey(meters) {
    var value = Math.max(0, num(meters) || 0);
    if (value < 750) return "500m";
    return clamp(Math.round(value / 1000), 1, 5) + "km";
  }

  // 提示音的版本号，按 assets/audio 的内容算（tests 会核对）。
  // 和程序版本号分开：内容没变就不变，车机上已经存好的不用每次发版重新下载（车机网络很慢）。
  var VOICE_VERSION = "a468879d4";

  // 所有提醒的名字。
  var VOICE_IDS = (function () {
    var ids = ["climb-active", "descent-active", "climb-1km", "descent-1km", "arrived", "rerouted", "off-route", "off-route-replan", "test"];
    [3000, 4000, 5000].forEach(function (level) {
      ids.push("altitude-" + level);
    });
    ids.push("depart", "highest"); // 出发的祝福、到达全程最高点
    VOICE_DISTANCE_KEYS.forEach(function (key) {
      ids.push("climb-approach-" + key);
      ids.push("descent-approach-" + key);
    });
    return ids;
  })();

  // ---------- 明暗主题 ----------

  /*
   * 这个时刻在这个位置是不是天黑了（日落前 15 分钟到日出后 15 分钟算天黑）。
   * 不知道位置时退回到按本地时间：18:30 到次日 7:00 算天黑。
   */
  function isNight(date, lat, lng) {
    var latitude = num(lat);
    var longitude = num(lng);
    if (latitude === null || longitude === null) {
      var localHour = date.getHours() + date.getMinutes() / 60;
      return localHour < 7 || localHour >= 18.5;
    }
    var startOfYear = Date.UTC(date.getUTCFullYear(), 0, 0);
    var dayOfYear = Math.floor((date.getTime() - startOfYear) / 86400000);
    var gamma = ((2 * Math.PI) / 365) * (dayOfYear - 1 + 0.5);
    var equationOfTime =
      229.18 * (0.000075 + 0.001868 * Math.cos(gamma) - 0.032077 * Math.sin(gamma) - 0.014615 * Math.cos(2 * gamma) - 0.040849 * Math.sin(2 * gamma));
    var declination =
      0.006918 -
      0.399912 * Math.cos(gamma) +
      0.070257 * Math.sin(gamma) -
      0.006758 * Math.cos(2 * gamma) +
      0.000907 * Math.sin(2 * gamma) -
      0.002697 * Math.cos(3 * gamma) +
      0.00148 * Math.sin(3 * gamma);
    var latRad = (latitude * Math.PI) / 180;
    var cosHourAngle = Math.cos((90.833 * Math.PI) / 180) / (Math.cos(latRad) * Math.cos(declination)) - Math.tan(latRad) * Math.tan(declination);
    if (cosHourAngle > 1) return true; // 极夜
    if (cosHourAngle < -1) return false; // 极昼
    var hourAngle = (Math.acos(cosHourAngle) * 180) / Math.PI;
    var margin = 15;
    var sunrise = 720 - 4 * (longitude + hourAngle) - equationOfTime + margin; // UTC 分钟
    var sunset = 720 - 4 * (longitude - hourAngle) - equationOfTime - margin;
    var now = date.getUTCHours() * 60 + date.getUTCMinutes();
    var dayLength = sunset - sunrise;
    var sinceSunrise = (((now - sunrise) % 1440) + 1440) % 1440;
    return sinceSunrise >= dayLength;
  }

  // ---------- 估算模式 ----------

  // 没有定位时按路线平均速度推算里程。
  function averageSpeedMps(profile) {
    var route = (profile && profile.route) || {};
    var distance = num(route.distance_m) || totalDistance((profile && profile.samples) || []);
    var duration = num(route.duration_s);
    if (!distance || !duration || duration <= 0) return 13.9; // 约 50 km/h
    return clamp(distance / duration, 3, 40);
  }

  function advanceEstimate(currentDistanceM, elapsedSeconds, speedMps, totalM) {
    return clamp((Number(currentDistanceM) || 0) + Math.max(0, elapsedSeconds) * speedMps, 0, totalM);
  }

  // ---------- 存储瘦身 ----------

  function thinSamples(samples, limit) {
    var list = samples || [];
    if (list.length <= limit) return list.slice();
    var step = (list.length - 1) / (limit - 1);
    var out = [];
    var lastIndex = -1;
    for (var i = 0; i < limit; i += 1) {
      var index = Math.round(i * step);
      if (index !== lastIndex) out.push(list[index]);
      lastIndex = index;
    }
    return out;
  }

  // ---------- 文案 ----------

  function fmtDistance(meters) {
    var value = num(meters);
    if (value === null) return "--";
    if (Math.abs(value) >= 100000) return Math.round(value / 1000) + " km";
    if (Math.abs(value) >= 1000) return (value / 1000).toFixed(1) + " km";
    return Math.round(value) + " m";
  }

  // 卡片里用的紧凑写法：10 km 以上不带小数
  function fmtDistanceTight(meters) {
    var value = num(meters);
    if (value === null) return "--";
    if (Math.abs(value) >= 10000) return Math.round(value / 1000) + " km";
    if (Math.abs(value) >= 1000) return (value / 1000).toFixed(1) + " km";
    return Math.round(value) + " m";
  }

  function fmtDuration(seconds) {
    var value = num(seconds);
    if (value === null) return "--";
    var minutes = Math.max(0, Math.round(value / 60));
    if (minutes < 60) return minutes + " 分钟";
    var hours = Math.floor(minutes / 60);
    var rest = minutes % 60;
    return rest ? hours + " 小时 " + rest + " 分" : hours + " 小时";
  }

  // 仪表小格子里用的紧凑写法：1时59分
  function fmtDurationShort(seconds) {
    var value = num(seconds);
    if (value === null) return "--";
    var minutes = Math.max(0, Math.round(value / 60));
    if (minutes < 60) return minutes + " 分钟";
    var hours = Math.floor(minutes / 60);
    var rest = minutes % 60;
    return hours + "时" + (rest < 10 ? "0" : "") + rest + "分";
  }

  function fmtGrade(percent) {
    var value = num(percent);
    if (value === null) return "--";
    var rounded = Math.abs(value) < 10 ? value.toFixed(1) : String(Math.round(value));
    return (value > 0 ? "+" : "") + rounded + "%";
  }

  function fmtClock(date) {
    var h = date.getHours();
    var m = date.getMinutes();
    return (h < 10 ? "0" : "") + h + ":" + (m < 10 ? "0" : "") + m;
  }

  // ---------- 途经点 ----------

  // 每个途经点（高德坐标）落在路线的哪个里程上。按行驶顺序找：后一个点只在前一个点之后的路段里找，
  // 这样路线折返经过同一处时不会把顺序排反。坐标缺失的点返回 null。
  function locateWaypoints(samples, waypoints) {
    var marks = [];
    var fromM = 0;
    (waypoints || []).forEach(function (point) {
      var lng = point ? num(point.lng) : null;
      var lat = point ? num(point.lat) : null;
      if (lng === null || lat === null || !samples || samples.length < 2) {
        marks.push(null);
        return;
      }
      var target = { lng: lng, lat: lat };
      var best = null;
      for (var i = 0; i < samples.length - 1; i += 1) {
        var startD = Number(samples[i].distance_m);
        var endD = Number(samples[i + 1].distance_m);
        if (endD < fromM) continue;
        var a = sampleGcj02(samples[i]);
        var b = sampleGcj02(samples[i + 1]);
        if (!a || !b) continue;
        var projection = projectOnSegment(a, b, target);
        var routeDistance = Math.max(fromM, startD + (endD - startD) * projection.ratio);
        if (!best || projection.distance < best.offsetM) best = { distanceM: routeDistance, offsetM: projection.distance };
      }
      marks.push(best);
      if (best) fromM = best.distanceM;
    });
    return marks;
  }

  var WAYPOINT_REACHED_M = 200; // 离途经点这么近就算到过了

  // 还没经过的途经点。定不了位置的点保留（宁可多绕一下，也不悄悄丢掉用户要去的地方）。
  function remainingWaypoints(waypoints, marks, passedM) {
    var list = waypoints || [];
    var passed = 0;
    while (passed < list.length) {
      var mark = marks ? marks[passed] : null;
      if (!mark || num(mark.distanceM) === null || mark.distanceM - WAYPOINT_REACHED_M > passedM) break;
      passed += 1;
    }
    return list.slice(passed);
  }

  // 前面最近的一个还没到的途经点：{ index, place, remainingM }；没有了、或者它没能对上路线，返回 null。
  // “到了”的标准和 remainingWaypoints 一样（离它不到 WAYPOINT_REACHED_M）。
  function nextWaypoint(waypoints, marks, currentM) {
    var list = waypoints || [];
    var left = remainingWaypoints(list, marks, currentM);
    if (!left.length) return null;
    var index = list.length - left.length;
    var mark = marks ? marks[index] : null;
    if (!mark || num(mark.distanceM) === null) return null;
    return { index: index, place: list[index], remainingM: Math.max(0, mark.distanceM - currentM) };
  }

  function viaText(waypoints) {
    var list = (waypoints || []).filter(Boolean);
    if (!list.length) return "";
    var first = list[0].name || list[0].address || "途经点";
    return "经 " + first + (list.length > 1 ? " 等 " + list.length + " 地" : "");
  }

  // ---------- 偏航自动重新规划 ----------

  var REPLAN_OFF_ROUTE_MS = 20000; // 连续偏离这么久才算走错路，而不是临时拐一下
  var REPLAN_MIN_OFFSET_M = 150; // 离路线至少这么远（辅路、服务区不算）
  var REPLAN_MIN_MOVED_M = 100; // 最近一段时间至少挪了这么远（停着不动不算）
  var REPLAN_BACKOFF_MS = [60000, 120000, 300000]; // 两次尝试之间的间隔：正常 / 失败两次 / 失败更多

  // 最近 windowMs 内车挪了多远（首尾定位点的直线距离）。定位点覆盖不到大半个时间窗时返回 null。
  function recentDisplacementM(fixes, nowMs, windowMs) {
    var inside = (fixes || []).filter(function (fix) {
      return fix && nowMs - fix.time <= windowMs && fix.time <= nowMs;
    });
    if (inside.length < 2) return null;
    var first = inside[0];
    var last = inside[inside.length - 1];
    if (last.time - first.time < windowMs * 0.6) return null;
    return haversineM(first, last);
  }

  // 现在该不该自动重新规划。只做判断，不发请求；why 给界面和行车日志用。
  function replanDecision(input) {
    function no(why, extra) {
      var out = { go: false, why: why };
      if (extra) out.retryInS = extra;
      return out;
    }
    if (!input.enabled) return no("disabled");
    if (!input.following || input.mode !== "gps") return no("not-following");
    if (input.matchStatus !== "off_route") return no("on-route");
    if (input.busy) return no("busy");
    if (input.offRouteSince === null || input.offRouteSince === undefined || input.now - input.offRouteSince < REPLAN_OFF_ROUTE_MS) return no("too-soon");
    if (input.offRouteM !== null && input.offRouteM !== undefined && input.offRouteM < REPLAN_MIN_OFFSET_M) return no("too-close");
    if (input.movedM === null || input.movedM === undefined || input.movedM < REPLAN_MIN_MOVED_M) return no("not-moving");
    if (!input.online) return no("offline");
    var failures = Number(input.failures) || 0;
    var wait = REPLAN_BACKOFF_MS[failures <= 1 ? 0 : failures === 2 ? 1 : 2];
    var since = input.now - (Number(input.lastAttemptAt) || 0);
    if (input.lastAttemptAt && since < wait) return no("cooldown", Math.ceil((wait - since) / 1000));
    return { go: true, why: "off-route" };
  }

  var STRATEGY_BY_LABEL = { 高德推荐: 10, 躲避拥堵: 12, 高速优先: 19, 不走高速: 13, 高德默认: 0, 距离优先: 2, 费用最低: 14, 高速避堵: 20 };

  function strategyFromLabel(label) {
    return Object.prototype.hasOwnProperty.call(STRATEGY_BY_LABEL, label) ? STRATEGY_BY_LABEL[label] : 10;
  }

  // ---------- 偏航提醒 ----------

  var OFF_ROUTE_ALERT_MS = 10000; // 连续偏离这么久才提醒，躲开定位抖动
  var OFF_ROUTE_ALERT_MIN_M = 100;

  // 该不该播“已偏离路线”。每次偏离只提醒一次；停着不动不提醒（比如开进路边加油站）。
  function offRouteAlertDue(input) {
    if (!input.following || input.mode !== "gps" || input.matchStatus !== "off_route" || input.alreadyAlerted) return false;
    if (input.offRouteSince === null || input.offRouteSince === undefined || input.now - input.offRouteSince < OFF_ROUTE_ALERT_MS) return false;
    if (input.offRouteM !== null && input.offRouteM !== undefined && input.offRouteM < OFF_ROUTE_ALERT_MIN_M) return false;
    return input.movedM !== null && input.movedM !== undefined && input.movedM >= REPLAN_MIN_MOVED_M;
  }

  // ---------- 路线方案地图 ----------
  // 底图来自高德静态地图（后端代取），路线自己画在上面：静态地图接口只能画 80 个点，太粗。
  // 投影和高德一样是 Web 墨卡托，256 像素一张瓦片。

  function worldPoint(point, zoom) {
    var sinLat = Math.sin((Number(point.lat) * Math.PI) / 180);
    var clipped = Math.min(0.9999, Math.max(-0.9999, sinLat));
    var size = 256 * Math.pow(2, Number(zoom) || 0);
    return {
      x: ((Number(point.lng) + 180) / 360) * size,
      y: (0.5 - Math.log((1 + clipped) / (1 - clipped)) / (4 * Math.PI)) * size,
    };
  }

  // 经纬度（高德坐标）在一张以 view.center 为中心、view.zoom 级别、width×height 的图上的位置
  function mercatorProject(point, view, width, height) {
    var p = worldPoint(point, view.zoom);
    var c = worldPoint(view.center, view.zoom);
    return { x: width / 2 + p.x - c.x, y: height / 2 + p.y - c.y };
  }

  function routeBounds(routes) {
    var b = { minLng: Infinity, maxLng: -Infinity, minLat: Infinity, maxLat: -Infinity };
    (routes || []).forEach(function (samples) {
      (samples || []).forEach(function (sample) {
        var lng = num(sample.lng);
        var lat = num(sample.lat);
        if (lng === null || lat === null) return;
        b.minLng = Math.min(b.minLng, lng);
        b.maxLng = Math.max(b.maxLng, lng);
        b.minLat = Math.min(b.minLat, lat);
        b.maxLat = Math.max(b.maxLat, lat);
      });
    });
    return isFinite(b.minLng) ? b : null;
  }

  // 底图拿不到时自己定视野：把路线范围放进 width×height，较紧的一边占 margin 比例。
  function fitMapView(bounds, width, height, margin) {
    var sw = worldPoint({ lng: bounds.minLng, lat: bounds.minLat }, 0);
    var ne = worldPoint({ lng: bounds.maxLng, lat: bounds.maxLat }, 0);
    var spanX = Math.max(Math.abs(ne.x - sw.x), 1e-7);
    var spanY = Math.max(Math.abs(ne.y - sw.y), 1e-7);
    var zoom = Math.min(16, Math.log(Math.min((width * margin) / spanX, (height * margin) / spanY)) / Math.LN2);
    var cx = (sw.x + ne.x) / 2;
    var cy = (sw.y + ne.y) / 2;
    var lng = (cx / 256) * 360 - 180;
    var lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * cy) / 256))) * 180) / Math.PI;
    return { center: { lng: lng, lat: lat }, zoom: zoom };
  }

  // ---------- 检测更新 ----------

  // a 是不是比 b 新。按点分开逐段比数字（0.12.10 比 0.12.9 新）；前面带的字母不管；看不懂的一律算“不新”。
  function isNewerVersion(a, b) {
    function parts(value) {
      var match = /(\d+(?:\.\d+)*)/.exec(String(value || ""));
      return match ? match[1].split(".").map(Number) : null;
    }
    var left = parts(a);
    var right = parts(b);
    if (!left || !right) return false;
    for (var i = 0; i < Math.max(left.length, right.length); i += 1) {
      var x = left[i] || 0;
      var y = right[i] || 0;
      if (x !== y) return x > y;
    }
    return false;
  }

  // ---------- 到达时间按实际开的速度修正 ----------

  // 高德给的用时是出发前估的。开了一段之后，拿“这段路实际开了多久”比“这段路按计划该开多久”，
  // 得到一个倍数，后面的路也按这个倍数算。开得不足 10 公里时不下结论；倍数收在 0.6～1.6 之间。
  // 休息的时间不算在“实际开了多久”里（休息时到达时间本来就跟着钟表往后推）。
  function paceFactor(drivenM, movingS, plannedS) {
    if (!(drivenM >= 10000) || !(movingS > 0) || !(plannedS > 0)) return 1;
    return clamp(movingS / plannedS, 0.6, 1.6);
  }

  // ---------- 行程复盘 ----------

  // 把跟随过程中累计的原始数，整理成复盘页上显示的数。endedAt 是结束时刻（毫秒）。
  function tripSummary(trip, endedAt, arrived) {
    var km = Math.round(((trip && trip.drivenM) || 0) / 100) / 10;
    var movingS = (trip && trip.movingS) || 0;
    var maxElevation = trip ? num(trip.maxElevationM) : null;
    return {
      title: (trip && trip.title) || "",
      startedAt: (trip && trip.startedAt) || endedAt,
      endedAt: endedAt,
      arrived: Boolean(arrived),
      km: km,
      movingMin: Math.round(movingS / 60),
      restMin: Math.round(((trip && trip.restS) || 0) / 60),
      // 总用时按钟表算；万一比“行驶 + 休息”还短（模拟行进时会这样），以后者为准，三个数才对得上
      totalMin: Math.max(Math.round((endedAt - ((trip && trip.startedAt) || endedAt)) / 60000), Math.round((movingS + ((trip && trip.restS) || 0)) / 60)),
      avgKmh: movingS > 0 ? Math.round(km / (movingS / 3600)) : 0,
      ascentM: Math.round((trip && trip.ascentM) || 0),
      descentM: Math.round((trip && trip.descentM) || 0),
      maxElevationM: maxElevation === null ? null : Math.round(maxElevation),
      line: (trip && trip.line) || [],
    };
  }

  // 复盘页上的两三句话：只说真的，短途平路就不硬凑。
  function tripRemarks(summary) {
    var lines = [];
    var ascent = summary.ascentM || 0;
    if (ascent >= 8849) lines.push("这一路累计爬升 " + ascent + " 米，相当于 " + (ascent / 8849).toFixed(1) + " 座珠穆朗玛峰。");
    else if (ascent >= 1500) lines.push("这一路累计爬升 " + ascent + " 米，相当于登了 " + (ascent / 1545).toFixed(1) + " 次泰山。");
    else if (ascent >= 300) lines.push("这一路累计爬升 " + ascent + " 米，相当于爬了 " + Math.round(ascent / 3) + " 层楼。");
    if (summary.maxElevationM !== null && summary.maxElevationM >= 3000) {
      lines.push("最高到过海拔 " + summary.maxElevationM + " 米，那里的气压大约是海平面的 " + Math.round(Math.exp(-summary.maxElevationM / 8434) * 100) + "%。");
    }
    if (summary.restMin >= 20) lines.push("中途休息了 " + summary.restMin + " 分钟，劳逸结合。");
    else if (summary.movingMin >= 180) lines.push("连续开了 " + (summary.movingMin / 60).toFixed(1) + " 小时没怎么停，下次记得多休息。");
    return lines.slice(0, 3);
  }

  function greeting(date) {
    var hour = date.getHours();
    if (hour < 5) return "夜深了";
    if (hour < 11) return "早上好";
    if (hour < 14) return "中午好";
    if (hour < 18) return "下午好";
    return "晚上好";
  }

  // ---------- 高海拔提醒 ----------

  var ALTITUDE_LEVELS = [3000, 4000, 5000];
  var ALTITUDE_REARM_DROP_M = 200; // 降到线下这么多之后，再升上来才算又一次进入

  // 路线上每一次“升到某个海拔档以上”的位置，按里程排好：[{ level, distanceM }]。
  // 起点就在线上的不算（人已经在那儿了）；在线附近来回晃的只算一次；没有高程数据的点跳过。
  function altitudeEntries(samples, levels) {
    var entries = [];
    (levels || ALTITUDE_LEVELS).forEach(function (level) {
      var armed = null; // 还不知道起点在线上还是线下
      (samples || []).forEach(function (sample) {
        if (!hasElevation(sample)) return;
        var elevation = Number(sample.elevation_m);
        if (armed === null) {
          armed = elevation < level;
          return;
        }
        if (armed && elevation >= level) {
          entries.push({ level: level, distanceM: Number(sample.distance_m) });
          armed = false;
        } else if (!armed && elevation < level - ALTITUDE_REARM_DROP_M) {
          armed = true;
        }
      });
    });
    entries.sort(function (a, b) {
      return a.distanceM - b.distanceM || a.level - b.level;
    });
    return entries;
  }

  function altitudeKey(entry) {
    return entry.level + "@" + Math.round(entry.distanceM);
  }

  // 现在该不该播高海拔提醒：入口在前方 leadM（默认 2 公里）以内、还没播过的才播；
  // 同时够得着两档时播高的那一档；已经开过去 500 米以上的不补播。announced 是播过的记录。
  function altitudeAlertDue(entries, currentM, announced, leadM) {
    var lead = leadM || 2000;
    var due = null;
    (entries || []).forEach(function (entry) {
      if (announced && announced[altitudeKey(entry)]) return;
      if (currentM < entry.distanceM - lead || currentM > entry.distanceM + 500) return;
      if (!due || entry.level > due.level) due = entry;
    });
    return due;
  }

  // 记下这一条已经播过；它前面那些更低的档位也一起算播过（刚说了四千米，就不再回头说三千米）
  function altitudeAnnounced(entries, spoken, announced) {
    (entries || []).forEach(function (entry) {
      if (entry === spoken || (entry.level < spoken.level && entry.distanceM <= spoken.distanceM)) announced[altitudeKey(entry)] = true;
    });
    return announced;
  }

  // 路线上有多少米在某个海拔以上（两个相邻采样点都在线上才算这一段）
  function distanceAbove(samples, level) {
    var total = 0;
    for (var i = 1; i < (samples || []).length; i += 1) {
      var a = samples[i - 1];
      var b = samples[i];
      if (hasElevation(a) && hasElevation(b) && Number(a.elevation_m) >= level && Number(b.elevation_m) >= level) {
        total += Number(b.distance_m) - Number(a.distance_m);
      }
    }
    return total;
  }

  // ---------- 常用地点 ----------

  var MAX_OTHER_PLACES = 6;

  function cleanPlace(raw) {
    if (!raw || typeof raw !== "object") return null;
    var lng = num(raw.lng);
    var lat = num(raw.lat);
    if (lng === null || lat === null) return null;
    return { name: String(raw.name || ""), district: String(raw.district || ""), address: String(raw.address || ""), lng: lng, lat: lat };
  }

  function samePlace(a, b) {
    return Math.abs(a.lng - b.lng) < 1e-6 && Math.abs(a.lat - b.lat) < 1e-6;
  }

  // 本机存的常用地点：{ home, work, others: [] }。读出来先过一遍，坏数据丢掉。
  function normalizePlaces(raw) {
    var source = raw && typeof raw === "object" ? raw : {};
    var others = (Array.isArray(source.others) ? source.others : []).map(cleanPlace).filter(Boolean);
    return { home: cleanPlace(source.home), work: cleanPlace(source.work), others: others.slice(0, MAX_OTHER_PLACES) };
  }

  // slot：home 家 / work 公司 / other 其他（新的排最前，同一个地点不重复，最多 MAX_OTHER_PLACES 个）
  function savePlace(places, slot, place) {
    var next = normalizePlaces(places);
    var clean = cleanPlace(place);
    if (!clean) return next;
    if (slot === "home" || slot === "work") {
      next[slot] = clean;
      return next;
    }
    next.others = [clean]
      .concat(
        next.others.filter(function (item) {
          return !samePlace(item, clean);
        })
      )
      .slice(0, MAX_OTHER_PLACES);
    return next;
  }

  function removePlace(places, slot, index) {
    var next = normalizePlaces(places);
    if (slot === "home" || slot === "work") next[slot] = null;
    else next.others.splice(index, 1);
    return next;
  }

  // ---------- 方案分两批到 ----------
  // 页面先要“高德推荐、躲避拥堵、高速优先”，再要“不走高速”。先到的先显示，后到的并进来。

  // 两条方案是不是同一条路：里程差不到 20 米、用时差不到 20 秒
  function sameRoute(a, b) {
    var ra = (a && a.route) || {};
    var rb = (b && b.route) || {};
    return Math.abs((num(ra.distance_m) || 0) - (num(rb.distance_m) || 0)) < 20 && Math.abs((num(ra.duration_s) || 0) - (num(rb.duration_s) || 0)) < 20;
  }

  // 把后到的方案接在已有的后面：已有的不动位置，重复的不要，总数不超过 limit
  function mergeOptions(existing, incoming, limit) {
    var merged = (existing || []).slice();
    (incoming || []).forEach(function (option) {
      if (merged.length >= limit) return;
      var duplicate = merged.some(function (shown) {
        return sameRoute(shown, option);
      });
      if (!duplicate) merged.push(option);
    });
    return merged;
  }

  // 标签是后端在每一批里各自比出来的（更短、更快……），两批合到一起就会重复。
  // 这里在合并后的全部方案里重新比一遍。只有一条方案时不比。高程覆盖不到八成的方案不参与爬升类的比较。
  function retagOptions(options) {
    var list = options || [];
    list.forEach(function (option) {
      option.recommendation_tags = [];
    });
    if (!list.length) return list;
    function pick(candidates, score, better) {
      var best = null;
      candidates.forEach(function (option) {
        var value = score(option);
        if (value === null) return;
        if (best === null || better(value, best.value)) best = { option: option, value: value };
      });
      return best ? best.option : null;
    }
    var less = function (a, b) {
      return a < b;
    };
    var more = function (a, b) {
      return a > b;
    };
    var summaryOf = function (option) {
      return option.summary || {};
    };
    if (list.length > 1) {
      var shortest = pick(list, function (o) { return num(summaryOf(o).distance_m !== undefined ? summaryOf(o).distance_m : (o.route || {}).distance_m); }, less);
      var fastest = pick(list, function (o) { return num((o.route || {}).duration_s); }, less);
      if (shortest) shortest.recommendation_tags.push("更短");
      if (fastest) fastest.recommendation_tags.push("更快");
      var trusted = list.filter(function (o) {
        var coverage = num(summaryOf(o).coverage_ratio);
        return coverage === null || coverage >= 0.8;
      });
      var easiest = pick(trusted, function (o) { return num(summaryOf(o).total_ascent_m); }, less);
      var recovery = pick(trusted, function (o) { return num(summaryOf(o).total_descent_m); }, more);
      var bumpy = pick(trusted, function (o) {
        var up = num(summaryOf(o).total_ascent_m);
        var down = num(summaryOf(o).total_descent_m);
        return up === null || down === null ? null : up + down;
      }, more);
      if (easiest) easiest.recommendation_tags.push("更少爬升");
      if (recovery && num(summaryOf(recovery).total_descent_m) > 0) recovery.recommendation_tags.push("下降回收多");
      if (bumpy && bumpy !== easiest) bumpy.recommendation_tags.push("高程波动大");
    }
    list[0].recommendation_tags.push("高德默认");
    return list;
  }

  // ---------- 手机选的方案带到车机 ----------

  // 手机发来的是选中方案的里程。车机重新算出的各方案里，里程最接近、且相差不超过 1%（至少 300 米）的那条
  // 就是同一条；找不到返回 -1，让人自己选。
  function matchPickedOption(options, pick) {
    var wanted = pick ? num(pick.distance_m) : null;
    if (wanted === null || !options || !options.length) return -1;
    var best = -1;
    var bestDiff = Infinity;
    options.forEach(function (option, index) {
      var distance = num(option && option.route && option.route.distance_m);
      if (distance === null) return;
      var diff = Math.abs(distance - wanted);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = index;
      }
    });
    return best >= 0 && bestDiff <= Math.max(300, wanted * 0.01) ? best : -1;
  }

  // 这个网页在什么设备上打开：
  //   car   蔚来车机（浏览器自报 NioBrowser）
  //   phone 手机：浏览器自报是手机、能触摸、屏幕短边不超过 820（折叠屏内屏约 740，也算手机）
  //   other 其余一律按完整页面处理（平板、电脑、认不出来的车机），宁可多给功能也不要错认成手机
  // env：{ userAgent, touchPoints, screenWidth, screenHeight }，屏幕尺寸按网页像素算
  function detectDevice(env) {
    var ua = String((env && env.userAgent) || "");
    if (/NioBrowser/i.test(ua)) return "car";
    var saysPhone = /iPhone|iPod|Mobile/i.test(ua) && !/iPad/i.test(ua);
    var touch = Number((env && env.touchPoints) || 0) > 0;
    var shortSide = Math.min(Number((env && env.screenWidth) || 0), Number((env && env.screenHeight) || 0));
    if (saysPhone && touch && shortSide > 0 && shortSide <= 820) return "phone";
    return "other";
  }

  // 设置里可以手动指定是车机还是手机；选“自动”或存了不认识的值时按上面的规则猜
  function deviceKind(setting, env) {
    if (setting === "car" || setting === "phone") return setting;
    return detectDevice(env);
  }

  // 单次定位（“当前位置”、测试定位）分两步要：
  // 第 0 次要精确位置（卫星），最多等 10 秒；室内或刚开机时卫星常常定不上，
  // 超时或拿不到（错误码 3、2）就退一步，第 1 次要粗略位置（基站 / 无线网络，很快，一分钟内的旧位置也行）。
  // 用户拒绝授权（错误码 1）或第二步也失败时返回 null，不再试。
  function geoRequestOptions(attempt, lastErrorCode) {
    if (attempt === 0) return { enableHighAccuracy: true, timeout: 10000, maximumAge: 10000 };
    if (attempt === 1 && (lastErrorCode === 3 || lastErrorCode === 2)) return { enableHighAccuracy: false, timeout: 10000, maximumAge: 60000 };
    return null;
  }

  // 有些接口用状态码表达正常结果（搜索没搜到是 404），这类不算接口失败，不记进行车日志
  function isExpectedFailure(failure, expectedStatuses) {
    if (!failure || failure.kind !== "http" || !expectedStatuses) return false;
    return expectedStatuses.indexOf(failure.status) !== -1;
  }

  // 画曲线用的海拔：每个点取前后各 radius 个点的平均，尖角变圆。
  // 没有高程的点还是 null，也不参与别人的平均；两端的点不动。radius 为 0 时原样返回。
  function smoothElevations(samples, radius) {
    var values = (samples || []).map(function (sample) {
      return hasElevation(sample) ? Number(sample.elevation_m) : null;
    });
    if (!radius || radius < 1) return values;
    return values.map(function (value, index) {
      if (value === null || index === 0 || index === values.length - 1) return value;
      var sum = 0;
      var weightSum = 0;
      for (var k = -radius; k <= radius; k += 1) {
        var other = values[index + k];
        if (other === null || other === undefined) continue;
        var weight = radius + 1 - Math.abs(k); // 离得近的分量重
        sum += other * weight;
        weightSum += weight;
      }
      return sum / weightSum;
    });
  }

  // 算路时每隔多少米取一个高程点。路越长取得越稀：服务器算得快、回应小，车机收得也快；
  // 长路线存到本机时本来也要抽稀到 2400 个点，所以放稀不丢东西。按起终点的直线距离估。
  function sampleIntervalFor(origin, destination) {
    if (!origin || !destination || num(origin.lng) === null || num(destination.lng) === null) return 200;
    var straightKm = haversineM(origin, destination) / 1000;
    if (straightKm > 350) return 400;
    if (straightKm > 150) return 300;
    return 200;
  }

  // 方案预览的底图按预览框的宽高比去要，这样铺满不留边。
  // 框还没排好版（宽高为 0）时按 3:2；比例收在 0.75～3 之间，并且不小于后端接受的最小尺寸（宽 240、高 180）。
  function mapRequestSize(boxWidth, boxHeight, longSide) {
    var ratio = boxWidth > 0 && boxHeight > 0 ? boxWidth / boxHeight : 1.5;
    ratio = clamp(ratio, 0.75, 3);
    var width = ratio >= 1 ? longSide : Math.round(longSide * ratio);
    var height = ratio >= 1 ? Math.round(longSide / ratio) : longSide;
    return { width: Math.max(240, width), height: Math.max(180, height) };
  }

  // 把 baseWidth × baseHeight 的底图等比放大到铺满 boxWidth × boxHeight（居中，多出的部分裁掉）时的倍数
  function coverScale(baseWidth, baseHeight, boxWidth, boxHeight) {
    return Math.max(boxWidth / baseWidth, boxHeight / baseHeight);
  }

  // 一条路线的最低、最高海拔；没有任何高程数据时返回 null
  function elevationRange(samples) {
    var min = Infinity;
    var max = -Infinity;
    (samples || []).forEach(function (sample) {
      if (!hasElevation(sample)) return;
      min = Math.min(min, sample.elevation_m);
      max = Math.max(max, sample.elevation_m);
    });
    return min === Infinity ? null : { min: min, max: max };
  }

  // 各方案的颜色，深浅两种主题下都看得清
  var ROUTE_COLORS = ["#2fd38a", "#3fb5ff", "#ffad33", "#b88cff", "#ff6f8a", "#9bd84a"];

  function routeColor(index) {
    return ROUTE_COLORS[((index % ROUTE_COLORS.length) + ROUTE_COLORS.length) % ROUTE_COLORS.length];
  }

  // ---------- 精简路线格式 ----------

  // 把后端精简接口（format = car-compact-1）按列存放的采样点，还原成其余代码使用的对象列表。
  // 精简格式里没有 GPS 坐标那两列；定位匹配时会把定位点换算成高德坐标再比（见 matchLocation）。
  function expandSamples(compact) {
    if (Array.isArray(compact)) return compact; // 原接口返回的本来就是列表
    if (!compact || !Array.isArray(compact.d) || !Array.isArray(compact.lng) || !Array.isArray(compact.lat) || !Array.isArray(compact.ele)) return [];
    var count = compact.d.length;
    if (compact.lng.length !== count || compact.lat.length !== count || compact.ele.length !== count) return [];
    if (num(compact.n) !== null && Number(compact.n) !== count) return [];
    var est = compact.est || {};
    var src = compact.src || {};
    var tun = compact.tun || {};
    var list = [];
    for (var i = 0; i < count; i += 1) {
      var sample = { distance_m: compact.d[i], lng: compact.lng[i], lat: compact.lat[i], elevation_m: compact.ele[i] };
      if (est[i] !== undefined) sample.estimated_elevation_m = est[i];
      if (src[i] !== undefined) sample.elevation_source = src[i];
      if (tun[i] !== undefined) sample.tunnel_name = tun[i];
      list.push(sample);
    }
    return list;
  }

  // ---------- 断网与重试 ----------

  var RETRY_DELAYS_MS = [2000, 5000];

  // 请求失败后隔多久重试；返回 null 表示不重试。
  // failure.kind：network 连不上 / timeout 超时 / http 服务器返回了错误码。
  function requestRetryDelayMs(failure, attempt, options) {
    if (attempt >= RETRY_DELAYS_MS.length) return null;
    var kind = failure && failure.kind;
    var retry =
      kind === "network" ||
      (kind === "timeout" && Boolean(options && options.retryTimeout)) ||
      (kind === "http" && (failure.status === 502 || failure.status === 503 || failure.status === 504));
    return retry ? RETRY_DELAYS_MS[attempt] : null;
  }

  // ---------- 分批要方案 ----------

  var BATCH_RETRY_DELAY_MS = 1500;

  // 分批要方案时，某一批最终失败了（单个请求自己的重试也用完了），要不要整批再要一次；返回 null 表示不要。
  // 只再要一次。服务器出错（5xx）、要得太快被拒（429）值得再试；
  // 网络连不上时，只有别的批已经回来了（options.othersOk，说明网络是通的）才再试——
  // 真断网时单个请求已经试过三次，再拖一轮只会让“当前没有网络”的提示晚出来；
  // 超时不再试（已经等了 90 秒，再等一轮太久），明确的答复（404 没有这样的路线、4xx 请求不对）也不再试。
  function batchRetryDelayMs(failure, attempt, options) {
    if (attempt >= 1 || !failure) return null;
    if (failure.kind === "network") return options && options.othersOk ? BATCH_RETRY_DELAY_MS : null;
    if (failure.kind === "http" && (failure.status === 429 || failure.status >= 500)) return BATCH_RETRY_DELAY_MS;
    return null;
  }

  // 一批最终失败后，算不算“有一组方案没取到”。404 是高德明确说没有这样的路线，不算。
  function isBatchMissing(failure) {
    return !(failure && failure.kind === "http" && failure.status === 404);
  }

  // 分几批去要方案：各批之间隔 gapMs 发出，哪批先回来先交给 onPart；
  // 失败的那批按 batchRetryDelayMs 再要一次；全部有了结果后把最终失败的批（{ index, error }）交给 onDone。
  // opts：batches、gapMs、request(batch, index) 返回 Promise、onPart(result, index, 还没回来的批数)、
  //       onRetry(index, error)、onError(error, index) onPart 自己出错时、onDone(failures)、active() 返回 false 表示这一轮已经没人等了（不再重试）、later 替换 setTimeout（测试用）
  function runBatches(opts) {
    var later = opts.later || setTimeout;
    var waiting = opts.batches.length;
    var failures = [];
    var arrived = 0; // 已经成功回来的批数
    function settle() {
      waiting -= 1;
      if (waiting === 0) opts.onDone(failures);
    }
    opts.batches.forEach(function (batch, index) {
      var attempt = 0;
      function ask() {
        opts.request(batch, index).then(
          function (result) {
            arrived += 1;
            // 显示这一批时出了错也要把这一轮收尾，不然“生成中…”会一直挂着
            try {
              opts.onPart(result, index, waiting - 1);
            } catch (error) {
              if (opts.onError) opts.onError(error, index);
            }
            settle();
          },
          function (error) {
            var wanted = !opts.active || opts.active();
            var delay = wanted ? batchRetryDelayMs(error, attempt, { othersOk: arrived > 0 }) : null;
            if (delay === null) {
              failures.push({ index: index, error: error });
              settle();
              return;
            }
            attempt += 1;
            if (opts.onRetry) opts.onRetry(index, error);
            later(ask, delay);
          }
        );
      }
      later(ask, index * opts.gapMs);
    });
  }

  // 方案页标题下面那行字。state：{ count 方案数, loading 还有一批没回来, missing 没取到的批数, phone 是不是手机 }
  function optionsTip(state) {
    var tail = state.loading
      ? "其余方案还在算…"
      : state.missing > 0
        ? "有一组方案没取到"
        : state.phone
          ? "对比后点“发到车机”"
          : "选一条后点“开始使用”";
    return state.count + " 条路线，" + tail;
  }

  // “退出路线”按钮：有路线、而且没在跟随时才显示。开车途中要先“结束跟随”，免得一碰就把路线丢了
  function exitRouteVisible(hasRoute, following) {
    return Boolean(hasRoute) && !following;
  }

  // ---------- 少搜 ----------
  // 高德个人账号每月只有 5000 次搜索额度。车机上用拼音输入法打字慢，原来每停顿一下就搜一次，
  // 连“chengd”“成都don”这种没上屏的拼音也搜（模拟打“成都东站”要搜 18 次，有用的只有 3 次）。

  // 该拿去搜的关键词；返回空串表示这次不搜：还在拼音输入中、像是汉字后面跟着没打完的拼音、不到两个字
  function searchKeyword(text, composing) {
    if (composing) return "";
    var keyword = String(text || "").replace(/\s+/g, " ").trim();
    if (keyword.length < 2) return "";
    if (/[一-鿿][a-z]+$/.test(keyword)) return "";
    return keyword;
  }

  // 和服务器缓存一样的分法：关键词不分大小写、经纬度取到 0.1 度（约 10 公里）
  function searchCacheKey(keyword, near) {
    var text = String(keyword || "").replace(/\s+/g, " ").trim().toLowerCase();
    var where = near && num(near.lng) !== null && num(near.lat) !== null ? Number(near.lng).toFixed(1) + "," + Number(near.lat).toFixed(1) : "-";
    return text + "|" + where;
  }

  // 一个很小的“最近用过”缓存：list 是 [{ k, v }]，最新的在前，超过 limit 丢掉最旧的
  function recentCacheGet(list, key) {
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].k === key) {
        var item = list.splice(i, 1)[0];
        list.unshift(item);
        return item.v;
      }
    }
    return undefined;
  }

  function recentCachePut(list, key, value, limit) {
    for (var i = 0; i < list.length; i += 1) {
      if (list[i].k === key) {
        list.splice(i, 1);
        break;
      }
    }
    list.unshift({ k: key, v: value });
    if (list.length > limit) list.length = limit;
  }

  // ---------- 离线缓存、接口 ----------

  // 什么时候让离线缓存在后台下载提示音：页面空闲一会儿再下，免得和算路抢车机很慢的网络；
  // 开始跟随时马上要用，立刻下。（loggedIn、loginShown 是自用版登录用的，开源版页面固定传 true、false）
  var MEDIA_IDLE_S = 20;

  function mediaCacheDue(info) {
    if (!info || info.alreadyAsked) return false;
    if (info.following) return true;
    return Boolean(info.loggedIn) && !info.loginShown && Number(info.sinceActivityS) >= MEDIA_IDLE_S;
  }

  // 服务器还是旧版、没有这个接口（FastAPI 自己回的 404，detail 是 Not Found）。
  // 接口自己用 404 表示“没找到”时 detail 是中文，不算
  function isMissingEndpoint(failure) {
    return Boolean(failure && failure.kind === "http" && failure.status === 404 && failure.detail === "Not Found");
  }

  // ---------- 行驶轨迹（导出到两步路） ----------
  // 跟随时把实际走过的位置记下来：有定位用定位点，按时间估算时用规划路线上的对应位置。坐标都是 WGS84。
  // 一个点是 [经度, 纬度, 海拔或 null, 出发后第几秒]，每隔 TRACK_STEP_M 米记一个；
  // 点数超过 TRACK_MAX_POINTS 就把整条轨迹精简一遍（道格拉斯-普克算法，弯道多的地方留的点多）。

  var TRACK_STEP_M = 20;
  var TRACK_MAX_POINTS = 2000;
  var TRACK_JUMP_M = 5000; // 两次记录之间跳这么远，多半是定位乱跳，丢掉这个点

  function newTrack() {
    return { pts: [] };
  }

  // 规划路线上第 distance 米处的 WGS84 坐标。采样点带 wgs84 字段就用它；
  // 车机用的精简路线只有高德坐标，就从高德坐标反算。
  function wgs84AtDistance(samples, distance) {
    if (!samples || !samples.length) return null;
    var i = clamp(lowerBound(samples, distance), 1, samples.length - 1);
    if (samples.length === 1) i = 0;
    var a = samples[Math.max(0, i - 1)];
    var b = samples[i];
    var span = Number(b.distance_m) - Number(a.distance_m);
    var ratio = span > 0 ? clamp((distance - Number(a.distance_m)) / span, 0, 1) : 0;
    var wa = sampleWgs84(a);
    var wb = sampleWgs84(b);
    if (wa && wb) return { lng: wa.lng + (wb.lng - wa.lng) * ratio, lat: wa.lat + (wb.lat - wa.lat) * ratio };
    var ga = sampleGcj02(a);
    var gb = sampleGcj02(b);
    if (!ga || !gb) return null;
    return gcj02ToWgs84(ga.lng + (gb.lng - ga.lng) * ratio, ga.lat + (gb.lat - ga.lat) * ratio);
  }

  function round(value, digits) {
    var f = Math.pow(10, digits);
    return Math.round(value * f) / f;
  }

  // 记一个点。离上一个点不到 TRACK_STEP_M 米不记；返回是否记下了。
  function trackAdd(track, lng, lat, elevation, seconds) {
    if (!track || !Array.isArray(track.pts)) return false;
    lng = num(lng);
    lat = num(lat);
    if (lng === null || lat === null || Math.abs(lng) > 180 || Math.abs(lat) > 90) return false;
    var pts = track.pts;
    var last = pts.length ? pts[pts.length - 1] : null;
    if (last) {
      var moved = haversineM({ lng: last[0], lat: last[1] }, { lng: lng, lat: lat });
      if (moved < TRACK_STEP_M || moved > TRACK_JUMP_M) return false;
    }
    var ele = num(elevation);
    pts.push([round(lng, 6), round(lat, 6), ele === null ? null : Math.round(ele), Math.max(0, Math.round(num(seconds) || 0))]);
    if (pts.length > TRACK_MAX_POINTS) track.pts = simplifyTrack(pts, Math.round(TRACK_MAX_POINTS * 0.6));
    return true;
  }

  // 精简到不超过 target 个点：首尾一定留下，偏离直线最远的点优先留。
  function simplifyTrack(pts, target) {
    if (!pts || pts.length <= target || pts.length < 3) return (pts || []).slice();
    var lat0 = (pts[0][1] * Math.PI) / 180;
    var kx = 111320 * Math.cos(lat0);
    var ky = 110540;
    function offset(p, a, b) {
      var ax = a[0] * kx, ay = a[1] * ky;
      var dx = b[0] * kx - ax, dy = b[1] * ky - ay;
      var px = p[0] * kx - ax, py = p[1] * ky - ay;
      var len2 = dx * dx + dy * dy;
      var t = len2 > 0 ? clamp((px * dx + py * dy) / len2, 0, 1) : 0;
      var ex = px - t * dx, ey = py - t * dy;
      return Math.sqrt(ex * ex + ey * ey);
    }
    function keepWith(tolerance) {
      var keep = new Array(pts.length);
      keep[0] = keep[pts.length - 1] = true;
      var stack = [[0, pts.length - 1]];
      while (stack.length) {
        var range = stack.pop();
        var worst = -1, worstAt = -1;
        for (var i = range[0] + 1; i < range[1]; i += 1) {
          var d = offset(pts[i], pts[range[0]], pts[range[1]]);
          if (d > worst) {
            worst = d;
            worstAt = i;
          }
        }
        if (worstAt > 0 && worst > tolerance) {
          keep[worstAt] = true;
          stack.push([range[0], worstAt], [worstAt, range[1]]);
        }
      }
      return pts.filter(function (_, index) {
        return keep[index];
      });
    }
    var tolerance = 2;
    var result = keepWith(tolerance);
    while (result.length > target) {
      tolerance *= 2;
      result = keepWith(tolerance);
    }
    return result;
  }

  // 上传给服务器的内容：时间换成 Unix 秒，起点终点做成标注点。
  function trackPayload(record, base) {
    var pts = (record && record.pts) || [];
    var startS = Math.round(((record && record.startedAt) || 0) / 1000);
    var marks = [];
    if (pts.length) {
      marks.push({ name: (record.from || "起点").slice(0, 40), lng: pts[0][0], lat: pts[0][1], ele: pts[0][2] });
      var end = pts[pts.length - 1];
      marks.push({ name: (record.to || (record.arrived ? "终点" : "结束")).slice(0, 40), lng: end[0], lat: end[1], ele: end[2] });
    }
    return {
      title: (record && record.title) || "",
      points: pts.map(function (p) {
        return [p[0], p[1], p[2], startS > 0 ? startS + p[3] : null];
      }),
      marks: marks,
      base: base || "",
    };
  }

  // 本机存的轨迹：新的放前面，同一次行程（出发时间相同）只留一条，最多 keep 条。
  function saveTrackRecord(list, record, keep) {
    var rest = (Array.isArray(list) ? list : []).filter(function (item) {
      return item && item.startedAt !== record.startedAt;
    });
    return [record].concat(rest).slice(0, keep);
  }

  function findTrackRecord(list, startedAt) {
    var found = null;
    (Array.isArray(list) ? list : []).some(function (item) {
      if (item && item.startedAt === startedAt && Array.isArray(item.pts) && item.pts.length >= 2) found = item;
      return Boolean(found);
    });
    return found;
  }

  // ---------- 行车日志 ----------

  function appendLog(list, entry, limit) {
    list.push(entry);
    if (list.length > limit) list.splice(0, list.length - limit);
    return list;
  }

  return {
    MATCH_MAX_ACCURACY_M: MATCH_MAX_ACCURACY_M,
    ARRIVAL_DISTANCE_M: ARRIVAL_DISTANCE_M,
    num: num,
    clamp: clamp,
    wgs84ToGcj02: wgs84ToGcj02,
    gcj02ToWgs84: gcj02ToWgs84,
    haversineM: haversineM,
    hasElevation: hasElevation,
    displayElevation: displayElevation,
    totalDistance: totalDistance,
    sampleAtDistance: sampleAtDistance,
    lowerBound: lowerBound,
    elevationAtDistance: elevationAtDistance,
    continuousBetween: continuousBetween,
    matchLocation: matchLocation,
    continuityWindow: continuityWindow,
    matchThresholdM: matchThresholdM,
    forwardStats: forwardStats,
    gradePercent: gradePercent,
    keySegments: keySegments,
    upcomingSegments: upcomingSegments,
    buildAlert: buildAlert,
    averageSpeedMps: averageSpeedMps,
    advanceEstimate: advanceEstimate,
    thinSamples: thinSamples,
    fmtDistance: fmtDistance,
    fmtDistanceTight: fmtDistanceTight,
    fmtDuration: fmtDuration,
    fmtDurationShort: fmtDurationShort,
    fmtGrade: fmtGrade,
    fmtClock: fmtClock,
    VOICE_IDS: VOICE_IDS,
    voiceDistanceKey: voiceDistanceKey,
    isNight: isNight,
    locateWaypoints: locateWaypoints,
    remainingWaypoints: remainingWaypoints,
    nextWaypoint: nextWaypoint,
    viaText: viaText,
    recentDisplacementM: recentDisplacementM,
    replanDecision: replanDecision,
    strategyFromLabel: strategyFromLabel,
    requestRetryDelayMs: requestRetryDelayMs,
    batchRetryDelayMs: batchRetryDelayMs,
    isBatchMissing: isBatchMissing,
    runBatches: runBatches,
    optionsTip: optionsTip,
    appendLog: appendLog,
    exitRouteVisible: exitRouteVisible,
    searchKeyword: searchKeyword,
    searchCacheKey: searchCacheKey,
    recentCacheGet: recentCacheGet,
    recentCachePut: recentCachePut,
    mediaCacheDue: mediaCacheDue,
    isMissingEndpoint: isMissingEndpoint,
    offRouteAlertDue: offRouteAlertDue,
    mercatorProject: mercatorProject,
    routeBounds: routeBounds,
    fitMapView: fitMapView,
    routeColor: routeColor,
    mapRequestSize: mapRequestSize,
    smoothElevations: smoothElevations,
    sampleIntervalFor: sampleIntervalFor,
    positionAtDistance: positionAtDistance,
    geoRequestOptions: geoRequestOptions,
    isNewerVersion: isNewerVersion,
    paceFactor: paceFactor,
    tripSummary: tripSummary,
    tripRemarks: tripRemarks,
    TRACK_STEP_M: TRACK_STEP_M,
    TRACK_MAX_POINTS: TRACK_MAX_POINTS,
    newTrack: newTrack,
    wgs84AtDistance: wgs84AtDistance,
    trackAdd: trackAdd,
    simplifyTrack: simplifyTrack,
    trackPayload: trackPayload,
    saveTrackRecord: saveTrackRecord,
    findTrackRecord: findTrackRecord,
    greeting: greeting,
    ALTITUDE_LEVELS: ALTITUDE_LEVELS,
    altitudeEntries: altitudeEntries,
    altitudeAlertDue: altitudeAlertDue,
    altitudeAnnounced: altitudeAnnounced,
    distanceAbove: distanceAbove,
    MAX_OTHER_PLACES: MAX_OTHER_PLACES,
    normalizePlaces: normalizePlaces,
    savePlace: savePlace,
    removePlace: removePlace,
    matchPickedOption: matchPickedOption,
    mergeOptions: mergeOptions,
    retagOptions: retagOptions,
    detectDevice: detectDevice,
    deviceKind: deviceKind,
    isExpectedFailure: isExpectedFailure,
    coverScale: coverScale,
    elevationRange: elevationRange,
    expandSamples: expandSamples,
    VOICE_VERSION: VOICE_VERSION,
  };
});
