import hashlib
import unittest

from app.car_qr import QrTooLong, qr_matrix, qr_svg


def fingerprint(grid):
    bits = "".join("1" if cell else "0" for row in grid for cell in row)
    return hashlib.sha256(bits.encode()).hexdigest()[:16]


class QrTests(unittest.TestCase):
    # 这两个码用 macOS 自带的识别（CoreImage）扫过，读出来和原文一字不差；指纹防止以后改坏
    def test_a_download_address_matches_the_scanned_reference(self):
        grid = qr_matrix("https://gc.example.com/car/gpx/AbCdEfGh12345678")

        self.assertEqual(len(grid), 33)  # 版本 4
        self.assertEqual(fingerprint(grid), "bf72dc7761f1e5d0")

    def test_the_largest_version_with_version_bits_matches_the_scanned_reference(self):
        grid = qr_matrix("z" * 200)

        self.assertEqual(len(grid), 57)  # 版本 10
        self.assertEqual(fingerprint(grid), "2d12ffbc18c105d6")

    def test_size_grows_with_the_text(self):
        self.assertEqual(len(qr_matrix("A")), 21)
        self.assertLess(len(qr_matrix("a" * 20)), len(qr_matrix("a" * 120)))

    def test_three_finder_patterns_sit_in_the_corners(self):
        grid = qr_matrix("https://example.com/car/gpx/x")
        size = len(grid)
        for x0, y0 in ((0, 0), (size - 7, 0), (0, size - 7)):
            self.assertTrue(all(grid[y0][x0 + i] for i in range(7)))
            self.assertTrue(all(grid[y0 + 6][x0 + i] for i in range(7)))
            self.assertFalse(grid[y0 + 1][x0 + 1])
            self.assertTrue(grid[y0 + 3][x0 + 3])

    def test_too_long_text_is_refused(self):
        with self.assertRaises(QrTooLong):
            qr_matrix("x" * 300)

    def test_svg_has_a_white_quiet_zone_and_one_path(self):
        svg = qr_svg("A")

        self.assertTrue(svg.startswith("<svg"))
        self.assertIn('viewBox="0 0 29 29"', svg)  # 21 + 两边各 4
        self.assertEqual(svg.count("<path"), 1)
        self.assertIn("M4 4h7v1h-7z", svg)  # 左上角定位图形的第一行


if __name__ == "__main__":
    unittest.main()
