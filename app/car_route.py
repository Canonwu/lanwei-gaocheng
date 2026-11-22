"""车机版的精简路线接口。

    POST /api/car/route-options   请求体和 /api/amap-driving-options 完全一样

原接口一次返回每个方案的全部细节，一条两三百公里的路线有 1.5 MB 以上。
车机网络下行很慢，这么大的回应经常在页面的等待时间内收不完（服务器日志里是 200，页面却报超时）。
这里调用同一个算路函数，只留车机页面用得到的内容，采样点改成按列存放，体积降到原来的七分之一左右。

采样点格式（format = car-compact-1）：
    {"n": 点数, "d": [里程...], "lng": [...], "lat": [...], "ele": [海拔或 null...],
     "est": {"下标": 估算海拔}, "src": {"下标": 高程来源}, "tun": {"下标": 隧道名}}
后三项只在有隧道等特殊点时才出现。坐标是高德坐标，保留 6 位小数（约 0.1 米）。
"""

from __future__ import annotations

import functools
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Dict, List, Optional

from fastapi import APIRouter, Body, HTTPException


FORMAT = "car-compact-1"
KEPT_OPTION_KEYS = ("summary", "analysis", "strategy_label", "strategy_value", "recommendation_tags", "index")


def _number(value: Any, digits: int) -> Any:
    if value is None:
        return None
    rounded = round(float(value), digits)
    return int(rounded) if rounded == int(rounded) and digits <= 1 else rounded


def compact_samples(samples: List[dict]) -> dict:
    compact: Dict[str, Any] = {"n": len(samples), "d": [], "lng": [], "lat": [], "ele": []}
    estimated: Dict[str, Any] = {}
    source: Dict[str, Any] = {}
    tunnel: Dict[str, Any] = {}
    for index, item in enumerate(samples):
        compact["d"].append(_number(item.get("distance_m"), 1))
        compact["lng"].append(_number(item.get("lng"), 6))
        compact["lat"].append(_number(item.get("lat"), 6))
        compact["ele"].append(_number(item.get("elevation_m"), 1))
        if item.get("estimated_elevation_m") is not None:
            estimated[str(index)] = _number(item["estimated_elevation_m"], 1)
        if item.get("elevation_source") and item["elevation_source"] != "surface_dem":
            source[str(index)] = item["elevation_source"]
        if item.get("tunnel_name"):
            tunnel[str(index)] = item["tunnel_name"]
    if estimated:
        compact["est"] = estimated
    if source:
        compact["src"] = source
    if tunnel:
        compact["tun"] = tunnel
    return compact


def compact_option(option: dict) -> dict:
    route = option.get("route") or {}
    compact = {key: option[key] for key in KEPT_OPTION_KEYS if key in option}
    compact["route"] = {"distance_m": route.get("distance_m"), "duration_s": route.get("duration_s")}
    compact["samples"] = compact_samples(option.get("samples") or [])
    return compact


def _default_provider(payload: dict) -> dict:
    # main.py 引入车机路由，车机路由又要用 main.py 的算路函数；放到调用时再引入，避开循环引用。
    from pydantic import ValidationError

    from app import main

    try:
        request = main.AmapDrivingProfileRequest(**payload)
    except ValidationError as error:
        detail = [{"loc": list(item.get("loc", ())), "msg": item.get("msg", "")} for item in error.errors()]
        raise HTTPException(status_code=422, detail=detail) from error
    return fast_options(main, request)


# 原来的算路函数是一种策略一种策略排着队向高德要路线（长途要 4 次，每次约 1 秒）。
# 这里改成几种策略同时要，合并的规则和原函数完全一样：按策略顺序、去掉重复、最多 MAX_DRIVING_OPTIONS 条。
# 之后算高程仍然用原来的 build_driving_options。main.py 里缺了哪个辅助函数（版本对不上）就退回原函数。
# 线上实测（2026-11-16）：高德每秒只收 3 个路线请求。单独要“不走高速”、两种策略一起要都正常，
# 四种一起要时第四个必定被拒，立刻重试也还在同一秒里。
# 所以这里放一个全进程共用的限流器：任意 1.1 秒内最多放行 3 个发往高德的路线请求，多出来的排队等。
# 页面把方案分两批要（两个请求几乎同时到）、几个人同时算路，都靠它错开。
MAX_TOGETHER = 3
QPS_LIMIT = 3
QPS_WINDOW_S = 1.1


class AmapPacer:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._stamps: List[float] = []

    def wait(self) -> None:
        while True:
            with self._lock:
                now = time.monotonic()
                self._stamps = [stamp for stamp in self._stamps if now - stamp < QPS_WINDOW_S]
                if len(self._stamps) < QPS_LIMIT:
                    self._stamps.append(now)
                    return
                delay = QPS_WINDOW_S - (now - self._stamps[0])
            time.sleep(max(delay, 0.01))


_pacer = AmapPacer()


def reset_pacer() -> None:
    """测试用：清掉限流器记着的时间。"""
    global _pacer
    _pacer = AmapPacer()


# main.py 启动时把每个高程文件打开一次，之后所有请求共用这些打开的文件。
# 底层库（GDAL）不允许两个线程同时读同一个打开的文件：线上实测（2026-11-17）两个算路请求同时算高程时，
# 报 “IReadBlock failed … Not enough bytes in compressed block”，接口回 500。
# 页面把方案分两批要以后，每次生成路线都有两个请求同时算高程，所以这里给读取加一把全进程共用的锁。
# 锁加在 main.py 的 DemTile.elevation_at 上（所有接口读海拔都走它），手机 App 的接口也一并保护到。
_dem_lock = threading.RLock()
_dem_patch_lock = threading.Lock()
_DEM_GUARD_MARK = "_car_read_guard"


def protect_dem_reads(main: Any) -> bool:
    """让高程文件同一时刻只被一个线程读。重复调用没有副作用；main 里没有 DemTile 时什么都不做。"""
    with _dem_patch_lock:
        tile_class = getattr(main, "DemTile", None)
        original = getattr(tile_class, "elevation_at", None)
        if original is None:
            return False
        if getattr(original, _DEM_GUARD_MARK, False):
            return True

        @functools.wraps(original)
        def guarded(self: Any, *args: Any, **kwargs: Any) -> Any:
            with _dem_lock:
                return original(self, *args, **kwargs)

        setattr(guarded, _DEM_GUARD_MARK, True)
        tile_class.elevation_at = guarded
        return True


# 算高程（build_driving_options）是纯算处理器的活，Python 同一时刻只有一个线程真正在算。
# 线上实测（2026-11-16，遵义到成都，400 米采样）：一批 3 个方案单独算约 1.1 秒；两批撞在一起算，
# 各自都要 1.9～2.6 秒；3 个人同时生成路线（6 个请求），每个都要 5.2～5.5 秒，谁也快不了。
# 所以这一步排队：先到这一步的先算完，后到的等。总的活没变多，先到的不再被后到的拖慢。
# 另外限制同时在处理的算路请求数：再多就马上回 503（页面过几秒会自动再要），
# 免得请求越堆越多、每个都等到页面超时。被拒的请求还没向高德要路线，不占高德的额度。
MAX_IN_FLIGHT = 12  # 约等于 6 个人在同一刻点“生成路线”（每人两批）


class BuildQueue:
    """算高程的队：谁先来谁先算，一次只算一个。另外数着有多少个算路请求正在处理。"""

    def __init__(self) -> None:
        self._turn = threading.Condition()
        self._next_ticket = 0
        self._serving = 0
        self._count_lock = threading.Lock()
        self._in_flight = 0

    def admit(self) -> bool:
        """一个算路请求进来。已经太多时返回 False（这个请求不算数，不用 leave）。"""
        with self._count_lock:
            if self._in_flight >= MAX_IN_FLIGHT:
                return False
            self._in_flight += 1
            return True

    def leave(self) -> None:
        with self._count_lock:
            self._in_flight -= 1

    def __enter__(self) -> "BuildQueue":
        with self._turn:
            ticket = self._next_ticket
            self._next_ticket += 1
            while ticket != self._serving:
                self._turn.wait()
        return self

    def __exit__(self, *exc: Any) -> None:
        with self._turn:
            self._serving += 1
            self._turn.notify_all()


_build_queue = BuildQueue()


def reset_build_queue() -> None:
    """测试用。"""
    global _build_queue
    _build_queue = BuildQueue()


_NEEDED = (
    "get_amap_key",
    "resolve_driving_strategies",
    "fetch_amap_driving_routes",
    "driving_route_signature",
    "strategy_label",
    "build_driving_options",
    "MAX_DRIVING_OPTIONS",
)


def fetch_routes_together(main: Any, request: Any, failed: Optional[List[dict]] = None) -> List[dict]:
    """failed：传一个列表进来，最后还是没要到的策略会记在里面（策略、状态码、原因）。"""
    amap_key = main.get_amap_key()
    strategies = list(main.resolve_driving_strategies(request))

    def fetch(strategy: int) -> Any:
        _pacer.wait()  # 排队等限流器放行
        try:
            return main.fetch_amap_driving_routes(
                amap_key=amap_key,
                origin=request.origin,
                destination=request.destination,
                strategy=strategy,
                waypoints=request.waypoints,
            )
        except HTTPException as error:
            return error

    def refused(result: Any) -> bool:
        # 限流或上游出错才值得再要一次；“没有这样的路线”是明确的结果
        return isinstance(result, HTTPException) and (result.status_code == 429 or result.status_code >= 500)

    def fetch_all(indexes: List[int]) -> None:
        if len(indexes) > 1:
            with ThreadPoolExecutor(max_workers=min(MAX_TOGETHER, len(indexes))) as pool:
                results = list(pool.map(lambda index: fetch(strategies[index]), indexes))
        else:
            results = [fetch(strategies[index]) for index in indexes]
        for index, result in zip(indexes, results):
            fetched[index] = result

    fetched: Dict[int, Any] = {}
    fetch_all(list(range(len(strategies))))
    # 还是被拒的（别的接口也在用同一个高德账号，限流器管不到它们）再要一次
    again = [index for index in range(len(strategies)) if refused(fetched[index])]
    if again:
        fetch_all(again)

    routes: List[dict] = []
    seen: set = set()
    first_error: Optional[HTTPException] = None
    for index, strategy in enumerate(strategies):
        result = fetched[index]
        if isinstance(result, HTTPException):
            if first_error is None:
                first_error = result
            if failed is not None:
                failed.append({"strategy": strategy, "status": result.status_code, "detail": str(result.detail)[:120]})
            continue
        for route in result:
            signature = main.driving_route_signature(route)
            if signature in seen:
                continue
            seen.add(signature)
            routes.append(
                {
                    **route,
                    "waypoints": request.waypoints or [],
                    "strategy_value": strategy,
                    "strategy_label": main.strategy_label(strategy),
                }
            )
            if len(routes) >= main.MAX_DRIVING_OPTIONS:
                return routes
    if not routes and first_error is not None:
        raise first_error
    if not routes:
        raise HTTPException(status_code=404, detail="高德没有返回可用路线")
    return routes


def fast_options(main: Any, request: Any) -> dict:
    protect_dem_reads(main)
    if not all(hasattr(main, name) for name in _NEEDED):
        return main.amap_driving_options(request)
    queue = _build_queue
    if not queue.admit():
        raise HTTPException(status_code=503, detail="服务器正忙，请稍后再试")
    try:
        started = time.perf_counter()
        failed: List[dict] = []
        routes = fetch_routes_together(main, request, failed)
        fetched = time.perf_counter()
        with queue:  # 排队等着算高程
            entered = time.perf_counter()
            try:
                result = main.build_driving_options(routes, request.sample_interval_m, request.waypoints, getattr(request, "ev_context", None))
            except ValueError as error:
                raise HTTPException(status_code=400, detail=str(error)) from error
            built = time.perf_counter()
    finally:
        queue.leave()
    # 各阶段花了多久，车机页面会记进行车日志，方便看慢在哪：
    # fetch_ms 向高德要路线（含限流排队）、wait_ms 排队等着算高程、build_ms 算高程
    # failed：最后还是没要到的策略和原因，排查“怎么少了一种方案”时看这里
    result["timing"] = {
        "fetch_ms": round((fetched - started) * 1000),
        "wait_ms": round((entered - fetched) * 1000),
        "build_ms": round((built - entered) * 1000),
        "failed": failed,
    }
    return result


_provider: Optional[Callable[[dict], dict]] = None
_provider_lock = threading.Lock()


def set_options_provider(provider: Optional[Callable[[dict], dict]]) -> None:
    """测试用：换掉真正的算路函数。"""
    global _provider
    with _provider_lock:
        _provider = provider


router = APIRouter()


def _protect_on_startup() -> None:
    # 服务一启动就保护，不等第一个车机请求。出任何问题都不能挡住服务启动。
    try:
        from app import main

        protect_dem_reads(main)
    except Exception:
        pass


router.add_event_handler("startup", _protect_on_startup)


@router.post("/api/car/route-options")
def car_route_options(payload: dict = Body(...)) -> dict:
    with _provider_lock:
        provider = _provider or _default_provider
    data = provider(payload) or {}
    body = {"format": FORMAT, "options": [compact_option(option) for option in data.get("options") or []]}
    if isinstance(data.get("timing"), dict):
        body["timing"] = data["timing"]
    return body
