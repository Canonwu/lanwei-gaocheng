"""手机 → 车机 路线码。

车机浏览器里输入中文地名很费劲，所以让用户在手机上选好起点和终点，
换一个 6 位数字码，再到车机上用数字键盘输入这个码取回起终点。

    POST /api/car-link          手机提交起终点（可带最多 5 个途经点，可带在手机上选中的方案），返回 6 位码
    POST /api/car-link/redeem   车机提交 6 位码，取回起终点、途经点和选中的方案

“选中的方案”只记里程、用时和算路策略：车机收到后自己重新算路，再按里程找出同一条。

码 30 分钟有效，取一次就作废；连续输错太多会被限流，防止有人枚举别人的起终点。
这个文件只依赖标准库和 FastAPI，不依赖 DEM 数据，方便单独测试。
"""

from __future__ import annotations

import json
import os
import secrets
import sqlite3
import threading
import time
from collections import deque
from pathlib import Path
from typing import Callable, List, Optional

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel, Field

from app.car_common import data_dir


CODE_LENGTH = 6
CODE_TTL_S = 30 * 60
MAX_ACTIVE_CODES = 2000
MAX_FAILED_REDEEMS_PER_MINUTE = 30
MAX_WAYPOINTS = 5  # 和路线接口的上限一致


class CarLinkError(Exception):
    status_code = 400


class CarLinkNotFound(CarLinkError):
    status_code = 404


class CarLinkBusy(CarLinkError):
    status_code = 429


def resolve_car_link_db_path(base_dir: Optional[Path] = None) -> Path:
    """默认放在车机版数据目录（GC_CAR_DATA_DIR，没设置时是项目的 data/）。"""
    raw_path = os.environ.get("GC_CAR_LINK_DB_PATH")
    if raw_path:
        root = base_dir or Path(__file__).resolve().parents[1]
        path = Path(raw_path).expanduser()
        return path if path.is_absolute() else root / path
    return data_dir(base_dir) / "car_links.sqlite3"


def normalize_code(value: object) -> str:
    digits = "".join(character for character in str(value or "") if character.isdigit())
    if len(digits) != CODE_LENGTH:
        raise CarLinkError(f"路线码是 {CODE_LENGTH} 位数字")
    return digits


class CarLinkStore:
    def __init__(self, db_path: Path, now: Callable[[], float] = time.time) -> None:
        self.db_path = Path(db_path)
        self.now = now
        self._failed_redeems: deque = deque()
        self._lock = threading.Lock()
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        connection = self._connect()
        try:
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS car_links (
                    code TEXT PRIMARY KEY,
                    payload TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    expires_at REAL NOT NULL
                )
                """
            )
        finally:
            connection.close()

    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(self.db_path, timeout=5, isolation_level=None)

    def create(self, payload: dict) -> dict:
        now = self.now()
        body = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute("DELETE FROM car_links WHERE expires_at <= ?", (now,))
            active = connection.execute("SELECT COUNT(*) FROM car_links").fetchone()[0]
            if active >= MAX_ACTIVE_CODES:
                connection.execute("ROLLBACK")
                raise CarLinkBusy("当前生成的路线码太多，请稍后再试")
            for _ in range(20):
                code = f"{secrets.randbelow(10 ** CODE_LENGTH):0{CODE_LENGTH}d}"
                try:
                    connection.execute(
                        "INSERT INTO car_links (code, payload, created_at, expires_at) VALUES (?, ?, ?, ?)",
                        (code, body, now, now + CODE_TTL_S),
                    )
                except sqlite3.IntegrityError:
                    continue
                connection.execute("COMMIT")
                return {"code": code, "expires_in_s": CODE_TTL_S}
            connection.execute("ROLLBACK")
            raise CarLinkBusy("路线码生成失败，请重试")
        finally:
            connection.close()

    def redeem(self, code: object) -> dict:
        normalized = normalize_code(code)
        now = self.now()
        with self._lock:
            while self._failed_redeems and now - self._failed_redeems[0] >= 60:
                self._failed_redeems.popleft()
            if len(self._failed_redeems) >= MAX_FAILED_REDEEMS_PER_MINUTE:
                raise CarLinkBusy("输错次数太多，请一分钟后再试")

        connection = self._connect()
        try:
            connection.execute("BEGIN IMMEDIATE")
            row = connection.execute("SELECT payload, expires_at FROM car_links WHERE code = ?", (normalized,)).fetchone()
            if row:
                connection.execute("DELETE FROM car_links WHERE code = ?", (normalized,))
            connection.execute("COMMIT")
        finally:
            connection.close()

        if not row or float(row[1]) <= now:
            with self._lock:
                self._failed_redeems.append(now)
            raise CarLinkNotFound("路线码不存在或已过期，请在手机上重新生成")
        return json.loads(row[0])


class CarLinkPlace(BaseModel):
    name: str = Field(default="", max_length=80)
    district: str = Field(default="", max_length=80)
    address: str = Field(default="", max_length=160)
    lng: float = Field(ge=-180, le=180)
    lat: float = Field(ge=-90, le=90)


class CarLinkPick(BaseModel):
    """手机上选中的那条方案。里程必填，车机靠它在自己算出的方案里认出同一条。"""

    distance_m: float = Field(gt=0, le=20_000_000)
    duration_s: Optional[float] = Field(default=None, ge=0, le=30 * 86400)
    strategy_value: Optional[int] = Field(default=None, ge=0, le=100)


class CarLinkCreateRequest(BaseModel):
    origin: CarLinkPlace
    destination: CarLinkPlace
    waypoints: List[CarLinkPlace] = Field(default_factory=list, max_length=MAX_WAYPOINTS)
    pick: Optional[CarLinkPick] = None


class CarLinkRedeemRequest(BaseModel):
    code: str = Field(min_length=1, max_length=16)


router = APIRouter()
_store: Optional[CarLinkStore] = None
_store_lock = threading.Lock()


def get_car_link_store() -> CarLinkStore:
    global _store
    with _store_lock:
        if _store is None:
            _store = CarLinkStore(resolve_car_link_db_path())
        return _store


def set_car_link_store(store: Optional[CarLinkStore]) -> None:
    """测试用：换成临时数据库。"""
    global _store
    with _store_lock:
        _store = store


@router.post("/api/car-link")
def create_car_link(request: CarLinkCreateRequest) -> dict:
    try:
        payload = {
            "origin": request.origin.model_dump(),
            "destination": request.destination.model_dump(),
            "waypoints": [place.model_dump() for place in request.waypoints],
        }
        if request.pick is not None:
            payload["pick"] = request.pick.model_dump(exclude_none=True)
        return get_car_link_store().create(payload)
    except CarLinkError as error:
        raise HTTPException(status_code=error.status_code, detail=str(error)) from error


@router.post("/api/car-link/redeem")
def redeem_car_link(request: CarLinkRedeemRequest) -> dict:
    try:
        payload = get_car_link_store().redeem(request.code)
        payload.setdefault("waypoints", [])  # 旧版页面生成的码里没有这个字段
        return {"ok": True, **payload}
    except CarLinkError as error:
        raise HTTPException(status_code=error.status_code, detail=str(error)) from error
