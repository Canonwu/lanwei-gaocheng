import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from pydantic import BaseModel, Field

from app import car_amap, car_diag, car_link, car_route, car_routes


class FakeQuery(BaseModel):
    keyword: str
    lng: float = None
    lat: float = None
    limit: int = Field(default=8, ge=1, le=20)


class FakeRegeo(BaseModel):
    lng: float = Field(ge=-180, le=180)
    lat: float = Field(ge=-90, le=90)
    coord: str = "gcj02"


class FakeMap(BaseModel):
    points: list
    width: int = 720
    height: int = 420


def fake_main():
    calls = []

    def place_suggestions(query):
        calls.append(("search", query.keyword, query.limit))
        if query.keyword == "没有":
            raise HTTPException(status_code=404, detail="没有找到可用地点")
        return {"suggestions": [{"name": query.keyword}]}

    def reverse_geocode(query):
        calls.append(("regeo", query.lng, query.lat, query.coord))
        return {"name": "天府广场"}

    def amap_static_route_map(request):
        calls.append(("map", request.width))
        return {"image_data_url": "data:image/png;base64,AA", "map_view": {}}

    return SimpleNamespace(
        PlaceSuggestionsQuery=FakeQuery,
        ReverseGeocodeQuery=FakeRegeo,
        AmapStaticRouteMapRequest=FakeMap,
        place_suggestions=place_suggestions,
        reverse_geocode=reverse_geocode,
        amap_static_route_map=amap_static_route_map,
        calls=calls,
    )


class CarAmapTests(unittest.TestCase):
    def setUp(self):
        self.main = fake_main()
        car_amap.set_main(self.main)
        self.addCleanup(car_amap.set_main, None)
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        car_amap.set_search_cache(car_amap.SearchCache(Path(self.temp_dir.name) / "cache.sqlite3"))
        self.addCleanup(car_amap.set_search_cache, None)
        app = FastAPI()
        app.include_router(car_amap.router)
        self.client = TestClient(app)

    def test_search_passes_the_query_through(self):
        body = self.client.get("/api/car/place-suggestions", params={"keyword": "天府广场", "limit": 8, "lng": 104.0, "lat": 30.6}).json()
        self.assertEqual(body, {"suggestions": [{"name": "天府广场"}]})
        self.assertEqual(self.main.calls, [("search", "天府广场", 8)])

    def test_search_not_found_keeps_its_404(self):
        response = self.client.get("/api/car/place-suggestions", params={"keyword": "没有"})
        self.assertEqual(response.status_code, 404)
        self.assertEqual(response.json()["detail"], "没有找到可用地点")

    def test_bad_query_is_422(self):
        self.assertEqual(self.client.get("/api/car/place-suggestions", params={"keyword": "x", "limit": 99}).status_code, 422)
        self.assertEqual(self.client.get("/api/car/reverse-geocode", params={"lng": 999, "lat": 1}).status_code, 422)

    def test_reverse_geocode_passes_the_coordinate_system(self):
        self.client.get("/api/car/reverse-geocode", params={"lng": 104.0, "lat": 30.6, "coord": "wgs84"})
        self.assertEqual(self.main.calls, [("regeo", 104.0, 30.6, "wgs84")])

    def test_static_map(self):
        body = self.client.post("/api/car/static-map", json={"points": [[1, 2], [3, 4]], "width": 540}).json()
        self.assertTrue(body["image_data_url"].startswith("data:image/"))
        self.assertEqual(self.main.calls, [("map", 540)])

    def test_static_map_body_must_be_an_object(self):
        self.assertEqual(self.client.post("/api/car/static-map", json=[1]).status_code, 422)


class Clock:
    def __init__(self):
        self.value = 1_800_000_000.0

    def __call__(self):
        return self.value


class SearchCacheTests(unittest.TestCase):
    """搜索地点的结果在服务器上存 7 天：同一个城市里同样的关键词，不再问高德（每月只有 5000 次搜索额度）。"""

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.clock = Clock()
        self.main = fake_main()
        car_amap.set_main(self.main)
        self.addCleanup(car_amap.set_main, None)
        self.cache = car_amap.SearchCache(Path(self.temp_dir.name) / "cache.sqlite3", now=self.clock)
        car_amap.set_search_cache(self.cache)
        self.addCleanup(car_amap.set_search_cache, None)
        app = FastAPI()
        app.include_router(car_amap.router)
        self.client = TestClient(app)

    def search(self, keyword, lng=104.06, lat=30.65, limit=8):
        return self.client.get("/api/car/place-suggestions", params={"keyword": keyword, "lng": lng, "lat": lat, "limit": limit})

    def asked(self):
        return [call for call in self.main.calls if call[0] == "search"]

    def test_the_same_search_is_answered_from_the_cache(self):
        first = self.search("成都东站").json()
        second = self.search("成都东站").json()
        self.assertEqual(first, second)
        self.assertEqual(len(self.asked()), 1)

    def test_spaces_and_letter_case_do_not_matter(self):
        self.search("KFC 春熙路")
        self.search(" kfc  春熙路 ")
        self.assertEqual(len(self.asked()), 1)

    def test_nearby_positions_share_the_cache_but_another_city_does_not(self):
        self.search("火车站", lng=104.061, lat=30.651)
        self.search("火车站", lng=104.069, lat=30.654)  # 同一个城区，几百米外
        self.assertEqual(len(self.asked()), 1)
        self.search("火车站", lng=106.55, lat=29.56)  # 重庆
        self.assertEqual(len(self.asked()), 2)

    def test_without_a_position_is_its_own_entry(self):
        self.client.get("/api/car/place-suggestions", params={"keyword": "火车站"})
        self.client.get("/api/car/place-suggestions", params={"keyword": "火车站"})
        self.search("火车站")
        self.assertEqual(len(self.asked()), 2)

    def test_a_different_limit_is_a_different_entry(self):
        self.search("天府广场", limit=8)
        self.search("天府广场", limit=5)
        self.assertEqual(len(self.asked()), 2)

    def test_results_expire_after_seven_days(self):
        self.search("天府广场")
        self.clock.value += 7 * 86400 - 60
        self.search("天府广场")
        self.assertEqual(len(self.asked()), 1)
        self.clock.value += 120
        self.search("天府广场")
        self.assertEqual(len(self.asked()), 2)

    def test_nothing_found_is_remembered_for_a_day(self):
        first = self.search("没有")
        second = self.search("没有")
        self.assertEqual((first.status_code, second.status_code), (404, 404))
        self.assertEqual(second.json()["detail"], "没有找到可用地点")
        self.assertEqual(len(self.asked()), 1)
        self.clock.value += 86400 + 1
        self.search("没有")
        self.assertEqual(len(self.asked()), 2)

    def test_errors_are_not_remembered(self):
        calls = []

        def broken(query):
            calls.append(1)
            raise HTTPException(status_code=502, detail="高德出错")

        self.main.place_suggestions = broken
        self.assertEqual(self.search("天府广场").status_code, 502)
        self.assertEqual(self.search("天府广场").status_code, 502)
        self.assertEqual(len(calls), 2)

    def test_hits_and_misses_are_counted_per_day(self):
        self.search("天府广场")
        self.search("天府广场")
        self.search("春熙路")
        self.assertEqual(self.cache.stats()["today"], {"hits": 1, "misses": 2})

    def test_the_cache_stays_small(self):
        cache = car_amap.SearchCache(Path(self.temp_dir.name) / "small.sqlite3", now=self.clock, max_entries=5)
        for i in range(12):
            cache.put("k%d" % i, 200, {"suggestions": []})
            self.clock.value += 1
        self.assertLessEqual(cache.size(), 5)
        self.assertIsNotNone(cache.get("k11"), "the newest stay")
        self.assertIsNone(cache.get("k0"), "the oldest go")

    def test_a_broken_cache_never_breaks_search(self):
        broken = car_amap.SearchCache(Path(self.temp_dir.name) / "x.sqlite3", now=self.clock)
        broken.db_path = Path(self.temp_dir.name) / "no" / "such" / "dir" / "x.sqlite3"
        car_amap.set_search_cache(broken)
        self.assertEqual(self.search("天府广场").status_code, 200)
        self.assertEqual(self.search("天府广场").status_code, 200)
        self.assertEqual(len(self.asked()), 2)


class OpenRoutesTests(unittest.TestCase):
    """开源版没有登录：汇总路由里的车机接口都不用登录就能用。"""

    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        root = Path(self.temp_dir.name)
        car_link.set_car_link_store(car_link.CarLinkStore(root / "links.sqlite3"))
        self.addCleanup(car_link.set_car_link_store, None)
        car_diag.set_diag_store(car_diag.DiagStore(root / "diag"))
        self.addCleanup(car_diag.set_diag_store, None)
        car_amap.set_main(fake_main())
        self.addCleanup(car_amap.set_main, None)
        car_amap.set_search_cache(car_amap.SearchCache(root / "cache.sqlite3"))
        self.addCleanup(car_amap.set_search_cache, None)
        car_route.set_options_provider(lambda payload: {"options": []})
        self.addCleanup(car_route.set_options_provider, None)
        app = FastAPI()
        app.include_router(car_routes.router)
        self.client = TestClient(app)

    def requests(self):
        return {
            "route": lambda: self.client.post("/api/car/route-options", json={"origin": {}}),
            "search": lambda: self.client.get("/api/car/place-suggestions", params={"keyword": "a"}),
            "regeo": lambda: self.client.get("/api/car/reverse-geocode", params={"lng": 1, "lat": 1}),
            "map": lambda: self.client.post("/api/car/static-map", json={"points": [1, 2]}),
            "link": lambda: self.client.post("/api/car-link/redeem", json={"code": "123456"}),
            "diag": lambda: self.client.post("/api/car/diag", content=b"[]"),
        }

    def test_everything_works_without_login(self):
        for name, call in self.requests().items():
            self.assertNotEqual(call().status_code, 401, name)

    def test_there_are_no_login_endpoints(self):
        self.assertEqual(self.client.post("/api/car/auth/sms/send", json={"phone": "13812345678"}).status_code, 404)
        self.assertEqual(self.client.get("/api/car/auth/me").status_code, 404)
        self.assertIn(self.client.get("/car", follow_redirects=False).status_code, (302, 307))


if __name__ == "__main__":
    unittest.main()
