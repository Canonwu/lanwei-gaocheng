import json
import unittest

from app import car_route
from app.car_route import compact_option, compact_samples


def sample(distance, lng, lat, elevation, **extra):
    base = {
        "distance_m": distance,
        "lng": lng,
        "lat": lat,
        "wgs84_lng": lng - 0.0025077062149,
        "wgs84_lat": lat + 0.0024214398279,
        "elevation_m": elevation,
        "surface_elevation_m": elevation,
        "elevation_source": "surface_dem",
    }
    base.update(extra)
    return base


SAMPLES = [
    sample(0, 104.065951, 30.657334, 498),
    sample(200, 104.06404242898257, 30.657731826527897, 499),
    sample(400.5, 104.062, 30.658, None, estimated_elevation_m=501, elevation_source="tunnel_interpolated", tunnel_name="二郎山隧道"),
    sample(600, 104.060, 30.659, 505),
]

OPTION = {
    "samples": SAMPLES,
    "summary": {"total_ascent_m": 12, "max_elevation_m": 505},
    "analysis": {"difficulty_label": "平缓", "climb_segments": [{"start_distance_m": 0, "end_distance_m": 600}]},
    "route": {"distance_m": 600, "duration_s": 60, "points": [[1, 2]] * 500, "steps": [{"x": 1}] * 50, "tunnel_segments": [1]},
    "tunnel_segments": [{"name": "二郎山隧道"}],
    "bridge_segments": [],
    "ev_analysis": {"big": "x" * 500},
    "strategy_label": "高德推荐",
    "strategy_value": 10,
    "recommendation_tags": ["更快"],
    "index": 0,
}


class CompactSamplesTests(unittest.TestCase):
    def test_columns_carry_distance_position_and_elevation(self):
        compact = compact_samples(SAMPLES)

        self.assertEqual(compact["n"], 4)
        self.assertEqual(compact["d"], [0, 200, 400.5, 600])
        self.assertEqual(compact["lng"][0], 104.065951)
        self.assertEqual(compact["lat"][3], 30.659)
        self.assertEqual(compact["ele"], [498, 499, None, 505])

    def test_coordinates_are_rounded_to_six_decimals(self):
        compact = compact_samples(SAMPLES)

        self.assertEqual(compact["lng"][1], 104.064042)
        self.assertEqual(compact["lat"][1], 30.657732)

    def test_rare_fields_are_kept_only_where_they_occur(self):
        compact = compact_samples(SAMPLES)

        self.assertEqual(compact["est"], {"2": 501})
        self.assertEqual(compact["src"], {"2": "tunnel_interpolated"})
        self.assertEqual(compact["tun"], {"2": "二郎山隧道"})

    def test_route_without_tunnels_has_no_rare_field_tables(self):
        compact = compact_samples([SAMPLES[0], SAMPLES[1]])

        self.assertNotIn("est", compact)
        self.assertNotIn("src", compact)
        self.assertNotIn("tun", compact)

    def test_gps_coordinates_and_duplicate_elevation_are_left_out(self):
        text = json.dumps(compact_samples(SAMPLES))

        self.assertNotIn("wgs84", text)
        self.assertNotIn("surface", text)


class CompactOptionTests(unittest.TestCase):
    def test_keeps_what_the_car_page_reads(self):
        compact = compact_option(OPTION)

        self.assertEqual(compact["summary"], OPTION["summary"])
        self.assertEqual(compact["analysis"], OPTION["analysis"])
        self.assertEqual(compact["route"], {"distance_m": 600, "duration_s": 60})
        self.assertEqual(compact["strategy_label"], "高德推荐")
        self.assertEqual(compact["strategy_value"], 10)
        self.assertEqual(compact["recommendation_tags"], ["更快"])
        self.assertEqual(compact["samples"]["n"], 4)

    def test_drops_the_bulky_parts_the_car_page_never_reads(self):
        compact = compact_option(OPTION)

        self.assertNotIn("points", compact["route"])
        self.assertNotIn("steps", compact["route"])
        self.assertNotIn("ev_analysis", compact)
        self.assertNotIn("tunnel_segments", compact)

    def test_a_long_route_shrinks_to_under_a_fifth(self):
        long_samples = [sample(index * 200, 104.0 + index * 0.0021234567, 30.0 + index * 0.0011234567, 500 + index % 40) for index in range(1300)]
        option = dict(OPTION, samples=long_samples)

        before = len(json.dumps(option, ensure_ascii=False))
        after = len(json.dumps(compact_option(option), ensure_ascii=False, separators=(",", ":")))

        self.assertLess(after, before / 5)


try:
    from fastapi import FastAPI, HTTPException
    from fastapi.testclient import TestClient
except Exception:
    TestClient = None


@unittest.skipIf(TestClient is None, "FastAPI TestClient 不可用")
class CarRouteApiTests(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.addCleanup(car_route.set_options_provider, None)
        app = FastAPI()
        app.include_router(car_route.router)
        self.client = TestClient(app)

    def provide(self, result=None, error=None):
        def provider(payload):
            self.calls.append(payload)
            if error:
                raise error
            return result

        car_route.set_options_provider(provider)

    def test_returns_every_option_in_the_compact_format(self):
        self.provide({"options": [OPTION, dict(OPTION, strategy_label="不走高速")]})
        body = {"origin": {"lng": 104.0, "lat": 30.6}, "destination": {"lng": 103.6, "lat": 31.0}, "strategies": [10, 13]}

        response = self.client.post("/api/car/route-options", json=body)

        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["format"], "car-compact-1")
        self.assertEqual([item["strategy_label"] for item in data["options"]], ["高德推荐", "不走高速"])
        self.assertEqual(data["options"][0]["samples"]["d"], [0, 200, 400.5, 600])
        self.assertEqual(self.calls, [body])

    def test_errors_from_the_route_service_keep_their_status_and_message(self):
        self.provide(error=HTTPException(status_code=502, detail="请求高德路线失败"))

        response = self.client.post("/api/car/route-options", json={"origin": {}, "destination": {}})

        self.assertEqual(response.status_code, 502)
        self.assertEqual(response.json()["detail"], "请求高德路线失败")

    def test_a_request_that_is_not_an_object_is_rejected(self):
        self.provide({"options": []})

        self.assertEqual(self.client.post("/api/car/route-options", json=[1, 2]).status_code, 422)
        self.assertEqual(self.calls, [])


if __name__ == "__main__":
    unittest.main()


# ---------- 几种策略同时向高德要路线 ----------

import threading
import time
from types import SimpleNamespace

from fastapi import HTTPException


class FakeMain:
    """只带 fast_options 用得到的那几样，行为照着 main.py 里的原函数写。"""

    MAX_DRIVING_OPTIONS = 6

    def __init__(self, routes_by_strategy, delay=0.0, failing=()):
        self.routes_by_strategy = routes_by_strategy
        self.delay = delay
        self.failing = set(failing)
        self.calls = []
        self.running = 0
        self.most_running = 0
        self.lock = threading.Lock()
        self.sequential_called = False

    def get_amap_key(self):
        return "key"

    def resolve_driving_strategies(self, request):
        return list(request.strategies)

    def strategy_label(self, strategy):
        return "策略%d" % strategy

    def driving_route_signature(self, route):
        return (route["distance_m"],)

    def fetch_amap_driving_routes(self, amap_key, origin, destination, strategy, waypoints):
        with self.lock:
            self.calls.append(strategy)
            self.running += 1
            self.most_running = max(self.most_running, self.running)
        time.sleep(self.delay)
        with self.lock:
            self.running -= 1
        if strategy in self.failing:
            raise HTTPException(status_code=502, detail="高德出错 %d" % strategy)
        return [dict(route) for route in self.routes_by_strategy.get(strategy, [])]

    def build_driving_options(self, routes, sample_interval_m, waypoints, ev_context):
        return {"options": [{"route": {"distance_m": r["distance_m"]}, "strategy_value": r["strategy_value"], "strategy_label": r["strategy_label"]} for r in routes]}

    def amap_driving_options(self, request):
        self.sequential_called = True
        return {"options": []}


def request_for(strategies):
    return SimpleNamespace(origin="A", destination="B", waypoints=None, strategies=strategies, sample_interval_m=200, ev_context=None)


class ShortGap(unittest.TestCase):
    """两批请求之间线上要隔 1.1 秒；测试里缩短，免得跑得慢。"""

    def setUp(self):
        self._window = car_route.QPS_WINDOW_S
        car_route.QPS_WINDOW_S = 0.05
        car_route.reset_pacer()

    def tearDown(self):
        car_route.QPS_WINDOW_S = self._window
        car_route.reset_pacer()


class ParallelFetchTests(ShortGap):
    def test_strategies_are_asked_at_the_same_time(self):
        main = FakeMain({10: [{"distance_m": 100}], 12: [{"distance_m": 110}], 19: [{"distance_m": 120}]}, delay=0.15)
        started = time.perf_counter()
        car_route.fast_options(main, request_for([10, 12, 19]))
        elapsed = time.perf_counter() - started
        self.assertEqual(sorted(main.calls), [10, 12, 19])
        self.assertEqual(main.most_running, 3, "the requests should overlap")
        self.assertLess(elapsed, 0.35, "three 0.15 s requests one after another would take 0.45 s")

    def test_result_is_in_strategy_order_without_duplicates_like_the_original(self):
        # 策略 12 回得最快也要排在 10 后面；12 的第一条和 10 的重复，要去掉
        main = FakeMain({10: [{"distance_m": 100}, {"distance_m": 105}], 12: [{"distance_m": 100}, {"distance_m": 110}], 13: [{"distance_m": 130}]})
        options = car_route.fast_options(main, request_for([10, 12, 13]))["options"]
        self.assertEqual([o["route"]["distance_m"] for o in options], [100, 105, 110, 130])
        self.assertEqual([o["strategy_value"] for o in options], [10, 10, 12, 13])
        self.assertEqual(options[2]["strategy_label"], "策略12")

    def test_no_more_routes_than_the_original_limit(self):
        main = FakeMain({10: [{"distance_m": d} for d in range(100, 104)], 12: [{"distance_m": d} for d in range(200, 204)]})
        self.assertEqual(len(car_route.fast_options(main, request_for([10, 12]))["options"]), 6)

    def test_one_failing_strategy_is_skipped(self):
        main = FakeMain({10: [{"distance_m": 100}], 12: [{"distance_m": 110}]}, failing=[10])
        options = car_route.fast_options(main, request_for([10, 12]))["options"]
        self.assertEqual([o["route"]["distance_m"] for o in options], [110])

    def test_when_every_strategy_fails_the_first_error_is_passed_on(self):
        main = FakeMain({}, failing=[10, 12])
        with self.assertRaises(HTTPException) as caught:
            car_route.fast_options(main, request_for([10, 12]))
        self.assertEqual(caught.exception.status_code, 502)
        self.assertIn("10", caught.exception.detail)

    def test_no_routes_at_all_is_a_404_like_the_original(self):
        with self.assertRaises(HTTPException) as caught:
            car_route.fast_options(FakeMain({}), request_for([10]))
        self.assertEqual(caught.exception.status_code, 404)

    def test_timing_of_both_stages_comes_back(self):
        result = car_route.fast_options(FakeMain({10: [{"distance_m": 100}]}, delay=0.02), request_for([10]))
        self.assertGreaterEqual(result["timing"]["fetch_ms"], 15)
        self.assertGreaterEqual(result["timing"]["build_ms"], 0)

    def test_falls_back_to_the_original_function_when_a_helper_is_missing(self):
        main = FakeMain({10: [{"distance_m": 100}]})
        del FakeMain.driving_route_signature
        try:
            car_route.fast_options(main, request_for([10]))
        finally:
            FakeMain.driving_route_signature = lambda self, route: (route["distance_m"],)
        self.assertTrue(main.sequential_called)

    def test_the_endpoint_passes_timing_through(self):
        car_route.set_options_provider(lambda payload: {"options": [OPTION], "timing": {"fetch_ms": 1200, "build_ms": 3400}})
        try:
            from fastapi import FastAPI
            from fastapi.testclient import TestClient

            app = FastAPI()
            app.include_router(car_route.router)
            body = TestClient(app).post("/api/car/route-options", json={"origin": {}}).json()
        finally:
            car_route.set_options_provider(None)
        self.assertEqual(body["timing"], {"fetch_ms": 1200, "build_ms": 3400})


class RetryTests(ShortGap):
    """高德对同时发来的请求有限制，偶尔会拒掉其中一个；被拒的那种策略等别的回来后再单独要一次。"""

    def make(self, fail_first_for, status=502):
        main = FakeMain({10: [{"distance_m": 100}], 12: [{"distance_m": 110}], 13: [{"distance_m": 130}], 19: [{"distance_m": 120}]})
        attempts = {}
        original = main.fetch_amap_driving_routes

        def flaky(amap_key, origin, destination, strategy, waypoints):
            attempts[strategy] = attempts.get(strategy, 0) + 1
            if strategy in fail_first_for and attempts[strategy] == 1:
                raise HTTPException(status_code=status, detail="高德限流")
            return original(amap_key=amap_key, origin=origin, destination=destination, strategy=strategy, waypoints=waypoints)

        main.fetch_amap_driving_routes = flaky
        return main, attempts

    def test_a_strategy_refused_once_is_asked_again_and_keeps_its_place(self):
        main, attempts = self.make({13})
        options = car_route.fast_options(main, request_for([10, 12, 19, 13]))["options"]
        self.assertEqual([o["strategy_value"] for o in options], [10, 12, 19, 13])
        self.assertEqual(attempts[13], 2)
        self.assertEqual(attempts[10], 1)

    def test_no_route_found_is_not_asked_again(self):
        main, attempts = self.make({13}, status=404)
        options = car_route.fast_options(main, request_for([10, 13]))["options"]
        self.assertEqual([o["strategy_value"] for o in options], [10])
        self.assertEqual(attempts[13], 1)

    def test_never_more_than_three_requests_at_once(self):
        main = FakeMain({s: [{"distance_m": 100 + s}] for s in (10, 12, 13, 19, 2, 4)}, delay=0.05)
        car_route.fast_options(main, request_for([10, 12, 13, 19, 2, 4]))
        self.assertLessEqual(main.most_running, 3)


class QpsTests(unittest.TestCase):
    """线上实测：高德每秒只收 3 个请求。四种策略一起要时第四个必定被拒，立刻重试也还在同一秒里。"""

    WINDOW_S = 0.25  # 测试里把“一秒”缩短，跑得快一些

    def setUp(self):
        self.original_window = car_route.QPS_WINDOW_S
        car_route.QPS_WINDOW_S = self.WINDOW_S + 0.08
        car_route.reset_pacer()

    def tearDown(self):
        car_route.QPS_WINDOW_S = self.original_window
        car_route.reset_pacer()

    def limited_main(self, strategies):
        main = FakeMain({s: [{"distance_m": 100 + s}] for s in strategies}, delay=0.03)
        stamps = []
        lock = threading.Lock()
        original = main.fetch_amap_driving_routes

        def limited(amap_key, origin, destination, strategy, waypoints):
            now = time.perf_counter()
            with lock:
                recent = [t for t in stamps if now - t < self.WINDOW_S]
                stamps.append(now)
                if len(recent) >= 3:
                    raise HTTPException(status_code=502, detail="高德路线接口返回失败：CUQPS_HAS_EXCEEDED_THE_LIMIT（10020）")
            return original(amap_key=amap_key, origin=origin, destination=destination, strategy=strategy, waypoints=waypoints)

        main.fetch_amap_driving_routes = limited
        main.stamps = stamps
        return main

    def test_four_strategies_all_come_back_under_a_three_per_second_limit(self):
        main = self.limited_main([10, 12, 19, 13])
        result = car_route.fast_options(main, request_for([10, 12, 19, 13]))
        self.assertEqual([o["strategy_value"] for o in result["options"]], [10, 12, 19, 13])
        self.assertEqual(result["timing"]["failed"], [])

    def test_six_strategies_go_out_in_two_batches(self):
        main = self.limited_main([10, 12, 19, 13, 2, 4])
        result = car_route.fast_options(main, request_for([10, 12, 19, 13, 2, 4]))
        self.assertEqual(len(result["options"]), 6)

    def test_a_strategy_that_keeps_failing_is_named_in_the_timing(self):
        main = FakeMain({10: [{"distance_m": 100}]}, failing=[13])
        result = car_route.fast_options(main, request_for([10, 13]))
        self.assertEqual([o["strategy_value"] for o in result["options"]], [10])
        self.assertEqual(len(result["timing"]["failed"]), 1)
        self.assertEqual(result["timing"]["failed"][0]["strategy"], 13)
        self.assertEqual(result["timing"]["failed"][0]["status"], 502)

    def test_two_requests_at_once_share_the_limit(self):
        # 页面分两批要方案：两个请求几乎同时到，合起来也不能超过每秒 3 个
        main = self.limited_main([10, 12, 19, 13])
        results = {}

        def call(name, strategies):
            results[name] = car_route.fast_options(main, request_for(strategies))

        first = threading.Thread(target=call, args=("first", [10, 12, 19]))
        second = threading.Thread(target=call, args=("second", [13]))
        first.start()
        second.start()
        first.join()
        second.join()
        self.assertEqual(len(results["first"]["options"]), 3)
        self.assertEqual(len(results["second"]["options"]), 1)
        self.assertEqual(results["first"]["timing"]["failed"] + results["second"]["timing"]["failed"], [])
        self.assertEqual(len(main.stamps), 4, "nothing had to be asked twice")


class FakeTile:
    """照着 main.py 的 DemTile 写：读一个点的海拔。记下同时有几个线程在读。"""

    reading = 0
    most_reading = 0
    count_lock = threading.Lock()

    def elevation_at(self, lng, lat):
        with FakeTile.count_lock:
            FakeTile.reading += 1
            FakeTile.most_reading = max(FakeTile.most_reading, FakeTile.reading)
        time.sleep(0.002)
        with FakeTile.count_lock:
            FakeTile.reading -= 1
        return int(lng) + int(lat)


def main_with_tiles():
    tile_class = type("DemTile", (FakeTile,), {})
    FakeTile.reading = 0
    FakeTile.most_reading = 0
    return SimpleNamespace(DemTile=tile_class)


class DemReadGuardTests(unittest.TestCase):
    # 线上实测（2026-11-17）：两个算路请求同时读同一份高程文件，底层库报
    # “IReadBlock failed … Not enough bytes in compressed block”，接口回 500。

    def read_from_threads(self, main, threads=6, reads=5):
        tile = main.DemTile()

        def work():
            for _ in range(reads):
                tile.elevation_at(106, 27)

        workers = [threading.Thread(target=work) for _ in range(threads)]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join()

    def test_unprotected_reads_do_overlap(self):
        # 对照：不加保护时这个假文件确实会被同时读，下面几条测试才有意义
        main = main_with_tiles()
        self.read_from_threads(main)
        self.assertGreater(FakeTile.most_reading, 1)

    def test_only_one_thread_reads_the_dem_at_a_time(self):
        main = main_with_tiles()
        self.assertTrue(car_route.protect_dem_reads(main))
        self.read_from_threads(main)
        self.assertEqual(FakeTile.most_reading, 1)

    def test_the_value_read_is_unchanged(self):
        main = main_with_tiles()
        car_route.protect_dem_reads(main)
        self.assertEqual(main.DemTile().elevation_at(106, 27), 133)
        self.assertEqual(main.DemTile().elevation_at(lng=104, lat=30), 134)

    def test_protecting_twice_wraps_once(self):
        main = main_with_tiles()
        car_route.protect_dem_reads(main)
        guarded = main.DemTile.elevation_at
        self.assertTrue(car_route.protect_dem_reads(main))
        self.assertIs(main.DemTile.elevation_at, guarded)

    def test_a_main_without_dem_tiles_is_left_alone(self):
        self.assertFalse(car_route.protect_dem_reads(SimpleNamespace()))

    def test_computing_a_route_turns_the_protection_on(self):
        main = FakeMain({10: [{"distance_m": 1000}]})
        main.DemTile = main_with_tiles().DemTile
        car_route.reset_pacer()
        car_route.fast_options(main, request_for([10]))
        self.read_from_threads(main)
        self.assertEqual(FakeTile.most_reading, 1)

    def test_the_service_turns_the_protection_on_when_it_starts(self):
        # 手机 App 的接口读的是同一份文件，不能等到第一个车机请求才保护
        import sys

        from fastapi import FastAPI
        from fastapi.testclient import TestClient

        main = main_with_tiles()
        had = sys.modules.get("app.main")
        package = sys.modules["app"]
        had_attr = package.__dict__.get("main")
        sys.modules["app.main"] = main
        package.main = main  # 真的 app/main.py 被别的测试导入过时，`from app import main` 取的是包上的这个属性
        try:
            app = FastAPI()
            app.include_router(car_route.router)
            with TestClient(app):
                pass
        finally:
            if had is None:
                sys.modules.pop("app.main", None)
            else:
                sys.modules["app.main"] = had
            if had_attr is None:
                package.__dict__.pop("main", None)
            else:
                package.main = had_attr
        self.read_from_threads(main)
        self.assertEqual(FakeTile.most_reading, 1)


class SlowBuildMain(FakeMain):
    """算高程要花一点时间，并记下同时有几个请求在算、各自什么时候算完。"""

    def __init__(self, routes_by_strategy, build_s=0.08, fail_build_for=()):
        super().__init__(routes_by_strategy)
        self.build_s = build_s
        self.fail_build_for = set(fail_build_for)
        self.building = 0
        self.most_building = 0
        self.finished = []

    def build_driving_options(self, routes, sample_interval_m, waypoints, ev_context):
        strategy = routes[0]["strategy_value"]
        with self.lock:
            self.building += 1
            self.most_building = max(self.most_building, self.building)
        time.sleep(self.build_s)
        with self.lock:
            self.building -= 1
            self.finished.append(strategy)
        if strategy in self.fail_build_for:
            raise ValueError("算不出来")
        return super().build_driving_options(routes, sample_interval_m, waypoints, ev_context)


class BuildQueueTests(unittest.TestCase):
    """算高程是纯算处理器的活，两个请求一起算各慢一倍（线上实测）。所以排队：先到这一步的先算完。"""

    def setUp(self):
        self._window = car_route.QPS_WINDOW_S
        car_route.QPS_WINDOW_S = 0.001
        car_route.reset_pacer()
        car_route.reset_build_queue()

    def tearDown(self):
        car_route.QPS_WINDOW_S = self._window
        car_route.reset_pacer()
        car_route.reset_build_queue()

    def run_together(self, main, strategies, gap_s=0.02):
        """每隔 gap_s 发一个只带一种策略的请求，返回 {策略: 结果或异常}。"""
        results = {}

        def call(strategy):
            try:
                results[strategy] = car_route.fast_options(main, request_for([strategy]))
            except Exception as error:  # noqa: BLE001
                results[strategy] = error

        threads = []
        for strategy in strategies:
            thread = threading.Thread(target=call, args=(strategy,))
            thread.start()
            threads.append(thread)
            time.sleep(gap_s)
        for thread in threads:
            thread.join()
        return results

    def test_only_one_request_computes_elevation_at_a_time(self):
        main = SlowBuildMain({10: [{"distance_m": 100}], 13: [{"distance_m": 130}]})
        self.run_together(main, [10, 13])
        self.assertEqual(main.most_building, 1)

    def test_whoever_reaches_the_elevation_stage_first_finishes_first(self):
        strategies = [10, 12, 13, 19, 2]
        main = SlowBuildMain({s: [{"distance_m": 100 + s}] for s in strategies})
        self.run_together(main, strategies)
        self.assertEqual(main.finished, strategies)

    def test_the_time_spent_waiting_in_line_is_reported(self):
        main = SlowBuildMain({10: [{"distance_m": 100}], 13: [{"distance_m": 130}]}, build_s=0.1)
        results = self.run_together(main, [10, 13])
        self.assertLess(results[10]["timing"]["wait_ms"], 30, "the first one does not wait")
        self.assertGreaterEqual(results[13]["timing"]["wait_ms"], 50, "the second waits for the first to finish")
        self.assertLess(results[13]["timing"]["build_ms"], 160, "waiting is not counted as computing")

    def test_a_failed_computation_lets_the_next_one_in(self):
        main = SlowBuildMain({10: [{"distance_m": 100}], 13: [{"distance_m": 130}]}, fail_build_for=[10])
        results = self.run_together(main, [10, 13])
        self.assertIsInstance(results[10], HTTPException)
        self.assertEqual(results[10].status_code, 400)
        self.assertEqual(len(results[13]["options"]), 1)

    def test_too_many_requests_at_once_are_told_to_come_back_later(self):
        limit = car_route.MAX_IN_FLIGHT
        strategies = list(range(1, limit + 3))
        # 算一个要 0.1 秒，14 个请求在 0.02 秒内到齐：第一个还没算完，后面的都已经来了
        main = SlowBuildMain({s: [{"distance_m": 100 + s}] for s in strategies}, build_s=0.1)
        results = self.run_together(main, strategies, gap_s=0.001)
        refused = [r for r in results.values() if isinstance(r, HTTPException)]
        served = [r for r in results.values() if isinstance(r, dict)]
        self.assertEqual(len(served), limit)
        self.assertEqual([r.status_code for r in refused], [503, 503])
        self.assertEqual(len(main.calls), limit, "a refused request does not spend a request to Amap")

    def test_after_the_rush_requests_are_served_again(self):
        limit = car_route.MAX_IN_FLIGHT
        strategies = list(range(1, limit + 3))
        main = SlowBuildMain({s: [{"distance_m": 100 + s}] for s in strategies}, build_s=0.01)
        self.run_together(main, strategies, gap_s=0.001)
        again = car_route.fast_options(main, request_for([1]))
        self.assertEqual(len(again["options"]), 1)

    def test_a_request_that_fails_at_amap_frees_its_place(self):
        main = SlowBuildMain({})
        for _ in range(car_route.MAX_IN_FLIGHT + 2):
            with self.assertRaises(HTTPException) as caught:
                car_route.fast_options(main, request_for([10]))
            self.assertEqual(caught.exception.status_code, 404)
