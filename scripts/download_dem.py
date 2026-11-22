#!/usr/bin/env python3
"""下载高程数据（SRTM 90 米，5°×5° 一块，.img 格式），给后端用。

数据来自地理空间数据云（GSCloud，https://www.gscloud.cn）的“SRTMDEM 90M 分辨率原始高程数据”。
本仓库不带这份数据，部署时用这个脚本自己下载。数据出处和使用条件见 README 的“数据来源”。

    python3 scripts/download_dem.py                       下载全国（约 108 块，压缩包约 2.6 GB，解压后约 7 GB）
    python3 scripts/download_dem.py --bbox 97,21,110,34   只下一个经纬度范围（西,南,东,北），比如川滇
    python3 scripts/download_dem.py --list                只看要下哪些、多大，不下载
    python3 scripts/download_dem.py --check               只检查已经下好的齐不齐

默认存到项目的 data/dem/（用 --output 改）。中断了重新运行会接着下，已经下好的跳过。
只用 Python 标准库，不需要 curl。
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUTPUT = ROOT / "data" / "dem"

QUERY_URL = "https://www.gscloud.cn/wsd/gscloud_wsd/dataset/query_data"
# 2026-11 实测：HTTP 能下，HTTPS 回 404。两个都试，先 HTTP。
DOWNLOAD_URLS = (
    "http://bjdl.gscloud.cn/sources/download/305/{dataid}?sid=&uid=None",
    "https://bjdl.gscloud.cn/sources/download/305/{dataid}?sid=&uid=None",
)
REFERER = "https://www.gscloud.cn/sources/accessdata/305?pid=302"
USER_AGENT = "Mozilla/5.0 lanwei-gaocheng-dem-downloader/1.0"
ATTEMPTS = 4
CHUNK = 1 << 20

# 中国陆地道路大致的范围（西, 南, 东, 北）；--include-south-china-sea 把南边放到北纬 0 度
CHINA_BBOX = (73.0, 18.0, 135.0, 54.0)


def log(message: str) -> None:
    print(message, flush=True)


def fetch_tile_list() -> list[dict]:
    params = {"pid": "305", "tableInfo": json.dumps({"pageSize": 1000, "pageNumber": 1})}
    request = urllib.request.Request(QUERY_URL + "?" + urllib.parse.urlencode(params), headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=60) as response:
        payload = json.load(response)
    tiles = payload.get("data")
    if not isinstance(tiles, list) or not tiles:
        raise RuntimeError("GSCloud 的瓦片列表接口没有返回数据，可能接口变了")
    return tiles


def tile_bounds(tile: dict) -> tuple[float, float, float, float]:
    lng, lat = float(tile["ct_long"]), float(tile["ct_lat"])
    return lng - 2.5, lat - 2.5, lng + 2.5, lat + 2.5


def intersects(tile: dict, bbox: tuple[float, float, float, float], touching: bool) -> bool:
    west, south, east, north = bbox
    left, bottom, right, top = tile_bounds(tile)
    if touching:  # 全国：只碰到边的也要（和原来的线上数据一样，108 块）
        return right >= west and left <= east and top >= south and bottom <= north
    # 自己给的范围：只碰到边不算，比如 --bbox 100,30,105,35 正好是一块，不该把四周 8 块都带上
    return right > west and left < east and top > south and bottom < north


def select_tiles(tiles: list[dict], bbox: tuple[float, float, float, float], touching: bool = False) -> list[dict]:
    chosen = [tile for tile in tiles if tile.get("dataexists") == 1 and intersects(tile, bbox, touching)]
    return sorted(chosen, key=lambda tile: (int(tile["path"]), int(tile["row"])))


def parse_bbox(text: str) -> tuple[float, float, float, float]:
    try:
        west, south, east, north = (float(part) for part in text.split(","))
    except ValueError as exc:
        raise argparse.ArgumentTypeError("范围要写成 西,南,东,北 四个数，比如 97,21,110,34") from exc
    if not (-180 <= west < east <= 180 and -60 <= south < north <= 60):
        raise argparse.ArgumentTypeError("范围不对：要 西 < 东、南 < 北，纬度在 -60 到 60 之间（SRTM 只覆盖这么多）")
    return west, south, east, north


def download_one(tile: dict, out_dir: Path) -> Path:
    """下载一块的压缩包，支持断点续传。返回压缩包路径。"""
    dataid = tile["dataid"]
    expected = int(tile.get("filesize") or 0)
    target = out_dir / f"{dataid}.img.zip"
    if expected and target.exists() and target.stat().st_size == expected:
        return target
    if expected and target.exists() and target.stat().st_size > expected:
        target.unlink()  # 比应有的还大，坏了，重下

    last_error: Exception | None = None
    for attempt in range(1, ATTEMPTS + 1):
        for template in DOWNLOAD_URLS:
            url = template.format(dataid=dataid)
            have = target.stat().st_size if target.exists() else 0
            headers = {"User-Agent": USER_AGENT, "Referer": REFERER}
            if have:
                headers["Range"] = f"bytes={have}-"
            try:
                with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=60) as response:
                    resumed = have and response.status == 206
                    with open(target, "ab" if resumed else "wb") as handle:
                        while True:
                            chunk = response.read(CHUNK)
                            if not chunk:
                                break
                            handle.write(chunk)
                size = target.stat().st_size
                if expected and size != expected:
                    raise RuntimeError(f"大小不对：{size} 字节，应为 {expected}")
                return target
            except (urllib.error.URLError, OSError, RuntimeError) as exc:
                last_error = exc
                scheme = urllib.parse.urlparse(url).scheme
                log(f"  {dataid}：{scheme} 第 {attempt} 次没下完（{exc}）")
        if attempt < ATTEMPTS:
            time.sleep(10 * attempt)
    raise RuntimeError(f"{dataid} 下载失败：{last_error}")


def extract_one(archive: Path, out_dir: Path, keep_zip: bool) -> Path:
    dataid = archive.name[: -len(".img.zip")]
    target = out_dir / f"{dataid}.img"
    with zipfile.ZipFile(archive) as bundle:
        members = [name for name in bundle.namelist() if name.lower().endswith(".img")]
        if not members:
            raise RuntimeError(f"{archive.name} 里没有 .img 文件")
        partial = target.with_suffix(".img.part")
        with bundle.open(members[0]) as source, open(partial, "wb") as handle:
            while True:
                chunk = source.read(CHUNK)
                if not chunk:
                    break
                handle.write(chunk)
        partial.replace(target)  # 解压完才换名，中途断了不会留下半个 .img 被后端读到
    if not keep_zip:
        archive.unlink()
    return target


def check(tiles: list[dict], out_dir: Path) -> list[str]:
    """返回缺了的瓦片编号。"""
    return [tile["dataid"] for tile in tiles if not (out_dir / f"{tile['dataid']}.img").is_file()]


def write_manifest(tiles: list[dict], out_dir: Path, bbox: tuple[float, float, float, float]) -> None:
    manifest = {
        "source": "GSCloud SRTMDEM 90M (https://www.gscloud.cn/sources/accessdata/305?pid=302)",
        "bbox": bbox,
        "tiles": [{"dataid": tile["dataid"], "center": [tile["ct_long"], tile["ct_lat"]], "zip_bytes": tile.get("filesize", 0)} for tile in tiles],
    }
    (out_dir / "dem_manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="下载高程数据（GSCloud SRTM 90 米）")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help=f"存到哪个目录（默认 {DEFAULT_OUTPUT}）")
    parser.add_argument("--bbox", type=parse_bbox, help="只下这个范围：西,南,东,北（经纬度）。不写就下全国")
    parser.add_argument("--include-south-china-sea", action="store_true", help="下全国时把南边扩到北纬 0 度（南海诸岛）")
    parser.add_argument("--list", action="store_true", help="只列出要下哪些、多大，不下载")
    parser.add_argument("--check", action="store_true", help="只检查已经下好的齐不齐")
    parser.add_argument("--keep-zips", action="store_true", help="解压后保留压缩包")
    args = parser.parse_args(argv)

    if args.bbox:
        bbox = args.bbox
    else:
        bbox = (CHINA_BBOX[0], 0.0 if args.include_south_china_sea else CHINA_BBOX[1], CHINA_BBOX[2], CHINA_BBOX[3])
    out_dir = args.output.expanduser().resolve()

    log("取瓦片列表…")
    tiles = select_tiles(fetch_tile_list(), bbox, touching=not args.bbox)
    if not tiles:
        log("这个范围里没有可下载的瓦片")
        return 1
    total = sum(int(tile.get("filesize") or 0) for tile in tiles)
    log(f"范围 {bbox}：{len(tiles)} 块，压缩包共 {total / 1024 ** 3:.2f} GB，存到 {out_dir}")

    if args.list:
        for tile in tiles:
            log(f"  {tile['dataid']}  中心 {tile['ct_long']},{tile['ct_lat']}  {int(tile.get('filesize') or 0) / 1024 ** 2:.0f} MB")
        return 0

    out_dir.mkdir(parents=True, exist_ok=True)
    if args.check:
        missing = check(tiles, out_dir)
        log("齐了" if not missing else f"缺 {len(missing)} 块：{' '.join(missing)}")
        return 0 if not missing else 1

    write_manifest(tiles, out_dir, bbox)
    started = time.time()
    failed = []
    for index, tile in enumerate(tiles, 1):
        dataid = tile["dataid"]
        if (out_dir / f"{dataid}.img").is_file():
            log(f"[{index}/{len(tiles)}] {dataid} 已有，跳过")
            continue
        log(f"[{index}/{len(tiles)}] {dataid} 下载中（{int(tile.get('filesize') or 0) / 1024 ** 2:.0f} MB）")
        try:
            extract_one(download_one(tile, out_dir), out_dir, args.keep_zips)
        except (RuntimeError, zipfile.BadZipFile, OSError) as exc:
            failed.append(dataid)
            log(f"  {dataid} 没成功：{exc}")
            bad = out_dir / f"{dataid}.img.zip"
            if isinstance(exc, zipfile.BadZipFile) and bad.exists():
                bad.unlink()  # 压缩包坏了，下次重下
    minutes = (time.time() - started) / 60
    if failed:
        log(f"用时 {minutes:.0f} 分钟，{len(failed)} 块没成功：{' '.join(failed)}。重新运行同一条命令会接着下。")
        return 1
    log(f"用时 {minutes:.0f} 分钟，{len(tiles)} 块都齐了。把后端的 DEM_DATA_DIR 指向 {out_dir}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
