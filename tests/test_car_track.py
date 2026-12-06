import json
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

from app import car_track
from app.car_track import TrackBusy, TrackError, TrackStore, TrackTooLarge, link_base

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
except Exception:
    TestClient = None

GPX = "{http://www.topografix.com/GPX/1/1}"
START = 1_765_000_000  # 2025-12-06 前后


class Clock:
    def __init__(self, value=1_765_000_600.0):
        self.value = value

    def __call__(self):
        return self.value


def points(count=5):
    return [[104.06 + i * 0.001, 30.65 + i * 0.001, 500 + i, START + i * 10] for i in range(count)]


def body(**extra):
    payload = {"title": "春熙路 → 都江堰", "points": points(), "marks": [{"name": "起点", "lng": 104.06, "lat": 30.65}]}
    payload.update(extra)
    return json.dumps(payload, ensure_ascii=False).encode("utf-8")


class TrackStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        self.dir = Path(self.temp_dir.name) / "car-tracks"
        self.clock = Clock()
        self.store = TrackStore(self.dir, now=self.clock)

    def test_saved_track_becomes_a_gpx_file_with_points_marks_and_times(self):
        saved = self.store.save(body(), "1.1.1.1")

        self.assertRegex(saved["token"], r"^[A-Za-z0-9_-]{16}$")
        path, meta = self.store.find(saved["token"])
        root = ET.fromstring(path.read_bytes())
        trkpts = root.findall(f"{GPX}trk/{GPX}trkseg/{GPX}trkpt")
        self.assertEqual(len(trkpts), 5)
        self.assertEqual(trkpts[0].get("lat"), "30.650000")
        self.assertEqual(trkpts[0].get("lon"), "104.060000")
        self.assertEqual(trkpts[0].find(f"{GPX}ele").text, "500.0")
        self.assertTrue(trkpts[0].find(f"{GPX}time").text.endswith("Z"))
        self.assertEqual(root.find(f"{GPX}wpt/{GPX}name").text, "起点")
        self.assertEqual(root.find(f"{GPX}trk/{GPX}name").text, "春熙路 → 都江堰")
        self.assertEqual(meta["points"], 5)
        self.assertGreater(meta["km"], 0.4)
        self.assertTrue(meta["file_name"].endswith(".gpx"))

    def test_points_without_height_or_time_are_still_kept(self):
        saved = self.store.save(body(points=[[104.0, 30.0], [104.01, 30.01, None, None]]), "1.1.1.1")

        path, _ = self.store.find(saved["token"])
        text = path.read_text(encoding="utf-8")
        self.assertNotIn("<ele>", text.split("<trk>")[1])
        self.assertNotIn("<time>", text)

    def test_bad_points_are_skipped_and_a_too_short_track_is_refused(self):
        with self.assertRaises(TrackError):
            self.store.save(body(points=[[104, 30], [999, 30], ["a", "b"], [104, True]]), "1.1.1.1")

    def test_title_with_markup_is_escaped(self):
        saved = self.store.save(body(title="<b>A&B</b>"), "1.1.1.1")

        path, _ = self.store.find(saved["token"])
        self.assertEqual(ET.fromstring(path.read_bytes()).find(f"{GPX}trk/{GPX}name").text, "<b>A&B</b>")

    def test_too_many_points_or_too_big_bodies_are_refused(self):
        with self.assertRaises(TrackTooLarge):
            self.store.save(body(points=[[104, 30]] * (car_track.MAX_POINTS + 1)), "1.1.1.1")
        with self.assertRaises(TrackTooLarge):
            self.store.save(b"x" * (car_track.MAX_BODY_BYTES + 1), "1.1.1.1")

    def test_non_json_is_refused(self):
        with self.assertRaises(TrackError):
            self.store.save(b"not json", "1.1.1.1")

    def test_one_address_is_limited_per_hour(self):
        for _ in range(car_track.MAX_UPLOADS_PER_IP_PER_HOUR):
            self.store.save(body(), "2.2.2.2")
        with self.assertRaises(TrackBusy):
            self.store.save(body(), "2.2.2.2")
        self.store.save(body(), "3.3.3.3")
        self.clock.value += 3600
        self.store.save(body(), "2.2.2.2")

    def test_tracks_expire_and_are_deleted_after_keep_days(self):
        old = self.store.save(body(), "1.1.1.1")["token"]
        self.clock.value += car_track.KEEP_DAYS * 86400 + 1

        self.assertIsNone(self.store.find(old))
        self.store.save(body(), "1.1.1.1")
        self.assertFalse(any(self.dir.glob(f"*-{old}.*")))

    def test_full_directory_refuses_new_tracks(self):
        store = TrackStore(self.dir, now=self.clock, max_total_bytes=1)
        store.save(body(), "1.1.1.1")
        with self.assertRaises(TrackBusy):
            store.save(body(), "1.1.1.1")

    def test_odd_tokens_never_touch_the_file_system(self):
        self.assertIsNone(self.store.find("../../etc/passwd"))
        self.assertIsNone(self.store.find("*"))
        self.assertIsNone(self.store.find(""))


class LinkBaseTests(unittest.TestCase):
    def test_the_car_page_origin_is_used(self):
        self.assertEqual(link_base("https://gc.example.com", "http://127.0.0.1:8000/"), "https://gc.example.com")
        self.assertEqual(link_base("http://192.168.1.5:8080/", "x"), "http://192.168.1.5:8080")

    def test_anything_that_is_not_a_bare_origin_falls_back(self):
        fallback = "http://127.0.0.1:8000/"
        for value in (None, 1, "", "javascript:alert(1)", "https://a.com/path", "https://a.com?x=1", "https://a b.com", "ftp://a.com"):
            self.assertEqual(link_base(value, fallback), "http://127.0.0.1:8000")


@unittest.skipIf(TestClient is None, "FastAPI TestClient 不可用")
class TrackEndpointTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        car_track.set_track_store(TrackStore(Path(self.temp_dir.name) / "car-tracks"))
        self.addCleanup(car_track.set_track_store, None)
        app = FastAPI()
        app.include_router(car_track.router)
        app.include_router(car_track.page_router)
        self.client = TestClient(app)

    def test_upload_returns_a_link_and_a_qr_code_and_the_phone_can_download(self):
        response = self.client.post("/api/car/track", content=body(base="https://gc.example.com"))

        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertRegex(data["url"], r"^https://gc\.example\.com/car/gpx/[A-Za-z0-9_-]{16}$")
        self.assertTrue(data["qr_svg"].startswith("<svg"))
        path = data["url"].split("gc.example.com", 1)[1]

        page = self.client.get(path)
        self.assertEqual(page.status_code, 200)
        self.assertIn("春熙路 → 都江堰", page.text)
        self.assertIn('href="%s.gpx"' % path.rsplit("/", 1)[1], page.text)
        self.assertEqual(page.headers["cache-control"], "no-store")

        gpx = self.client.get(path + ".gpx")
        self.assertEqual(gpx.status_code, 200)
        self.assertIn("application/gpx+xml", gpx.headers["content-type"])
        self.assertIn("attachment", gpx.headers["content-disposition"])
        self.assertIn("filename*=UTF-8''", gpx.headers["content-disposition"])
        self.assertTrue(gpx.text.startswith("<?xml"))

    def test_without_a_base_the_server_address_is_used(self):
        data = self.client.post("/api/car/track", content=body()).json()

        self.assertTrue(data["url"].startswith("http://testserver/car/gpx/"))

    def test_unknown_tokens_show_an_expired_page(self):
        self.assertEqual(self.client.get("/car/gpx/AAAAAAAAAAAAAAAA").status_code, 404)
        self.assertEqual(self.client.get("/car/gpx/AAAAAAAAAAAAAAAA.gpx").status_code, 404)

    def test_bad_uploads_get_clear_errors(self):
        response = self.client.post("/api/car/track", content=b"[]")

        self.assertEqual(response.status_code, 400)
        self.assertIn("轨迹", response.json()["detail"])


if __name__ == "__main__":
    unittest.main()
