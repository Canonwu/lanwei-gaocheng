"""导出到两步路：把开过的轨迹做成 GPX 文件，车机显示二维码，手机扫码下载。

    POST /api/car/track            车机上传轨迹（JSON），返回下载地址和二维码
    GET  /car/gpx/{token}          手机打开的下载页
    GET  /car/gpx/{token}.gpx      GPX 文件本身

上传的请求体：
    {"title": "春熙路 → 都江堰",
     "points": [[经度, 纬度, 海拔或 null, 时间（Unix 秒）或 null], ...],   # WGS84
     "marks": [{"name": "起点", "lng": ..., "lat": ...}, ...],            # 可选，做成标注点
     "base": "https://车机页面所在的网站"}                                 # 可选，二维码里的网址用它

下载地址里带一个随机的长令牌，只有扫到二维码的人知道；链接有效期为 KEEP_DAYS 天，过期文件会在下一次导出时清理。
上传有大小、次数、目录总大小限制，写法照 car_diag。
"""

from __future__ import annotations

import html
import json
import math
import os
import re
import secrets
import threading
import time
from collections import deque
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Dict, List, Optional
from urllib.parse import quote, urlsplit

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import HTMLResponse, Response

from app.car_common import client_ip, data_dir
from app.car_qr import qr_svg


MAX_BODY_BYTES = 640 * 1024
MAX_POINTS = 8000
MAX_MARKS = 30
MAX_TITLE = 80
MAX_TOTAL_BYTES = 200 * 1024 * 1024
MAX_UPLOADS_PER_IP_PER_HOUR = 20
KEEP_DAYS = 7
PAGE_PATH = "/car/gpx/"
TOKEN_PATTERN = re.compile(r"^[A-Za-z0-9_-]{16}$")
CHINA_TIME = timezone(timedelta(hours=8))
# 合理的时间范围，超出就不写时间（车机时钟偶尔不准）
EARLIEST_TIME = 1577836800  # 2020-01-01
LATEST_TIME = 4102444800  # 2100-01-01


class TrackError(Exception):
    status_code = 400


class TrackTooLarge(TrackError):
    status_code = 413


class TrackBusy(TrackError):
    status_code = 429


def _number(value: object) -> Optional[float]:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    value = float(value)
    return value if math.isfinite(value) else None


def _clean_text(value: object, limit: int) -> str:
    if not isinstance(value, str):
        return ""
    text = "".join(" " if ord(ch) < 32 or ord(ch) == 127 else ch for ch in value)
    return " ".join(text.split())[:limit]


def parse_points(raw: object) -> List[tuple]:
    """[[经度, 纬度, 海拔, 时间], ...] → [(lng, lat, ele 或 None, t 或 None)]；坏点直接跳过。"""
    if not isinstance(raw, list):
        raise TrackError("轨迹格式不对")
    if len(raw) > MAX_POINTS:
        raise TrackTooLarge("轨迹点太多")
    points = []
    for item in raw:
        if not isinstance(item, list) or len(item) < 2:
            continue
        lng, lat = _number(item[0]), _number(item[1])
        if lng is None or lat is None or not (-180 <= lng <= 180 and -90 <= lat <= 90):
            continue
        ele = _number(item[2]) if len(item) > 2 else None
        if ele is not None and not (-500 <= ele <= 9000):
            ele = None
        stamp = _number(item[3]) if len(item) > 3 else None
        if stamp is not None and not (EARLIEST_TIME <= stamp <= LATEST_TIME):
            stamp = None
        points.append((lng, lat, ele, int(stamp) if stamp is not None else None))
    if len(points) < 2:
        raise TrackError("轨迹太短，没法导出")
    return points


def parse_marks(raw: object) -> List[dict]:
    if not isinstance(raw, list):
        return []
    marks = []
    for item in raw[:MAX_MARKS]:
        if not isinstance(item, dict):
            continue
        lng, lat = _number(item.get("lng")), _number(item.get("lat"))
        if lng is None or lat is None or not (-180 <= lng <= 180 and -90 <= lat <= 90):
            continue
        ele = _number(item.get("ele"))
        marks.append({"name": _clean_text(item.get("name"), 40) or "标注点", "lng": lng, "lat": lat, "ele": ele})
    return marks


def track_km(points: List[tuple]) -> float:
    total = 0.0
    for (lng1, lat1, _, _), (lng2, lat2, _, _) in zip(points, points[1:]):
        p1, p2 = math.radians(lat1), math.radians(lat2)
        dp = p2 - p1
        dl = math.radians(lng2 - lng1)
        a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
        total += 2 * 6371008.8 * math.asin(min(1.0, math.sqrt(a)))
    return total / 1000


def _iso(stamp: int) -> str:
    return datetime.fromtimestamp(stamp, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _point_attrs(lng: float, lat: float) -> str:
    return 'lat="%.6f" lon="%.6f"' % (lat, lng)


def build_gpx(title: str, points: List[tuple], marks: List[dict]) -> str:
    """GPX 1.1，坐标是 WGS84。两步路、奥维、Garmin 等都能导入。"""
    name = html.escape(title or "览蔚高程轨迹", quote=False)
    lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<gpx version="1.1" creator="览蔚高程 · 车机版" xmlns="http://www.topografix.com/GPX/1/1">',
        "<metadata><name>%s</name>" % name
        + ("<time>%s</time>" % _iso(points[0][3]) if points[0][3] is not None else "")
        + "</metadata>",
    ]
    for mark in marks:
        inner = ("<ele>%.1f</ele>" % mark["ele"] if mark["ele"] is not None else "") + "<name>%s</name>" % html.escape(
            mark["name"], quote=False
        )
        lines.append("<wpt %s>%s</wpt>" % (_point_attrs(mark["lng"], mark["lat"]), inner))
    lines.append("<trk><name>%s</name><trkseg>" % name)
    for lng, lat, ele, stamp in points:
        inner = ("<ele>%.1f</ele>" % ele if ele is not None else "") + ("<time>%s</time>" % _iso(stamp) if stamp is not None else "")
        lines.append("<trkpt %s>%s</trkpt>" % (_point_attrs(lng, lat), inner))
    lines.append("</trkseg></trk>")
    lines.append("</gpx>")
    return "\n".join(lines) + "\n"


def file_name(title: str, started: Optional[int], now: float) -> str:
    day = datetime.fromtimestamp(started if started is not None else now, CHINA_TIME).strftime("%Y-%m-%d")
    safe = re.sub(r'[\\/:*?"<>|]+', " ", title or "")
    safe = " ".join(safe.split())[:60] or "览蔚高程轨迹"
    return "%s %s.gpx" % (safe, day)


def link_base(raw: object, fallback: str) -> str:
    """二维码里网址的开头。用车机页面自己的地址（location.origin）：经过反向代理时，
    服务器自己看到的地址可能是内网地址。不像网站地址就用 fallback。"""
    if isinstance(raw, str) and len(raw) <= 200:
        parts = urlsplit(raw.strip())
        if parts.scheme in ("http", "https") and parts.netloc and not parts.path.strip("/") and not parts.query:
            if re.fullmatch(r"[A-Za-z0-9.\-:\[\]]+", parts.netloc):
                return "%s://%s" % (parts.scheme, parts.netloc)
    return fallback.rstrip("/")


class TrackStore:
    def __init__(
        self,
        directory: Path,
        now: Callable[[], float] = time.time,
        max_total_bytes: int = MAX_TOTAL_BYTES,
    ) -> None:
        self.directory = Path(directory)
        self.now = now
        self.max_total_bytes = max_total_bytes
        self._uploads: Dict[str, deque] = {}
        self._lock = threading.Lock()

    def save(self, raw: bytes, ip: str) -> dict:
        if len(raw) > MAX_BODY_BYTES:
            raise TrackTooLarge("轨迹太大，没法导出")
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            payload = None
        if not isinstance(payload, dict):
            raise TrackError("轨迹格式不对")
        points = parse_points(payload.get("points"))
        marks = parse_marks(payload.get("marks"))
        title = _clean_text(payload.get("title"), MAX_TITLE)

        with self._lock:
            now = self.now()
            recent = self._uploads.setdefault(ip, deque())
            while recent and now - recent[0] >= 3600:
                recent.popleft()
            if len(recent) >= MAX_UPLOADS_PER_IP_PER_HOUR:
                raise TrackBusy("导出太频繁，请一小时后再试")

            self.directory.mkdir(parents=True, exist_ok=True)
            self._purge(now)
            if sum(path.stat().st_size for path in self.directory.iterdir() if path.is_file()) >= self.max_total_bytes:
                raise TrackBusy("服务器上的轨迹空间已满，请过几天再试")

            token = self._new_token()
            stem = "%d-%s" % (int(now), token)
            meta = {
                "title": title,
                "file_name": file_name(title, points[0][3], now),
                "km": round(track_km(points), 1),
                "points": len(points),
                "created_at": int(now),
                "expires_at": int(now) + KEEP_DAYS * 86400,
            }
            self._write(self.directory / (stem + ".gpx"), build_gpx(title, points, marks).encode("utf-8"))
            self._write(self.directory / (stem + ".json"), json.dumps(meta, ensure_ascii=False).encode("utf-8"))
            recent.append(now)
            for address in [key for key, stamps in self._uploads.items() if not stamps]:
                del self._uploads[address]
        return {"token": token, **meta}

    def find(self, token: str) -> Optional[tuple]:
        """返回 (gpx 路径, 说明)；没有或过期返回 None。"""
        if not TOKEN_PATTERN.match(token or ""):
            return None
        matches = sorted(self.directory.glob("*-%s.json" % token))
        if not matches:
            return None
        meta_path = matches[-1]
        gpx_path = meta_path.with_suffix(".gpx")
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        if meta.get("expires_at", 0) <= self.now() or not gpx_path.exists():
            return None
        return gpx_path, meta

    @staticmethod
    def _write(target: Path, data: bytes) -> None:
        temporary = target.with_name(target.name + ".tmp")
        temporary.write_bytes(data)
        os.chmod(temporary, 0o600)
        temporary.replace(target)

    def _new_token(self) -> str:
        for _ in range(20):
            token = secrets.token_urlsafe(12)
            if TOKEN_PATTERN.match(token) and not any(self.directory.glob("*-%s.*" % token)):
                return token
        raise TrackBusy("生成下载地址失败，请重试")

    def _purge(self, now: float) -> None:
        cutoff = now - KEEP_DAYS * 86400
        for path in self.directory.iterdir():
            try:
                saved_at = int(path.name.split("-", 1)[0])
            except ValueError:
                continue
            if saved_at < cutoff:
                path.unlink(missing_ok=True)


router = APIRouter()  # 上传：车机用
page_router = APIRouter()  # 下载：手机扫码打开，不需要登录，靠令牌
_store: Optional[TrackStore] = None
_store_lock = threading.Lock()


def get_track_store() -> TrackStore:
    global _store
    with _store_lock:
        if _store is None:
            _store = TrackStore(data_dir() / "car-tracks")
        return _store


def set_track_store(store: Optional[TrackStore]) -> None:
    """测试用：换成临时目录。"""
    global _store
    with _store_lock:
        _store = store


async def _read_limited(request: Request, limit: int) -> bytes:
    chunks = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        chunks.append(chunk)
        if size > limit:
            break
    return b"".join(chunks)


@router.post("/api/car/track")
async def upload_car_track(request: Request) -> dict:
    raw = await _read_limited(request, MAX_BODY_BYTES)
    ip = client_ip(request.headers, request.client.host if request.client else None)
    try:
        saved = get_track_store().save(raw, ip)
    except TrackError as error:
        raise HTTPException(status_code=error.status_code, detail=str(error)) from error
    try:
        base = json.loads(raw.decode("utf-8")).get("base")
    except (UnicodeDecodeError, ValueError, AttributeError):
        base = None
    url = link_base(base, str(request.base_url)) + PAGE_PATH + saved["token"]
    return {
        "ok": True,
        "url": url,
        "qr_svg": qr_svg(url),
        "km": saved["km"],
        "points": saved["points"],
        "expires_at": saved["expires_at"],
    }


_PAGE = """<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>%(title)s · 轨迹下载</title>
<style>
body{margin:0;font:16px/1.6 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif;background:#f4f6f8;color:#1d2329}
main{max-width:520px;margin:0 auto;padding:28px 20px 40px}
h1{font-size:22px;margin:0 0 4px}
.meta{color:#5b6670;margin:0 0 24px}
.btn{display:block;text-align:center;background:#1f7a4d;color:#fff;text-decoration:none;font-size:18px;font-weight:600;padding:14px;border-radius:12px}
ol{padding-left:20px;margin:24px 0 16px}
.note{background:#fff;border-radius:10px;padding:10px 14px;color:#5b6670;font-size:14px;margin:10px 0}
.gone{color:#5b6670}
</style></head><body><main>
%(body)s
</main></body></html>
"""


def _page(title: str, body: str, status: int = 200) -> HTMLResponse:
    text = _PAGE % {"title": html.escape(title), "body": body}
    return HTMLResponse(text, status_code=status, headers={"Cache-Control": "no-store", "X-Robots-Tag": "noindex"})


@page_router.get(PAGE_PATH + "{token}.gpx", include_in_schema=False)
def download_gpx(token: str) -> Response:
    found = get_track_store().find(token)
    if found is None:
        raise HTTPException(status_code=404, detail="轨迹不存在或已过期")
    path, meta = found
    name = meta.get("file_name") or "track.gpx"
    disposition = "attachment; filename=\"track.gpx\"; filename*=UTF-8''%s" % quote(name)
    return Response(
        path.read_bytes(),
        media_type="application/gpx+xml",
        headers={"Content-Disposition": disposition, "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex"},
    )


@page_router.get(PAGE_PATH + "{token}", include_in_schema=False)
def download_page(token: str) -> HTMLResponse:
    found = get_track_store().find(token)
    if found is None:
        return _page("轨迹已过期", '<h1>轨迹不存在或已过期</h1><p class="gone">下载链接 %d 天内有效。请回到车机上重新导出。</p>' % KEEP_DAYS, 404)
    _, meta = found
    title = meta.get("title") or "览蔚高程轨迹"
    created = datetime.fromtimestamp(meta.get("created_at", 0), CHINA_TIME).strftime("%Y-%m-%d")
    end = datetime.fromtimestamp(meta.get("expires_at", 0), CHINA_TIME)
    expires = "%d 月 %d 日" % (end.month, end.day)
    body = (
        "<h1>%(title)s</h1>"
        '<p class="meta">%(created)s · %(km)s 公里 · %(points)d 个轨迹点</p>'
        '<a class="btn" href="%(token)s.gpx" download>下载 GPX 轨迹文件</a>'
        "<ol><li>点上面的按钮，把轨迹文件下载到手机。</li>"
        "<li>打开两步路，导入这个 .gpx 文件；也可以在手机的文件管理里点开它，选择用两步路打开。</li></ol>"
        '<p class="note">在微信里打开时，微信不让下载文件：点右上角「···」，选「在浏览器打开」再下载。</p>'
        '<p class="note">此链接在 %(expires)s 前可用；过期文件会在下一次导出时清理。</p>'
    ) % {
        "title": html.escape(title),
        "created": created,
        "km": meta.get("km", 0),
        "points": int(meta.get("points", 0)),
        "token": html.escape(token),
        "expires": expires,
    }
    return _page(title, body)
