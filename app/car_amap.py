"""车机页面专用的搜索地点、逆地理、底图接口。

    GET  /api/car/place-suggestions   参数和 /api/place-suggestions 一样
    GET  /api/car/reverse-geocode     参数和 /api/reverse-geocode 一样
    POST /api/car/static-map          请求体和 /api/amap-static-route-map 一样

内部直接调用 main.py 里同名接口的函数，结果原样返回。main.py 在调用时才引入，避开循环引用。

搜索地点的结果在服务器上存一段时间（SearchCache）：高德个人账号每月只有 5000 次搜索额度，
而大家搜的地方高度重合（城市、服务区、景点）。同一个关键词、同一片地方（经纬度取到 0.1 度，约 10 公里）、
同样的条数，7 天内直接用上次的结果；“没找到”记 1 天；出错不记。缓存出任何问题都不影响搜索本身。
"""

from __future__ import annotations

import contextlib
import json
import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Callable, Mapping, Optional, Tuple

from fastapi import APIRouter, Body, HTTPException, Request
from pydantic import ValidationError

from app.car_common import data_dir

SEARCH_TTL_S = 7 * 86400
NOT_FOUND_TTL_S = 86400
MAX_CACHE_ENTRIES = 20000
DAY_OFFSET_S = 8 * 3600  # 按北京时间换天


class SearchCache:
    """搜索结果的缓存，存在 SQLite 里（服务重启也还在）。所有方法出错都只当没缓存，不抛异常。"""

    def __init__(self, db_path: Path, now: Callable[[], float] = time.time, max_entries: int = MAX_CACHE_ENTRIES) -> None:
        self.db_path = Path(db_path)
        self.now = now
        self.max_entries = max_entries
        self._lock = threading.Lock()
        self._writes = 0
        try:
            self.db_path.parent.mkdir(parents=True, exist_ok=True)
            with self._connect() as connection:
                connection.execute("CREATE TABLE IF NOT EXISTS search_cache (key TEXT PRIMARY KEY, status INTEGER NOT NULL, body TEXT NOT NULL, created_at REAL NOT NULL)")
                connection.execute("CREATE INDEX IF NOT EXISTS search_cache_created ON search_cache (created_at)")
                connection.execute("CREATE TABLE IF NOT EXISTS search_stats (day TEXT PRIMARY KEY, hits INTEGER NOT NULL, misses INTEGER NOT NULL)")
        except Exception:
            pass

    @contextlib.contextmanager
    def _connect(self):
        """用完就关（sqlite3 自己的 with 只提交、不关连接，每次搜索都会留下一个打开的文件）。"""
        connection = sqlite3.connect(self.db_path, timeout=5)
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    def _day(self) -> str:
        return time.strftime("%Y-%m-%d", time.gmtime(self.now() + DAY_OFFSET_S))

    def get(self, key: str) -> Optional[Tuple[int, Any]]:
        try:
            with self._connect() as connection:
                row = connection.execute("SELECT status, body, created_at FROM search_cache WHERE key = ?", (key,)).fetchone()
        except Exception:
            return None
        if row is None:
            return None
        ttl = SEARCH_TTL_S if int(row[0]) == 200 else NOT_FOUND_TTL_S
        if self.now() - float(row[2]) >= ttl:
            return None
        try:
            return int(row[0]), json.loads(row[1])
        except Exception:
            return None

    def put(self, key: str, status: int, body: Any) -> None:
        try:
            text = json.dumps(body, ensure_ascii=False, separators=(",", ":"))
            with self._lock, self._connect() as connection:
                connection.execute(
                    "INSERT INTO search_cache (key, status, body, created_at) VALUES (?, ?, ?, ?) "
                    "ON CONFLICT (key) DO UPDATE SET status = excluded.status, body = excluded.body, created_at = excluded.created_at",
                    (key, int(status), text, self.now()),
                )
                self._writes += 1
                # 隔一阵子清一次：过期的，以及超出条数上限时最旧的
                if self._writes % 50 == 1 or self.max_entries < 100:
                    connection.execute("DELETE FROM search_cache WHERE created_at < ?", (self.now() - SEARCH_TTL_S,))
                    extra = connection.execute("SELECT COUNT(*) FROM search_cache").fetchone()[0] - self.max_entries
                    if extra > 0:
                        connection.execute("DELETE FROM search_cache WHERE key IN (SELECT key FROM search_cache ORDER BY created_at LIMIT ?)", (extra,))
        except Exception:
            pass

    def count(self, hit: bool) -> None:
        try:
            column = "hits" if hit else "misses"
            with self._lock, self._connect() as connection:
                connection.execute(
                    "INSERT INTO search_stats (day, hits, misses) VALUES (?, ?, ?) ON CONFLICT (day) DO UPDATE SET %s = %s + 1" % (column, column),
                    (self._day(), 1 if hit else 0, 0 if hit else 1),
                )
        except Exception:
            pass

    def size(self) -> int:
        try:
            with self._connect() as connection:
                return int(connection.execute("SELECT COUNT(*) FROM search_cache").fetchone()[0])
        except Exception:
            return 0

    def stats(self, days: int = 7) -> dict:
        result = {"today": {"hits": 0, "misses": 0}, "days": [], "entries": self.size()}
        try:
            with self._connect() as connection:
                rows = connection.execute("SELECT day, hits, misses FROM search_stats ORDER BY day DESC LIMIT ?", (days,)).fetchall()
        except Exception:
            return result
        today = self._day()
        for day, hits, misses in rows:
            item = {"day": day, "hits": int(hits), "misses": int(misses)}
            result["days"].append(item)
            if day == today:
                result["today"] = {"hits": int(hits), "misses": int(misses)}
        return result


def search_cache_key(params: Mapping[str, Any]) -> str:
    keyword = re.sub(r"\s+", " ", str(params.get("keyword") or "")).strip().lower()

    def rounded(name: str) -> str:
        try:
            return "%.1f" % float(params.get(name))
        except (TypeError, ValueError):
            return "-"

    return "|".join((keyword, rounded("lng"), rounded("lat"), str(params.get("limit") or "")))


_cache: Optional[SearchCache] = None
_cache_lock = threading.Lock()


def get_search_cache() -> SearchCache:
    global _cache
    with _cache_lock:
        if _cache is None:
            _cache = SearchCache(data_dir() / "car_cache.sqlite3")
        return _cache


def set_search_cache(cache: Optional[SearchCache]) -> None:
    """测试用。"""
    global _cache
    with _cache_lock:
        _cache = cache

_main: Any = None
_main_lock = threading.Lock()


def set_main(module: Any) -> None:
    """测试和本机调试用：换掉 main.py。"""
    global _main
    with _main_lock:
        _main = module


def _get_main() -> Any:
    with _main_lock:
        if _main is not None:
            return _main
    from app import main

    return main


def _build(model: Any, data: Any) -> Any:
    if not isinstance(data, dict):
        raise HTTPException(status_code=422, detail="请求格式不对")
    try:
        return model(**data)
    except ValidationError as error:
        detail = [{"loc": list(item.get("loc", ())), "msg": item.get("msg", "")} for item in error.errors()]
        raise HTTPException(status_code=422, detail=detail) from error


# 搜索类和底图分开计用量，所以分两个路由，汇总路由给它们挂不同的关卡；router 是两个合在一起（测试用）
search_router = APIRouter()
map_router = APIRouter()


@search_router.get("/api/car/place-suggestions")
def car_place_suggestions(request: Request) -> dict:
    main = _get_main()
    params = dict(request.query_params)
    query = _build(main.PlaceSuggestionsQuery, params)  # 参数不对的先拒掉，不进缓存
    cache = get_search_cache()
    key = search_cache_key(params)
    cached = cache.get(key)
    if cached is not None:
        cache.count(hit=True)
        status, body = cached
        if status == 200:
            return body
        raise HTTPException(status_code=status, detail=(body or {}).get("detail"))
    cache.count(hit=False)
    try:
        result = main.place_suggestions(query)
    except HTTPException as error:
        if error.status_code == 404:  # 没找到：记一天；别的错误不记
            cache.put(key, 404, {"detail": error.detail})
        raise
    cache.put(key, 200, result)
    return result


@search_router.get("/api/car/reverse-geocode")
def car_reverse_geocode(request: Request) -> dict:
    main = _get_main()
    return main.reverse_geocode(_build(main.ReverseGeocodeQuery, dict(request.query_params)))


@map_router.post("/api/car/static-map")
def car_static_map(payload: Any = Body(...)) -> dict:
    main = _get_main()
    return main.amap_static_route_map(_build(main.AmapStaticRouteMapRequest, payload))


router = APIRouter()
router.include_router(search_router)
router.include_router(map_router)
