import tempfile
import unittest
from pathlib import Path

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
except Exception:
    TestClient = None


@unittest.skipIf(TestClient is None, "FastAPI TestClient 不可用")
class CarRoutesTests(unittest.TestCase):
    def setUp(self):
        from app import car_diag, car_link, car_routes

        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        car_link.set_car_link_store(car_link.CarLinkStore(Path(self.temp_dir.name) / "links.sqlite3"))
        self.addCleanup(car_link.set_car_link_store, None)
        car_diag.set_diag_store(car_diag.DiagStore(Path(self.temp_dir.name) / "diag"))
        self.addCleanup(car_diag.set_diag_store, None)
        app = FastAPI()
        app.include_router(car_routes.router)
        self.client = TestClient(app)

    def test_one_router_carries_every_car_endpoint(self):
        self.assertEqual(self.client.post("/api/car-link/redeem", json={"code": "123456"}).status_code, 404)
        self.assertEqual(self.client.post("/api/car/diag", content=b"[]").status_code, 400)
        self.assertEqual(self.client.post("/api/car/route-options", json=[1]).status_code, 422)
        self.assertEqual(self.client.get("/api/car/admin/state").status_code, 404)  # 开源版没有账号和管理页

    def test_short_address_redirects_to_the_car_page(self):
        response = self.client.get("/car", follow_redirects=False)

        self.assertIn(response.status_code, (302, 307))
        self.assertEqual(response.headers["location"], "/static/car/index.html")

    def test_short_address_keeps_the_query_string(self):
        response = self.client.get("/car?t=abc123&sim=2", follow_redirects=False)

        self.assertEqual(response.headers["location"], "/static/car/index.html?t=abc123&sim=2")


if __name__ == "__main__":
    unittest.main()
