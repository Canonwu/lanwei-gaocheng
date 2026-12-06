// 运行：node --test tests/
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const core = require(path.join(__dirname, "..", "..", "static", "car", "core.js"));
const flat = require("./fixtures/route-flat.json"); // 春熙路 → 都江堰，74 km，平缓
const mountain = require("./fixtures/route-mountain.json"); // 都江堰 → 马尔康方向，248 km，含隧道缺口

test("fixtures look like real API responses", () => {
  assert.ok(flat.samples.length > 300);
  assert.ok(mountain.samples.length > 1000);
  assert.ok(mountain.samples.some((s) => s.elevation_m === null), "mountain route should contain tunnel gaps");
});

test("wgs84ToGcj02 matches the server's conversion on a known sample", () => {
  const s = flat.samples[100];
  const gcj = core.wgs84ToGcj02(s.wgs84_lng, s.wgs84_lat);
  assert.ok(core.haversineM(gcj, { lng: s.lng, lat: s.lat }) < 2, "client and server conversions should agree within 2 m");
});

test("sampleAtDistance and elevationAtDistance", () => {
  const s = core.sampleAtDistance(flat.samples, 20040);
  assert.equal(s.distance_m, 20000);
  assert.equal(core.sampleAtDistance(flat.samples, -5).distance_m, 0);
  assert.equal(core.sampleAtDistance(flat.samples, 9e9), flat.samples[flat.samples.length - 1]);

  const a = flat.samples[100];
  const b = flat.samples[101];
  const mid = core.elevationAtDistance(flat.samples, (a.distance_m + b.distance_m) / 2);
  assert.equal(mid, (a.elevation_m + b.elevation_m) / 2);
});

test("elevationAtDistance returns null inside a tunnel gap", () => {
  const gapIndex = mountain.samples.findIndex((s) => s.elevation_m === null);
  const gap = mountain.samples[gapIndex];
  assert.equal(core.elevationAtDistance(mountain.samples, gap.distance_m + 1), null);
  assert.equal(core.gradePercent(mountain.samples, gap.distance_m - 100, 1000), null);
});

test("matchLocation projects a WGS84 fix onto the route", () => {
  const a = flat.samples[150];
  const b = flat.samples[151];
  // 两个采样点正中间
  const fix = { lng: (a.wgs84_lng + b.wgs84_lng) / 2, lat: (a.wgs84_lat + b.wgs84_lat) / 2 };
  const match = core.matchLocation(flat.samples, fix);
  assert.ok(match.offsetM < 5);
  assert.ok(Math.abs(match.distanceM - (a.distance_m + b.distance_m) / 2) < 20);
});

test("matchLocation reports a large offset when far from the route", () => {
  const s = flat.samples[150];
  const match = core.matchLocation(flat.samples, { lng: s.wgs84_lng + 0.05, lat: s.wgs84_lat + 0.05 });
  assert.ok(match.offsetM > core.matchThresholdM(10), "about 7 km away must exceed the match threshold");
});

test("matchLocation falls back to GCJ-02 when samples have no WGS84 fields", () => {
  const stripped = flat.samples.map((s) => ({ distance_m: s.distance_m, lng: s.lng, lat: s.lat, elevation_m: s.elevation_m }));
  const s = flat.samples[200];
  const match = core.matchLocation(stripped, { lng: s.wgs84_lng, lat: s.wgs84_lat });
  assert.ok(match.offsetM < 5);
  assert.ok(Math.abs(match.distanceM - s.distance_m) < 20);
});

test("continuity window keeps the match near the last known position", () => {
  const s = flat.samples[300];
  const fix = { lng: s.wgs84_lng, lat: s.wgs84_lat };
  const window = core.continuityWindow(10000, 10, core.totalDistance(flat.samples));
  assert.ok(window.start < 10000 && window.end > 10000);
  const constrained = core.matchLocation(flat.samples, fix, { window });
  // 真实位置在 60 km 处，窗口只到十几公里：要么找不到，要么偏移很大
  assert.ok(!constrained || constrained.offsetM > 1000);
});

test("matchThresholdM grows with poor accuracy but is capped", () => {
  assert.equal(core.matchThresholdM(10), 500);
  assert.equal(core.matchThresholdM(150), 600);
  assert.equal(core.matchThresholdM(1000), 800);
});

test("forwardStats: whole-route ascent is positive and shrinks as we advance", () => {
  const total = core.totalDistance(mountain.samples);
  const fromStart = core.forwardStats(mountain.samples, 0);
  const fromMiddle = core.forwardStats(mountain.samples, total / 2);
  assert.ok(fromStart.ascentM > 1000, "mountain route climbs more than 1000 m");
  assert.ok(fromMiddle.ascentM < fromStart.ascentM);
  assert.ok(fromStart.highest.elevation_m >= mountain.summary.max_elevation_m - 1);
  const atEnd = core.forwardStats(mountain.samples, total);
  assert.equal(atEnd.ascentM, null, "nothing left to compare at the end");
});

test("forwardStats from the start equals the server's whole-route totals", () => {
  for (const route of [flat, mountain]) {
    const stats = core.forwardStats(route.samples, 0);
    assert.equal(stats.ascentM, Math.round(route.summary.total_ascent_m));
    assert.equal(stats.descentM, Math.round(route.summary.total_descent_m));
  }
});

test("forwardStats window limits the range", () => {
  const next5 = core.forwardStats(flat.samples, 0, 5000);
  const all = core.forwardStats(flat.samples, 0);
  assert.ok(next5.ascentM <= all.ascentM);
  assert.equal(typeof next5.netM, "number");
});

test("gradePercent is small on the flat route and bounded", () => {
  const g = core.gradePercent(flat.samples, 20000, 1000);
  assert.ok(g !== null && Math.abs(g) < 5);
  assert.equal(core.gradePercent(flat.samples, core.totalDistance(flat.samples), 1000), null);
});

test("keySegments merges climbs and descents in route order", () => {
  const segments = core.keySegments(mountain);
  assert.ok(segments.length >= 4);
  assert.ok(segments.some((s) => s.type === "climb") && segments.some((s) => s.type === "descent"));
  for (let i = 1; i < segments.length; i += 1) assert.ok(segments[i].startM >= segments[i - 1].startM);
  segments.forEach((s) => assert.ok(s.changeM > 0 && s.lengthM > 0));
});

test("upcomingSegments marks the active segment and skips finished ones", () => {
  const segments = core.keySegments(mountain);
  const first = segments[0];
  const inside = core.upcomingSegments(mountain, (first.startM + first.endM) / 2, 3);
  assert.equal(inside[0].active, true);
  assert.equal(inside[0].distanceToStartM, 0);
  const after = core.upcomingSegments(mountain, first.endM + 1, 3);
  assert.ok(after.every((s) => s.endM > first.endM));
  assert.equal(core.upcomingSegments(mountain, core.totalDistance(mountain.samples) + 1, 3).length, 0);
});

test("buildAlert: arrival, active climb, and tunnel gap", () => {
  const total = core.totalDistance(mountain.samples);
  assert.equal(core.buildAlert(mountain, total - 10).level, "arrived");

  const climb = core.keySegments(mountain).find((s) => s.type === "climb");
  // 在坡段里找一个有高程的位置
  let d = climb.startM + 400;
  while (!core.hasElevation(core.sampleAtDistance(mountain.samples, d)) && d < climb.endM) d += 200;
  const alert = core.buildAlert(mountain, d);
  assert.equal(alert.level, "climb");
  assert.match(alert.title, /爬升/);
  assert.equal(alert.voice, "climb-active");

  const gap = mountain.samples.find((s) => s.elevation_m === null);
  assert.equal(core.buildAlert(mountain, gap.distance_m).level, "no-elevation");
});

test("buildAlert key changes between approach and active so speech fires once per phase", () => {
  const seg = core.keySegments(mountain)[0];
  if (seg.startM < 1200) return; // 路线一开始就在坡上时没有接近阶段
  let before = seg.startM - 1000;
  while (!core.hasElevation(core.sampleAtDistance(mountain.samples, before)) && before > 0) before -= 200;
  let inside = seg.startM + 400;
  while (!core.hasElevation(core.sampleAtDistance(mountain.samples, inside)) && inside < seg.endM) inside += 200;
  assert.notEqual(core.buildAlert(mountain, before).key, core.buildAlert(mountain, inside).key);
});

test("estimate mode advances by average speed and stops at the end", () => {
  const speed = core.averageSpeedMps(flat);
  assert.ok(speed > 3 && speed < 40);
  const total = core.totalDistance(flat.samples);
  assert.equal(core.advanceEstimate(1000, 10, 20, total), 1200);
  assert.equal(core.advanceEstimate(total - 5, 100, 20, total), total);
  assert.equal(core.averageSpeedMps({ samples: [] }), 13.9);
});

test("thinSamples keeps endpoints and respects the limit", () => {
  const thin = core.thinSamples(mountain.samples, 400);
  assert.ok(thin.length <= 400);
  assert.equal(thin[0], mountain.samples[0]);
  assert.equal(thin[thin.length - 1], mountain.samples[mountain.samples.length - 1]);
  assert.equal(core.thinSamples(flat.samples, 5000).length, flat.samples.length);
});

test("formatters", () => {
  assert.equal(core.fmtDistance(850), "850 m");
  assert.equal(core.fmtDistance(12340), "12.3 km");
  assert.equal(core.fmtDistance(248000), "248 km");
  assert.equal(core.fmtDistance(null), "--");
  assert.equal(core.fmtDuration(6551), "1 小时 49 分");
  assert.equal(core.fmtDuration(1500), "25 分钟");
  assert.equal(core.fmtDurationShort(6551), "1时49分");
  assert.equal(core.fmtDurationShort(3900), "1时05分");
  assert.equal(core.fmtDistanceTight(50020), "50 km");
  assert.equal(core.fmtDistanceTight(3240), "3.2 km");
  assert.equal(core.fmtGrade(2.14), "+2.1%");
  assert.equal(core.fmtGrade(-12.4), "-12%");
  assert.equal(core.fmtGrade(null), "--");
});

test("the open-source edition ships no voice clips and never asks for one", () => {
  const fs = require("node:fs");
  assert.equal(core.VOICE_IDS.length, 26);
  assert.ok(!fs.existsSync(path.join(__dirname, "..", "..", "static", "car", "assets", "voice")), "assets/voice must not be shipped");
  const read = (name) => fs.readFileSync(path.join(__dirname, "..", "..", "static", "car", name), "utf8");
  assert.ok(!/assets\/voice\//.test(read("car.js")), "car.js must not load voice clips");
  assert.ok(!/"\.\/assets\/voice\/"/.test(read("sw.js")), "sw.js must not cache voice clips");
  assert.ok(!/playVoice|speechSynthesis/.test(read("car.js")), "no speech at all");
});

test("voiceDistanceKey buckets a distance to the nearest recorded phrase", () => {
  assert.equal(core.voiceDistanceKey(0), "500m");
  assert.equal(core.voiceDistanceKey(600), "500m");
  assert.equal(core.voiceDistanceKey(800), "1km");
  assert.equal(core.voiceDistanceKey(2400), "2km");
  assert.equal(core.voiceDistanceKey(2600), "3km");
  assert.equal(core.voiceDistanceKey(5000), "5km");
  assert.equal(core.voiceDistanceKey(9000), "5km");
});

test("buildAlert picks a recorded clip for each spoken situation", () => {
  const total = core.totalDistance(mountain.samples);
  assert.equal(core.buildAlert(mountain, total - 10).voice, "arrived");
  const gap = mountain.samples.find((s) => s.elevation_m === null);
  assert.equal(core.buildAlert(mountain, gap.distance_m).voice, "", "no speech inside a tunnel gap");

  // 每个坡段：接近时播 approach，进入后播 active，片段名都必须是录过的
  let approachSeen = 0;
  for (const seg of core.keySegments(mountain)) {
    for (const d of [seg.startM - 3000, seg.startM - 400, seg.startM + 300]) {
      if (d < 0) continue;
      const alert = core.buildAlert(mountain, d);
      if (!alert.voice) continue;
      assert.ok(core.VOICE_IDS.includes(alert.voice), "unknown clip " + alert.voice);
      if (alert.voice.includes("-approach-")) approachSeen += 1;
    }
  }
  assert.ok(approachSeen > 0, "at least one approach announcement on the mountain route");
});

test("isNight follows sunrise and sunset at the given place", () => {
  // 用 UTC 构造时刻，避免依赖运行测试的机器时区。北京时间 = UTC+8。
  const cst = (y, m, d, hh, mm) => new Date(Date.UTC(y, m - 1, d, hh - 8, mm));
  const chengdu = [30.66, 104.07];
  // 成都 11 月中：日出约 07:25，日落约 18:05
  assert.equal(core.isNight(cst(2026, 11, 14, 12, 0), ...chengdu), false);
  assert.equal(core.isNight(cst(2026, 11, 14, 8, 30), ...chengdu), false);
  assert.equal(core.isNight(cst(2026, 11, 14, 17, 0), ...chengdu), false);
  assert.equal(core.isNight(cst(2026, 11, 14, 18, 15), ...chengdu), true);
  assert.equal(core.isNight(cst(2026, 11, 14, 23, 0), ...chengdu), true);
  assert.equal(core.isNight(cst(2026, 11, 14, 6, 30), ...chengdu), true);
  // 成都夏至：日落约 20:10
  assert.equal(core.isNight(cst(2026, 6, 21, 19, 30), ...chengdu), false);
  assert.equal(core.isNight(cst(2026, 6, 21, 20, 30), ...chengdu), true);
  // 同一时刻，北京比成都天黑得早（11 月日落约 17:00）
  assert.equal(core.isNight(cst(2026, 11, 14, 17, 10), 39.9, 116.4), true);
  assert.equal(core.isNight(cst(2026, 11, 14, 17, 10), ...chengdu), false);
});

test("isNight falls back to local clock time when the place is unknown", () => {
  const at = (hh, mm) => new Date(2026, 10, 14, hh, mm);
  assert.equal(core.isNight(at(12, 0), null, null), false);
  assert.equal(core.isNight(at(18, 29), null, null), false);
  assert.equal(core.isNight(at(18, 30), null, null), true);
  assert.equal(core.isNight(at(6, 59), null, null), true);
  assert.equal(core.isNight(at(7, 0), null, null), false);
});

test("the 1 km rise/fall alert keeps one key while it lasts, so it is announced once", () => {
  // 在山路上找连续两个都是"前方爬升/下降"（不属于长坡段）的位置
  const total = core.totalDistance(mountain.samples);
  let pair = null;
  for (let d = 0; d < total - 2000 && !pair; d += 200) {
    const a = core.buildAlert(mountain, d);
    const b = core.buildAlert(mountain, d + 1000);
    if (/-1km$/.test(a.key) && a.key === b.key) pair = [a, b];
    else if (/-1km/.test(a.key) && /-1km/.test(b.key) && a.level === b.level) assert.equal(a.key, b.key);
  }
  // 没找到这种位置也算通过；找到了就必须是同一个 key
  if (pair) assert.equal(pair[0].key, pair[1].key);
  assert.ok(!/-1km:\d/.test(JSON.stringify(core.buildAlert(flat, 20000))), "key must not embed the kilometre");
});

// ---------- 途经点 ----------

test("locateWaypoints finds where each stop sits along the route", () => {
  const a = flat.samples[100];
  const b = flat.samples[250];
  const marks = core.locateWaypoints(flat.samples, [
    { lng: a.lng, lat: a.lat },
    { lng: b.lng, lat: b.lat },
  ]);
  assert.equal(marks.length, 2);
  assert.ok(Math.abs(marks[0].distanceM - a.distance_m) < 30);
  assert.ok(Math.abs(marks[1].distanceM - b.distance_m) < 30);
  assert.ok(marks[0].offsetM < 5 && marks[1].offsetM < 5);
});

test("locateWaypoints keeps stops in driving order even where the road doubles back", () => {
  const early = flat.samples[50];
  const late = flat.samples[300];
  const marks = core.locateWaypoints(flat.samples, [
    { lng: late.lng, lat: late.lat },
    { lng: early.lng, lat: early.lat },
  ]);
  assert.ok(marks[1].distanceM >= marks[0].distanceM, "a later stop is never placed before an earlier one");
});

test("locateWaypoints returns null for a stop without coordinates and an empty list for no stops", () => {
  assert.deepEqual(core.locateWaypoints(flat.samples, []), []);
  assert.deepEqual(core.locateWaypoints(flat.samples, null), []);
  assert.equal(core.locateWaypoints(flat.samples, [{ name: "坏数据" }])[0], null);
});

test("remainingWaypoints drops the stops already driven past", () => {
  const stops = [{ name: "一" }, { name: "二" }, { name: "三" }];
  const marks = [{ distanceM: 10000 }, { distanceM: 30000 }, { distanceM: 50000 }];
  assert.deepEqual(core.remainingWaypoints(stops, marks, 0), stops);
  assert.deepEqual(core.remainingWaypoints(stops, marks, 12000), [stops[1], stops[2]]);
  assert.deepEqual(core.remainingWaypoints(stops, marks, 49700), [stops[2]], "a stop 300 m ahead is still to come");
  assert.deepEqual(core.remainingWaypoints(stops, marks, 49900), [], "a stop 100 m ahead counts as reached");
  assert.deepEqual(core.remainingWaypoints(stops, marks, 60000), []);
  assert.deepEqual(core.remainingWaypoints([], [], 5000), []);
});

test("remainingWaypoints keeps a stop it cannot place, rather than silently skipping it", () => {
  const stops = [{ name: "一" }, { name: "二" }];
  assert.deepEqual(core.remainingWaypoints(stops, [null, { distanceM: 30000 }], 5000), stops);
});

test("viaText names the first stop and counts the rest", () => {
  assert.equal(core.viaText([]), "");
  assert.equal(core.viaText(null), "");
  assert.equal(core.viaText([{ name: "郫都服务区" }]), "经 郫都服务区");
  assert.equal(core.viaText([{ name: "郫都服务区" }, { name: "映秀" }, { name: "汶川" }]), "经 郫都服务区 等 3 地");
});

// ---------- 偏航自动重新规划 ----------

function offRoute(overrides) {
  return Object.assign(
    {
      enabled: true,
      following: true,
      mode: "gps",
      matchStatus: "off_route",
      busy: false,
      online: true,
      now: 1000000,
      offRouteSince: 1000000 - 25000,
      offRouteM: 400,
      movedM: 300,
      lastAttemptAt: 0,
      failures: 0,
    },
    overrides || {}
  );
}

test("replanDecision fires after 20 s off the route, far enough away and moving", () => {
  assert.equal(core.replanDecision(offRoute()).go, true);
});

test("replanDecision waits out a short excursion", () => {
  assert.equal(core.replanDecision(offRoute({ offRouteSince: 1000000 - 12000 })).go, false);
  assert.equal(core.replanDecision(offRoute({ offRouteSince: null })).go, false);
});

test("replanDecision ignores a small sideways offset such as a service road", () => {
  assert.equal(core.replanDecision(offRoute({ offRouteM: 120 })).go, false);
});

test("replanDecision treats 'nowhere near the route' as far away", () => {
  assert.equal(core.replanDecision(offRoute({ offRouteM: null })).go, true);
});

test("replanDecision does not fire while parked or when movement is unknown", () => {
  assert.equal(core.replanDecision(offRoute({ movedM: 20 })).go, false);
  assert.equal(core.replanDecision(offRoute({ movedM: null })).go, false);
});

test("replanDecision never fires on weak GPS (tunnels), in estimate mode, when off, busy, offline or not following", () => {
  assert.equal(core.replanDecision(offRoute({ matchStatus: "weak" })).go, false);
  assert.equal(core.replanDecision(offRoute({ matchStatus: "rematch" })).go, false);
  assert.equal(core.replanDecision(offRoute({ mode: "estimate" })).go, false);
  assert.equal(core.replanDecision(offRoute({ enabled: false })).go, false);
  assert.equal(core.replanDecision(offRoute({ busy: true })).go, false);
  assert.equal(core.replanDecision(offRoute({ online: false })).go, false);
  assert.equal(core.replanDecision(offRoute({ following: false })).go, false);
});

test("replanDecision leaves a minute between attempts and backs off after failures", () => {
  const now = 1000000;
  assert.equal(core.replanDecision(offRoute({ lastAttemptAt: now - 30000 })).go, false);
  assert.equal(core.replanDecision(offRoute({ lastAttemptAt: now - 61000 })).go, true);
  assert.equal(core.replanDecision(offRoute({ failures: 2, lastAttemptAt: now - 100000 })).go, false, "second failure waits 2 min");
  assert.equal(core.replanDecision(offRoute({ failures: 2, lastAttemptAt: now - 121000 })).go, true);
  assert.equal(core.replanDecision(offRoute({ failures: 5, lastAttemptAt: now - 250000 })).go, false, "later failures wait 5 min");
  assert.equal(core.replanDecision(offRoute({ failures: 5, lastAttemptAt: now - 301000 })).go, true);
});

test("replanDecision says why it is waiting, for the screen and the log", () => {
  assert.equal(core.replanDecision(offRoute({ online: false })).why, "offline");
  assert.equal(core.replanDecision(offRoute({ movedM: 0 })).why, "not-moving");
  assert.equal(core.replanDecision(offRoute({ lastAttemptAt: 1000000 - 1000 })).why, "cooldown");
  assert.equal(core.replanDecision(offRoute({ lastAttemptAt: 1000000 - 1000 })).retryInS, 59);
});

test("recentDisplacementM measures how far the car moved over the last stretch of fixes", () => {
  const start = flat.samples[100];
  const end = flat.samples[103]; // 约 600 m 外
  const fixes = [
    { time: 1000, lng: start.wgs84_lng, lat: start.wgs84_lat },
    { time: 11000, lng: flat.samples[101].wgs84_lng, lat: flat.samples[101].wgs84_lat },
    { time: 21000, lng: end.wgs84_lng, lat: end.wgs84_lat },
  ];
  const moved = core.recentDisplacementM(fixes, 21000, 20000);
  assert.ok(moved > 400 && moved < 800, "moved " + moved);
});

test("recentDisplacementM is unknown until the fixes span most of the window", () => {
  const p = flat.samples[100];
  const fixes = [
    { time: 15000, lng: p.wgs84_lng, lat: p.wgs84_lat },
    { time: 21000, lng: p.wgs84_lng, lat: p.wgs84_lat },
  ];
  assert.equal(core.recentDisplacementM(fixes, 21000, 20000), null);
  assert.equal(core.recentDisplacementM([], 21000, 20000), null);
});

test("recentDisplacementM ignores fixes older than the window", () => {
  const far = flat.samples[10];
  const p = flat.samples[100];
  const fixes = [
    { time: 1000, lng: far.wgs84_lng, lat: far.wgs84_lat }, // 很久以前，在别处
    { time: 80000, lng: p.wgs84_lng, lat: p.wgs84_lat },
    { time: 100000, lng: p.wgs84_lng, lat: p.wgs84_lat },
  ];
  assert.equal(core.recentDisplacementM(fixes, 100000, 20000), 0);
});

test("strategyFromLabel maps a route's label back to the strategy to request again", () => {
  assert.equal(core.strategyFromLabel("不走高速"), 13);
  assert.equal(core.strategyFromLabel("高速优先"), 19);
  assert.equal(core.strategyFromLabel("没见过的名字"), 10);
  assert.equal(core.strategyFromLabel(undefined), 10);
});

// ---------- 断网与重试 ----------

test("requestRetryDelayMs retries network failures twice, then gives up", () => {
  assert.equal(core.requestRetryDelayMs({ kind: "network" }, 0), 2000);
  assert.equal(core.requestRetryDelayMs({ kind: "network" }, 1), 5000);
  assert.equal(core.requestRetryDelayMs({ kind: "network" }, 2), null);
});

test("requestRetryDelayMs retries a restarting server but never a rejected request", () => {
  assert.equal(core.requestRetryDelayMs({ kind: "http", status: 503 }, 0), 2000);
  assert.equal(core.requestRetryDelayMs({ kind: "http", status: 502 }, 0), 2000);
  assert.equal(core.requestRetryDelayMs({ kind: "http", status: 404 }, 0), null);
  assert.equal(core.requestRetryDelayMs({ kind: "http", status: 429 }, 0), null);
  assert.equal(core.requestRetryDelayMs({ kind: "http", status: 500 }, 0), null);
});

test("requestRetryDelayMs retries a timeout only when the caller says the request is cheap", () => {
  assert.equal(core.requestRetryDelayMs({ kind: "timeout" }, 0), null);
  assert.equal(core.requestRetryDelayMs({ kind: "timeout" }, 0, { retryTimeout: true }), 2000);
});

// ---------- 行车日志 ----------

test("appendLog keeps only the newest entries", () => {
  const log = [];
  for (let i = 0; i < 12; i += 1) core.appendLog(log, { t: i, k: "x" }, 10);
  assert.equal(log.length, 10);
  assert.equal(log[0].t, 2);
  assert.equal(log[9].t, 11);
});

// ---------- 版本号一致 ----------

test("the page, the app script and the offline cache all carry the same version", () => {
  const fs = require("node:fs");
  const read = (name) => fs.readFileSync(path.join(__dirname, "..", "..", "static", "car", name), "utf8");
  const appVersion = /var VERSION = "car-([0-9.]+)"/.exec(read("car.js"))[1];
  const pageVersions = Array.from(read("index.html").matchAll(/\?v=([0-9.]+)/g)).map((m) => m[1]);
  assert.ok(pageVersions.length >= 3);
  pageVersions.forEach((v) => assert.equal(v, appVersion, "index.html asset version"));
  assert.equal(/var VERSION = "([0-9.]+)"/.exec(read("sw.js"))[1], appVersion, "sw.js version");
  // 页面靠 version.json 发现新版本，它必须和这次要发的版本一致；离线缓存不能把它缓存住
  assert.equal(JSON.parse(read("version.json")).version, appVersion, "version.json");
  assert.ok(/version\\\.json/.test(read("sw.js")), "sw.js must let version.json through to the network");
});

// 语音和提示音的版本号按内容算：内容没变就一直是同一个，车机上已经下好的不用每次发版重下（车机网络很慢）。
function audioFingerprint() {
  const fs = require("node:fs");
  const crypto = require("node:crypto");
  const hash = crypto.createHash("sha256");
  ["audio"].forEach((dir) => {
    const folder = path.join(__dirname, "..", "..", "static", "car", "assets", dir);
    fs.readdirSync(folder)
      .filter((f) => f.endsWith(".wav"))
      .sort()
      .forEach((f) => {
        hash.update(dir + "/" + f + "\n");
        hash.update(fs.readFileSync(path.join(folder, f)));
      });
  });
  return hash.digest("hex").slice(0, 8);
}

test("VOICE_VERSION is the fingerprint of the audio files (change a clip, the test tells you the new value)", () => {
  assert.equal(core.VOICE_VERSION, "a" + audioFingerprint());
});

test("audio URLs carry VOICE_VERSION, not the app version, and live in their own cache", () => {
  const fs = require("node:fs");
  const read = (name) => fs.readFileSync(path.join(__dirname, "..", "..", "static", "car", name), "utf8");
  const car = read("car.js");
  const sw = read("sw.js");
  assert.ok(!/\.wav\?v=" \+ VERSION/.test(car), "car.js must not version audio by the app version");
  assert.ok(/assets\/audio\/" \+ name \+ "\.wav\?v=" \+ C\.VOICE_VERSION/.test(car), "chime URL in car.js");
  assert.ok(/VOICE_VERSION/.test(sw), "sw.js uses VOICE_VERSION for audio");
  assert.ok(!/\.wav\?v=car-" \+ VERSION/.test(sw), "sw.js must not version audio by the app version");
  assert.ok(/MEDIA_CACHE/.test(sw), "audio goes to a cache that survives new versions");
  assert.ok(!/Promise\.all\(\s*MEDIA/.test(sw), "audio is fetched one at a time, not all at once");
  // 装新版本时不从网上下音频（只搬旧缓存里的），等页面说“现在空闲了”再下
  assert.ok(/cacheMediaOneByOne\(false\)/.test(sw), "install copies audio from old caches but downloads nothing");
  assert.ok(/cache-media/.test(sw) && /cache-media/.test(car), "the page tells the offline cache when to download audio");
});

test("the offline cache lists every file the page needs", () => {
  const fs = require("node:fs");
  const sw = fs.readFileSync(path.join(__dirname, "..", "..", "static", "car", "sw.js"), "utf8");
  const chimes = fs.readdirSync(path.join(__dirname, "..", "..", "static", "car", "assets", "audio")).filter((f) => f.endsWith(".wav"));
  chimes.forEach((file) => assert.ok(sw.includes('"' + file.replace(".wav", "") + '"'), "chime " + file + " missing from sw.js"));
});

// ---------- 偏航提醒 ----------

function offAlert(overrides) {
  return Object.assign(
    {
      following: true,
      mode: "gps",
      matchStatus: "off_route",
      now: 1000000,
      offRouteSince: 1000000 - 12000,
      offRouteM: 300,
      movedM: 200,
      alreadyAlerted: false,
    },
    overrides || {}
  );
}

test("offRouteAlertDue reminds once after about 10 s off the route while moving", () => {
  assert.equal(core.offRouteAlertDue(offAlert()), true);
  assert.equal(core.offRouteAlertDue(offAlert({ alreadyAlerted: true })), false, "only once per excursion");
});

test("offRouteAlertDue stays quiet for short wobbles, small offsets, parking and weak GPS", () => {
  assert.equal(core.offRouteAlertDue(offAlert({ offRouteSince: 1000000 - 6000 })), false);
  assert.equal(core.offRouteAlertDue(offAlert({ offRouteSince: null })), false);
  assert.equal(core.offRouteAlertDue(offAlert({ offRouteM: 60 })), false);
  assert.equal(core.offRouteAlertDue(offAlert({ offRouteM: null })), true, "nowhere near the route counts as far");
  assert.equal(core.offRouteAlertDue(offAlert({ movedM: 30 })), false);
  assert.equal(core.offRouteAlertDue(offAlert({ movedM: null })), false);
  assert.equal(core.offRouteAlertDue(offAlert({ matchStatus: "weak" })), false);
  assert.equal(core.offRouteAlertDue(offAlert({ mode: "estimate" })), false);
  assert.equal(core.offRouteAlertDue(offAlert({ following: false })), false);
});

// ---------- 路线方案地图 ----------

test("routeBounds covers every route", () => {
  const b = core.routeBounds([flat.samples, mountain.samples]);
  const all = flat.samples.concat(mountain.samples);
  assert.equal(b.minLng, Math.min(...all.map((s) => s.lng)));
  assert.equal(b.maxLat, Math.max(...all.map((s) => s.lat)));
  assert.equal(core.routeBounds([]), null);
  assert.equal(core.routeBounds([[{ distance_m: 0 }]]), null);
});

test("mercatorProject puts the view centre in the middle of the picture", () => {
  const view = { center: { lng: 104.06, lat: 30.66 }, zoom: 10 };
  const p = core.mercatorProject({ lng: 104.06, lat: 30.66 }, view, 360, 240);
  assert.ok(Math.abs(p.x - 180) < 1e-6 && Math.abs(p.y - 120) < 1e-6);
  const east = core.mercatorProject({ lng: 104.16, lat: 30.66 }, view, 360, 240);
  const north = core.mercatorProject({ lng: 104.06, lat: 30.76 }, view, 360, 240);
  assert.ok(east.x > 180 && Math.abs(east.y - 120) < 1e-6, "east is to the right");
  assert.ok(north.y < 120, "north is up");
  const zoomedIn = core.mercatorProject({ lng: 104.16, lat: 30.66 }, { center: view.center, zoom: 11 }, 360, 240);
  assert.ok(Math.abs(zoomedIn.x - 180 - 2 * (east.x - 180)) < 1e-6, "one zoom level doubles distances");
});

test("fitMapView frames the whole route inside the picture with a margin", () => {
  const b = core.routeBounds([mountain.samples]);
  const view = core.fitMapView(b, 360, 240, 0.86);
  const corners = [
    { lng: b.minLng, lat: b.minLat },
    { lng: b.maxLng, lat: b.maxLat },
  ].map((p) => core.mercatorProject(p, view, 360, 240));
  corners.forEach((p) => {
    assert.ok(p.x >= 0 && p.x <= 360 && p.y >= 0 && p.y <= 240, JSON.stringify(p));
  });
  const usedW = Math.abs(corners[1].x - corners[0].x) / 360;
  const usedH = Math.abs(corners[1].y - corners[0].y) / 240;
  assert.ok(Math.abs(Math.max(usedW, usedH) - 0.86) < 0.01, "the tighter side fills the margin exactly");
});

test("fitMapView copes with a route that is a single point", () => {
  const view = core.fitMapView({ minLng: 104, maxLng: 104, minLat: 30, maxLat: 30 }, 360, 240, 0.86);
  assert.ok(isFinite(view.zoom) && view.zoom <= 16);
});

test("routeColor gives each option its own colour and wraps around", () => {
  const colors = [0, 1, 2, 3, 4, 5].map(core.routeColor);
  assert.equal(new Set(colors).size, 6);
  assert.equal(core.routeColor(6), core.routeColor(0));
});

// ---------- 精简路线格式 ----------

// 和后端 car_route.compact_samples 同样的压法，用真实路线做来回转换
function compactLikeServer(samples) {
  const out = { n: samples.length, d: [], lng: [], lat: [], ele: [] };
  const est = {};
  const src = {};
  const tun = {};
  samples.forEach((s, i) => {
    out.d.push(s.distance_m);
    out.lng.push(Math.round(s.lng * 1e6) / 1e6);
    out.lat.push(Math.round(s.lat * 1e6) / 1e6);
    out.ele.push(s.elevation_m === undefined ? null : s.elevation_m);
    if (s.estimated_elevation_m !== undefined && s.estimated_elevation_m !== null) est[i] = s.estimated_elevation_m;
    if (s.elevation_source && s.elevation_source !== "surface_dem") src[i] = s.elevation_source;
    if (s.tunnel_name) tun[i] = s.tunnel_name;
  });
  if (Object.keys(est).length) out.est = est;
  if (Object.keys(src).length) out.src = src;
  if (Object.keys(tun).length) out.tun = tun;
  return JSON.parse(JSON.stringify(out));
}

test("expandSamples rebuilds the sample list the rest of the app works with", () => {
  const expanded = core.expandSamples(compactLikeServer(mountain.samples));
  assert.equal(expanded.length, mountain.samples.length);
  mountain.samples.forEach((original, i) => {
    const got = expanded[i];
    assert.equal(got.distance_m, original.distance_m);
    assert.equal(got.elevation_m, original.elevation_m);
    assert.ok(Math.abs(got.lng - original.lng) < 1e-6 && Math.abs(got.lat - original.lat) < 1e-6);
    assert.equal(got.estimated_elevation_m, original.estimated_elevation_m === null ? undefined : original.estimated_elevation_m);
    assert.equal(got.tunnel_name, original.tunnel_name || undefined);
    assert.equal(got.elevation_source, original.elevation_source && original.elevation_source !== "surface_dem" ? original.elevation_source : undefined);
  });
});

test("expandSamples leaves an already expanded list alone and survives junk", () => {
  assert.equal(core.expandSamples(flat.samples), flat.samples);
  assert.deepEqual(core.expandSamples(null), []);
  assert.deepEqual(core.expandSamples({ n: 2, d: [0] }), []);
});

test("the numbers the driver sees are the same from the compact format", () => {
  const expanded = core.expandSamples(compactLikeServer(mountain.samples));
  assert.equal(core.totalDistance(expanded), core.totalDistance(mountain.samples));
  const lean = core.forwardStats(expanded, 0);
  const full = core.forwardStats(mountain.samples, 0);
  assert.deepEqual([lean.ascentM, lean.descentM, lean.netM], [full.ascentM, full.descentM, full.netM]);
  assert.deepEqual([lean.highest.distance_m, lean.highest.elevation_m], [full.highest.distance_m, full.highest.elevation_m]);
  assert.equal(core.elevationAtDistance(expanded, 50100), core.elevationAtDistance(mountain.samples, 50100));
  assert.equal(core.gradePercent(expanded, 30000, 1000), core.gradePercent(mountain.samples, 30000, 1000));
});

test("a GPS fix lands on the same place of the route without the server's GPS-coordinate columns", () => {
  const expanded = core.expandSamples(compactLikeServer(flat.samples));
  [40, 150, 300].forEach((i) => {
    const s = flat.samples[i];
    const fix = { lng: s.wgs84_lng, lat: s.wgs84_lat };
    const full = core.matchLocation(flat.samples, fix);
    const lean = core.matchLocation(expanded, fix);
    assert.ok(Math.abs(full.distanceM - lean.distanceM) < 5, "distance differs by " + Math.abs(full.distanceM - lean.distanceM));
    assert.ok(lean.offsetM < 5, "offset " + lean.offsetM);
  });
});

// ---------- 0.7.0：路线方案预览 ----------

test("mapRequestSize asks for a base map shaped like the preview box", () => {
  assert.deepEqual(core.mapRequestSize(1100, 550, 540), { width: 540, height: 270 });
  assert.deepEqual(core.mapRequestSize(600, 400, 540), { width: 540, height: 360 });
  // 竖着的框：长边换到高度上
  assert.deepEqual(core.mapRequestSize(400, 500, 540), { width: 432, height: 540 });
});

test("mapRequestSize falls back to 3:2 before the box is laid out and stays inside what the server accepts", () => {
  assert.deepEqual(core.mapRequestSize(0, 0, 540), { width: 540, height: 360 });
  // 特别扁或特别窄的框：按比例上限来，宽不小于 240、高不小于 180（后端的下限）
  const flat = core.mapRequestSize(2000, 200, 540);
  assert.ok(flat.height >= 180 && flat.width === 540, JSON.stringify(flat));
  const thin = core.mapRequestSize(100, 2000, 540);
  assert.ok(thin.width >= 240 && thin.height === 540, JSON.stringify(thin));
});

test("coverScale makes the base map fill the box without leaving a gap", () => {
  const same = core.coverScale(540, 270, 1080, 540);
  assert.equal(same, 2);
  // 框比底图更扁：按宽度铺满，上下裁掉
  const wider = core.coverScale(540, 360, 1080, 540);
  assert.equal(wider, 2);
  assert.ok(360 * wider >= 540);
  // 框比底图更高：按高度铺满，左右裁掉
  const taller = core.coverScale(540, 270, 540, 540);
  assert.equal(taller, 2);
  assert.ok(540 * taller >= 540);
});

test("elevationRange gives the lowest and highest point, skipping samples without elevation", () => {
  const samples = [
    { distance_m: 0, elevation_m: 512 },
    { distance_m: 100, elevation_m: null },
    { distance_m: 200, elevation_m: 3054 },
    { distance_m: 300, elevation_m: 498.4 },
  ];
  assert.deepEqual(core.elevationRange(samples), { min: 498.4, max: 3054 });
  assert.equal(core.elevationRange([{ distance_m: 0, elevation_m: null }]), null);
  assert.equal(core.elevationRange([]), null);
});

// ---------- 0.7.2：定位超时后退一步再试；“没搜到”不算接口失败 ----------

test("geoRequestOptions asks for a precise fix first", () => {
  const first = core.geoRequestOptions(0, null);
  assert.equal(first.enableHighAccuracy, true);
  assert.ok(first.timeout <= 10000, "the first try should not make the driver wait long");
});

test("geoRequestOptions falls back to a quick coarse fix when the precise one times out or is unavailable", () => {
  [3, 2].forEach((code) => {
    const second = core.geoRequestOptions(1, code);
    assert.equal(second.enableHighAccuracy, false, "code " + code);
    assert.ok(second.maximumAge >= 30000, "a recent position is good enough for the fallback");
  });
});

test("geoRequestOptions gives up when permission is denied or after the fallback has also failed", () => {
  assert.equal(core.geoRequestOptions(1, 1), null);
  assert.equal(core.geoRequestOptions(2, 3), null);
});

test("an expected status such as 404 for an empty search is not an interface failure", () => {
  assert.equal(core.isExpectedFailure({ kind: "http", status: 404 }, [404]), true);
  assert.equal(core.isExpectedFailure({ kind: "http", status: 500 }, [404]), false);
  assert.equal(core.isExpectedFailure({ kind: "timeout" }, [404]), false);
  assert.equal(core.isExpectedFailure({ kind: "network", status: 0 }, [404]), false);
  assert.equal(core.isExpectedFailure({ kind: "http", status: 404 }, undefined), false);
});

// ---------- 0.8.0：按住高程曲线，在地图上看对应位置 ----------

test("positionAtDistance interpolates the place on the road between two samples", () => {
  const samples = [
    { distance_m: 0, lng: 104.0, lat: 30.0 },
    { distance_m: 1000, lng: 104.01, lat: 30.02 },
    { distance_m: 3000, lng: 104.05, lat: 30.02 },
  ];
  const mid = core.positionAtDistance(samples, 500);
  assert.ok(Math.abs(mid.lng - 104.005) < 1e-9 && Math.abs(mid.lat - 30.01) < 1e-9, JSON.stringify(mid));
  const later = core.positionAtDistance(samples, 2000);
  assert.ok(Math.abs(later.lng - 104.03) < 1e-9 && Math.abs(later.lat - 30.02) < 1e-9, JSON.stringify(later));
});

test("positionAtDistance clamps to the ends of the route and copes with an empty route", () => {
  const samples = [
    { distance_m: 0, lng: 104.0, lat: 30.0 },
    { distance_m: 1000, lng: 104.01, lat: 30.02 },
  ];
  assert.deepEqual(core.positionAtDistance(samples, -50), { lng: 104.0, lat: 30.0 });
  assert.deepEqual(core.positionAtDistance(samples, 99999), { lng: 104.01, lat: 30.02 });
  assert.equal(core.positionAtDistance([], 10), null);
});

test("positionAtDistance lands on the real road of a recorded route", () => {
  const at = core.positionAtDistance(mountain.samples, core.totalDistance(mountain.samples) / 2);
  const nearest = core.sampleAtDistance(mountain.samples, core.totalDistance(mountain.samples) / 2);
  assert.ok(core.haversineM(at, nearest) < 300, "should be within one sample spacing of the nearest sample");
});

// ---------- 0.9.0：区分车机和手机 ----------

const UA_NIO_CAR = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 NioBrowser/1.1";
const UA_ANDROID_PHONE = "Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
const UA_IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const UA_IPAD = "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";
const UA_ANDROID_TABLET = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";
const UA_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

test("detectDevice recognises the NIO car browser by its own name, whatever the screen", () => {
  assert.equal(core.detectDevice({ userAgent: UA_NIO_CAR, touchPoints: 10, screenWidth: 1920, screenHeight: 1080 }), "car");
  assert.equal(core.detectDevice({ userAgent: UA_NIO_CAR + " Mobile", touchPoints: 10, screenWidth: 400, screenHeight: 800 }), "car");
});

test("detectDevice recognises phones, including a folding phone's inner screen", () => {
  assert.equal(core.detectDevice({ userAgent: UA_ANDROID_PHONE, touchPoints: 5, screenWidth: 393, screenHeight: 873 }), "phone");
  assert.equal(core.detectDevice({ userAgent: UA_IPHONE, touchPoints: 5, screenWidth: 390, screenHeight: 844 }), "phone");
  assert.equal(core.detectDevice({ userAgent: UA_ANDROID_PHONE, touchPoints: 5, screenWidth: 741, screenHeight: 832 }), "phone");
});

test("detectDevice leaves everything it is not sure about on the full page", () => {
  // 平板、电脑、报成手机标识但屏幕很大的设备（可能是别的车机）
  assert.equal(core.detectDevice({ userAgent: UA_IPAD, touchPoints: 5, screenWidth: 820, screenHeight: 1180 }), "other");
  assert.equal(core.detectDevice({ userAgent: UA_ANDROID_TABLET, touchPoints: 10, screenWidth: 864, screenHeight: 944 }), "other");
  assert.equal(core.detectDevice({ userAgent: UA_MAC, touchPoints: 0, screenWidth: 1440, screenHeight: 900 }), "other");
  assert.equal(core.detectDevice({ userAgent: UA_ANDROID_PHONE, touchPoints: 10, screenWidth: 1152, screenHeight: 1258 }), "other");
  assert.equal(core.detectDevice({ userAgent: UA_ANDROID_PHONE, touchPoints: 0, screenWidth: 393, screenHeight: 873 }), "other");
  assert.equal(core.detectDevice({}), "other");
});

test("deviceKind lets the driver overrule the guess", () => {
  const phone = { userAgent: UA_ANDROID_PHONE, touchPoints: 5, screenWidth: 393, screenHeight: 873 };
  assert.equal(core.deviceKind("auto", phone), "phone");
  assert.equal(core.deviceKind("car", phone), "car");
  assert.equal(core.deviceKind("phone", { userAgent: UA_NIO_CAR }), "phone");
  assert.equal(core.deviceKind("nonsense", phone), "phone");
});

// ---------- 0.10.0：高海拔提醒、常用地点、手机选的方案带到车机 ----------

function ramp(points) {
  // points: [[里程 km, 海拔 m], ...]，中间每 200 米补一个点
  const out = [];
  for (let i = 0; i + 1 < points.length; i += 1) {
    const [d0, e0] = points[i];
    const [d1, e1] = points[i + 1];
    for (let d = d0 * 1000; d < d1 * 1000; d += 200) {
      out.push({ distance_m: d, elevation_m: e0 + ((e1 - e0) * (d - d0 * 1000)) / ((d1 - d0) * 1000), lng: 100, lat: 30 });
    }
  }
  const last = points[points.length - 1];
  out.push({ distance_m: last[0] * 1000, elevation_m: last[1], lng: 100, lat: 30 });
  return out;
}

test("altitudeEntries finds where the road first climbs above 3000 m and 4000 m", () => {
  const road = ramp([[0, 2500], [20, 3500], [40, 4300], [60, 2600]]);
  const entries = core.altitudeEntries(road);
  assert.deepEqual(entries.map((e) => e.level), [3000, 4000]);
  assert.ok(Math.abs(entries[0].distanceM - 10000) <= 200, "3000 m at about 10 km, got " + entries[0].distanceM);
  assert.ok(Math.abs(entries[1].distanceM - 32500) <= 300, "4000 m at about 32.5 km, got " + entries[1].distanceM);
});

test("altitudeEntries does not repeat itself on a road that wobbles around the line", () => {
  // 在 3000 米上下 50 米来回晃：只算一次；真的降到 2800 以下再上来才算第二次
  const wobble = ramp([[0, 2900], [5, 3050], [10, 2960], [15, 3040], [20, 2970], [25, 3060]]);
  assert.equal(core.altitudeEntries(wobble).length, 1);
  const twice = ramp([[0, 2900], [5, 3100], [15, 2700], [25, 3100]]);
  assert.deepEqual(core.altitudeEntries(twice).map((e) => e.level), [3000, 3000]);
});

test("altitudeEntries says nothing for a road that starts above the line or never reaches it", () => {
  assert.deepEqual(core.altitudeEntries(ramp([[0, 3600], [30, 3700]])), []);
  assert.deepEqual(core.altitudeEntries(ramp([[0, 500], [30, 2900]])), []);
  assert.deepEqual(core.altitudeEntries([]), []);
  // 高程缺口（隧道）里没有数据，不能当成 0 米
  const gap = ramp([[0, 3300], [10, 3400]]);
  gap[10].elevation_m = null;
  gap[11].elevation_m = null;
  assert.deepEqual(core.altitudeEntries(gap), []);
});

test("altitudeAlertDue speaks once, shortly before the line, and picks the higher line when two are close", () => {
  const entries = [
    { level: 3000, distanceM: 10000 },
    { level: 4000, distanceM: 11000 },
    { level: 3000, distanceM: 60000 },
  ];
  assert.equal(core.altitudeAlertDue(entries, 5000, {}), null, "still 5 km away");
  const due = core.altitudeAlertDue(entries, 9200, {});
  assert.equal(due.level, 4000, "both lines are within reach, say the higher one");
  // 播过的不再播；紧挨着的低一档也一起算播过
  const done = {};
  core.altitudeAnnounced(entries, due, done);
  assert.equal(core.altitudeAlertDue(entries, 9300, done), null);
  assert.equal(core.altitudeAlertDue(entries, 58500, done).level, 3000);
  // 已经开过去很远的入口不补播
  assert.equal(core.altitudeAlertDue(entries, 30000, {}), null);
});

test("distanceAbove adds up how much of the road is above a height", () => {
  const road = ramp([[0, 2500], [20, 3500], [40, 3500], [60, 2500]]);
  const km = core.distanceAbove(road, 3000) / 1000;
  assert.ok(Math.abs(km - 40) < 1, "about 40 km above 3000 m, got " + km);
  assert.equal(core.distanceAbove(road, 5000), 0);
});

const HOME = { name: "家里小区", district: "成都市", address: "", lng: 104.05, lat: 30.6 };
const WORK = { name: "公司大厦", district: "成都市", address: "", lng: 104.07, lat: 30.55 };

test("savePlace keeps home, work and a short list of other places", () => {
  let places = core.normalizePlaces(null);
  assert.deepEqual(places, { home: null, work: null, others: [] });
  places = core.savePlace(places, "home", HOME);
  places = core.savePlace(places, "work", WORK);
  assert.equal(places.home.name, "家里小区");
  assert.equal(places.work.name, "公司大厦");
  for (let i = 0; i < 9; i += 1) places = core.savePlace(places, "other", { name: "地点" + i, lng: 100 + i, lat: 30 });
  assert.equal(places.others.length, core.MAX_OTHER_PLACES);
  assert.equal(places.others[0].name, "地点8", "newest first");
  // 同一个地点再存一次不会出现两份
  places = core.savePlace(places, "other", { name: "地点8 新名字", lng: 108, lat: 30 });
  assert.equal(places.others.filter((p) => p.lng === 108).length, 1);
  assert.equal(places.others[0].name, "地点8 新名字");
});

test("removePlace clears a slot, and normalizePlaces throws away broken data", () => {
  let places = core.savePlace(core.savePlace(core.normalizePlaces({}), "home", HOME), "other", WORK);
  places = core.removePlace(places, "home");
  assert.equal(places.home, null);
  places = core.removePlace(places, "other", 0);
  assert.deepEqual(places.others, []);
  const cleaned = core.normalizePlaces({ home: { name: "坏的", lng: "x", lat: 30 }, work: WORK, others: [null, { lng: 1 }, HOME, "乱写"] });
  assert.equal(cleaned.home, null);
  assert.equal(cleaned.work.name, "公司大厦");
  assert.deepEqual(cleaned.others.map((p) => p.name), ["家里小区"]);
});

test("matchPickedOption finds the route the phone chose among the routes the car computed", () => {
  const options = [{ route: { distance_m: 266056 } }, { route: { distance_m: 275546 } }, { route: { distance_m: 301141 } }];
  assert.equal(core.matchPickedOption(options, { distance_m: 275546 }), 1);
  // 两边算路隔了几分钟，里程差一点点也认
  assert.equal(core.matchPickedOption(options, { distance_m: 275900 }), 1);
  // 差得多就不硬凑，让人自己选
  assert.equal(core.matchPickedOption(options, { distance_m: 288000 }), -1);
  assert.equal(core.matchPickedOption(options, null), -1);
  assert.equal(core.matchPickedOption([], { distance_m: 1000 }), -1);
});

// ---------- 0.11.0：陡长上坡标红、曲线圆滑、长路线采样放稀 ----------

function profileWith(points, climbs, descents) {
  return {
    samples: ramp(points),
    analysis: {
      climb_segments: (climbs || []).map(([a, b, gain]) => ({ start_distance_m: a * 1000, end_distance_m: b * 1000, elevation_gain_m: gain })),
      descent_segments: (descents || []).map(([a, b, loss]) => ({ start_distance_m: a * 1000, end_distance_m: b * 1000, elevation_loss_m: loss })),
    },
  };
}

test("keySegments marks a climb as hard when it runs for more than 5 km", () => {
  const profile = profileWith([[0, 500], [2, 500], [9, 780], [12, 780]], [[2, 9, 280]]);
  const [climb] = core.keySegments(profile);
  assert.equal(climb.type, "climb");
  assert.equal(climb.hard, true, "7 km of continuous climbing");
});

test("keySegments marks a climb as hard when any one kilometre of it rises more than 100 m", () => {
  // 3 公里的坡，中间 1 公里升了 130 米
  const steep = profileWith([[0, 500], [1, 520], [2, 650], [3, 670], [5, 670]], [[0, 3, 170]]);
  assert.equal(core.keySegments(steep)[0].hard, true);
  // 同样 3 公里，匀速升 150 米（每公里 50 米）：普通上坡
  const gentle = profileWith([[0, 500], [3, 650], [5, 650]], [[0, 3, 150]]);
  assert.equal(core.keySegments(gentle)[0].hard, false);
});

test("keySegments never marks a descent as hard", () => {
  const profile = profileWith([[0, 2000], [8, 1000], [10, 1000]], [], [[0, 8, 1000]]);
  const [descent] = core.keySegments(profile);
  assert.equal(descent.type, "descent");
  assert.equal(descent.hard, false);
});

test("buildAlert passes the hard mark on, and a one-kilometre rise of more than 100 m is hard by itself", () => {
  const long = profileWith([[0, 500], [2, 500], [9, 780], [12, 780]], [[2, 9, 280]]);
  assert.equal(core.buildAlert(long, 500).hard, true);
  const gentle = profileWith([[0, 500], [3, 650], [5, 650]], [[0, 3, 150]]);
  assert.equal(Boolean(core.buildAlert(gentle, 100).hard), false);
  // 没有被后端标成长坡，但眼前这 1 公里升了 120 米
  const sudden = profileWith([[0, 500], [1, 500], [2, 620], [4, 620]], []);
  const alert = core.buildAlert(sudden, 1000);
  assert.equal(alert.level, "climb");
  assert.equal(alert.hard, true);
});

test("smoothElevations rounds off a single spike without moving the ends or filling gaps", () => {
  const samples = [100, 100, 100, 100, 180, 100, 100, 100, 100].map((e, i) => ({ distance_m: i * 200, elevation_m: e }));
  samples[1].elevation_m = null;
  const smooth = core.smoothElevations(samples, 2);
  assert.equal(smooth.length, samples.length);
  assert.equal(smooth[0], 100);
  assert.equal(smooth[8], 100);
  assert.equal(smooth[1], null, "a gap stays a gap");
  assert.ok(smooth[4] < 180 && smooth[4] > 100, "the spike is lower but still there: " + smooth[4]);
  assert.ok(smooth[3] > 100 && smooth[5] > 100, "its shoulders rise a little");
  // 半径 0 就是不动
  assert.deepEqual(core.smoothElevations(samples, 0), samples.map((s) => s.elevation_m));
});

test("sampleIntervalFor spaces the samples wider on long trips", () => {
  const chengdu = { lng: 104.0668, lat: 30.5728 };
  assert.equal(core.sampleIntervalFor(chengdu, { lng: 103.61, lat: 31.0 }), 200, "都江堰，60 公里");
  assert.equal(core.sampleIntervalFor(chengdu, { lng: 101.9641, lat: 30.0498 }), 300, "康定，直线约 210 公里");
  assert.equal(core.sampleIntervalFor(chengdu, { lng: 106.9272, lat: 27.7255 }), 400, "遵义，直线约 420 公里");
  assert.equal(core.sampleIntervalFor(chengdu, null), 200);
});

// ---------- 0.12.0：到下一个途经点还有多远 ----------

const STOPS = [{ name: "雅安服务区", lng: 103.0, lat: 30.0 }, { name: "泸定桥", lng: 102.2, lat: 29.9 }];
const STOP_MARKS = [{ distanceM: 120000 }, { distanceM: 230000 }];

test("nextWaypoint gives the first stop still ahead and how far it is", () => {
  const next = core.nextWaypoint(STOPS, STOP_MARKS, 20000);
  assert.equal(next.index, 0);
  assert.equal(next.place.name, "雅安服务区");
  assert.equal(next.remainingM, 100000);
});

test("nextWaypoint moves on to the following stop once one has been reached", () => {
  // 开到离第一个途经点只剩几十米，就算到了
  const almost = core.nextWaypoint(STOPS, STOP_MARKS, 120000 - 50);
  assert.equal(almost.index, 1);
  assert.equal(almost.remainingM, 110050);
  const past = core.nextWaypoint(STOPS, STOP_MARKS, 150000);
  assert.equal(past.index, 1);
  assert.equal(past.place.name, "泸定桥");
});

test("nextWaypoint is empty when no stop is left or the stop could not be placed on the route", () => {
  assert.equal(core.nextWaypoint(STOPS, STOP_MARKS, 240000), null);
  assert.equal(core.nextWaypoint([], [], 0), null);
  assert.equal(core.nextWaypoint(STOPS, [null, { distanceM: 230000 }], 0), null);
  assert.equal(core.nextWaypoint(null, null, 0), null);
});

// ---------- 0.13.0：检测更新、到达时间按实际速度修正、行程复盘、问候 ----------

test("isNewerVersion compares version numbers part by part", () => {
  assert.equal(core.isNewerVersion("0.13.0", "0.12.0"), true);
  assert.equal(core.isNewerVersion("0.12.10", "0.12.9"), true, "10 is newer than 9, not older");
  assert.equal(core.isNewerVersion("1.0.0", "0.99.99"), true);
  assert.equal(core.isNewerVersion("0.12.0", "0.12.0"), false);
  assert.equal(core.isNewerVersion("0.11.1", "0.12.0"), false);
  assert.equal(core.isNewerVersion("car-0.13.0", "car-0.12.0"), true, "a prefix does not matter");
  assert.equal(core.isNewerVersion("", "0.12.0"), false);
  assert.equal(core.isNewerVersion(null, "0.12.0"), false);
  assert.equal(core.isNewerVersion("乱写", "0.12.0"), false);
});

test("paceFactor stretches or shrinks the remaining time by how the drive has actually gone", () => {
  // 计划 1 小时开完的 80 公里，实际开了 72 分钟：后面也按慢 20% 算
  assert.ok(Math.abs(core.paceFactor(80000, 72 * 60, 60 * 60) - 1.2) < 1e-9);
  // 开得比计划快
  assert.ok(Math.abs(core.paceFactor(80000, 54 * 60, 60 * 60) - 0.9) < 1e-9);
});

test("paceFactor does not judge from a short stretch and never swings wildly", () => {
  assert.equal(core.paceFactor(4000, 20 * 60, 3 * 60), 1, "only 4 km driven, too early to tell");
  assert.equal(core.paceFactor(80000, 0, 3600), 1);
  assert.equal(core.paceFactor(80000, 3600, 0), 1);
  assert.equal(core.paceFactor(80000, 10 * 3600, 3600), 1.6, "capped");
  assert.equal(core.paceFactor(80000, 60, 3600), 0.6, "capped");
});

test("tripSummary turns the raw counters into the numbers shown in the recap", () => {
  const started = Date.UTC(2026, 10, 16, 1, 0, 0);
  const summary = core.tripSummary(
    { title: "遵义 → 成都", startedAt: started, drivenM: 512400, movingS: 5.5 * 3600, restS: 40 * 60, ascentM: 5444.4, descentM: 5350.2, maxElevationM: 1203.6, line: [[0, 800], [512, 500]] },
    started + 6.5 * 3600 * 1000,
    true
  );
  assert.equal(summary.km, 512.4);
  assert.equal(summary.movingMin, 330);
  assert.equal(summary.restMin, 40);
  assert.equal(summary.totalMin, 390, "from start to end on the clock");
  assert.equal(summary.avgKmh, 93, "512.4 km in 5.5 h of driving");
  assert.equal(summary.ascentM, 5444);
  assert.equal(summary.descentM, 5350);
  assert.equal(summary.maxElevationM, 1204);
  assert.equal(summary.arrived, true);
  assert.equal(summary.title, "遵义 → 成都");
  assert.deepEqual(summary.line, [[0, 800], [512, 500]]);
});

test("tripSummary copes with a trip that barely started", () => {
  const summary = core.tripSummary({ title: "", startedAt: 1000, drivenM: 0, movingS: 0, restS: 0, ascentM: 0, descentM: 0, maxElevationM: null, line: [] }, 2000, false);
  assert.equal(summary.km, 0);
  assert.equal(summary.avgKmh, 0);
  assert.equal(summary.maxElevationM, null);
});

test("tripRemarks says something true and kind about the trip", () => {
  const big = core.tripRemarks({ km: 512, movingMin: 330, restMin: 40, totalMin: 390, ascentM: 9840, descentM: 8275, maxElevationM: 3054, arrived: true });
  assert.ok(big.length >= 2 && big.length <= 3, "two or three lines, not a wall of text");
  assert.ok(big.some((line) => line.indexOf("珠穆朗玛") >= 0), "9840 m of climbing is more than one Everest");
  assert.ok(big.some((line) => line.indexOf("3054") >= 0), "the highest point is worth a mention above 3000 m");
  // 平路短途：不硬凑
  const small = core.tripRemarks({ km: 12, movingMin: 25, restMin: 0, totalMin: 25, ascentM: 30, descentM: 20, maxElevationM: 510, arrived: true });
  assert.ok(small.length <= 1);
  // 长时间没休息：提醒一句
  const tired = core.tripRemarks({ km: 420, movingMin: 300, restMin: 3, totalMin: 303, ascentM: 200, descentM: 200, maxElevationM: 600, arrived: true });
  assert.ok(tired.some((line) => line.indexOf("休息") >= 0));
});

test("greeting follows the clock", () => {
  const at = (h) => core.greeting(new Date(2026, 10, 16, h, 30));
  assert.equal(at(7), "早上好");
  assert.equal(at(12), "中午好");
  assert.equal(at(15), "下午好");
  assert.equal(at(20), "晚上好");
  assert.equal(at(2), "夜深了");
});

// ---------- 0.14.0：方案分两批到，合并后重新编号、重新打标签 ----------

function opt(km, minutes, ascent, descent, extra) {
  return Object.assign(
    {
      route: { distance_m: km * 1000, duration_s: minutes * 60 },
      summary: { distance_m: km * 1000, total_ascent_m: ascent, total_descent_m: descent, coverage_ratio: 1 },
      recommendation_tags: [],
      samples: [{ distance_m: 0 }, { distance_m: km * 1000 }],
    },
    extra || {}
  );
}

test("mergeOptions appends the routes that arrive later and leaves out the ones already shown", () => {
  const first = [opt(266, 205, 9840, 8275), opt(276, 213, 9894, 8418)];
  const later = [opt(276.004, 213.1, 9894, 8418), opt(320, 400, 7000, 6000, { strategy_label: "不走高速" })];
  const merged = core.mergeOptions(first, later, 8);
  assert.equal(merged.length, 3, "the 276 km route is the same road, not a new option");
  assert.equal(merged[0], first[0], "routes already on screen keep their place");
  assert.equal(merged[2].strategy_label, "不走高速");
});

test("mergeOptions stops at the limit and copes with empty input", () => {
  const many = [1, 2, 3, 4, 5, 6].map((n) => opt(100 + n * 10, 100 + n, 100, 100));
  assert.equal(core.mergeOptions(many, [opt(300, 300, 1, 1), opt(310, 310, 1, 1), opt(320, 320, 1, 1)], 8).length, 8);
  assert.deepEqual(core.mergeOptions([], [], 8), []);
  assert.equal(core.mergeOptions(null, many, 8).length, 6);
});

test("retagOptions gives each tag to one route across the whole merged list", () => {
  const options = [
    opt(266, 205, 9840, 8275, { recommendation_tags: ["更短", "更快", "高德默认"] }),
    opt(276, 213, 9894, 8418, { recommendation_tags: ["下降回收多"] }),
    opt(240, 400, 7000, 6000, { recommendation_tags: ["更短", "更快", "更少爬升"] }), // 后到的一批：它自己那批里的“更短、更快”
  ];
  core.retagOptions(options);
  const having = (tag) => options.map((o, i) => (o.recommendation_tags.indexOf(tag) >= 0 ? i : -1)).filter((i) => i >= 0);
  assert.deepEqual(having("更短"), [2], "240 km is the shortest of all three");
  assert.deepEqual(having("更快"), [0], "205 minutes is the fastest of all three");
  assert.deepEqual(having("更少爬升"), [2]);
  assert.deepEqual(having("下降回收多"), [1]);
  assert.deepEqual(having("高德默认"), [0], "the first route stays the default");
});

test("retagOptions leaves a single route without comparisons and skips routes with poor elevation data", () => {
  const one = [opt(100, 60, 500, 400, { recommendation_tags: ["更短", "更快"] })];
  core.retagOptions(one);
  assert.deepEqual(one[0].recommendation_tags, ["高德默认"]);
  const gappy = [opt(100, 60, 900, 400), opt(110, 70, 100, 50)];
  gappy[1].summary.coverage_ratio = 0.5; // 高程缺得多，它的“爬升少”不可信
  core.retagOptions(gappy);
  assert.ok(gappy[1].recommendation_tags.indexOf("更少爬升") < 0);
});

// ---------- 分批要方案：失败的那批再要一次 ----------

test("batchRetryDelayMs asks a failed batch once more when the server or the network broke", () => {
  assert.ok(core.batchRetryDelayMs({ kind: "http", status: 500 }, 0) > 0, "a 500 is worth one more try");
  assert.ok(core.batchRetryDelayMs({ kind: "http", status: 503 }, 0) > 0);
  assert.ok(core.batchRetryDelayMs({ kind: "http", status: 429 }, 0) > 0, "refused for asking too fast");
  assert.equal(core.batchRetryDelayMs({ kind: "http", status: 500 }, 1), null, "only once");
});

test("batchRetryDelayMs repeats a network failure only when another batch got through", () => {
  assert.ok(core.batchRetryDelayMs({ kind: "network" }, 0, { othersOk: true }) > 0, "the network is evidently up");
  assert.equal(core.batchRetryDelayMs({ kind: "network" }, 0, { othersOk: false }), null, "offline: the request already retried, say so quickly");
  assert.equal(core.batchRetryDelayMs({ kind: "network" }, 0), null);
});

test("batchRetryDelayMs does not repeat a timeout or a definite answer", () => {
  assert.equal(core.batchRetryDelayMs({ kind: "timeout" }, 0), null, "already waited 90 s");
  assert.equal(core.batchRetryDelayMs({ kind: "http", status: 404 }, 0), null, "no such route");
  assert.equal(core.batchRetryDelayMs({ kind: "http", status: 422 }, 0), null);
  assert.equal(core.batchRetryDelayMs(null, 0), null);
});

test("isBatchMissing: a group with no route to offer is not a missing group", () => {
  assert.equal(core.isBatchMissing({ kind: "http", status: 404 }), false);
  assert.equal(core.isBatchMissing({ kind: "http", status: 500 }), true);
  assert.equal(core.isBatchMissing({ kind: "timeout" }), true);
  assert.equal(core.isBatchMissing({ kind: "network" }), true);
});

// 跑一轮分批请求。answers[批次] 是这批每次被问到时的结果：数组是成功，其余是失败。
function runBatchRound(answers, extra) {
  const asked = [];
  const delays = [];
  const parts = [];
  const retried = [];
  return new Promise((resolve) => {
    core.runBatches(
      Object.assign(
        {
          batches: answers.map((_, i) => ["batch" + i]),
          gapMs: 500,
          later: (fn, ms) => {
            delays.push(ms);
            setImmediate(fn);
          },
          request: (batch, index) => {
            asked.push(index);
            const answer = answers[index].shift();
            return Array.isArray(answer) ? Promise.resolve(answer) : Promise.reject(answer);
          },
          onPart: (options, index, pending) => parts.push({ index, options, pending }),
          onRetry: (index, error) => retried.push({ index, status: error.status }),
          onDone: (failures) => resolve({ asked, delays, parts, retried, failures }),
        },
        extra || {}
      )
    );
  });
}

test("runBatches: a batch that fails with a 500 is asked again and its routes still arrive", async () => {
  const round = await runBatchRound([[["a", "b"]], [{ kind: "http", status: 500 }, ["c"]]]);
  assert.deepEqual(round.asked, [0, 1, 1], "the second batch was asked twice");
  assert.deepEqual(round.parts.map((p) => p.options), [["a", "b"], ["c"]]);
  assert.deepEqual(round.retried, [{ index: 1, status: 500 }]);
  assert.deepEqual(round.failures, []);
});

test("runBatches: a batch that fails twice is reported, and is not asked a third time", async () => {
  const boom = { kind: "http", status: 500 };
  const round = await runBatchRound([[["a"]], [boom, boom, ["never"]]]);
  assert.deepEqual(round.asked, [0, 1, 1]);
  assert.equal(round.parts.length, 1);
  assert.deepEqual(round.failures, [{ index: 1, error: boom }]);
});

test("runBatches: a definite answer (404) is not asked again", async () => {
  const none = { kind: "http", status: 404 };
  const round = await runBatchRound([[none], [["c"]]]);
  assert.deepEqual(round.asked, [0, 1]);
  assert.deepEqual(round.failures, [{ index: 0, error: none }]);
});

test("runBatches: when the network is down for every batch, nothing is asked again", async () => {
  const off = { kind: "network" };
  const round = await runBatchRound([[off, ["never"]], [off, ["never"]]]);
  assert.deepEqual(round.asked, [0, 1]);
  assert.equal(round.failures.length, 2);
});

test("runBatches: a network failure is asked again when the other batch already arrived", async () => {
  const round = await runBatchRound([[["a"]], [{ kind: "network" }, ["c"]]]);
  assert.deepEqual(round.asked, [0, 1, 1]);
  assert.deepEqual(round.failures, []);
});

test("runBatches: later batches start one gap after the other, and each part knows how many are still out", async () => {
  const round = await runBatchRound([[["a"]], [["c"]]]);
  assert.deepEqual(round.delays, [0, 500]);
  assert.deepEqual(round.parts.map((p) => p.pending), [1, 0]);
});

test("runBatches: nothing is asked again once the round is no longer wanted", async () => {
  const round = await runBatchRound([[["a"]], [{ kind: "http", status: 500 }, ["late"]]], { active: () => false });
  assert.deepEqual(round.asked, [0, 1], "no retry for a round nobody is waiting for");
  assert.equal(round.failures.length, 1);
});

test("runBatches: a part that throws while being shown does not leave the round hanging", async () => {
  const round = await runBatchRound([[["a"]], [["c"]]], {
    onPart: () => {
      throw new Error("render failed");
    },
  });
  assert.deepEqual(round.failures, []);
});

test("optionsTip tells the driver when a group of routes is still coming or could not be fetched", () => {
  assert.equal(core.optionsTip({ count: 3, loading: true, missing: 0, phone: false }), "3 条路线，其余方案还在算…");
  assert.equal(core.optionsTip({ count: 6, loading: false, missing: 0, phone: false }), "6 条路线，选一条后点“开始使用”");
  assert.equal(core.optionsTip({ count: 6, loading: false, missing: 0, phone: true }), "6 条路线，对比后点“发到车机”");
  assert.equal(core.optionsTip({ count: 3, loading: false, missing: 1, phone: false }), "3 条路线，有一组方案没取到");
  assert.equal(core.optionsTip({ count: 3, loading: true, missing: 1, phone: false }), "3 条路线，其余方案还在算…", "still waiting wins");
});

// ---------- 接口 ----------

test("isMissingEndpoint: only FastAPI's own 404 means the server is older than the page", () => {
  assert.equal(core.isMissingEndpoint({ kind: "http", status: 404, detail: "Not Found" }), true);
  assert.equal(core.isMissingEndpoint({ kind: "http", status: 404, detail: "没有找到可用地点" }), false, "search found nothing");
  assert.equal(core.isMissingEndpoint({ kind: "http", status: 500, detail: "Not Found" }), false);
  assert.equal(core.isMissingEndpoint(null), false);
});

// ---------- 少搜：高德每月只有 5000 次搜索额度 ----------

test("searchKeyword skips text that is still being typed with a pinyin keyboard", () => {
  assert.equal(core.searchKeyword("chengd", true), "", "composing: the letters are not the place yet");
  assert.equal(core.searchKeyword("成都don", false), "", "some car keyboards show pinyin without composition events");
  assert.equal(core.searchKeyword("成都东站", false), "成都东站");
  assert.equal(core.searchKeyword("成都东站", true), "", "still composing");
});

test("searchKeyword needs at least two characters and tidies spaces", () => {
  assert.equal(core.searchKeyword("成", false), "");
  assert.equal(core.searchKeyword("  成都  ", false), "成都");
  assert.equal(core.searchKeyword("KFC  春熙路", false), "KFC 春熙路");
  assert.equal(core.searchKeyword("G318", false), "G318", "road names with letters and digits are fine");
  assert.equal(core.searchKeyword("春熙路KFC", false), "春熙路KFC", "capital letters are not pinyin");
  assert.equal(core.searchKeyword("", false), "");
});

test("searchCacheKey matches the server's rounding: same keyword in the same area is one entry", () => {
  assert.equal(core.searchCacheKey("成都东站", { lng: 104.061, lat: 30.651 }), core.searchCacheKey(" 成都东站 ", { lng: 104.069, lat: 30.654 }));
  assert.notEqual(core.searchCacheKey("火车站", { lng: 104.06, lat: 30.65 }), core.searchCacheKey("火车站", { lng: 106.55, lat: 29.56 }));
  assert.equal(core.searchCacheKey("KFC", null), core.searchCacheKey("kfc", null));
});

test("recentCache keeps the newest entries and moves a used one to the front", () => {
  const cache = [];
  for (let i = 0; i < 5; i += 1) core.recentCachePut(cache, "k" + i, i, 3);
  assert.equal(cache.length, 3);
  assert.equal(core.recentCacheGet(cache, "k0"), undefined, "the oldest went");
  assert.equal(core.recentCacheGet(cache, "k2"), 2);
  core.recentCachePut(cache, "k5", 5, 3);
  assert.equal(core.recentCacheGet(cache, "k2"), 2, "k2 was just used, so k3 went instead");
  assert.equal(core.recentCacheGet(cache, "k3"), undefined);
});

test("mediaCacheDue: download the chimes only once the page has been idle a while after login", () => {
  const base = { loggedIn: true, loginShown: false, sinceActivityS: 30, alreadyAsked: false, following: false };
  assert.equal(core.mediaCacheDue(base), true);
  assert.equal(core.mediaCacheDue(Object.assign({}, base, { loggedIn: false })), false, "not before login");
  assert.equal(core.mediaCacheDue(Object.assign({}, base, { loginShown: true })), false);
  assert.equal(core.mediaCacheDue(Object.assign({}, base, { sinceActivityS: 5 })), false, "not right after a request");
  assert.equal(core.mediaCacheDue(Object.assign({}, base, { alreadyAsked: true })), false);
  assert.equal(core.mediaCacheDue(Object.assign({}, base, { following: true, sinceActivityS: 0 })), true, "following needs them now");
});

// ---------- 退出路线 ----------

test("exitRouteVisible: only with a route loaded and not while following", () => {
  assert.equal(core.exitRouteVisible(true, false), true);
  assert.equal(core.exitRouteVisible(true, true), false, "while driving, end following first");
  assert.equal(core.exitRouteVisible(false, false), false, "nothing to exit");
});

// ---------- 行驶轨迹（导出到两步路） ----------

test("trackAdd keeps one point every 20 m and drops GPS jumps", () => {
  const track = core.newTrack();
  assert.equal(core.trackAdd(track, 104.06, 30.65, 500.4, 0), true);
  assert.equal(core.trackAdd(track, 104.06005, 30.65, 500, 1), false); // 约 5 米
  assert.equal(core.trackAdd(track, 104.0603, 30.65, 501, 3), true); // 约 29 米
  assert.equal(core.trackAdd(track, 105.5, 30.65, 501, 4), false); // 一下跳了一百多公里
  assert.equal(core.trackAdd(track, "x", 30.65, 501, 4), false);
  assert.deepEqual(track.pts[0], [104.06, 30.65, 500, 0]);
  assert.equal(track.pts.length, 2);
});

test("trackAdd keeps missing heights as null", () => {
  const track = core.newTrack();
  core.trackAdd(track, 104.06, 30.65, null, 0);
  assert.equal(track.pts[0][2], null);
});

test("a long drive is simplified so the track never grows past the cap", () => {
  const track = core.newTrack();
  for (let i = 0; i < core.TRACK_MAX_POINTS * 3; i += 1) {
    // 一条弯来弯去的路
    core.trackAdd(track, 104 + i * 0.0003, 30 + Math.sin(i / 20) * 0.01, 500, i);
  }
  assert.ok(track.pts.length <= core.TRACK_MAX_POINTS);
  assert.ok(track.pts.length > 100);
  assert.deepEqual(track.pts[0], [104, 30, 500, 0]);
});

test("simplifyTrack keeps the ends and the corners of a road", () => {
  const pts = [];
  for (let i = 0; i <= 100; i += 1) pts.push([104 + i * 0.0002, 30, null, i]); // 往东
  for (let i = 1; i <= 100; i += 1) pts.push([104.02, 30 + i * 0.0002, null, 100 + i]); // 拐弯往北
  const simple = core.simplifyTrack(pts, 10);
  assert.ok(simple.length <= 10);
  assert.deepEqual(simple[0], pts[0]);
  assert.deepEqual(simple[simple.length - 1], pts[pts.length - 1]);
  assert.ok(simple.some((p) => p[0] === 104.02 && p[1] === 30)); // 拐角留下了
});

test("wgs84AtDistance follows the planned route in WGS84", () => {
  const samples = flat.samples;
  const start = core.wgs84AtDistance(samples, 0);
  assert.equal(start.lng, Number(samples[0].wgs84_lng));
  assert.equal(start.lat, Number(samples[0].wgs84_lat));
  const middle = core.wgs84AtDistance(samples, 30000);
  const gcj = core.positionAtDistance(samples, 30000);
  assert.ok(Math.abs(middle.lng - gcj.lng) > 0.001); // 和高德坐标有几百米偏差，说明确实用的是 WGS84
  assert.equal(core.wgs84AtDistance([{ distance_m: 0 }], 0), null);
});

test("gcj02ToWgs84 undoes the offset to within a centimetre", () => {
  const wgs = { lng: 103.6105, lat: 31.0034 };
  const gcj = core.wgs84ToGcj02(wgs.lng, wgs.lat);
  assert.ok(core.haversineM(gcj, wgs) > 100); // 偏移有几百米
  assert.ok(core.haversineM(core.gcj02ToWgs84(gcj.lng, gcj.lat), wgs) < 0.01);
  // 和服务器换算的结果比，差不到 2 米（两边公式的小数处理不同）
  const sample = flat.samples[50];
  const back = core.gcj02ToWgs84(Number(sample.lng), Number(sample.lat));
  assert.ok(core.haversineM(back, { lng: Number(sample.wgs84_lng), lat: Number(sample.wgs84_lat) }) < 2);
});

test("the compact route the car uses has only GCJ-02, and the track still comes out in WGS84", () => {
  const compact = flat.samples.map((s) => ({ distance_m: s.distance_m, lng: s.lng, lat: s.lat, elevation_m: s.elevation_m }));
  const full = core.wgs84AtDistance(flat.samples, 30123);
  const fromGcj = core.wgs84AtDistance(compact, 30123);
  assert.ok(core.haversineM(full, fromGcj) < 2);
});

test("trackPayload turns offsets into real times and adds start and end marks", () => {
  const record = { title: "A → B", from: "A", to: "B", arrived: true, startedAt: 1765000000000, pts: [[104, 30, 500, 0], [104.01, 30, null, 60]] };
  const payload = core.trackPayload(record, "https://gc.example.com");
  assert.deepEqual(payload.points, [[104, 30, 500, 1765000000], [104.01, 30, null, 1765000060]]);
  assert.deepEqual(payload.marks.map((m) => m.name), ["A", "B"]);
  assert.equal(payload.base, "https://gc.example.com");
});

test("saved tracks keep the newest ones, one per trip", () => {
  let list = [];
  for (let i = 1; i <= 12; i += 1) list = core.saveTrackRecord(list, { startedAt: i, pts: [[0, 0, null, 0], [0, 1, null, 1]] }, 10);
  list = core.saveTrackRecord(list, { startedAt: 12, pts: [[0, 0, null, 0], [0, 2, null, 1]] }, 10);
  assert.equal(list.length, 10);
  assert.equal(list[0].pts[1][1], 2);
  assert.equal(core.findTrackRecord(list, 1), null); // 最早的两条被挤掉了
  assert.equal(core.findTrackRecord(list, 5).startedAt, 5);
  assert.equal(core.findTrackRecord([{ startedAt: 1, pts: [[0, 0, null, 0]] }], 1), null); // 只有一个点没法导出
});
