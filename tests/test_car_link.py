import tempfile
import unittest
from pathlib import Path

from app import car_link
from app.car_link import CarLinkBusy, CarLinkError, CarLinkNotFound, CarLinkStore


PAYLOAD = {
    "origin": {"name": "天府广场", "district": "四川省成都市青羊区", "address": "", "lng": 104.065861, "lat": 30.657401},
    "destination": {"name": "青城山景区", "district": "四川省成都市都江堰市", "address": "", "lng": 103.571, "lat": 30.899},
}


class Clock:
    def __init__(self, value=1_000_000.0):
        self.value = value

    def __call__(self):
        return self.value


class CarLinkStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.clock = Clock()
        self.store = CarLinkStore(Path(self.temp_dir.name) / "car_links.sqlite3", now=self.clock)

    def test_create_returns_six_digit_code_and_redeem_returns_payload(self):
        created = self.store.create(PAYLOAD)

        self.assertRegex(created["code"], r"^\d{6}$")
        self.assertEqual(created["expires_in_s"], car_link.CODE_TTL_S)
        self.assertEqual(self.store.redeem(created["code"]), PAYLOAD)

    def test_code_works_only_once(self):
        code = self.store.create(PAYLOAD)["code"]
        self.store.redeem(code)

        with self.assertRaisesRegex(CarLinkNotFound, "不存在或已过期"):
            self.store.redeem(code)

    def test_code_expires_after_ttl(self):
        code = self.store.create(PAYLOAD)["code"]
        self.clock.value += car_link.CODE_TTL_S + 1

        with self.assertRaises(CarLinkNotFound):
            self.store.redeem(code)

    def test_code_still_valid_just_before_ttl(self):
        code = self.store.create(PAYLOAD)["code"]
        self.clock.value += car_link.CODE_TTL_S - 1

        self.assertEqual(self.store.redeem(code), PAYLOAD)

    def test_redeem_accepts_spaces_and_rejects_wrong_length(self):
        code = self.store.create(PAYLOAD)["code"]

        self.assertEqual(self.store.redeem(f" {code[:3]} {code[3:]} "), PAYLOAD)
        for bad in ["", "12345", "1234567", "abcdef"]:
            with self.assertRaisesRegex(CarLinkError, "6 位数字"):
                self.store.redeem(bad)

    def test_wrong_guesses_are_throttled_then_recover(self):
        code = self.store.create(PAYLOAD)["code"]
        wrong = "000000" if code != "000000" else "111111"
        for _ in range(car_link.MAX_FAILED_REDEEMS_PER_MINUTE):
            with self.assertRaises(CarLinkNotFound):
                self.store.redeem(wrong)

        with self.assertRaisesRegex(CarLinkBusy, "一分钟后"):
            self.store.redeem(code)

        self.clock.value += 61
        self.assertEqual(self.store.redeem(code), PAYLOAD)

    def test_expired_codes_are_purged_on_create(self):
        self.store.create(PAYLOAD)
        self.clock.value += car_link.CODE_TTL_S + 1
        self.store.create(PAYLOAD)

        connection = self.store._connect()
        try:
            count = connection.execute("SELECT COUNT(*) FROM car_links").fetchone()[0]
        finally:
            connection.close()
        self.assertEqual(count, 1)

    def test_active_code_limit(self):
        original = car_link.MAX_ACTIVE_CODES
        car_link.MAX_ACTIVE_CODES = 3
        self.addCleanup(setattr, car_link, "MAX_ACTIVE_CODES", original)
        for _ in range(3):
            self.store.create(PAYLOAD)

        with self.assertRaises(CarLinkBusy):
            self.store.create(PAYLOAD)

    def test_codes_survive_a_new_store_instance(self):
        code = self.store.create(PAYLOAD)["code"]
        other = CarLinkStore(self.store.db_path, now=self.clock)

        self.assertEqual(other.redeem(code), PAYLOAD)


try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
except Exception:  # 本机环境没有 FastAPI/httpx 时只跑上面的存储测试
    TestClient = None


@unittest.skipIf(TestClient is None, "FastAPI TestClient 不可用")
class CarLinkApiTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        car_link.set_car_link_store(CarLinkStore(Path(self.temp_dir.name) / "car_links.sqlite3"))
        self.addCleanup(car_link.set_car_link_store, None)
        app = FastAPI()
        app.include_router(car_link.router)
        self.client = TestClient(app)

    def test_phone_creates_code_and_car_redeems_it(self):
        created = self.client.post("/api/car-link", json=PAYLOAD)
        self.assertEqual(created.status_code, 200)
        code = created.json()["code"]

        redeemed = self.client.post("/api/car-link/redeem", json={"code": code})

        self.assertEqual(redeemed.status_code, 200)
        body = redeemed.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["origin"], PAYLOAD["origin"])
        self.assertEqual(body["destination"], PAYLOAD["destination"])

    def test_waypoints_travel_with_the_code_in_order(self):
        stops = [
            {"name": "郫都服务区", "district": "", "address": "", "lng": 103.9, "lat": 30.8},
            {"name": "都江堰景区", "district": "", "address": "", "lng": 103.61, "lat": 31.0},
        ]
        code = self.client.post("/api/car-link", json={**PAYLOAD, "waypoints": stops}).json()["code"]

        body = self.client.post("/api/car-link/redeem", json={"code": code}).json()

        self.assertEqual(body["waypoints"], stops)

    def test_code_without_waypoints_redeems_with_an_empty_list(self):
        code = self.client.post("/api/car-link", json=PAYLOAD).json()["code"]

        self.assertEqual(self.client.post("/api/car-link/redeem", json={"code": code}).json()["waypoints"], [])

    def test_the_route_chosen_on_the_phone_travels_with_the_code(self):
        pick = {"distance_m": 275546, "duration_s": 12806, "strategy_value": 10}
        code = self.client.post("/api/car-link", json={**PAYLOAD, "pick": pick}).json()["code"]
        body = self.client.post("/api/car-link/redeem", json={"code": code}).json()
        self.assertEqual(body["pick"], pick)

    def test_code_without_a_chosen_route_has_no_pick(self):
        code = self.client.post("/api/car-link", json=PAYLOAD).json()["code"]
        self.assertIsNone(self.client.post("/api/car-link/redeem", json={"code": code}).json().get("pick"))

    def test_a_nonsense_chosen_route_is_rejected(self):
        for pick in ({"distance_m": -5}, {"distance_m": "很远"}, {"duration_s": 100}, {"distance_m": 9e9}):
            self.assertEqual(self.client.post("/api/car-link", json={**PAYLOAD, "pick": pick}).status_code, 422, pick)

    def test_more_than_five_waypoints_are_rejected(self):
        stops = [{"name": "点%d" % index, "lng": 104.0, "lat": 30.0 + index * 0.01} for index in range(6)]

        self.assertEqual(self.client.post("/api/car-link", json={**PAYLOAD, "waypoints": stops}).status_code, 422)

    def test_unknown_code_is_404_with_chinese_message(self):
        response = self.client.post("/api/car-link/redeem", json={"code": "123456"})

        self.assertEqual(response.status_code, 404)
        self.assertIn("重新生成", response.json()["detail"])

    def test_bad_code_format_is_400(self):
        response = self.client.post("/api/car-link/redeem", json={"code": "12ab"})

        self.assertEqual(response.status_code, 400)

    def test_out_of_range_coordinates_are_rejected(self):
        bad = {"origin": {**PAYLOAD["origin"], "lng": 500}, "destination": PAYLOAD["destination"]}

        self.assertEqual(self.client.post("/api/car-link", json=bad).status_code, 422)

    def test_overlong_name_is_rejected(self):
        bad = {"origin": {**PAYLOAD["origin"], "name": "长" * 200}, "destination": PAYLOAD["destination"]}

        self.assertEqual(self.client.post("/api/car-link", json=bad).status_code, 422)


if __name__ == "__main__":
    unittest.main()
