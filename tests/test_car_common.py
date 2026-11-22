import os
import unittest
from pathlib import Path
from unittest import mock

from app import car_common


class DataDirTests(unittest.TestCase):
    def test_explicit_car_data_dir_wins(self):
        with mock.patch.dict(os.environ, {"GC_CAR_DATA_DIR": "/srv/car"}):
            self.assertEqual(car_common.data_dir(), Path("/srv/car"))

    def test_relative_car_data_dir_is_resolved_against_the_project_root(self):
        with mock.patch.dict(os.environ, {"GC_CAR_DATA_DIR": "var/car"}):
            self.assertEqual(car_common.data_dir(Path("/proj")), Path("/proj/var/car"))

    def test_without_any_setting_uses_the_project_data_folder(self):
        with mock.patch.dict(os.environ, {}):
            os.environ.pop("GC_CAR_DATA_DIR", None)
            self.assertEqual(car_common.data_dir(Path("/proj")), Path("/proj/data"))


class ClientIpTests(unittest.TestCase):
    def test_cloudflare_header_is_preferred_when_trusted(self):
        headers = {"cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9, 10.0.0.1"}
        with mock.patch.dict(os.environ, {"GC_TRUST_CLOUDFLARE": "1"}):
            self.assertEqual(car_common.client_ip(headers, "127.0.0.1"), "1.2.3.4")

    def test_cloudflare_header_is_ignored_by_default(self):
        headers = {"cf-connecting-ip": "1.2.3.4", "x-forwarded-for": "9.9.9.9"}
        with mock.patch.dict(os.environ, {}):
            os.environ.pop("GC_TRUST_CLOUDFLARE", None)
            self.assertEqual(car_common.client_ip(headers, "127.0.0.1"), "9.9.9.9")
            self.assertEqual(car_common.client_ip({"cf-connecting-ip": "1.2.3.4"}, "127.0.0.1"), "127.0.0.1")

    def test_first_forwarded_address_is_used_without_cloudflare(self):
        self.assertEqual(car_common.client_ip({"x-forwarded-for": " 9.9.9.9 , 10.0.0.1"}, "127.0.0.1"), "9.9.9.9")

    def test_falls_back_to_the_peer_address(self):
        self.assertEqual(car_common.client_ip({}, "203.0.113.7"), "203.0.113.7")

    def test_unknown_when_nothing_is_available(self):
        self.assertEqual(car_common.client_ip({}, None), "unknown")


if __name__ == "__main__":
    unittest.main()
