import sys
import os
import types
import unittest
import json
import urllib.parse
from unittest import mock


class FakeBounds:
    left = 100
    bottom = 20
    right = 110
    top = 40


class FakeDataset:
    bounds = FakeBounds()
    res = (0.0008, 0.0008)
    height = 1201
    width = 1201
    nodata = -32768
    crs = None


fake_rasterio = types.ModuleType("rasterio")
fake_rasterio.io = types.SimpleNamespace(DatasetReader=object)
fake_rasterio.open = lambda _path: FakeDataset()
sys.modules["rasterio"] = fake_rasterio
os.environ["GC_SKIP_LOCAL_ENV"] = "1"

from app import main


class StaticRouteMapTests(unittest.TestCase):


    def test_static_route_map_returns_data_url_without_exposing_amap_url(self):
        points = [main.Point(lng=104.0 + index * 0.001, lat=30.0 + index * 0.0005) for index in range(120)]
        highlight_points = points[20:35]
        request = main.AmapStaticRouteMapRequest(
            points=points,
            origin=points[0],
            destination=points[-1],
            highlight_points=highlight_points,
            width=720,
            height=420,
        )
        captured = {}

        class FakeResponse:
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def read(self):
                return b"fake-png"

            def getheader(self, name, default=None):
                return "image/png" if name.lower() == "content-type" else default

        def fake_urlopen(req, timeout):
            captured["url"] = req.full_url
            captured["timeout"] = timeout
            return FakeResponse()

        with mock.patch.dict(main.os.environ, {"AMAP_WEB_SERVICE_KEY": "secret-key"}):
            with mock.patch.object(main.urllib.request, "urlopen", side_effect=fake_urlopen):
                result = main.amap_static_route_map(request)

        self.assertEqual(result["provider"], "amap-staticmap")
        self.assertEqual(result["point_count"], len(points))
        self.assertEqual(result["highlight_point_count"], len(highlight_points))
        self.assertEqual(result["image_data_url"], "data:image/png;base64,ZmFrZS1wbmc=")
        self.assertNotIn("secret-key", result["image_data_url"])
        self.assertIn("key=secret-key", captured["url"])
        self.assertIn("|", urllib.parse.urlparse(captured["url"]).query)
        self.assertNotIn("%7C", captured["url"])
        path_params = urllib.parse.parse_qs(urllib.parse.urlparse(captured["url"]).query)["paths"][0].split("|")
        self.assertEqual(len(path_params), 2)
        self.assertIn("0x145A66", path_params[0])
        self.assertIn("0xFF9F3F", path_params[1])
        self.assertLessEqual(path_params[0].count(";") + 1, main.STATIC_MAP_PATH_POINT_LIMIT)
        self.assertLessEqual(path_params[1].count(";") + 1, main.STATIC_MAP_PATH_POINT_LIMIT)

    def test_static_route_map_rejects_invalid_dimensions(self):
        with self.assertRaises(ValueError):
            main.AmapStaticRouteMapRequest(
                points=[main.Point(lng=104.0, lat=30.0), main.Point(lng=104.1, lat=30.1)],
                width=120,
                height=420,
            )

    def test_static_route_map_accepts_long_driving_polyline_and_thins_url(self):
        points = [main.Point(lng=104.0 - index * 0.0004, lat=30.0 - index * 0.0003) for index in range(2500)]
        request = main.AmapStaticRouteMapRequest(
            points=points,
            origin=points[0],
            destination=points[-1],
            width=720,
            height=420,
        )
        captured = {}

        class FakeResponse:
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def read(self):
                return b"fake-png"

            def getheader(self, name, default=None):
                return "image/png" if name.lower() == "content-type" else default

        def fake_urlopen(req, timeout):
            captured["url"] = req.full_url
            return FakeResponse()

        with mock.patch.dict(main.os.environ, {"AMAP_WEB_SERVICE_KEY": "secret-key"}):
            with mock.patch.object(main.urllib.request, "urlopen", side_effect=fake_urlopen):
                result = main.amap_static_route_map(request)

        self.assertEqual(result["point_count"], len(points))
        params = urllib.parse.parse_qs(urllib.parse.urlparse(captured["url"]).query)
        self.assertIn("paths", params)
        path_params = params["paths"][0].split("|")
        self.assertEqual(len(path_params), 1)
        self.assertIn("0x145A66", path_params[0])
        self.assertLessEqual(path_params[0].count(";") + 1, main.STATIC_MAP_PATH_POINT_LIMIT)

    def test_static_route_map_can_return_clean_base_map_without_server_overlays(self):
        points = [main.Point(lng=104.0, lat=30.0), main.Point(lng=104.1, lat=30.1)]
        request = main.AmapStaticRouteMapRequest(
            points=points,
            origin=points[0],
            destination=points[-1],
            highlight_points=points,
            draw_route=False,
            draw_markers=False,
            draw_highlight=False,
            width=720,
            height=420,
        )
        captured = {}

        class FakeResponse:
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def read(self):
                return b"fake-png"

            def getheader(self, name, default=None):
                return "image/png" if name.lower() == "content-type" else default

        def fake_urlopen(req, timeout):
            captured["url"] = req.full_url
            return FakeResponse()

        with mock.patch.dict(main.os.environ, {"AMAP_WEB_SERVICE_KEY": "secret-key"}):
            with mock.patch.object(main.urllib.request, "urlopen", side_effect=fake_urlopen):
                result = main.amap_static_route_map(request)

        self.assertEqual(result["point_count"], len(points))
        self.assertEqual(result["highlight_point_count"], len(points))
        params = urllib.parse.parse_qs(urllib.parse.urlparse(captured["url"]).query)
        self.assertNotIn("paths", params)
        self.assertNotIn("markers", params)

    def test_static_map_view_uses_bounds_center_and_conservative_zoom_for_long_routes(self):
        clustered_points = [main.Point(lng=104.05, lat=30.56) for _index in range(40)]
        points = clustered_points + [main.Point(lng=100.16, lat=25.69)]
        request = main.AmapStaticRouteMapRequest(points=points, width=720, height=420)

        view = main.build_static_map_view(request)

        self.assertAlmostEqual(view["center"]["lng"], (100.16 + 104.05) / 2, places=3)
        self.assertAlmostEqual(view["center"]["lat"], (25.69 + 30.56) / 2, places=3)
        self.assertLessEqual(view["zoom"], 6)

    def test_static_map_normalizes_wgs84_points_for_amap_alignment(self):
        request = main.AmapStaticRouteMapRequest(
            points=[main.Point(lng=104.057378, lat=30.59595), main.Point(lng=104.157378, lat=30.69595)],
            coord="wgs84",
            width=720,
            height=720,
        )

        normalized = main.normalize_static_map_request(request)
        view = main.build_static_map_view(normalized)

        self.assertEqual(normalized.coord, "gcj02")
        self.assertGreater(abs(normalized.points[0].lng - request.points[0].lng), 0.001)
        self.assertGreater(abs(normalized.points[0].lat - request.points[0].lat), 0.001)
        self.assertEqual(view["coord"], "gcj02")


class DrivingProfileDiagnosticsTests(unittest.TestCase):
    def test_driving_request_accepts_up_to_five_waypoints(self):
        request = main.AmapDrivingProfileRequest(
            origin=main.Point(lng=104.0, lat=30.0),
            destination=main.Point(lng=100.16, lat=25.69),
            waypoints=[
                main.Point(lng=103.5, lat=29.9),
                main.Point(lng=102.5, lat=28.8),
                main.Point(lng=101.5, lat=27.7),
                main.Point(lng=100.8, lat=26.6),
                main.Point(lng=100.3, lat=25.9),
            ],
        )

        self.assertEqual(len(request.waypoints), 5)

        with self.assertRaises(ValueError):
            main.AmapDrivingProfileRequest(
                origin=main.Point(lng=104.0, lat=30.0),
                destination=main.Point(lng=100.16, lat=25.69),
                waypoints=[main.Point(lng=104.0 + index * 0.01, lat=30.0) for index in range(6)],
            )

    def test_fetch_amap_driving_routes_sends_waypoints_parameter(self):
        captured = {}

        class FakeResponse:
            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

            def read(self):
                return json.dumps(
                    {
                        "status": "1",
                        "route": {
                            "paths": [
                                {
                                    "distance": "1200",
                                    "duration": "300",
                                    "steps": [{"polyline": "104.0,30.0;103.8,29.8;100.16,25.69"}],
                                }
                            ]
                        },
                    }
                ).encode("utf-8")

        def fake_urlopen(req, timeout):
            captured["url"] = req.full_url
            captured["timeout"] = timeout
            return FakeResponse()

        with mock.patch.object(main.urllib.request, "urlopen", side_effect=fake_urlopen):
            routes = main.fetch_amap_driving_routes(
                amap_key="secret-key",
                origin=main.Point(lng=104.0, lat=30.0),
                destination=main.Point(lng=100.16, lat=25.69),
                strategy=10,
                waypoints=[main.Point(lng=103.5, lat=29.9), main.Point(lng=102.5, lat=28.8)],
            )

        self.assertEqual(len(routes), 1)
        params = urllib.parse.parse_qs(urllib.parse.urlparse(captured["url"]).query)
        self.assertEqual(params["waypoints"][0], "103.5,29.9;102.5,28.8")
        self.assertEqual(params["strategy"][0], "10")

    def test_parse_amap_route_steps_retains_metadata_and_marks_named_tunnel(self):
        points, steps, tunnel_segments = main.parse_amap_route_steps(
            [
                {
                    "road": "普通道路",
                    "instruction": "沿普通道路行驶",
                    "assistant_action": "进入隧道",
                    "polyline": "104.0000,30.0000;104.0050,30.0000",
                },
                {
                    "road": "龙泉山隧道",
                    "instruction": "沿龙泉山隧道行驶",
                    "polyline": "104.0050,30.0000;104.0150,30.0000",
                },
                {
                    "road": "出口道路",
                    "instruction": "驶出隧道后继续行驶",
                    "polyline": "104.0150,30.0000;104.0200,30.0000",
                },
            ]
        )

        self.assertEqual(len(points), 4)
        self.assertEqual(len(steps), 3)
        self.assertEqual(steps[1]["road"], "龙泉山隧道")
        self.assertTrue(steps[1]["is_tunnel"])
        self.assertFalse(steps[2]["is_tunnel"])
        self.assertEqual(steps[1]["tunnel_confidence"], "high")
        self.assertEqual(tunnel_segments[0]["name"], "龙泉山隧道")
        self.assertEqual(tunnel_segments[0]["confidence"], "high")
        self.assertEqual(tunnel_segments[0]["end_distance_m"], steps[1]["end_distance_m"])
        self.assertGreater(tunnel_segments[0]["end_distance_m"], tunnel_segments[0]["start_distance_m"])

    def test_assistant_enter_tunnel_action_does_not_mark_unnamed_following_step(self):
        _points, steps, tunnel_segments = main.parse_amap_route_steps(
            [
                {
                    "road": "入口连接道",
                    "assistant_action": "进入隧道",
                    "polyline": "104.0000,30.0000;104.0050,30.0000",
                },
                {
                    "road": "无名道路",
                    "instruction": "继续直行",
                    "polyline": "104.0050,30.0000;104.0150,30.0000",
                },
            ]
        )

        self.assertFalse(steps[0]["is_tunnel"])
        self.assertFalse(steps[1]["is_tunnel"])
        self.assertEqual(tunnel_segments, [])

    def test_build_route_profile_exposes_polyline_distance_gap(self):
        points = [
            main.Point(lng=104.0, lat=30.0),
            main.Point(lng=104.03, lat=30.0),
            main.Point(lng=104.06, lat=30.0),
        ]

        with mock.patch.object(main.store, "elevation_at", return_value=500):
            profile = main.build_route_profile(
                {
                    "points": points,
                    "distance_m": 4500,
                    "duration_s": 600,
                },
                sample_interval_m=1000,
            )

        route = profile["route"]
        self.assertGreater(route["polyline_distance_m"], 5000)
        self.assertGreater(route["distance_gap_ratio"], 0.1)
        self.assertGreater(profile["summary"]["distance_m"], 5000)

    def test_build_route_profile_honors_dense_sampling_for_very_long_mobile_routes(self):
        points = [main.Point(lng=104.0 - index * 0.002, lat=30.0 - index * 0.0025) for index in range(1800)]

        with mock.patch.object(main.store, "elevation_at", return_value=500):
            profile = main.build_route_profile(
                {
                    "points": points,
                    "distance_m": main.route_polyline_distance_m(points),
                    "duration_s": 36000,
                },
                sample_interval_m=100,
            )

        self.assertEqual(profile["sample_interval_m_requested"], 100)
        self.assertFalse(profile["sample_interval_adjusted"])
        self.assertEqual(profile["sample_interval_m_effective"], 100)
        self.assertGreater(len(profile["samples"]), main.MAX_MOBILE_ROUTE_PROFILE_SAMPLES)

    def test_build_route_profile_thins_large_route_polyline_for_mobile_response(self):
        points = [main.Point(lng=104.0 - index * 0.0004, lat=30.0 - index * 0.0003) for index in range(2600)]

        with mock.patch.object(main.store, "elevation_at", return_value=500):
            profile = main.build_route_profile(
                {
                    "points": points,
                    "distance_m": main.route_polyline_distance_m(points),
                    "duration_s": 18000,
                },
                sample_interval_m=500,
            )

        route = profile["route"]
        self.assertEqual(route["point_count"], len(points))
        self.assertLessEqual(len(route["points"]), main.MAX_MOBILE_ROUTE_POLYLINE_POINTS)
        self.assertEqual(route["returned_point_count"], len(route["points"]))
        self.assertEqual(route["points"][0], {"longitude": points[0].lng, "latitude": points[0].lat})
        self.assertEqual(route["points"][-1], {"longitude": points[-1].lng, "latitude": points[-1].lat})


class ReverseGeocodeTests(unittest.TestCase):
    def test_reverse_geocode_returns_user_friendly_place_without_exposing_key(self):
        captured = {}

        def fake_fetch(url, params, context):
            captured["url"] = url
            captured["params"] = params
            captured["context"] = context
            return {
                "status": "1",
                "regeocode": {
                    "formatted_address": "云南省大理白族自治州大理市大理古城",
                    "addressComponent": {
                        "province": "云南省",
                        "city": "大理白族自治州",
                        "district": "大理市",
                        "township": [],
                    },
                    "pois": [
                        {
                            "name": "大理古城",
                            "address": "复兴路",
                        }
                    ],
                },
            }

        with mock.patch.dict(main.os.environ, {"AMAP_WEB_SERVICE_KEY": "secret-key"}):
            with mock.patch.object(main, "fetch_amap_json", side_effect=fake_fetch):
                result = main.reverse_geocode(main.ReverseGeocodeQuery(lng=100.165, lat=25.692))

        self.assertEqual(result["provider"], "amap")
        self.assertEqual(result["name"], "大理古城")
        self.assertEqual(result["district"], "云南省大理白族自治州大理市")
        self.assertEqual(result["address"], "云南省大理白族自治州大理市大理古城")
        self.assertEqual(result["location"], {"lng": 100.165, "lat": 25.692})
        self.assertNotIn("secret-key", str(result))
        self.assertEqual(captured["params"]["location"], "100.165,25.692")
        self.assertEqual(captured["params"]["extensions"], "all")

    def test_reverse_geocode_converts_wgs84_to_gcj02_for_amap(self):
        captured = {}

        def fake_fetch(url, params, context):
            captured["params"] = params
            return {
                "status": "1",
                "regeocode": {
                    "formatted_address": "四川省成都市武侯区南城都汇汇尚园",
                    "addressComponent": {
                        "province": "四川省",
                        "city": "成都市",
                        "district": "武侯区",
                        "township": "",
                    },
                    "pois": [{"name": "南城都汇汇尚园", "address": "和硕东街128号"}],
                },
            }

        with mock.patch.dict(main.os.environ, {"AMAP_WEB_SERVICE_KEY": "secret-key"}):
            with mock.patch.object(main, "wgs84_to_gcj02", return_value=(104.057378, 30.59595)):
                with mock.patch.object(main, "fetch_amap_json", side_effect=fake_fetch):
                    result = main.reverse_geocode(main.ReverseGeocodeQuery(lng=104.055, lat=30.594, coord="wgs84"))

        self.assertEqual(captured["params"]["location"], "104.057378,30.59595")
        self.assertEqual(result["location"], {"lng": 104.057378, "lat": 30.59595})
        self.assertEqual(result["input"], {"lng": 104.055, "lat": 30.594, "coord": "wgs84"})
        self.assertEqual(result["coord"], "gcj02")

    def test_reverse_geocode_rejects_invalid_coordinate(self):
        with self.assertRaises(ValueError):
            main.ReverseGeocodeQuery(lng=181, lat=30)


class DrivingOptionsTests(unittest.TestCase):
    def make_route(self, distance, duration, end_lng):
        return {
            "distance_m": distance,
            "duration_s": duration,
            "points": [main.Point(lng=104.0, lat=30.0), main.Point(lng=end_lng, lat=30.01)],
        }

    def fake_profile(self, route, sample_interval_m, waypoints=None):
        return {
            "summary": {"distance_m": route["distance_m"], "total_ascent_m": 0},
            "route": {
                "duration_s": route["duration_s"],
                "distance_m": route["distance_m"],
                "points": [{"longitude": point.lng, "latitude": point.lat} for point in route["points"]],
            },
            "analysis": {"difficulty_label": "轻松", "reasons": []},
            "sample_interval_m": sample_interval_m,
        }

    def test_driving_options_fetches_multiple_strategies_and_dedupes(self):
        origin = main.Point(lng=104.0, lat=30.0)
        destination = main.Point(lng=104.2, lat=30.2)
        route_a = self.make_route(1200, 300, 104.01)
        route_b = self.make_route(1500, 320, 104.02)
        route_c = self.make_route(2100, 450, 104.03)
        calls = []

        def fake_fetch(amap_key, origin, destination, strategy, waypoints=None):
            calls.append(strategy)
            return {
                10: [route_a],
                12: [route_a, route_b],
                13: [route_c],
            }[strategy]

        request = main.AmapDrivingProfileRequest(
            origin=origin,
            destination=destination,
            strategy=10,
            strategies=[10, 12, 13],
            sample_interval_m=500,
        )
        with mock.patch.object(main, "get_amap_key", return_value="secret-key"):
            with mock.patch.object(main, "fetch_amap_driving_routes", side_effect=fake_fetch):
                with mock.patch.object(main, "build_route_profile", side_effect=self.fake_profile):
                    result = main.amap_driving_options(request)

        self.assertEqual(calls, [10, 12, 13])
        self.assertEqual([option["summary"]["distance_m"] for option in result["options"]], [1200, 1500, 2100])
        self.assertEqual([option["strategy_value"] for option in result["options"]], [10, 12, 13])
        self.assertEqual([option["strategy_label"] for option in result["options"]], ["高德推荐", "躲避拥堵", "不走高速"])
        self.assertNotIn("secret-key", str(result))

    def test_driving_options_keeps_single_strategy_request_compatible(self):
        origin = main.Point(lng=104.0, lat=30.0)
        destination = main.Point(lng=104.2, lat=30.2)
        route = self.make_route(1500, 320, 104.02)
        calls = []

        def fake_fetch(amap_key, origin, destination, strategy, waypoints=None):
            calls.append(strategy)
            return [route]

        request = main.AmapDrivingProfileRequest(origin=origin, destination=destination, strategy=12, sample_interval_m=500)
        with mock.patch.object(main, "get_amap_key", return_value="secret-key"):
            with mock.patch.object(main, "fetch_amap_driving_routes", side_effect=fake_fetch):
                with mock.patch.object(main, "build_route_profile", side_effect=self.fake_profile):
                    result = main.amap_driving_options(request)

        self.assertEqual(calls, [12])
        self.assertEqual(len(result["options"]), 1)
        self.assertEqual(result["options"][0]["strategy_value"], 12)
        self.assertEqual(result["options"][0]["strategy_label"], "躲避拥堵")
