import json
import tempfile
import unittest
from pathlib import Path

from app import car_diag
from app.car_diag import DiagBusy, DiagError, DiagStore, DiagTooLarge


class Clock:
    def __init__(self, value=1_700_000_000.0):
        self.value = value

    def __call__(self):
        return self.value


def body(**extra):
    payload = {"version": "car-0.5.0", "events": [{"t": 1, "type": "follow-start"}]}
    payload.update(extra)
    return json.dumps(payload, ensure_ascii=False).encode("utf-8")


class DiagStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.dir = Path(self.temp_dir.name) / "car-diag"
        self.clock = Clock()
        self.store = DiagStore(self.dir, now=self.clock)

    def test_save_returns_a_six_digit_ticket_and_keeps_the_log(self):
        saved = self.store.save(body(note="长途"), "1.1.1.1")

        self.assertRegex(saved["ticket"], r"^\d{6}$")
        stored = self.store.find(saved["ticket"])
        self.assertIsNotNone(stored)
        self.assertEqual(json.loads(stored.read_text(encoding="utf-8"))["note"], "长途")

    def test_unknown_ticket_is_not_found(self):
        self.assertIsNone(self.store.find("000000"))

    def test_log_over_the_size_limit_is_rejected(self):
        with self.assertRaises(DiagTooLarge):
            self.store.save(body(pad="x" * (car_diag.MAX_LOG_BYTES + 1)), "1.1.1.1")
        self.assertEqual(list(self.dir.glob("*.json")), [])

    def test_body_that_is_not_a_json_object_is_rejected(self):
        for raw in (b"[1,2]", b"not json", b""):
            with self.assertRaisesRegex(DiagError, "格式"):
                self.store.save(raw, "1.1.1.1")

    def test_sixth_upload_from_one_address_within_an_hour_is_refused(self):
        for _ in range(car_diag.MAX_UPLOADS_PER_IP_PER_HOUR):
            self.store.save(body(), "1.1.1.1")

        with self.assertRaises(DiagBusy):
            self.store.save(body(), "1.1.1.1")
        self.store.save(body(), "2.2.2.2")  # 别的地址不受影响

        self.clock.value += 3601
        self.store.save(body(), "1.1.1.1")

    def test_uploads_are_refused_when_the_folder_is_full(self):
        store = DiagStore(self.dir, now=self.clock, max_total_bytes=300)
        store.save(body(pad="x" * 400), "1.1.1.1")

        with self.assertRaisesRegex(DiagBusy, "空间"):
            store.save(body(), "2.2.2.2")

    def test_logs_older_than_the_keep_period_are_removed_on_save(self):
        old = self.store.save(body(), "1.1.1.1")["ticket"]
        self.clock.value += car_diag.KEEP_DAYS * 86400 + 60

        fresh = self.store.save(body(), "1.1.1.1")["ticket"]

        self.assertIsNone(self.store.find(old))
        self.assertIsNotNone(self.store.find(fresh))


try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
except Exception:
    TestClient = None


@unittest.skipIf(TestClient is None, "FastAPI TestClient 不可用")
class DiagApiTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.store = DiagStore(Path(self.temp_dir.name) / "car-diag")
        car_diag.set_diag_store(self.store)
        self.addCleanup(car_diag.set_diag_store, None)
        app = FastAPI()
        app.include_router(car_diag.router)
        self.client = TestClient(app)

    def test_upload_returns_a_ticket(self):
        response = self.client.post("/api/car/diag", content=body(), headers={"Content-Type": "application/json"})

        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()["ok"])
        self.assertIsNotNone(self.store.find(response.json()["ticket"]))

    def test_wrong_shape_is_400_with_chinese_message(self):
        response = self.client.post("/api/car/diag", content=b"[]", headers={"Content-Type": "application/json"})

        self.assertEqual(response.status_code, 400)
        self.assertIn("格式", response.json()["detail"])

    def test_oversized_upload_is_413(self):
        response = self.client.post(
            "/api/car/diag", content=body(pad="x" * (car_diag.MAX_LOG_BYTES + 1)), headers={"Content-Type": "application/json"}
        )

        self.assertEqual(response.status_code, 413)

    def test_rate_limit_counts_the_real_visitor_address_behind_the_proxy(self):
        headers = {"Content-Type": "application/json", "X-Forwarded-For": "8.8.8.8"}
        for _ in range(car_diag.MAX_UPLOADS_PER_IP_PER_HOUR):
            self.assertEqual(self.client.post("/api/car/diag", content=body(), headers=headers).status_code, 200)

        self.assertEqual(self.client.post("/api/car/diag", content=body(), headers=headers).status_code, 429)
        other = {"Content-Type": "application/json", "X-Forwarded-For": "8.8.4.4"}
        self.assertEqual(self.client.post("/api/car/diag", content=body(), headers=other).status_code, 200)


if __name__ == "__main__":
    unittest.main()
