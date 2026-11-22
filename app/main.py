from __future__ import annotations

import math
import os
import re
import json
import base64
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Optional, Union

import rasterio
from fastapi import Depends, FastAPI, HTTPException
from fastapi.responses import RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator

from app.car_routes import router as car_router


BASE_DIR = Path(__file__).resolve().parents[1]
DATA_DIR = BASE_DIR / "data"
DEFAULT_DEM_DIR = DATA_DIR / "dem"  # scripts/download_dem.py 默认下到这里
STATIC_DIR = BASE_DIR / "static"
EARTH_RADIUS_M = 6_371_008.8
ELEVATION_MODEL_VERSION = 7
ASCENT_NOISE_THRESHOLD_M = 3
SEGMENT_MIN_DISTANCE_M = 300
SEGMENT_MIN_ELEVATION_CHANGE_M = 12
SEGMENT_MIN_GRADE_RATIO = 0.012
SEGMENT_MAX_REQUIRED_ELEVATION_CHANGE_M = 30
SEGMENT_REVERSE_TOLERANCE_DISTANCE_M = 1000
SEGMENT_REVERSE_TOLERANCE_ELEVATION_M = 30
MAX_ANALYSIS_SEGMENTS_PER_TYPE = 12
TUNNEL_PORTAL_MAX_SAMPLE_GAP_M = 600
TUNNEL_PORTAL_MAX_GRADE_RATIO = 0.04
TUNNEL_PORTAL_MIN_ELEVATION_ALLOWANCE_M = 30
TUNNEL_SURFACE_ANOMALY_SHOULDER_M = 20
TUNNEL_SURFACE_ANOMALY_MIN_M = 50
TUNNEL_SURFACE_ANOMALY_STRONG_M = 80
TUNNEL_SURFACE_ANOMALY_MIN_SAMPLES = 2
TUNNEL_MAX_CORRECTION_DISTANCE_M = 3_000
TUNNEL_CORRIDOR_MAX_STEP_DISTANCE_M = 6_000
TUNNEL_CORRIDOR_MAX_DISTANCE_M = 30_000
TUNNEL_CORRIDOR_MAX_GAP_M = 50
TUNNEL_CORRIDOR_MAX_MIXED_BRIDGE_STEP_M = 2_000
TUNNEL_FULL_INTERPOLATION_MAX_DISTANCE_M = 12_000
TUNNEL_INFERRED_MAX_DISTANCE_M = 15_000
TUNNEL_INFERRED_MIN_PEAK_M = 50
TUNNEL_INFERRED_PORTAL_RETURN_M = 200
TUNNEL_INFERRED_PORTAL_STABLE_SAMPLES = 3
TUNNEL_INFERRED_PORTAL_MAX_VARIATION_M = 150
BRIDGE_STEEP_EDGE_GRADE_RATIO = 0.15
BRIDGE_ANCHOR_MAX_GRADE_RATIO = 0.08
BRIDGE_SURFACE_ANOMALY_MIN_M = 50
BRIDGE_SURFACE_ANOMALY_SHOULDER_M = 20
BRIDGE_MIN_ESTIMATE_DISTANCE_M = 400
BRIDGE_MAX_ESTIMATE_DISTANCE_M = 3_000
BRIDGE_MAX_VALLEY_GAP_M = 600
AMAP_DRIVING_URL = "https://restapi.amap.com/v3/direction/driving"
AMAP_INPUTTIPS_URL = "https://restapi.amap.com/v3/assistant/inputtips"
AMAP_REGEOCODE_URL = "https://restapi.amap.com/v3/geocode/regeo"
AMAP_STATIC_MAP_URL = "https://restapi.amap.com/v3/staticmap"
STATIC_MAP_PATH_POINT_LIMIT = 80
MAX_MOBILE_ROUTE_POLYLINE_POINTS = 1200
MAX_MOBILE_ROUTE_PROFILE_SAMPLES = 1800
MAX_ROUTE_PROFILE_SAMPLES = 20_000
LONG_ROUTE_FINE_SAMPLE_THRESHOLD_M = 200_000
LONG_ROUTE_FINE_SAMPLE_MIN_INTERVAL_M = 500
EV_TREND_WINDOW_METERS = (5_000, 10_000, 30_000, 50_000, 100_000)
EV_REFERENCE_DISCLAIMER = "基于路线高程和选填车辆信息估算，仅供参考，不代表真实车辆能耗或剩余续航。"
DEFAULT_SEARCH_LNG = 104.0668
DEFAULT_SEARCH_LAT = 30.5728
DEFAULT_SUGGESTION_LIMIT = 8
MAX_DRIVING_OPTIONS = 6
AMAP_STRATEGY_LABELS = {
    0: "高德默认",
    2: "距离优先",
    10: "高德推荐",
    12: "躲避拥堵",
    13: "不走高速",
    14: "费用最低",
    19: "高速优先",
    20: "高速避堵",
}
REGION_KEYWORDS = (
    "北京",
    "天津",
    "上海",
    "重庆",
    "河北",
    "山西",
    "辽宁",
    "吉林",
    "黑龙江",
    "江苏",
    "浙江",
    "安徽",
    "福建",
    "江西",
    "山东",
    "河南",
    "湖北",
    "湖南",
    "广东",
    "海南",
    "四川",
    "贵州",
    "云南",
    "陕西",
    "甘肃",
    "青海",
    "台湾",
    "内蒙古",
    "广西",
    "西藏",
    "宁夏",
    "新疆",
    "香港",
    "澳门",
)


def load_local_env(path: Path) -> None:
    if not path.exists():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


if os.environ.get("GC_SKIP_LOCAL_ENV") != "1":
    load_local_env(BASE_DIR / ".env")


def resolve_dem_data_dir() -> Path:
    raw_path = os.environ.get("DEM_DATA_DIR")
    if not raw_path:
        return DEFAULT_DEM_DIR
    path = Path(raw_path).expanduser()
    if not path.is_absolute():
        path = BASE_DIR / path
    return path


DEM_DATA_DIR = resolve_dem_data_dir()


app = FastAPI(title="览蔚高程 · 车机版", version="0.17.2")
app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
app.include_router(car_router)


class Point(BaseModel):
    lng: float
    lat: float


class EvContext(BaseModel):
    current_soc_percent: Optional[float] = Field(default=None, ge=0, le=100)
    displayed_range_km: Optional[float] = Field(default=None, ge=0, le=2000)
    consumption_kwh_per_100km: Optional[float] = Field(default=None, ge=1, le=80)
    battery_capacity_kwh: Optional[float] = Field(default=None, ge=1, le=300)
    reserve_range_km: Optional[float] = Field(default=None, ge=0, le=500)


class AmapDrivingProfileRequest(BaseModel):
    origin: Point
    destination: Point
    waypoints: Optional[list[Point]] = Field(default=None, max_length=5)
    sample_interval_m: int = Field(default=200, ge=20, le=2000)
    strategy: int = Field(default=0, ge=0, le=20)
    strategies: Optional[list[int]] = Field(default=None, max_length=6)
    ev_context: Optional[EvContext] = None

    @field_validator("strategies")
    @classmethod
    def validate_strategies(cls, strategies: Optional[list[int]]) -> Optional[list[int]]:
        if strategies is None:
            return None
        cleaned: list[int] = []
        for value in strategies:
            strategy = int(value)
            if not 0 <= strategy <= 20:
                raise ValueError("路线策略超出合法范围")
            if strategy not in cleaned:
                cleaned.append(strategy)
        return cleaned

    @field_validator("waypoints")
    @classmethod
    def validate_waypoints(cls, waypoints: Optional[list[Point]]) -> Optional[list[Point]]:
        if waypoints is None:
            return None
        cleaned: list[Point] = []
        for point in waypoints:
            validate_lng_lat(point)
            cleaned.append(point)
        return cleaned


class PlaceSuggestionsQuery(BaseModel):
    keyword: str
    lng: Optional[float] = None
    lat: Optional[float] = None
    limit: int = Field(default=DEFAULT_SUGGESTION_LIMIT, ge=1, le=20)


class ReverseGeocodeQuery(BaseModel):
    lng: float = Field(ge=-180, le=180)
    lat: float = Field(ge=-90, le=90)
    coord: Literal["wgs84", "gcj02"] = "gcj02"


class AmapStaticRouteMapRequest(BaseModel):
    points: list[Point] = Field(min_length=2, max_length=20000)
    coord: Literal["wgs84", "gcj02"] = "gcj02"
    origin: Optional[Point] = None
    destination: Optional[Point] = None
    current: Optional[Point] = None
    highlight_points: Optional[list[Point]] = Field(default=None, max_length=1000)
    draw_route: bool = True
    draw_markers: bool = True
    draw_highlight: bool = True
    map_style: Literal["standard"] = "standard"
    width: int = Field(default=720, ge=240, le=1024)
    height: int = Field(default=420, ge=180, le=1024)

    @field_validator("points", "highlight_points")
    @classmethod
    def validate_map_points(cls, points: Optional[list[Point]]) -> Optional[list[Point]]:
        if points is None:
            return None
        for point in points:
            validate_lng_lat(point)
        return points


@dataclass
class DemTile:
    path: Path
    dataset: rasterio.io.DatasetReader

    @property
    def bounds(self) -> dict[str, float]:
        b = self.dataset.bounds
        return {
            "left": b.left,
            "bottom": b.bottom,
            "right": b.right,
            "top": b.top,
        }

    @property
    def resolution_maybe_deg(self) -> tuple[float, float]:
        return self.dataset.res

    def contains(self, lng: float, lat: float) -> bool:
        b = self.dataset.bounds
        return b.left <= lng < b.right and b.bottom < lat <= b.top

    def elevation_at(self, lng: float, lat: float) -> Optional[int]:
        if not self.contains(lng, lat):
            return None
        row, col = self.dataset.index(lng, lat)
        if row < 0 or col < 0 or row >= self.dataset.height or col >= self.dataset.width:
            return None
        value = self.dataset.read(1, window=((row, row + 1), (col, col + 1)), masked=True)[0, 0]
        if getattr(value, "mask", False):
            return None
        elevation = int(value)
        if self.dataset.nodata is not None and elevation == int(self.dataset.nodata):
            return None
        return elevation


class ElevationStore:
    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.tiles = self._load_tiles(data_dir)
        if not self.tiles:
            raise RuntimeError(
                f"没有在 {data_dir} 找到 .img 高程文件。先运行 python3 scripts/download_dem.py 下载高程数据，"
                "或者把 DEM_DATA_DIR 指向已经下好的目录"
            )
        self.tile_index = self._build_tile_index(self.tiles)
        self.coverage_bounds = self._build_coverage_bounds(self.tiles)

    @staticmethod
    def _load_tiles(data_dir: Path) -> list[DemTile]:
        tiles: list[DemTile] = []
        for path in sorted(data_dir.glob("*.img")):
            ds = rasterio.open(path)
            if ds.crs and ds.crs.to_epsg() != 4326:
                ds.close()
                continue
            tiles.append(DemTile(path=path, dataset=ds))
        return tiles

    @staticmethod
    def _build_tile_index(tiles: list[DemTile]) -> dict[tuple[int, int], list[DemTile]]:
        index: dict[tuple[int, int], list[DemTile]] = {}
        for tile in tiles:
            b = tile.dataset.bounds
            left = math.floor(b.left)
            right = math.floor(b.right - 1e-9)
            bottom = math.floor(b.bottom)
            top = math.floor(b.top - 1e-9)
            for lng_bucket in range(left, right + 1):
                for lat_bucket in range(bottom, top + 1):
                    index.setdefault((lng_bucket, lat_bucket), []).append(tile)
        return index

    @staticmethod
    def _build_coverage_bounds(tiles: list[DemTile]) -> dict[str, float]:
        left = min(tile.dataset.bounds.left for tile in tiles)
        right = max(tile.dataset.bounds.right for tile in tiles)
        bottom = min(tile.dataset.bounds.bottom for tile in tiles)
        top = max(tile.dataset.bounds.top for tile in tiles)
        return {"left": left, "bottom": bottom, "right": right, "top": top}

    def metadata(self) -> list[dict]:
        result = []
        for tile in self.tiles:
            ds = tile.dataset
            result.append(
                {
                    "name": tile.path.name,
                    "bounds": tile.bounds,
                    "width": ds.width,
                    "height": ds.height,
                    "crs": str(ds.crs),
                    "resolution_deg": list(tile.resolution_maybe_deg),
                    "nodata": ds.nodata,
                }
            )
        return result

    def elevation_at(self, lng: float, lat: float) -> Optional[int]:
        key = (math.floor(lng), math.floor(lat))
        candidates = self.tile_index.get(key) or self.tiles
        for tile in candidates:
            elevation = tile.elevation_at(lng, lat)
            if elevation is not None:
                return elevation
        return None


store = ElevationStore(DEM_DATA_DIR)


@app.get("/", include_in_schema=False)
def index() -> RedirectResponse:
    return RedirectResponse("/static/car/index.html", status_code=302)


@app.get("/api/dems")
def dem_metadata() -> dict:
    return {"data_dir": str(store.data_dir), "coverage_bounds": store.coverage_bounds, "tiles": store.metadata()}


@app.get("/api/health")
def health() -> dict:
    return {
        "status": "ok",
        "dem_data_dir": str(store.data_dir),
        "dem_tile_count": len(store.tiles),
        "dem_index_bucket_count": len(store.tile_index),
        "dem_coverage_bounds": store.coverage_bounds,
        "tiles": [tile.path.name for tile in store.tiles],
    }


def amap_driving_options(request: AmapDrivingProfileRequest) -> dict:
    amap_key = get_amap_key()
    routes = fetch_multi_strategy_driving_routes(
        amap_key=amap_key,
        origin=request.origin,
        destination=request.destination,
        waypoints=request.waypoints,
        strategies=resolve_driving_strategies(request),
    )
    try:
        return build_driving_options(routes, request.sample_interval_m, request.waypoints, request.ev_context)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


def amap_static_route_map(request: AmapStaticRouteMapRequest) -> dict:
    amap_key = get_amap_key()
    map_request = normalize_static_map_request(request)
    image_bytes, content_type = fetch_amap_static_route_map(amap_key, map_request)
    mime = content_type.split(";", 1)[0].strip() if content_type else "image/png"
    if not mime.startswith("image/"):
        mime = "image/png"
    return {
        "provider": "amap-staticmap",
        "attribution": "高德地图",
        "image_data_url": f"data:{mime};base64,{base64.b64encode(image_bytes).decode('ascii')}",
        "point_count": len(request.points),
        "highlight_point_count": len(request.highlight_points or []),
        "map_view": build_static_map_view(map_request),
    }


def build_route_profile(
    route: dict,
    sample_interval_m: int,
    waypoints: Optional[list[Point]] = None,
    ev_context: Optional[Union[EvContext, dict]] = None,
) -> dict:
    route_points = route["points"]
    polyline_distance_m = route_polyline_distance_m(route["points"])
    effective_interval_m = effective_route_sample_interval_m(route["points"], sample_interval_m, polyline_distance_m)
    profile = build_elevation_profile(
        route["points"],
        "gcj02",
        effective_interval_m,
        route.get("tunnel_segments") or [],
        route.get("steps") or [],
    )
    route_distance_m = float(route["distance_m"])
    distance_gap_ratio = calculate_distance_gap_ratio(route_distance_m, polyline_distance_m)
    response_points = thin_mobile_route_points(route_points)
    profile["sample_interval_m_requested"] = sample_interval_m
    profile["sample_interval_m_effective"] = effective_interval_m
    profile["sample_interval_adjusted"] = effective_interval_m != sample_interval_m
    projected_waypoints = project_waypoints_along_route(route_points, waypoints or route.get("waypoints") or [])
    profile["route"] = {
        "provider": "amap",
        "coord": "gcj02",
        "distance_m": route["distance_m"],
        "duration_s": route["duration_s"],
        "polyline_distance_m": round(polyline_distance_m, 1),
        "distance_gap_ratio": distance_gap_ratio,
        "point_count": len(route_points),
        "returned_point_count": len(response_points),
        "waypoints": projected_waypoints,
        "points": [{"longitude": point.lng, "latitude": point.lat} for point in response_points],
        "steps": route.get("steps") or [],
        "tunnel_segments": profile.get("tunnel_segments") or [],
        "bridge_segments": profile.get("bridge_segments") or [],
    }
    profile["ev_context"] = ev_context_payload(ev_context)
    profile["ev_analysis"] = build_ev_analysis(profile["samples"], profile["summary"], ev_context)
    return profile


def build_driving_options(
    routes: list[dict],
    sample_interval_m: int,
    waypoints: Optional[list[Point]] = None,
    ev_context: Optional[Union[EvContext, dict]] = None,
) -> dict:
    options = []
    for index, route in enumerate(routes):
        if ev_context is None:
            profile = build_route_profile(route, sample_interval_m, waypoints or route.get("waypoints"))
        else:
            profile = build_route_profile(route, sample_interval_m, waypoints or route.get("waypoints"), ev_context)
        profile["index"] = index
        profile["strategy_value"] = route.get("strategy_value")
        profile["strategy_label"] = route.get("strategy_label") or strategy_label(route.get("strategy_value"))
        profile["recommendation_tags"] = []
        options.append(profile)

    if options:
        shortest = min(options, key=lambda item: item["summary"].get("distance_m") or float("inf"))
        fastest = min(options, key=lambda item: item["route"]["duration_s"] or float("inf"))
        shortest["recommendation_tags"].append("更短")
        fastest["recommendation_tags"].append("更快")
        elevation_options = [
            item
            for item in options
            if (item.get("ev_analysis") or {}).get("elevation_status") == "available"
            and float((item.get("summary") or {}).get("coverage_ratio") or 0) >= 0.8
        ]
        if elevation_options:
            easiest = min(
                elevation_options,
                key=lambda item: item["summary"].get("total_ascent_m")
                if item["summary"].get("total_ascent_m") is not None
                else float("inf"),
            )
            efficient = min(
                elevation_options,
                key=lambda item: (
                    (item.get("ev_analysis") or {}).get("energy_pressure_level", 1),
                    item["summary"].get("total_ascent_m") or 0,
                    item["summary"].get("distance_m") or 0,
                ),
            )
            most_recovery = max(
                elevation_options,
                key=lambda item: item["summary"].get("total_descent_m") or 0,
            )
            most_variable = max(
                elevation_options,
                key=lambda item: (item["summary"].get("total_ascent_m") or 0)
                + (item["summary"].get("total_descent_m") or 0),
            )
            easiest["recommendation_tags"].append("更少爬升")
            efficient["recommendation_tags"].append("更省电参考")
            easiest["recommendation_tags"].append("爬升更平缓")
            if (most_recovery["summary"].get("total_descent_m") or 0) > 0:
                most_recovery["recommendation_tags"].append("下降回收多")
            if (
                (most_variable["summary"].get("total_ascent_m") or 0)
                + (most_variable["summary"].get("total_descent_m") or 0)
            ) > 0:
                most_variable["recommendation_tags"].append("高程波动大")
        options[0]["recommendation_tags"].append("高德默认")
    return {"options": options}


def strategy_label(strategy: Optional[int]) -> str:
    if strategy is None:
        return "路线方案"
    return AMAP_STRATEGY_LABELS.get(int(strategy), f"策略 {strategy}")


def resolve_driving_strategies(request: AmapDrivingProfileRequest) -> list[int]:
    strategies = request.strategies if request.strategies else [request.strategy]
    cleaned: list[int] = []
    for strategy in strategies:
        value = int(strategy)
        if value not in cleaned:
            cleaned.append(value)
    return cleaned[:MAX_DRIVING_OPTIONS]


def driving_route_signature(route: dict) -> tuple:
    points = route.get("points") or []
    first = points[0] if points else None
    last = points[-1] if points else None
    first_key = (round(first.lng, 5), round(first.lat, 5)) if first else None
    last_key = (round(last.lng, 5), round(last.lat, 5)) if last else None
    return (
        int(round((route.get("distance_m") or 0) / 10.0) * 10),
        int(round((route.get("duration_s") or 0) / 10.0) * 10),
        first_key,
        last_key,
    )


def fetch_multi_strategy_driving_routes(
    amap_key: str,
    origin: Point,
    destination: Point,
    waypoints: Optional[list[Point]],
    strategies: list[int],
) -> list[dict]:
    routes: list[dict] = []
    seen: set[tuple] = set()
    first_error: Optional[HTTPException] = None
    for strategy in strategies:
        try:
            fetched_routes = fetch_amap_driving_routes(
                amap_key=amap_key,
                origin=origin,
                destination=destination,
                strategy=strategy,
                waypoints=waypoints,
            )
        except HTTPException as exc:
            if first_error is None:
                first_error = exc
            continue
        for route in fetched_routes:
            signature = driving_route_signature(route)
            if signature in seen:
                continue
            seen.add(signature)
            routes.append(
                {
                    **route,
                    "waypoints": waypoints or [],
                    "strategy_value": strategy,
                    "strategy_label": strategy_label(strategy),
                }
            )
            if len(routes) >= MAX_DRIVING_OPTIONS:
                return routes
    if not routes and first_error is not None:
        raise first_error
    if not routes:
        raise HTTPException(status_code=404, detail="高德没有返回可用路线")
    return routes


def validate_lng_lat(point: Point) -> None:
    if not (-180 <= point.lng <= 180 and -90 <= point.lat <= 90):
        raise ValueError("经纬度超出合法范围")


def format_map_point(point: Point) -> str:
    return f"{point.lng:.6f},{point.lat:.6f}"


def thin_static_map_points(points: list[Point], limit: int = STATIC_MAP_PATH_POINT_LIMIT) -> list[Point]:
    if len(points) <= limit:
        return points
    step = max(1, math.ceil((len(points) - 1) / (limit - 1)))
    thinned = [points[index] for index in range(0, len(points), step)]
    if len(thinned) >= limit:
        thinned = thinned[: limit - 1]
    if thinned[-1] != points[-1]:
        thinned.append(points[-1])
    return thinned


def thin_mobile_route_points(points: list[Point], limit: int = MAX_MOBILE_ROUTE_POLYLINE_POINTS) -> list[Point]:
    if len(points) <= limit:
        return points
    step = max(1, math.ceil((len(points) - 1) / (limit - 1)))
    thinned = [points[index] for index in range(0, len(points), step)]
    if len(thinned) >= limit:
        thinned = thinned[: limit - 1]
    if thinned[-1] != points[-1]:
        thinned.append(points[-1])
    return thinned


def normalize_static_map_request(request: AmapStaticRouteMapRequest) -> AmapStaticRouteMapRequest:
    if request.coord == "gcj02":
        return request

    def convert(point: Optional[Point]) -> Optional[Point]:
        if point is None:
            return None
        lng, lat = wgs84_to_gcj02(point.lng, point.lat)
        return Point(lng=lng, lat=lat)

    return AmapStaticRouteMapRequest(
        points=[convert(point) for point in request.points],
        coord="gcj02",
        origin=convert(request.origin),
        destination=convert(request.destination),
        current=convert(request.current),
        highlight_points=[convert(point) for point in request.highlight_points] if request.highlight_points else None,
        draw_route=request.draw_route,
        draw_markers=request.draw_markers,
        draw_highlight=request.draw_highlight,
        map_style=request.map_style,
        width=request.width,
        height=request.height,
    )


def build_static_marker_param(request: AmapStaticRouteMapRequest) -> str:
    markers = []
    origin = request.origin or request.points[0]
    destination = request.destination or request.points[-1]
    markers.append(f"mid,0x2F9E68,起:{format_map_point(origin)}")
    markers.append(f"mid,0xB5792E,终:{format_map_point(destination)}")
    if request.current:
        markers.append(f"mid,0x4A8DFF,我:{format_map_point(request.current)}")
    return "|".join(markers)


def mercator_world_point_at_zoom0(point: Point) -> tuple[float, float]:
    sin_lat = math.sin(math.radians(point.lat))
    clipped_sin = min(0.9999, max(-0.9999, sin_lat))
    return (
        ((point.lng + 180) / 360) * 256,
        (0.5 - math.log((1 + clipped_sin) / (1 - clipped_sin)) / (4 * math.pi)) * 256,
    )


def estimate_static_map_zoom(points: list[Point], width: int = 720, height: int = 420) -> int:
    if len(points) < 2:
        return 15
    pixels = [mercator_world_point_at_zoom0(point) for point in points]
    span_x = max(x for x, _y in pixels) - min(x for x, _y in pixels)
    span_y = max(y for _x, y in pixels) - min(y for _x, y in pixels)
    if span_x <= 0.000001 and span_y <= 0.000001:
        return 15
    available_width = max(1, width * 0.82)
    available_height = max(1, height * 0.78)
    zoom_for_width = math.log2(available_width / max(span_x, 0.000001))
    zoom_for_height = math.log2(available_height / max(span_y, 0.000001))
    return max(3, min(15, int(math.floor(min(zoom_for_width, zoom_for_height)))))


def build_static_path_param(points: list[Point], color: str, width: int, opacity: float) -> str:
    return f"{width},{color},{opacity},,:{';'.join(format_map_point(point) for point in points)}"


def build_static_map_view(request: AmapStaticRouteMapRequest) -> dict:
    lngs = [point.lng for point in request.points]
    lats = [point.lat for point in request.points]
    center_lng = (min(lngs) + max(lngs)) / 2
    center_lat = (min(lats) + max(lats)) / 2
    return {
        "center": {"lng": center_lng, "lat": center_lat},
        "coord": "gcj02",
        "zoom": estimate_static_map_zoom(request.points, request.width, request.height),
        "width": request.width,
        "height": request.height,
        "scale": 2,
    }


def build_static_map_url(amap_key: str, request: AmapStaticRouteMapRequest) -> str:
    route_points = thin_static_map_points(request.points or []) if request.draw_route else []
    highlight_points = thin_static_map_points(request.highlight_points or []) if request.draw_highlight else []
    paths = []
    if len(route_points) >= 2:
        paths.append(build_static_path_param(route_points, "0x145A66", 5, 0.96))
    if len(highlight_points) >= 2:
        paths.append(build_static_path_param(highlight_points, "0xFF9F3F", 5, 0.92))
    map_view = build_static_map_view(request)
    params = {
        "key": amap_key,
        "location": f"{map_view['center']['lng']:.6f},{map_view['center']['lat']:.6f}",
        "zoom": str(map_view["zoom"]),
        "size": f"{request.width}*{request.height}",
        "scale": "2",
        "traffic": "0",
    }
    if request.draw_markers:
        params["markers"] = build_static_marker_param(request)
    if paths:
        params["paths"] = "|".join(paths)
    return f"{AMAP_STATIC_MAP_URL}?{urllib.parse.urlencode(params, safe='|:,;')}"


def fetch_amap_static_route_map(amap_key: str, request: AmapStaticRouteMapRequest) -> tuple[bytes, str]:
    url = build_static_map_url(amap_key, request)
    http_request = urllib.request.Request(url, headers={"User-Agent": "gc-elevation-profile/0.1"})
    try:
        with urllib.request.urlopen(http_request, timeout=12) as response:
            image_bytes = response.read()
            content_type = response.getheader("Content-Type", "image/png")
    except Exception as exc:
        raise HTTPException(status_code=502, detail="请求高德静态地图失败，请稍后重试") from exc

    if not image_bytes:
        raise HTTPException(status_code=502, detail="高德静态地图没有返回图片")
    if not content_type.startswith("image/"):
        detail = "高德静态地图接口返回失败"
        try:
            payload = json.loads(image_bytes.decode("utf-8"))
            info = payload.get("info") or payload.get("message")
            if info:
                detail = f"{detail}：{info}"
        except Exception:
            pass
        raise HTTPException(status_code=502, detail=detail)
    return image_bytes, content_type


def place_suggestions(query: PlaceSuggestionsQuery = Depends()) -> dict:
    amap_key = get_amap_key()
    keyword = query.keyword.strip()
    if not keyword:
        raise HTTPException(status_code=400, detail="请输入要搜索的地名")

    location = None
    if not keyword_has_explicit_region(keyword):
        lng = DEFAULT_SEARCH_LNG if query.lng is None else query.lng
        lat = DEFAULT_SEARCH_LAT if query.lat is None else query.lat
        if not (-180 <= lng <= 180 and -90 <= lat <= 90):
            raise HTTPException(status_code=400, detail="当前位置经纬度超出合法范围")
        location = Point(lng=lng, lat=lat)

    suggestions = fetch_amap_place_suggestions(
        amap_key=amap_key,
        keyword=keyword,
        location=location,
        limit=query.limit,
    )
    if not suggestions:
        raise HTTPException(status_code=404, detail="没有找到可用地点，请换一个更具体的地名")
    return {"suggestions": suggestions}


def reverse_geocode(query: ReverseGeocodeQuery = Depends()) -> dict:
    amap_key = get_amap_key()
    lng, lat = wgs84_to_gcj02(query.lng, query.lat) if query.coord == "wgs84" else (query.lng, query.lat)
    point = Point(lng=lng, lat=lat)
    params = {
        "key": amap_key,
        "location": f"{point.lng},{point.lat}",
        "extensions": "all",
        "output": "json",
    }
    payload = fetch_amap_json(AMAP_REGEOCODE_URL, params, "逆地理编码")
    ensure_amap_success(payload, "逆地理编码")
    return parse_reverse_geocode(payload, point, query)


def get_amap_key() -> str:
    amap_key = os.environ.get("AMAP_WEB_SERVICE_KEY") or os.environ.get("AMAP_KEY")
    if not amap_key:
        raise HTTPException(status_code=500, detail="缺少 AMAP_WEB_SERVICE_KEY，请先在 .env 里配置高德 Web服务 Key")
    return amap_key


def surface_elevation_of(sample: dict) -> Optional[float]:
    value = sample.get("surface_elevation_m")
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def tunnel_portal_anchor(
    samples: list[dict],
    boundary_distance_m: float,
    side: Literal["before", "after"],
    maximum_gap_m: float,
) -> Optional[dict]:
    candidates = []
    for sample in samples:
        elevation = surface_elevation_of(sample)
        if elevation is None:
            continue
        distance_m = float(sample.get("distance_m") or 0)
        gap_m = boundary_distance_m - distance_m if side == "before" else distance_m - boundary_distance_m
        if gap_m <= 0 or gap_m > maximum_gap_m:
            continue
        candidates.append((gap_m, distance_m, elevation))
    if not candidates:
        return None
    gap_m, distance_m, elevation = min(candidates, key=lambda item: item[0])
    return {
        "distance_m": round(distance_m, 1),
        "elevation_m": round(elevation, 1),
        "gap_m": round(gap_m, 1),
    }


def tunnel_portal_pair_is_plausible(
    entrance: dict,
    exit_anchor: dict,
    tunnel_distance_m: float,
) -> bool:
    elevation_change_m = abs(float(exit_anchor["elevation_m"]) - float(entrance["elevation_m"]))
    maximum_change_m = max(
        float(TUNNEL_PORTAL_MIN_ELEVATION_ALLOWANCE_M),
        max(1.0, float(tunnel_distance_m or 0)) * TUNNEL_PORTAL_MAX_GRADE_RATIO,
    )
    return elevation_change_m <= maximum_change_m


def tunnel_entrance_anchor_is_trusted(entrance: Optional[dict], sample_interval_m: int) -> bool:
    if entrance is None:
        return False
    effective_interval_m = max(1.0, float(sample_interval_m or 0))
    return float(entrance.get("distance_m") or 0) > effective_interval_m


def unresolved_tunnel_interval_is_trusted(segment: dict) -> bool:
    start_distance_m = float(segment.get("start_distance_m") or 0)
    end_distance_m = float(segment.get("end_distance_m") or start_distance_m)
    distance_m = end_distance_m - start_distance_m
    if distance_m <= 0:
        return False
    if segment.get("correction_mode") == "full_corridor":
        return bool(segment.get("source_segments")) and distance_m <= TUNNEL_CORRIDOR_MAX_DISTANCE_M
    if segment.get("confidence") == "high":
        return distance_m <= TUNNEL_MAX_CORRECTION_DISTANCE_M
    evidence = set(segment.get("evidence") or [])
    return (
        segment.get("confidence") == "candidate"
        and {"road", "previous_assistant_action"}.issubset(evidence)
        and distance_m <= TUNNEL_INFERRED_MAX_DISTANCE_M
    )


def mark_tunnel_samples_unresolved(samples: list[dict], segment: dict) -> int:
    if not unresolved_tunnel_interval_is_trusted(segment):
        return 0
    start_distance_m = (
        0.0
        if segment.get("reason") == "untrusted_route_start_portal"
        else float(segment.get("start_distance_m") or 0)
    )
    end_distance_m = float(segment.get("end_distance_m") or start_distance_m)
    unresolved_count = 0
    for sample in samples:
        distance_m = float(sample.get("distance_m") or 0)
        if distance_m < start_distance_m or distance_m > end_distance_m:
            continue
        if surface_elevation_of(sample) is None:
            continue
        if sample.get("elevation_source") not in {"surface_dem", "surface_dem_tunnel_unresolved"}:
            continue
        sample["elevation_m"] = None
        sample["elevation_source"] = "surface_dem_tunnel_unresolved"
        sample["tunnel_name"] = segment.get("name") or ""
        unresolved_count += 1
    return unresolved_count


def infer_tunnel_segment_from_surface(samples: list[dict], segment: dict) -> Optional[dict]:
    start_distance_m = float(segment.get("start_distance_m") or 0)
    source_end_distance_m = float(segment.get("end_distance_m") or start_distance_m)
    if source_end_distance_m <= start_distance_m:
        return None
    entrance = tunnel_portal_anchor(
        samples,
        start_distance_m,
        "before",
        float(TUNNEL_PORTAL_MAX_SAMPLE_GAP_M),
    )
    if entrance is None:
        return None
    maximum_scan_distance_m = min(
        source_end_distance_m,
        start_distance_m + float(TUNNEL_INFERRED_MAX_DISTANCE_M),
    )
    scan_samples = []
    for sample in samples:
        distance_m = float(sample.get("distance_m") or 0)
        elevation_m = surface_elevation_of(sample)
        if elevation_m is None or distance_m <= start_distance_m or distance_m > maximum_scan_distance_m:
            continue
        scan_samples.append({"sample": sample, "distance_m": distance_m, "elevation_m": elevation_m})
    if len(scan_samples) < TUNNEL_INFERRED_PORTAL_STABLE_SAMPLES + TUNNEL_SURFACE_ANOMALY_MIN_SAMPLES:
        return None
    entrance_elevation_m = float(entrance["elevation_m"])
    peak_index = max(
        range(len(scan_samples)),
        key=lambda index: scan_samples[index]["elevation_m"] - entrance_elevation_m,
    )
    peak_delta_m = scan_samples[peak_index]["elevation_m"] - entrance_elevation_m
    if peak_delta_m < TUNNEL_INFERRED_MIN_PEAK_M:
        return None
    stable_count = int(TUNNEL_INFERRED_PORTAL_STABLE_SAMPLES)
    for index in range(peak_index + 1, len(scan_samples) - stable_count + 1):
        run = scan_samples[index : index + stable_count]
        elevations = [item["elevation_m"] for item in run]
        if max(elevations) - min(elevations) > TUNNEL_INFERRED_PORTAL_MAX_VARIATION_M:
            continue
        end_distance_m = max(start_distance_m + 1.0, run[0]["distance_m"] - 1.0)
        inferred_distance_m = end_distance_m - start_distance_m
        if inferred_distance_m > TUNNEL_INFERRED_MAX_DISTANCE_M:
            continue
        return_allowance_m = max(
            float(TUNNEL_INFERRED_PORTAL_RETURN_M),
            inferred_distance_m * TUNNEL_PORTAL_MAX_GRADE_RATIO + TUNNEL_PORTAL_MIN_ELEVATION_ALLOWANCE_M,
        )
        if any(abs(elevation_m - entrance_elevation_m) > return_allowance_m for elevation_m in elevations):
            continue
        exit_anchor = tunnel_portal_anchor(
            samples,
            end_distance_m,
            "after",
            float(TUNNEL_PORTAL_MAX_SAMPLE_GAP_M),
        )
        if exit_anchor is None or not tunnel_portal_pair_is_plausible(entrance, exit_anchor, inferred_distance_m):
            continue
        return {
            **segment,
            "start_distance_m": start_distance_m,
            "end_distance_m": end_distance_m,
            "distance_m": inferred_distance_m,
            "confidence": "high",
            "evidence": list(dict.fromkeys(list(segment.get("evidence") or []) + ["surface_peak_and_portal_return"])),
        }
    return None


def tunnel_segment_key(segment: dict) -> tuple[float, float, str]:
    start_distance_m = round(float(segment.get("start_distance_m") or 0), 1)
    end_distance_m = round(float(segment.get("end_distance_m") or start_distance_m), 1)
    return start_distance_m, end_distance_m, normalize_amap_text(segment.get("name")).casefold()


def build_tunnel_corridors(tunnel_segments: list[dict]) -> tuple[list[dict], set[tuple[float, float, str]]]:
    corridors: list[dict] = []
    covered_segment_keys: set[tuple[float, float, str]] = set()
    active: list[dict] = []

    def flush_active() -> None:
        nonlocal active
        if len(active) < 2:
            active = []
            return
        start_distance_m = float(active[0].get("start_distance_m") or 0)
        end_distance_m = float(active[-1].get("end_distance_m") or start_distance_m)
        if end_distance_m - start_distance_m > TUNNEL_CORRIDOR_MAX_DISTANCE_M:
            active = []
            return
        names = list(
            dict.fromkeys(
                normalize_amap_text(segment.get("name"))
                for segment in active
                if normalize_amap_text(segment.get("name"))
            )
        )
        source_segments = [
            {
                "name": segment.get("name") or "",
                "start_distance_m": round(float(segment.get("start_distance_m") or 0), 1),
                "end_distance_m": round(float(segment.get("end_distance_m") or 0), 1),
                "confidence": segment.get("confidence") or "candidate",
            }
            for segment in active
        ]
        evidence = list(
            dict.fromkeys(
                item
                for segment in active
                for item in list(segment.get("evidence") or [])
            )
        )
        corridors.append(
            {
                "start_distance_m": start_distance_m,
                "end_distance_m": end_distance_m,
                "distance_m": end_distance_m - start_distance_m,
                "name": f"{names[0]}—{names[-1]}" if len(names) > 1 else names[0],
                "confidence": "high",
                "evidence": list(dict.fromkeys(evidence + ["adjacent_tunnel_corridor"])),
                "correction_mode": "full_corridor",
                "source_segments": source_segments,
            }
        )
        covered_segment_keys.update(tunnel_segment_key(segment) for segment in active)
        active = []

    for segment in sorted(tunnel_segments, key=lambda item: float(item.get("start_distance_m") or 0)):
        start_distance_m = float(segment.get("start_distance_m") or 0)
        end_distance_m = float(segment.get("end_distance_m") or start_distance_m)
        evidence = list(segment.get("evidence") or [])
        can_join_corridor = (
            end_distance_m > start_distance_m
            and end_distance_m - start_distance_m <= TUNNEL_CORRIDOR_MAX_STEP_DISTANCE_M
            and segment.get("confidence") == "high"
            and "previous_assistant_action" in evidence
            and (
                not bool(segment.get("contains_mixed_bridge"))
                or end_distance_m - start_distance_m <= TUNNEL_CORRIDOR_MAX_MIXED_BRIDGE_STEP_M
            )
        )
        if not can_join_corridor:
            flush_active()
            continue
        if active:
            gap_m = start_distance_m - float(active[-1].get("end_distance_m") or start_distance_m)
            prospective_distance_m = end_distance_m - float(active[0].get("start_distance_m") or start_distance_m)
            if gap_m > TUNNEL_CORRIDOR_MAX_GAP_M or prospective_distance_m > TUNNEL_CORRIDOR_MAX_DISTANCE_M:
                flush_active()
        active.append(segment)
    flush_active()
    return corridors, covered_segment_keys


def apply_tunnel_elevation_corrections(
    samples: list[dict],
    tunnel_segments: list[dict],
    sample_interval_m: int,
) -> list[dict]:
    corrections: list[dict] = []
    maximum_gap_m = float(TUNNEL_PORTAL_MAX_SAMPLE_GAP_M)
    eligible_segments = []
    for segment in tunnel_segments:
        name = normalize_amap_text(segment.get("name"))
        distance_m = float(segment.get("end_distance_m") or 0) - float(segment.get("start_distance_m") or 0)
        if not ("隧道" in name or "tunnel" in name.lower()) or distance_m <= 0:
            continue
        confidence = segment.get("confidence")
        if confidence == "high" and distance_m > TUNNEL_MAX_CORRECTION_DISTANCE_M:
            continue
        if confidence == "candidate" and distance_m > TUNNEL_INFERRED_MAX_DISTANCE_M:
            corrections.append(
                {
                    **segment,
                    "start_distance_m": round(float(segment.get("start_distance_m") or 0), 1),
                    "end_distance_m": round(float(segment.get("end_distance_m") or 0), 1),
                    "distance_m": round(distance_m, 1),
                    "status": "uncorrected",
                    "reason": "candidate_distance_exceeds_limit",
                    "corrected_sample_count": 0,
                    "unresolved_sample_count": 0,
                }
            )
            continue
        if confidence not in {"high", "candidate"}:
            continue
        eligible_segments.append(segment)

    eligible_segments = merge_tunnel_segments(eligible_segments)
    corridor_segments, covered_segment_keys = build_tunnel_corridors(eligible_segments)
    correction_segments = list(corridor_segments)
    for segment in eligible_segments:
        if tunnel_segment_key(segment) in covered_segment_keys:
            continue
        start_distance_m = float(segment.get("start_distance_m") or 0)
        end_distance_m = float(segment.get("end_distance_m") or start_distance_m)
        entrance = tunnel_portal_anchor(samples, start_distance_m, "before", maximum_gap_m)
        exit_anchor = tunnel_portal_anchor(samples, end_distance_m, "after", maximum_gap_m)
        entrance_is_untrusted = (
            entrance is not None
            and not tunnel_entrance_anchor_is_trusted(entrance, sample_interval_m)
        )
        direct_portals_are_plausible = (
            not entrance_is_untrusted
            and entrance is not None
            and exit_anchor is not None
            and tunnel_portal_pair_is_plausible(entrance, exit_anchor, end_distance_m - start_distance_m)
        )
        if direct_portals_are_plausible:
            resolved_segment = {**segment}
            if segment.get("confidence") == "candidate":
                resolved_segment["confidence"] = "high"
                resolved_segment["evidence"] = list(
                    dict.fromkeys(list(segment.get("evidence") or []) + ["step_portal_grade"])
                )
                if (
                    not segment.get("contains_mixed_bridge")
                    and end_distance_m - start_distance_m <= TUNNEL_FULL_INTERPOLATION_MAX_DISTANCE_M
                ):
                    resolved_segment["correction_mode"] = "full_tunnel"
            correction_segments.append(resolved_segment)
            continue
        inferred_segment = None if entrance_is_untrusted else infer_tunnel_segment_from_surface(samples, segment)
        if inferred_segment is not None:
            if (
                not segment.get("contains_mixed_bridge")
                and float(inferred_segment.get("distance_m") or 0) <= TUNNEL_FULL_INTERPOLATION_MAX_DISTANCE_M
            ):
                inferred_segment["correction_mode"] = "full_tunnel"
            correction_segments.append(inferred_segment)
            continue
        if segment.get("confidence") == "high":
            correction_segments.append(segment)
            continue
        if entrance_is_untrusted:
            unresolved_reason = "untrusted_route_start_portal"
        elif entrance is None or exit_anchor is None:
            unresolved_reason = "missing_portal_anchor"
        else:
            unresolved_reason = "implausible_portal_elevation_change"
        correction = {
            **segment,
            "start_distance_m": round(start_distance_m, 1),
            "end_distance_m": round(end_distance_m, 1),
            "distance_m": round(end_distance_m - start_distance_m, 1),
            "entrance_anchor": entrance,
            "exit_anchor": exit_anchor,
            "status": "uncorrected",
            "reason": unresolved_reason,
            "corrected_sample_count": 0,
        }
        correction["unresolved_sample_count"] = mark_tunnel_samples_unresolved(samples, correction)
        corrections.append(correction)

    for segment in sorted(correction_segments, key=lambda item: float(item.get("start_distance_m") or 0)):
        start_distance_m = float(segment.get("start_distance_m") or 0)
        end_distance_m = float(segment.get("end_distance_m") or start_distance_m)
        if end_distance_m <= start_distance_m:
            continue
        tunnel_samples = [
            sample
            for sample in samples
            if start_distance_m <= float(sample.get("distance_m") or 0) <= end_distance_m
        ]
        entrance = tunnel_portal_anchor(samples, start_distance_m, "before", maximum_gap_m)
        exit_anchor = tunnel_portal_anchor(samples, end_distance_m, "after", maximum_gap_m)
        correction = {
            **segment,
            "start_distance_m": round(start_distance_m, 1),
            "end_distance_m": round(end_distance_m, 1),
            "distance_m": round(end_distance_m - start_distance_m, 1),
            "entrance_anchor": entrance,
            "exit_anchor": exit_anchor,
            "status": "uncorrected",
            "corrected_sample_count": 0,
        }
        if not tunnel_samples:
            correction["reason"] = "no_profile_samples"
            corrections.append(correction)
            continue
        unresolved_reason = None
        if entrance is None or exit_anchor is None:
            unresolved_reason = "missing_portal_anchor"
        elif not tunnel_entrance_anchor_is_trusted(entrance, sample_interval_m):
            unresolved_reason = "untrusted_route_start_portal"
        elif not tunnel_portal_pair_is_plausible(entrance, exit_anchor, end_distance_m - start_distance_m):
            unresolved_reason = "implausible_portal_elevation_change"
        if unresolved_reason:
            correction["reason"] = unresolved_reason
            correction["unresolved_sample_count"] = mark_tunnel_samples_unresolved(samples, correction)
            if unresolved_reason == "untrusted_route_start_portal":
                correction.pop("correction_mode", None)
            corrections.append(correction)
            continue
        distance_span_m = end_distance_m - start_distance_m
        start_elevation_m = float(entrance["elevation_m"])
        end_elevation_m = float(exit_anchor["elevation_m"])
        evaluated_samples = []
        for sample in tunnel_samples:
            ratio = max(0.0, min(1.0, (float(sample.get("distance_m") or 0) - start_distance_m) / distance_span_m))
            baseline_elevation_m = start_elevation_m + (end_elevation_m - start_elevation_m) * ratio
            surface_elevation_m = surface_elevation_of(sample)
            if surface_elevation_m is None:
                continue
            evaluated_samples.append(
                {
                    "sample": sample,
                    "baseline_elevation_m": baseline_elevation_m,
                    "surface_delta_m": surface_elevation_m - baseline_elevation_m,
                }
            )
        if segment.get("correction_mode") in {"full_corridor", "full_tunnel"}:
            corrected_samples = evaluated_samples
        else:
            anomaly_runs: list[list[dict]] = []
            active_run: list[dict] = []

            def append_active_run_if_supported() -> None:
                if not active_run:
                    return
                seed_count = sum(
                    1 for item in active_run if item["surface_delta_m"] >= TUNNEL_SURFACE_ANOMALY_MIN_M
                )
                strongest_delta_m = max(item["surface_delta_m"] for item in active_run)
                if seed_count >= TUNNEL_SURFACE_ANOMALY_MIN_SAMPLES or strongest_delta_m >= TUNNEL_SURFACE_ANOMALY_STRONG_M:
                    anomaly_runs.append(list(active_run))

            for item in evaluated_samples:
                if item["surface_delta_m"] >= TUNNEL_SURFACE_ANOMALY_SHOULDER_M:
                    active_run.append(item)
                    continue
                append_active_run_if_supported()
                active_run = []
            append_active_run_if_supported()
            corrected_samples = [item for run in anomaly_runs for item in run]
        if not corrected_samples:
            correction["reason"] = "no_surface_anomaly"
            corrections.append(correction)
            continue
        for item in corrected_samples:
            sample = item["sample"]
            sample["elevation_m"] = round(item["baseline_elevation_m"], 1)
            sample["elevation_source"] = "tunnel_portal_interpolation"
            sample["tunnel_name"] = segment.get("name") or ""
        correction["status"] = "corrected"
        correction["corrected_sample_count"] = len(corrected_samples)
        corrections.append(correction)
    return sorted(corrections, key=lambda item: float(item.get("start_distance_m") or 0))


def bridge_names_from_step(step: dict) -> list[str]:
    explicit_names = [normalize_amap_text(name) for name in list(step.get("bridge_names") or [])]
    names = [name for name in explicit_names if name and "桥" in name]
    if names:
        return list(dict.fromkeys(names))

    text = "、".join(
        value
        for value in (
            normalize_amap_text(step.get("road")),
            normalize_amap_text(step.get("instruction")),
        )
        if value
    )
    for fragment in re.split(r"(?:途径|途经|[、，,；;。])", text):
        if "桥" not in fragment:
            continue
        candidate = re.split(r"向(?:东|南|西|北)|行驶|直行|左转|右转", fragment, maxsplit=1)[0]
        candidate = re.sub(r"^(?:沿|经|通过|驶入|进入)+", "", candidate.strip())
        match = re.search(r"([A-Za-z0-9\u4e00-\u9fff]{2,24}(?:特大桥|大桥|桥))$", candidate)
        if match:
            names.append(match.group(1))
    return list(dict.fromkeys(names))


def bridge_surface_anomaly_candidates(
    samples: list[dict],
    step: dict,
    sample_interval_m: int,
) -> list[dict]:
    start_distance_m = float(step.get("start_distance_m") or 0)
    end_distance_m = float(step.get("end_distance_m") or start_distance_m)
    if end_distance_m <= start_distance_m:
        return []
    indexed_samples = [
        (index, sample)
        for index, sample in enumerate(samples)
        if start_distance_m <= float(sample.get("distance_m") or 0) <= end_distance_m
        and sample.get("elevation_source") == "surface_dem"
        and surface_elevation_of(sample) is not None
    ]
    if len(indexed_samples) < 4:
        return []

    maximum_edge_distance_m = max(300.0, float(sample_interval_m or 0) * 1.75)
    edges: list[dict] = []
    for position in range(len(indexed_samples) - 1):
        source_index, start_sample = indexed_samples[position]
        next_source_index, end_sample = indexed_samples[position + 1]
        distance_m = float(end_sample.get("distance_m") or 0) - float(start_sample.get("distance_m") or 0)
        continuous = next_source_index == source_index + 1 and 0 < distance_m <= maximum_edge_distance_m
        grade = None
        if continuous:
            grade = (float(surface_elevation_of(end_sample)) - float(surface_elevation_of(start_sample))) / distance_m
        edges.append(
            {
                "start_position": position,
                "end_position": position + 1,
                "grade": grade,
            }
        )

    def edge_runs(direction: Literal["descent", "ascent"]) -> list[dict]:
        runs: list[dict] = []
        active: Optional[dict] = None
        for edge in edges:
            grade = edge["grade"]
            matches = grade is not None and (
                grade <= -BRIDGE_STEEP_EDGE_GRADE_RATIO
                if direction == "descent"
                else grade >= BRIDGE_STEEP_EDGE_GRADE_RATIO
            )
            if not matches:
                if active:
                    runs.append(active)
                    active = None
                continue
            if active and edge["start_position"] == active["end_position"]:
                active["end_position"] = edge["end_position"]
            else:
                if active:
                    runs.append(active)
                active = {
                    "start_position": edge["start_position"],
                    "end_position": edge["end_position"],
                }
        if active:
            runs.append(active)
        return runs

    descent_runs = edge_runs("descent")
    ascent_runs = edge_runs("ascent")
    candidates = []
    for descent in descent_runs:
        ascent = next(
            (run for run in ascent_runs if run["start_position"] >= descent["end_position"]),
            None,
        )
        if ascent is None:
            continue
        left_position = descent["start_position"]
        right_position = ascent["end_position"]
        left_sample = indexed_samples[left_position][1]
        right_sample = indexed_samples[right_position][1]
        left_distance_m = float(left_sample.get("distance_m") or 0)
        right_distance_m = float(right_sample.get("distance_m") or 0)
        distance_m = right_distance_m - left_distance_m
        valley_gap_m = (
            float(indexed_samples[ascent["start_position"]][1].get("distance_m") or 0)
            - float(indexed_samples[descent["end_position"]][1].get("distance_m") or 0)
        )
        if (
            distance_m < BRIDGE_MIN_ESTIMATE_DISTANCE_M
            or distance_m > BRIDGE_MAX_ESTIMATE_DISTANCE_M
            or valley_gap_m > max(BRIDGE_MAX_VALLEY_GAP_M, float(sample_interval_m or 0) * 3)
        ):
            continue
        left_index = indexed_samples[left_position][0]
        right_index = indexed_samples[right_position][0]
        if right_index - left_index < 3:
            continue
        interval_samples = samples[left_index : right_index + 1]
        if any(
            sample.get("elevation_source") != "surface_dem" or surface_elevation_of(sample) is None
            for sample in interval_samples
        ):
            continue
        left_elevation_m = float(surface_elevation_of(left_sample))
        right_elevation_m = float(surface_elevation_of(right_sample))
        anchor_grade = (right_elevation_m - left_elevation_m) / distance_m
        if abs(anchor_grade) > BRIDGE_ANCHOR_MAX_GRADE_RATIO:
            continue
        evaluated = []
        for sample in interval_samples[1:-1]:
            sample_distance_m = float(sample.get("distance_m") or 0)
            ratio = (sample_distance_m - left_distance_m) / distance_m
            estimated_elevation_m = left_elevation_m + (right_elevation_m - left_elevation_m) * ratio
            surface_elevation_m = float(surface_elevation_of(sample))
            evaluated.append(
                {
                    "sample": sample,
                    "estimated_elevation_m": estimated_elevation_m,
                    "surface_drop_m": estimated_elevation_m - surface_elevation_m,
                }
            )
        if len(evaluated) < 2:
            continue
        strongest_drop_m = max(item["surface_drop_m"] for item in evaluated)
        supported_count = sum(
            1 for item in evaluated if item["surface_drop_m"] >= BRIDGE_SURFACE_ANOMALY_SHOULDER_M
        )
        valley_elevation_m = min(float(surface_elevation_of(item["sample"])) for item in evaluated)
        if (
            strongest_drop_m < BRIDGE_SURFACE_ANOMALY_MIN_M
            or supported_count < 2
            or left_elevation_m - valley_elevation_m < BRIDGE_SURFACE_ANOMALY_MIN_M
            or right_elevation_m - valley_elevation_m < BRIDGE_SURFACE_ANOMALY_MIN_M
        ):
            continue
        candidates.append(
            {
                "left_sample": left_sample,
                "right_sample": right_sample,
                "evaluated": evaluated,
                "distance_m": distance_m,
                "strongest_surface_drop_m": strongest_drop_m,
            }
        )
    return candidates


def apply_bridge_elevation_estimates(
    samples: list[dict],
    route_steps: list[dict],
    sample_interval_m: int,
) -> list[dict]:
    estimates: list[dict] = []
    occupied_sample_ids: set[int] = set()
    for step in route_steps:
        bridge_names = bridge_names_from_step(step)
        if not bridge_names:
            continue
        candidates = bridge_surface_anomaly_candidates(samples, step, sample_interval_m)
        if not candidates:
            continue
        if len(bridge_names) != len(candidates):
            continue
        selected = list(
            zip(
                bridge_names,
                sorted(candidates, key=lambda item: float(item["left_sample"]["distance_m"])),
            )
        )
        for bridge_name, candidate in selected:
            estimated_items = [
                item for item in candidate["evaluated"] if id(item["sample"]) not in occupied_sample_ids
            ]
            if len(estimated_items) != len(candidate["evaluated"]):
                continue
            for item in estimated_items:
                sample = item["sample"]
                sample["elevation_m"] = None
                sample["estimated_elevation_m"] = round(float(item["estimated_elevation_m"]), 1)
                sample["elevation_source"] = "bridge_deck_estimate"
                sample["structure_type"] = "bridge"
                sample["structure_name"] = bridge_name
                sample["bridge_name"] = bridge_name
                occupied_sample_ids.add(id(sample))
            left_sample = candidate["left_sample"]
            right_sample = candidate["right_sample"]
            estimates.append(
                {
                    "name": bridge_name,
                    "structure_type": "bridge",
                    "start_distance_m": round(float(left_sample.get("distance_m") or 0), 1),
                    "end_distance_m": round(float(right_sample.get("distance_m") or 0), 1),
                    "distance_m": round(float(candidate["distance_m"]), 1),
                    "status": "estimated",
                    "reason": "named_bridge_surface_v_anomaly",
                    "estimated_sample_count": len(estimated_items),
                    "strongest_surface_drop_m": round(float(candidate["strongest_surface_drop_m"]), 1),
                    "entrance_anchor": {
                        "distance_m": round(float(left_sample.get("distance_m") or 0), 1),
                        "elevation_m": round(float(surface_elevation_of(left_sample)), 1),
                    },
                    "exit_anchor": {
                        "distance_m": round(float(right_sample.get("distance_m") or 0), 1),
                        "elevation_m": round(float(surface_elevation_of(right_sample)), 1),
                    },
                }
            )
    return sorted(estimates, key=lambda item: float(item.get("start_distance_m") or 0))


def build_elevation_profile(
    points: list[Point],
    coord: str,
    sample_interval_m: int,
    tunnel_segments: Optional[list[dict]] = None,
    route_steps: Optional[list[dict]] = None,
) -> dict:
    samples = sample_route(points, sample_interval_m)
    enriched = []
    for sample in samples:
        wgs_lng, wgs_lat = normalize_point(sample["lng"], sample["lat"], coord)
        elevation_m = store.elevation_at(wgs_lng, wgs_lat)
        enriched.append(
            {
                "distance_m": round(sample["distance_m"], 1),
                "lng": sample["lng"],
                "lat": sample["lat"],
                "wgs84_lng": wgs_lng,
                "wgs84_lat": wgs_lat,
                "elevation_m": elevation_m,
                "surface_elevation_m": elevation_m,
                "elevation_source": "surface_dem" if elevation_m is not None else "unavailable",
            }
        )
    tunnel_corrections = apply_tunnel_elevation_corrections(
        enriched,
        tunnel_segments or [],
        sample_interval_m,
    )
    bridge_estimates = apply_bridge_elevation_estimates(
        enriched,
        route_steps or [],
        sample_interval_m,
    )
    summary = summarize_profile(enriched)
    return {
        "elevation_model_version": ELEVATION_MODEL_VERSION,
        "samples": enriched,
        "summary": summary,
        "analysis": analyze_profile(enriched, summary),
        "tunnel_segments": tunnel_corrections,
        "bridge_segments": bridge_estimates,
    }


def ev_context_payload(ev_context: Optional[Union[EvContext, dict]]) -> dict:
    if ev_context is None:
        return {}
    if isinstance(ev_context, EvContext):
        return ev_context.model_dump(mode="json", exclude_none=True)
    if not isinstance(ev_context, dict):
        return {}
    try:
        return EvContext(**ev_context).model_dump(mode="json", exclude_none=True)
    except Exception:
        return {}


def elevation_noise_threshold_m(distance_m: float) -> float:
    distance = max(0.0, float(distance_m or 0))
    return max(2.5, min(float(ASCENT_NOISE_THRESHOLD_M), distance * 0.015))


def is_meaningful_elevation_delta(delta_m: float, distance_m: float) -> bool:
    return abs(float(delta_m)) >= elevation_noise_threshold_m(distance_m)


def segment_minimum_elevation_change_m(distance_m: float) -> float:
    distance = max(0.0, float(distance_m or 0))
    return max(
        float(SEGMENT_MIN_ELEVATION_CHANGE_M),
        min(float(SEGMENT_MAX_REQUIRED_ELEVATION_CHANGE_M), distance * SEGMENT_MIN_GRADE_RATIO),
    )


def is_meaningful_elevation_segment(distance_m: float, elevation_change_m: float) -> bool:
    return (
        float(distance_m or 0) >= SEGMENT_MIN_DISTANCE_M
        and float(elevation_change_m or 0) >= segment_minimum_elevation_change_m(distance_m)
    )


def nearest_sample_at_distance(samples: list[dict], distance_m: float) -> Optional[dict]:
    if not samples:
        return None
    return min(samples, key=lambda sample: abs((sample.get("distance_m") or 0) - distance_m))


def elevation_delta_summary(samples: list[dict]) -> dict:
    ascent = 0.0
    descent = 0.0
    net_elevation_change = 0.0
    previous = None
    for sample in samples:
        if sample.get("elevation_m") is None:
            previous = None
            continue
        if previous is None:
            previous = sample
            continue
        delta = sample["elevation_m"] - previous["elevation_m"]
        distance_delta = max(0.0, float(sample.get("distance_m") or 0) - float(previous.get("distance_m") or 0))
        net_elevation_change += delta
        if delta > 0 and is_meaningful_elevation_delta(delta, distance_delta):
            ascent += delta
        elif delta < 0 and is_meaningful_elevation_delta(delta, distance_delta):
            descent += abs(delta)
        previous = sample
    return {
        "ascent_m": round(ascent),
        "descent_m": round(descent),
        "net_elevation_change_m": round(net_elevation_change),
    }


def build_ev_trend_windows(samples: list[dict]) -> list[dict]:
    total_distance = samples[-1]["distance_m"] if samples else 0
    windows = []
    for distance_m in EV_TREND_WINDOW_METERS:
        covered_distance = min(distance_m, total_distance)
        window_samples = [sample for sample in samples if (sample.get("distance_m") or 0) <= covered_distance]
        if samples and (not window_samples or window_samples[-1] is not samples[-1]):
            nearest = nearest_sample_at_distance(samples, covered_distance)
            if nearest and nearest not in window_samples:
                window_samples.append(nearest)
        valid_sample_count = sum(1 for sample in window_samples if sample.get("elevation_m") is not None)
        comparable_distance_m = 0.0
        previous_valid = None
        for sample in window_samples:
            if sample.get("elevation_m") is None:
                previous_valid = None
                continue
            if previous_valid is not None:
                comparable_distance_m += max(
                    0.0,
                    float(sample.get("distance_m") or 0) - float(previous_valid.get("distance_m") or 0),
                )
            previous_valid = sample
        coverage_ratio = comparable_distance_m / max(1.0, float(covered_distance or 0))
        status = "available" if comparable_distance_m > 0 and coverage_ratio >= 0.5 else "unavailable"
        delta = elevation_delta_summary(window_samples) if status == "available" else {
            "ascent_m": None,
            "descent_m": None,
            "net_elevation_change_m": None,
        }
        if status == "unavailable":
            hint = "前段高程数据不足，暂无法判断趋势"
        elif delta["ascent_m"] >= 80:
            hint = "前段爬升明显，电耗可能升高"
        elif delta["descent_m"] >= 80:
            hint = "前段以下降为主，可关注动能回收"
        else:
            hint = "前段高程变化较平缓"
        windows.append(
            {
                "distance_m": distance_m,
                "covered_distance_m": round(covered_distance, 1),
                "label": f"前方 {int(distance_m / 1000)}km",
                "status": status,
                "sample_count": len(window_samples),
                "valid_sample_count": valid_sample_count,
                "comparable_distance_m": round(comparable_distance_m, 1),
                "coverage_ratio": round(coverage_ratio, 3),
                **delta,
                "energy_hint": hint,
            }
        )
    return windows


def estimated_ev_range_km(context: dict) -> Optional[float]:
    displayed = context.get("displayed_range_km")
    reserve = context.get("reserve_range_km") or 0
    estimates = []
    if isinstance(displayed, (int, float)) and displayed > 0:
        estimates.append(max(0.0, float(displayed) - float(reserve)))
    soc = context.get("current_soc_percent")
    capacity = context.get("battery_capacity_kwh")
    consumption = context.get("consumption_kwh_per_100km")
    if (
        isinstance(soc, (int, float))
        and isinstance(capacity, (int, float))
        and isinstance(consumption, (int, float))
        and soc > 0
        and capacity > 0
        and consumption > 0
    ):
        estimates.append(max(0.0, (float(capacity) * float(soc) / 100.0) / float(consumption) * 100.0 - float(reserve)))
    return min(estimates) if estimates else None


def ev_pressure_label(level: int) -> str:
    if level >= 4:
        return "较高续航压力"
    if level == 3:
        return "中等续航压力"
    if level == 2:
        return "轻度续航压力"
    return "续航压力较低"


def build_ev_analysis(samples: list[dict], summary: dict, ev_context: Optional[Union[EvContext, dict]] = None) -> dict:
    context = ev_context_payload(ev_context)
    analysis = analyze_profile(samples, summary)
    climb_segments = analysis.get("climb_segments") or []
    descent_segments = analysis.get("descent_segments") or []
    total_distance_km = (summary.get("distance_m") or 0) / 1000.0
    total_ascent = summary.get("total_ascent_m") or 0
    total_descent = summary.get("total_descent_m") or 0
    max_climb = max([segment.get("elevation_gain_m") or 0 for segment in climb_segments] or [0])
    highest_point = summary.get("highest_point") or {}
    highest_distance = highest_point.get("distance_m") if highest_point else None
    trend_windows = build_ev_trend_windows(samples)
    route_coverage_ratio = float(summary.get("coverage_ratio") or 0)
    elevation_status = (
        "available"
        if route_coverage_ratio >= 0.8 and any(window["status"] == "available" for window in trend_windows)
        else "unavailable"
    )
    reasons = []

    level = 1
    if total_ascent >= 800 or max_climb >= 350:
        level = 4
    elif total_ascent >= 400 or max_climb >= 180:
        level = 3
    elif total_ascent >= 120 or max_climb >= 60:
        level = 2

    usable_range_km = estimated_ev_range_km(context)
    range_gap_km = None
    if usable_range_km is not None:
        gap = usable_range_km - total_distance_km
        range_gap_km = gap
        reasons.append(f"表显续航/车辆参数折算后可用约 {round(usable_range_km, 1)} km")
        if gap < 0:
            level = 4
            reasons.append(f"低于路线距离约 {round(abs(gap), 1)} km")
        elif gap < max(10, (context.get("reserve_range_km") or 0)):
            level = max(level, 3)
            reasons.append("续航余量接近安全边界")
        elif gap < total_distance_km * 0.25:
            level = max(level, 2)
            reasons.append("续航余量不算宽裕")

    if total_ascent:
        reasons.append(f"全程累计爬升约 {round(total_ascent)} 米")
    if total_descent:
        reasons.append(f"累计下降约 {round(total_descent)} 米，可关注动能回收")
    if max_climb:
        reasons.append(f"最大连续爬升约 {round(max_climb)} 米")
    if elevation_status == "unavailable":
        reasons.append("路线高程数据不足，暂无法判断爬升与下降趋势")
    if not reasons:
        reasons.append("路线整体高程变化较小")

    if elevation_status == "unavailable" and range_gap_km is not None and range_gap_km < 0:
        advice = "高程数据不足，坡度能耗暂不判断；表显续航仍低于路线距离，建议先补能。"
    elif elevation_status == "unavailable" and usable_range_km is not None:
        advice = "高程数据不足，坡度能耗暂不判断；续航压力仅按车辆表显或参数估算。"
    elif elevation_status == "unavailable":
        advice = "高程数据不足，暂不判断能耗趋势；请以车辆表显续航为准。"
    elif level >= 4:
        advice = "后续高程和续航余量压力偏高，建议出发前确认电量与补能方案。"
    elif level == 3:
        advice = "后续存在明显爬升或续航余量偏紧，建议提前预留电量。"
    elif total_descent > total_ascent:
        advice = "后续以下降为主，可关注动能回收，但仍以表显续航为准。"
    else:
        advice = "后续高程趋势较可控，保持关注前方爬升窗口即可。"

    return {
        "trend_windows": trend_windows,
        "elevation_status": elevation_status,
        "highest_point_ahead": {
            "distance_m": highest_distance,
            "remaining_distance_m": highest_distance,
            "elevation_m": summary.get("max_elevation_m"),
            "lng": highest_point.get("lng"),
            "lat": highest_point.get("lat"),
        },
        "remaining_ascent_m": round(total_ascent),
        "remaining_descent_m": round(total_descent),
        "max_continuous_climb_m": round(max_climb),
        "max_continuous_descent_m": round(max([segment.get("elevation_loss_m") or 0 for segment in descent_segments] or [0])),
        "energy_pressure_level": level if elevation_status == "available" or usable_range_km is not None else None,
        "energy_pressure_label": (
            ev_pressure_label(level)
            if elevation_status == "available"
            else f"{ev_pressure_label(level)}（仅按表显续航）"
            if usable_range_km is not None
            else "高程数据不足"
        ),
        "advice": advice,
        "reasons": reasons,
        "reference_disclaimer": EV_REFERENCE_DISCLAIMER,
    }


def fetch_amap_place_suggestions(
    amap_key: str,
    keyword: str,
    location: Optional[Point],
    limit: int,
) -> list[dict]:
    city = fetch_amap_city(amap_key, location) if location else None
    params = build_inputtips_params(
        amap_key=amap_key,
        keyword=keyword,
        location=location,
        city=city,
        limit=limit,
    )
    payload = fetch_amap_json(AMAP_INPUTTIPS_URL, params, "地点建议")
    ensure_amap_success(payload, "地点建议")
    return parse_amap_tips(payload, limit)


def fetch_amap_city(amap_key: str, location: Optional[Point]) -> Optional[str]:
    if location is None:
        return None
    params = {
        "key": amap_key,
        "location": f"{location.lng},{location.lat}",
        "extensions": "base",
        "output": "json",
    }
    try:
        payload = fetch_amap_json(AMAP_REGEOCODE_URL, params, "逆地理编码")
        ensure_amap_success(payload, "逆地理编码")
    except HTTPException:
        return None

    component = payload.get("regeocode", {}).get("addressComponent", {})
    city = normalize_amap_text(component.get("city"))
    province = normalize_amap_text(component.get("province"))
    return city or province or None


def parse_reverse_geocode(payload: dict, point: Point, query: Optional[ReverseGeocodeQuery] = None) -> dict:
    regeocode = payload.get("regeocode") or {}
    component = regeocode.get("addressComponent") or {}
    pois = regeocode.get("pois") if isinstance(regeocode.get("pois"), list) else []
    first_poi = pois[0] if pois else {}
    formatted_address = normalize_amap_text(regeocode.get("formatted_address"))
    poi_name = normalize_amap_text(first_poi.get("name")) if isinstance(first_poi, dict) else ""
    poi_address = normalize_amap_text(first_poi.get("address")) if isinstance(first_poi, dict) else ""
    district_parts = [
        normalize_amap_text(component.get("province")),
        normalize_amap_text(component.get("city")),
        normalize_amap_text(component.get("district")),
        normalize_amap_text(component.get("township")),
    ]
    district = "".join(part for part in district_parts if part)
    fallback_name = f"定位点 {point.lng:.5f},{point.lat:.5f}"
    return {
        "provider": "amap",
        "coord": "gcj02",
        "input": {"lng": query.lng, "lat": query.lat, "coord": query.coord} if query else {"lng": point.lng, "lat": point.lat, "coord": "gcj02"},
        "name": poi_name or formatted_address or fallback_name,
        "district": district,
        "address": formatted_address or poi_address or district,
        "location": {"lng": point.lng, "lat": point.lat},
    }


def build_inputtips_params(
    amap_key: str,
    keyword: str,
    location: Optional[Point] = None,
    city: Optional[str] = None,
    limit: int = DEFAULT_SUGGESTION_LIMIT,
) -> dict[str, str]:
    params = {
        "key": amap_key,
        "keywords": keyword,
        "datatype": "poi",
        "output": "json",
    }
    if location is not None:
        params["location"] = f"{location.lng},{location.lat}"
    if city:
        params["city"] = city
    return params


def parse_amap_tips(payload: dict, limit: int = DEFAULT_SUGGESTION_LIMIT) -> list[dict]:
    suggestions = []
    for tip in payload.get("tips") or []:
        location = normalize_amap_text(tip.get("location"))
        if not location or "," not in location:
            continue
        try:
            lng_text, lat_text = location.split(",", 1)
            lng = float(lng_text)
            lat = float(lat_text)
        except ValueError:
            continue
        suggestions.append(
            {
                "id": normalize_amap_text(tip.get("id")) or f"amap-{len(suggestions) + 1}-{location}",
                "name": normalize_amap_text(tip.get("name")) or "未命名地点",
                "district": normalize_amap_text(tip.get("district")),
                "address": normalize_amap_text(tip.get("address")),
                "location": {"lng": lng, "lat": lat},
                "provider": "amap",
            }
        )
        if len(suggestions) >= limit:
            break
    return suggestions


def normalize_amap_text(value) -> str:
    if isinstance(value, str):
        return value.strip()
    return ""


def keyword_has_explicit_region(keyword: str) -> bool:
    normalized = keyword.strip()
    if any(region in normalized for region in REGION_KEYWORDS):
        return True
    return bool(re.search(r"[\u4e00-\u9fff]{2,}(省|市|自治区|自治州|特别行政区)", normalized))


def fetch_amap_json(url: str, params: dict[str, str], service_name: str) -> dict:
    request_url = f"{url}?{urllib.parse.urlencode(params)}"
    request = urllib.request.Request(request_url, headers={"User-Agent": "gc-elevation-profile/0.1"})
    try:
        with urllib.request.urlopen(request, timeout=12) as response:
            return json.loads(response.read().decode("utf-8"))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"请求高德{service_name}失败，请稍后重试") from exc


def ensure_amap_success(payload: dict, service_name: str) -> None:
    if payload.get("status") == "1":
        return
    info = payload.get("info") or "未知错误"
    infocode = payload.get("infocode") or "-"
    raise HTTPException(status_code=502, detail=f"高德{service_name}接口返回失败：{info}（{infocode}）")


def fetch_amap_driving_routes(
    amap_key: str,
    origin: Point,
    destination: Point,
    strategy: int,
    waypoints: Optional[list[Point]] = None,
) -> list[dict]:
    params = {
        "key": amap_key,
        "origin": f"{origin.lng},{origin.lat}",
        "destination": f"{destination.lng},{destination.lat}",
        "strategy": str(strategy),
        "extensions": "base",
        "output": "json",
    }
    if waypoints:
        params["waypoints"] = ";".join(f"{point.lng},{point.lat}" for point in waypoints)
    url = f"{AMAP_DRIVING_URL}?{urllib.parse.urlencode(params)}"
    request = urllib.request.Request(url, headers={"User-Agent": "gc-elevation-profile/0.1"})
    try:
        with urllib.request.urlopen(request, timeout=12) as response:
            payload = json.loads(response.read().decode("utf-8"))
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"请求高德路线失败：{exc}") from exc

    if payload.get("status") != "1":
        info = payload.get("info") or "未知错误"
        infocode = payload.get("infocode") or "-"
        raise HTTPException(status_code=502, detail=f"高德路线接口返回失败：{info}（{infocode}）")

    paths = payload.get("route", {}).get("paths") or []
    if not paths:
        raise HTTPException(status_code=404, detail="高德没有返回可用路线")

    routes = []
    for path in paths:
        points, steps, tunnel_segments = parse_amap_route_steps(path.get("steps") or [])
        if len(points) < 2:
            continue
        routes.append(
            {
                "distance_m": int(float(path.get("distance") or 0)),
                "duration_s": int(float(path.get("duration") or 0)),
                "waypoints": waypoints or [],
                "points": points,
                "steps": steps,
                "tunnel_segments": tunnel_segments,
            }
        )

    if not routes:
        raise HTTPException(status_code=404, detail="高德路线没有返回足够的 polyline 点")
    return routes


def parse_amap_steps(steps: list[dict]) -> list[Point]:
    points, _step_metadata, _tunnel_segments = parse_amap_route_steps(steps)
    return points


def amap_step_tunnel_evidence(step: dict) -> list[str]:
    evidence = []
    road = normalize_amap_text(step.get("road"))
    if "隧道" in road or "tunnel" in road.lower():
        evidence.append("road")
    return evidence


def merge_tunnel_segments(segments: list[dict], maximum_gap_m: float = 50.0) -> list[dict]:
    merged: list[dict] = []
    for source in sorted(segments, key=lambda item: float(item.get("start_distance_m") or 0)):
        start = float(source.get("start_distance_m") or 0)
        end = float(source.get("end_distance_m") or start)
        if end <= start:
            continue
        segment = {
            **source,
            "start_distance_m": round(start, 1),
            "end_distance_m": round(end, 1),
            "distance_m": round(end - start, 1),
        }
        previous_name = normalize_amap_text(merged[-1].get("name")) if merged else ""
        segment_name = normalize_amap_text(segment.get("name"))
        can_merge = (
            bool(previous_name)
            and previous_name.casefold() == segment_name.casefold()
            and start - float(merged[-1]["end_distance_m"]) <= maximum_gap_m
        )
        if can_merge:
            previous = merged[-1]
            previous["end_distance_m"] = round(max(float(previous["end_distance_m"]), end), 1)
            previous["distance_m"] = round(float(previous["end_distance_m"]) - float(previous["start_distance_m"]), 1)
            previous_evidence = list(previous.get("evidence") or [])
            previous["evidence"] = list(dict.fromkeys(previous_evidence + list(segment.get("evidence") or [])))
            previous["contains_mixed_bridge"] = bool(
                previous.get("contains_mixed_bridge") or segment.get("contains_mixed_bridge")
            )
            if not previous.get("name") and segment.get("name"):
                previous["name"] = segment["name"]
            continue
        merged.append(segment)
    return merged


def parse_amap_route_steps(steps: list[dict]) -> tuple[list[Point], list[dict], list[dict]]:
    points: list[Point] = []
    metadata: list[dict] = []
    tunnel_segments: list[dict] = []
    route_distance_m = 0.0
    previous_step_enters_tunnel = False
    for index, step in enumerate(steps):
        step_points = parse_polyline(step.get("polyline") or "")
        if len(step_points) < 2:
            previous_step_enters_tunnel = "进入隧道" in normalize_amap_text(step.get("assistant_action"))
            continue
        step_distance_m = route_polyline_distance_m(step_points)
        start_distance_m = route_distance_m
        end_distance_m = start_distance_m + step_distance_m
        evidence = amap_step_tunnel_evidence(step)
        has_named_tunnel_evidence = bool(evidence)
        road = normalize_amap_text(step.get("road"))
        tunnel_name = road if "隧道" in road or "tunnel" in road.lower() else ""
        instruction = normalize_amap_text(step.get("instruction"))
        action = normalize_amap_text(step.get("action"))
        assistant_action = normalize_amap_text(step.get("assistant_action"))
        bridge_names = bridge_names_from_step(
            {
                "road": road,
                "instruction": instruction,
            }
        )
        enters_another_tunnel = "进入隧道" in assistant_action
        contains_mixed_bridge = "桥" in instruction
        is_tunnel = (
            bool(evidence)
            and previous_step_enters_tunnel
            and not contains_mixed_bridge
            and step_distance_m <= TUNNEL_MAX_CORRECTION_DISTANCE_M
        )
        if previous_step_enters_tunnel:
            evidence.append("previous_assistant_action")
        tunnel_confidence = (
            "high"
            if is_tunnel
            else "candidate"
            if has_named_tunnel_evidence and previous_step_enters_tunnel
            else "low"
            if evidence
            else None
        )
        item = {
            "index": index,
            "road": road,
            "instruction": instruction,
            "action": action,
            "assistant_action": assistant_action,
            "start_distance_m": round(start_distance_m, 1),
            "end_distance_m": round(end_distance_m, 1),
            "distance_m": round(step_distance_m, 1),
            "is_tunnel": is_tunnel,
            "tunnel_confidence": tunnel_confidence,
            "contains_mixed_bridge": contains_mixed_bridge,
            "bridge_names": bridge_names,
        }
        metadata.append(item)
        if tunnel_confidence in {"high", "candidate"}:
            tunnel_segments.append(
                {
                    "start_distance_m": start_distance_m,
                    "end_distance_m": end_distance_m,
                    "name": tunnel_name,
                    "confidence": tunnel_confidence,
                    "evidence": list(dict.fromkeys(evidence)),
                    "contains_mixed_bridge": contains_mixed_bridge,
                }
            )
        for point in step_points:
            if points and abs(points[-1].lng - point.lng) < 1e-10 and abs(points[-1].lat - point.lat) < 1e-10:
                continue
            points.append(point)
        route_distance_m = end_distance_m
        previous_step_enters_tunnel = enters_another_tunnel
    return points, metadata, merge_tunnel_segments(tunnel_segments)


def parse_polyline(polyline: str) -> list[Point]:
    points = []
    for pair in polyline.split(";"):
        if not pair.strip() or "," not in pair:
            continue
        lng_text, lat_text = pair.split(",", 1)
        points.append(Point(lng=float(lng_text), lat=float(lat_text)))
    return points


def normalize_point(lng: float, lat: float, coord: str) -> tuple[float, float]:
    if coord == "gcj02":
        return gcj02_to_wgs84(lng, lat)
    return lng, lat


def haversine_m(a: Point | dict, b: Point | dict) -> float:
    lng1, lat1 = get_lng_lat(a)
    lng2, lat2 = get_lng_lat(b)
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    d_phi = math.radians(lat2 - lat1)
    d_lambda = math.radians(lng2 - lng1)
    h = math.sin(d_phi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(d_lambda / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(math.sqrt(h))


def route_polyline_distance_m(points: list[Point]) -> float:
    if len(points) < 2:
        return 0.0
    return sum(haversine_m(points[index], points[index + 1]) for index in range(len(points) - 1))


def project_point_to_segment_distance_m(point: Point, start: Point, end: Point, segment_start_m: float, segment_len_m: float) -> tuple[float, float]:
    if segment_len_m <= 0:
        return segment_start_m, haversine_m(point, start)
    lat_ref = math.radians((start.lat + end.lat + point.lat) / 3)
    meters_per_degree_lat = 111_320.0
    meters_per_degree_lng = meters_per_degree_lat * math.cos(lat_ref)
    ax, ay = 0.0, 0.0
    bx = (end.lng - start.lng) * meters_per_degree_lng
    by = (end.lat - start.lat) * meters_per_degree_lat
    px = (point.lng - start.lng) * meters_per_degree_lng
    py = (point.lat - start.lat) * meters_per_degree_lat
    length_sq = bx * bx + by * by
    ratio = 0.0 if length_sq <= 0 else max(0.0, min(1.0, ((px - ax) * bx + (py - ay) * by) / length_sq))
    projected_x = bx * ratio
    projected_y = by * ratio
    error_m = math.sqrt((px - projected_x) ** 2 + (py - projected_y) ** 2)
    return segment_start_m + segment_len_m * ratio, error_m


def project_waypoints_along_route(points: list[Point], waypoints: list[Point]) -> list[dict]:
    result = []
    source = list(waypoints or [])
    if not source:
        return result
    if len(points) < 2:
        for point in source:
            result.append({"longitude": point.lng, "latitude": point.lat, "distance_m": 0})
        return result

    segment_lengths = [haversine_m(points[index], points[index + 1]) for index in range(len(points) - 1)]
    for waypoint in source:
        best_distance = 0.0
        best_error = float("inf")
        cursor = 0.0
        for index, segment_len in enumerate(segment_lengths):
            projected_distance, error_m = project_point_to_segment_distance_m(
                waypoint,
                points[index],
                points[index + 1],
                cursor,
                segment_len,
            )
            if error_m < best_error:
                best_error = error_m
                best_distance = projected_distance
            cursor += segment_len
        result.append(
            {
                "longitude": waypoint.lng,
                "latitude": waypoint.lat,
                "distance_m": round(max(0.0, best_distance), 1),
            }
        )
    return result


def calculate_distance_gap_ratio(route_distance_m: float, polyline_distance_m: float) -> float:
    baseline = max(abs(route_distance_m), abs(polyline_distance_m), 1.0)
    return round(abs(route_distance_m - polyline_distance_m) / baseline, 4)


def effective_route_sample_interval_m(
    points: list[Point],
    requested_interval_m: int,
    polyline_distance_m: Optional[float] = None,
) -> int:
    return max(20, min(2000, int(requested_interval_m or 200)))


def get_lng_lat(point: Point | dict) -> tuple[float, float]:
    if isinstance(point, Point):
        return point.lng, point.lat
    return point["lng"], point["lat"]


def interpolate(a: Point, b: Point, ratio: float) -> dict:
    return {
        "lng": a.lng + (b.lng - a.lng) * ratio,
        "lat": a.lat + (b.lat - a.lat) * ratio,
    }


def sample_route(points: list[Point], interval_m: int) -> list[dict]:
    interval = max(1, int(interval_m or 1))
    distances = [haversine_m(points[i], points[i + 1]) for i in range(len(points) - 1)]
    total_distance = sum(distances)
    target_count = max(2, int(math.floor(total_distance / interval)) + 1)
    needs_final_sample = total_distance > 0 and (target_count - 1) * interval < total_distance
    estimated_count = target_count + (1 if needs_final_sample else 0)
    if estimated_count > MAX_ROUTE_PROFILE_SAMPLES:
        if interval <= 100:
            raise ValueError("路线过长，100m 采样数据量过大，请改用 200m 或 500m")
        raise ValueError("路线过长，当前采样数据量过大，请改用更大的采样间隔")
    targets = [min(i * interval, total_distance) for i in range(target_count)]
    if targets[-1] < total_distance:
        targets.append(total_distance)

    samples: list[dict] = []
    segment_index = 0
    segment_start_distance = 0.0
    for target_distance in targets:
        while (
            segment_index < len(distances) - 1
            and segment_start_distance + distances[segment_index] < target_distance
        ):
            segment_start_distance += distances[segment_index]
            segment_index += 1

        segment_len = distances[segment_index] or 1
        ratio = (target_distance - segment_start_distance) / segment_len
        point = interpolate(points[segment_index], points[segment_index + 1], max(0, min(1, ratio)))
        samples.append({"distance_m": target_distance, **point})

    return samples


def summarize_profile(samples: list[dict]) -> dict:
    valid = [s for s in samples if s["elevation_m"] is not None]
    coverage_ratio = round(len(valid) / len(samples), 3) if samples else 0.0
    if not valid:
        return {
            "sample_count": len(samples),
            "valid_sample_count": 0,
            "coverage_ratio": coverage_ratio,
            "distance_m": samples[-1]["distance_m"] if samples else 0,
            "min_elevation_m": None,
            "max_elevation_m": None,
            "total_ascent_m": None,
            "total_descent_m": None,
        }

    total_ascent = 0
    total_descent = 0
    previous = None
    for sample in samples:
        current = sample["elevation_m"]
        if current is None:
            previous = None
            continue
        if previous is not None:
            delta = current - previous["elevation_m"]
            distance_delta = max(0.0, float(sample.get("distance_m") or 0) - float(previous.get("distance_m") or 0))
            if delta > 0 and is_meaningful_elevation_delta(delta, distance_delta):
                total_ascent += delta
            elif delta < 0 and is_meaningful_elevation_delta(delta, distance_delta):
                total_descent += abs(delta)
        previous = sample

    min_sample = min(valid, key=lambda s: s["elevation_m"])
    max_sample = max(valid, key=lambda s: s["elevation_m"])
    return {
        "sample_count": len(samples),
        "valid_sample_count": len(valid),
        "coverage_ratio": coverage_ratio,
        "distance_m": samples[-1]["distance_m"] if samples else 0,
        "min_elevation_m": min_sample["elevation_m"],
        "max_elevation_m": max_sample["elevation_m"],
        "total_ascent_m": total_ascent,
        "total_descent_m": total_descent,
        "highest_point": {
            "distance_m": max_sample["distance_m"],
            "lng": max_sample["lng"],
            "lat": max_sample["lat"],
        },
        "lowest_point": {
            "distance_m": min_sample["distance_m"],
            "lng": min_sample["lng"],
            "lat": min_sample["lat"],
        },
    }


def analyze_profile(samples: list[dict], summary: dict) -> dict:
    climb_segments = detect_elevation_segments(samples, "climb")
    descent_segments = detect_elevation_segments(samples, "descent")
    max_climb = max([segment["elevation_gain_m"] for segment in climb_segments] or [0])
    max_descent = max([segment["elevation_loss_m"] for segment in descent_segments] or [0])
    max_grade = max([segment["avg_grade_pct"] for segment in climb_segments + descent_segments] or [0])
    total_ascent = summary.get("total_ascent_m") or 0
    total_descent = summary.get("total_descent_m") or 0
    max_elevation = summary.get("max_elevation_m") or 0
    coverage_ratio = summary.get("coverage_ratio") or 0

    level = 1
    label = "平缓"
    reasons = []

    if coverage_ratio < 0.95:
        reasons.append(f"DEM 覆盖约 {round(coverage_ratio * 100)}%，部分路段高程不足")
    if total_ascent >= 300 or total_descent >= 300 or max_climb >= 150 or max_descent >= 150 or max_grade >= 8:
        level = 4
        label = "强爬升/长下坡需注意"
    elif total_ascent >= 150 or total_descent >= 150 or max_climb >= 80 or max_descent >= 80 or max_grade >= 5:
        level = 3
        label = "山路起伏较大"
    elif total_ascent >= 50 or total_descent >= 50 or max_climb >= 30 or max_descent >= 30 or climb_segments or descent_segments:
        level = 2
        label = "有明显爬坡"

    if total_ascent:
        reasons.append(f"累计爬升约 {round(total_ascent)} 米")
    if total_descent:
        reasons.append(f"累计下降约 {round(total_descent)} 米")
    if max_climb:
        reasons.append(f"最大连续爬升约 {round(max_climb)} 米")
    if max_descent:
        reasons.append(f"最大连续下降约 {round(max_descent)} 米")
    if max_grade >= 5:
        reasons.append(f"关键坡段平均坡度约 {round(max_grade, 1)}%")
    if max_elevation >= 2500:
        reasons.append(f"最高海拔约 {round(max_elevation)} 米")
    if not reasons:
        reasons.append("路线整体高程变化较小")

    return {
        "difficulty_level": level,
        "difficulty_label": label,
        "reasons": reasons,
        "climb_segments": climb_segments[:MAX_ANALYSIS_SEGMENTS_PER_TYPE],
        "descent_segments": descent_segments[:MAX_ANALYSIS_SEGMENTS_PER_TYPE],
        "major_climb_segment": climb_segments[0] if climb_segments else None,
        "major_descent_segment": descent_segments[0] if descent_segments else None,
    }


def detect_elevation_segments(samples: list[dict], segment_type: Literal["climb", "descent"]) -> list[dict]:
    segments = []
    direction = 1 if segment_type == "climb" else -1
    start = None
    best_end = None
    previous = None
    reverse_distance = 0.0
    reverse_elevation_change = 0.0

    for current in samples:
        if current["elevation_m"] is None:
            if start is not None and best_end is not None:
                append_segment(segments, start, best_end, segment_type)
            start = None
            best_end = None
            previous = None
            reverse_distance = 0.0
            reverse_elevation_change = 0.0
            continue
        if previous is None:
            previous = current
            continue

        delta = current["elevation_m"] - previous["elevation_m"]
        distance_delta = max(0.0, float(current.get("distance_m") or 0) - float(previous.get("distance_m") or 0))
        meaningful_delta = is_meaningful_elevation_delta(delta, distance_delta)
        current_direction = 1 if meaningful_delta and delta > 0 else -1 if meaningful_delta and delta < 0 else 0
        if current_direction == direction:
            if start is None:
                start = previous
            if best_end is None or current["elevation_m"] * direction > best_end["elevation_m"] * direction:
                best_end = current
            reverse_distance = 0.0
            reverse_elevation_change = 0.0
        elif current_direction == -direction and start is not None:
            reverse_distance += max(0, current["distance_m"] - previous["distance_m"])
            reverse_elevation_change += abs(delta)
            if (
                reverse_distance > SEGMENT_REVERSE_TOLERANCE_DISTANCE_M
                or reverse_elevation_change > SEGMENT_REVERSE_TOLERANCE_ELEVATION_M
            ):
                append_segment(segments, start, best_end or previous, segment_type)
                start = None
                best_end = None
                reverse_distance = 0.0
                reverse_elevation_change = 0.0
        elif current_direction == 0 and start is not None and reverse_distance > 0:
            reverse_distance += max(0, current["distance_m"] - previous["distance_m"])
            if reverse_distance > SEGMENT_REVERSE_TOLERANCE_DISTANCE_M:
                append_segment(segments, start, best_end or previous, segment_type)
                start = None
                best_end = None
                reverse_distance = 0.0
                reverse_elevation_change = 0.0
        previous = current

    if start is not None and best_end is not None:
        append_segment(segments, start, best_end, segment_type)

    key = "elevation_gain_m" if segment_type == "climb" else "elevation_loss_m"
    return sorted(
        [
            segment
            for segment in segments
            if is_meaningful_elevation_segment(segment["distance_gain_m"], segment[key])
        ],
        key=lambda segment: (-segment["distance_gain_m"], -segment[key], segment["start_distance_m"]),
    )


def append_segment(segments: list[dict], start: dict, end: dict, segment_type: str) -> None:
    distance_gain = max(0, end["distance_m"] - start["distance_m"])
    if distance_gain <= 0:
        return
    elevation_delta = end["elevation_m"] - start["elevation_m"]
    if segment_type == "climb" and elevation_delta <= 0:
        return
    if segment_type == "descent" and elevation_delta >= 0:
        return
    elevation_change = abs(elevation_delta)
    segment = {
        "start_distance_m": round(start["distance_m"], 1),
        "end_distance_m": round(end["distance_m"], 1),
        "distance_gain_m": round(distance_gain, 1),
        "start_elevation_m": start["elevation_m"],
        "end_elevation_m": end["elevation_m"],
        "avg_grade_pct": round((elevation_change / distance_gain) * 100, 1),
        "start_lng": start["lng"],
        "start_lat": start["lat"],
        "end_lng": end["lng"],
        "end_lat": end["lat"],
        "max_elevation_m": max(start["elevation_m"], end["elevation_m"]),
    }
    if segment_type == "climb":
        segment["elevation_gain_m"] = round(elevation_change)
    else:
        segment["elevation_loss_m"] = round(elevation_change)
    segments.append(segment)


def out_of_china(lng: float, lat: float) -> bool:
    return lng < 72.004 or lng > 137.8347 or lat < 0.8293 or lat > 55.8271


def transform_lat(lng: float, lat: float) -> float:
    ret = -100.0 + 2.0 * lng + 3.0 * lat + 0.2 * lat * lat + 0.1 * lng * lat + 0.2 * math.sqrt(abs(lng))
    ret += (20.0 * math.sin(6.0 * lng * math.pi) + 20.0 * math.sin(2.0 * lng * math.pi)) * 2.0 / 3.0
    ret += (20.0 * math.sin(lat * math.pi) + 40.0 * math.sin(lat / 3.0 * math.pi)) * 2.0 / 3.0
    ret += (160.0 * math.sin(lat / 12.0 * math.pi) + 320 * math.sin(lat * math.pi / 30.0)) * 2.0 / 3.0
    return ret


def transform_lng(lng: float, lat: float) -> float:
    ret = 300.0 + lng + 2.0 * lat + 0.1 * lng * lng + 0.1 * lng * lat + 0.1 * math.sqrt(abs(lng))
    ret += (20.0 * math.sin(6.0 * lng * math.pi) + 20.0 * math.sin(2.0 * lng * math.pi)) * 2.0 / 3.0
    ret += (20.0 * math.sin(lng * math.pi) + 40.0 * math.sin(lng / 3.0 * math.pi)) * 2.0 / 3.0
    ret += (150.0 * math.sin(lng / 12.0 * math.pi) + 300.0 * math.sin(lng / 30.0 * math.pi)) * 2.0 / 3.0
    return ret


def wgs84_to_gcj02(lng: float, lat: float) -> tuple[float, float]:
    if out_of_china(lng, lat):
        return lng, lat

    a = 6378245.0
    ee = 0.00669342162296594323
    d_lat = transform_lat(lng - 105.0, lat - 35.0)
    d_lng = transform_lng(lng - 105.0, lat - 35.0)
    rad_lat = lat / 180.0 * math.pi
    magic = math.sin(rad_lat)
    magic = 1 - ee * magic * magic
    sqrt_magic = math.sqrt(magic)
    d_lat = (d_lat * 180.0) / ((a * (1 - ee)) / (magic * sqrt_magic) * math.pi)
    d_lng = (d_lng * 180.0) / (a / sqrt_magic * math.cos(rad_lat) * math.pi)
    return lng + d_lng, lat + d_lat


def gcj02_to_wgs84(lng: float, lat: float) -> tuple[float, float]:
    if out_of_china(lng, lat):
        return lng, lat
    gcj_lng, gcj_lat = wgs84_to_gcj02(lng, lat)
    return lng * 2 - gcj_lng, lat * 2 - gcj_lat
