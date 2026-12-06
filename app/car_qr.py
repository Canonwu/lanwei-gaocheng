"""二维码生成（只用标准库），给“导出到两步路”在车机屏幕上显示下载地址用。

只做需要的那一部分：字节模式、纠错等级 M、版本 1～10（最多 213 个字节，一个网址足够）。
算法照二维码标准（ISO/IEC 18004）写，结构参考 Project Nayuki 的公开实现。

    qr_matrix("https://example.com/car/gpx/abc")  -> 二维列表，True 是黑块
    qr_svg("https://example.com/car/gpx/abc")     -> SVG 文本
"""

from __future__ import annotations

from typing import List

# 纠错等级 M，下标是版本号（0 不用）
_ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26]
_NUM_BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5]
_MAX_VERSION = 10
_FORMAT_ECC_M = 0  # 格式信息里 M 的两位是 00


class QrTooLong(ValueError):
    pass


def _raw_modules(version: int) -> int:
    result = (16 * version + 128) * version + 64
    if version >= 2:
        count = version // 7 + 2
        result -= (25 * count - 10) * count - 55
        if version >= 7:
            result -= 36
    return result


def _data_codewords(version: int) -> int:
    return _raw_modules(version) // 8 - _ECC_PER_BLOCK[version] * _NUM_BLOCKS[version]


def _gf_multiply(x: int, y: int) -> int:
    z = 0
    for i in range(7, -1, -1):
        z = (z << 1) ^ ((z >> 7) * 0x11D)
        z ^= ((y >> i) & 1) * x
    return z


def _rs_divisor(degree: int) -> List[int]:
    result = [0] * (degree - 1) + [1]
    root = 1
    for _ in range(degree):
        for j in range(degree):
            result[j] = _gf_multiply(result[j], root)
            if j + 1 < degree:
                result[j] ^= result[j + 1]
        root = _gf_multiply(root, 0x02)
    return result


def _rs_remainder(data: List[int], divisor: List[int]) -> List[int]:
    result = [0] * len(divisor)
    for byte in data:
        factor = byte ^ result.pop(0)
        result.append(0)
        for i, coefficient in enumerate(divisor):
            result[i] ^= _gf_multiply(coefficient, factor)
    return result


def _encode_data(data: bytes) -> tuple:
    for version in range(1, _MAX_VERSION + 1):
        count_bits = 8 if version <= 9 else 16
        capacity = _data_codewords(version) * 8
        if 4 + count_bits + len(data) * 8 <= capacity:
            break
    else:
        raise QrTooLong("内容太长，放不进二维码")

    bits: List[int] = []

    def append(value: int, length: int) -> None:
        bits.extend((value >> i) & 1 for i in range(length - 1, -1, -1))

    append(0b0100, 4)
    append(len(data), count_bits)
    for byte in data:
        append(byte, 8)
    append(0, min(4, capacity - len(bits)))
    append(0, (-len(bits)) % 8)
    codewords = [int("".join(map(str, bits[i : i + 8])), 2) for i in range(0, len(bits), 8)]
    pad = 0xEC
    while len(codewords) < capacity // 8:
        codewords.append(pad)
        pad ^= 0xEC ^ 0x11
    return version, codewords


def _add_ecc_and_interleave(version: int, data: List[int]) -> List[int]:
    num_blocks = _NUM_BLOCKS[version]
    ecc_len = _ECC_PER_BLOCK[version]
    raw_codewords = _raw_modules(version) // 8
    num_short = num_blocks - raw_codewords % num_blocks
    short_len = raw_codewords // num_blocks
    divisor = _rs_divisor(ecc_len)
    blocks = []
    k = 0
    for i in range(num_blocks):
        size = short_len - ecc_len + (0 if i < num_short else 1)
        block = data[k : k + size]
        k += size
        ecc = _rs_remainder(block, divisor)
        if i < num_short:
            block = block + [0]
        blocks.append(block + ecc)
    result = []
    for i in range(len(blocks[0])):
        for j, block in enumerate(blocks):
            if i != short_len - ecc_len or j >= num_short:
                result.append(block[i])
    return result


def _alignment_positions(version: int) -> List[int]:
    if version == 1:
        return []
    count = version // 7 + 2
    size = version * 4 + 17
    step = (version * 4 + count * 2 + 1) // (count * 2 - 2) * 2
    return [6] + [size - 7 - i * step for i in reversed(range(count - 1))]


def _mask_hit(mask: int, x: int, y: int) -> bool:
    if mask == 0:
        return (x + y) % 2 == 0
    if mask == 1:
        return y % 2 == 0
    if mask == 2:
        return x % 3 == 0
    if mask == 3:
        return (x + y) % 3 == 0
    if mask == 4:
        return (x // 3 + y // 2) % 2 == 0
    if mask == 5:
        return x * y % 2 + x * y % 3 == 0
    if mask == 6:
        return (x * y % 2 + x * y % 3) % 2 == 0
    return ((x + y) % 2 + x * y % 3) % 2 == 0


class _Symbol:
    def __init__(self, version: int) -> None:
        self.version = version
        self.size = version * 4 + 17
        self.modules = [[False] * self.size for _ in range(self.size)]
        self.function = [[False] * self.size for _ in range(self.size)]

    def set_function(self, x: int, y: int, dark: bool) -> None:
        self.modules[y][x] = dark
        self.function[y][x] = True

    def draw_function_patterns(self) -> None:
        size = self.size
        for i in range(size):
            self.set_function(6, i, i % 2 == 0)
            self.set_function(i, 6, i % 2 == 0)
        for cx, cy in ((3, 3), (size - 4, 3), (3, size - 4)):
            for dy in range(-4, 5):
                for dx in range(-4, 5):
                    x, y = cx + dx, cy + dy
                    if 0 <= x < size and 0 <= y < size:
                        self.set_function(x, y, max(abs(dx), abs(dy)) not in (2, 4))
        positions = _alignment_positions(self.version)
        last = len(positions) - 1
        for i, ay in enumerate(positions):
            for j, ax in enumerate(positions):
                if (i, j) in ((0, 0), (0, last), (last, 0)):
                    continue
                for dy in range(-2, 3):
                    for dx in range(-2, 3):
                        self.set_function(ax + dx, ay + dy, max(abs(dx), abs(dy)) != 1)
        self.draw_format_bits(0)
        if self.version >= 7:
            remainder = self.version
            for _ in range(12):
                remainder = (remainder << 1) ^ ((remainder >> 11) * 0x1F25)
            bits = self.version << 12 | remainder
            for i in range(18):
                dark = (bits >> i) & 1 == 1
                a = size - 11 + i % 3
                b = i // 3
                self.set_function(a, b, dark)
                self.set_function(b, a, dark)

    def draw_format_bits(self, mask: int) -> None:
        data = _FORMAT_ECC_M << 3 | mask
        remainder = data
        for _ in range(10):
            remainder = (remainder << 1) ^ ((remainder >> 9) * 0x537)
        bits = (data << 10 | remainder) ^ 0x5412

        def bit(i: int) -> bool:
            return (bits >> i) & 1 == 1

        size = self.size
        for i in range(6):
            self.set_function(8, i, bit(i))
        self.set_function(8, 7, bit(6))
        self.set_function(8, 8, bit(7))
        self.set_function(7, 8, bit(8))
        for i in range(9, 15):
            self.set_function(14 - i, 8, bit(i))
        for i in range(8):
            self.set_function(size - 1 - i, 8, bit(i))
        for i in range(8, 15):
            self.set_function(8, size - 15 + i, bit(i))
        self.set_function(8, size - 8, True)

    def draw_codewords(self, data: List[int]) -> None:
        size = self.size
        i = 0
        right = size - 1
        while right >= 1:
            if right == 6:
                right = 5
            for vertical in range(size):
                for j in range(2):
                    x = right - j
                    upward = ((right + 1) & 2) == 0
                    y = size - 1 - vertical if upward else vertical
                    if not self.function[y][x] and i < len(data) * 8:
                        self.modules[y][x] = (data[i >> 3] >> (7 - (i & 7))) & 1 == 1
                        i += 1
            right -= 2

    def apply_mask(self, mask: int) -> None:
        for y in range(self.size):
            for x in range(self.size):
                if not self.function[y][x] and _mask_hit(mask, x, y):
                    self.modules[y][x] = not self.modules[y][x]

    def penalty(self) -> int:
        size = self.size
        grid = self.modules
        score = 0
        lines = [row for row in grid] + [[grid[y][x] for y in range(size)] for x in range(size)]
        finder = [True, False, True, True, True, False, True]
        light4 = [False] * 4
        for line in lines:
            run = 1
            for k in range(1, size + 1):
                if k < size and line[k] == line[k - 1]:
                    run += 1
                    continue
                if run >= 5:
                    score += 3 + run - 5
                run = 1
            padded = light4 + line + light4
            # 两头各垫 4 个白块，黑块开头的图形只会从下标 4 起出现
            for k in range(4, len(padded) - 6):
                if padded[k : k + 7] != finder:
                    continue
                if padded[k - 4 : k] == light4 or padded[k + 7 : k + 11] == light4:
                    score += 40
        for y in range(size - 1):
            for x in range(size - 1):
                color = grid[y][x]
                if color == grid[y][x + 1] == grid[y + 1][x] == grid[y + 1][x + 1]:
                    score += 3
        dark = sum(sum(1 for cell in row if cell) for row in grid)
        total = size * size
        k = (abs(dark * 20 - total * 10) + total - 1) // total - 1
        score += max(k, 0) * 10
        return score


def qr_matrix(text: str) -> List[List[bool]]:
    version, data = _encode_data(text.encode("utf-8"))
    codewords = _add_ecc_and_interleave(version, data)
    best = None
    best_score = None
    for mask in range(8):
        symbol = _Symbol(version)
        symbol.draw_function_patterns()
        symbol.draw_codewords(codewords)
        symbol.apply_mask(mask)
        symbol.draw_format_bits(mask)
        score = symbol.penalty()
        if best_score is None or score < best_score:
            best, best_score = symbol, score
    return best.modules


def qr_svg(text: str, border: int = 4) -> str:
    """黑块连成横条画成一条 path，文件小，任何尺寸都清楚。"""
    grid = qr_matrix(text)
    size = len(grid)
    full = size + border * 2
    parts = []
    for y, row in enumerate(grid):
        x = 0
        while x < size:
            if not row[x]:
                x += 1
                continue
            start = x
            while x < size and row[x]:
                x += 1
            parts.append("M%d %dh%dv1h-%dz" % (start + border, y + border, x - start, x - start))
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" shape-rendering="crispEdges">'
        '<rect width="%d" height="%d" fill="#fff"/><path fill="#000" d="%s"/></svg>'
    ) % (full, full, full, full, "".join(parts))
