"""行车日志上传。

车机上没法复制粘贴，所以让页面把行车日志传到服务器，
换一个 6 位取件号显示在屏幕上，用户把取件号告诉开发者，开发者再去取文件。

    POST /api/car/diag    请求体是一个 JSON 对象，返回 {"ok": true, "ticket": "123456"}

这个接口不用登录，所以自带限制：单个日志大小、每个地址每小时次数、
目录总大小，旧日志自动清理。服务器只提供上传，不提供下载。
"""

from __future__ import annotations

import json
import os
import secrets
import threading
import time
from collections import deque
from pathlib import Path
from typing import Callable, Dict, Optional

from fastapi import APIRouter, HTTPException, Request

from app.car_common import client_ip, data_dir


MAX_LOG_BYTES = 200 * 1024
MAX_TOTAL_BYTES = 50 * 1024 * 1024
MAX_UPLOADS_PER_IP_PER_HOUR = 5
KEEP_DAYS = 30
TICKET_LENGTH = 6


class DiagError(Exception):
    status_code = 400


class DiagTooLarge(DiagError):
    status_code = 413


class DiagBusy(DiagError):
    status_code = 429


class DiagStore:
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
        if len(raw) > MAX_LOG_BYTES:
            raise DiagTooLarge("日志太大，请清空行车日志后重新记录")
        try:
            payload = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, ValueError):
            payload = None
        if not isinstance(payload, dict):
            raise DiagError("日志格式不对")

        with self._lock:
            now = self.now()
            recent = self._uploads.setdefault(ip, deque())
            while recent and now - recent[0] >= 3600:
                recent.popleft()
            if len(recent) >= MAX_UPLOADS_PER_IP_PER_HOUR:
                raise DiagBusy("上传太频繁，请一小时后再试")

            self.directory.mkdir(parents=True, exist_ok=True)
            self._purge(now)
            if sum(path.stat().st_size for path in self.directory.glob("*.json")) >= self.max_total_bytes:
                raise DiagBusy("服务器上的日志空间已满，请联系开发者清理")

            ticket = self._new_ticket()
            target = self.directory / f"{int(now)}-{ticket}.json"
            temporary = target.with_suffix(".tmp")
            temporary.write_bytes(raw)
            os.chmod(temporary, 0o600)
            temporary.replace(target)
            recent.append(now)
            for address in [key for key, stamps in self._uploads.items() if not stamps]:
                del self._uploads[address]
        return {"ticket": ticket}

    def find(self, ticket: str) -> Optional[Path]:
        matches = sorted(self.directory.glob(f"*-{ticket}.json"))
        return matches[-1] if matches else None

    def _new_ticket(self) -> str:
        for _ in range(50):
            ticket = f"{secrets.randbelow(10 ** TICKET_LENGTH):0{TICKET_LENGTH}d}"
            if not any(self.directory.glob(f"*-{ticket}.json")):
                return ticket
        raise DiagBusy("取件号生成失败，请重试")

    def _purge(self, now: float) -> None:
        cutoff = now - KEEP_DAYS * 86400
        for path in self.directory.glob("*.json"):
            try:
                saved_at = int(path.name.split("-", 1)[0])
            except ValueError:
                continue
            if saved_at < cutoff:
                path.unlink(missing_ok=True)


router = APIRouter()
_store: Optional[DiagStore] = None
_store_lock = threading.Lock()


def get_diag_store() -> DiagStore:
    global _store
    with _store_lock:
        if _store is None:
            _store = DiagStore(data_dir() / "car-diag")
        return _store


def set_diag_store(store: Optional[DiagStore]) -> None:
    """测试用：换成临时目录。"""
    global _store
    with _store_lock:
        _store = store


async def _read_limited(request: Request, limit: int) -> bytes:
    """最多读 limit+1 个字节，超了就不再往下读。"""
    chunks = []
    size = 0
    async for chunk in request.stream():
        size += len(chunk)
        chunks.append(chunk)
        if size > limit:
            break
    return b"".join(chunks)


@router.post("/api/car/diag")
async def upload_car_diag(request: Request) -> dict:
    raw = await _read_limited(request, MAX_LOG_BYTES)
    ip = client_ip(request.headers, request.client.host if request.client else None)
    try:
        return {"ok": True, **get_diag_store().save(raw, ip)}
    except DiagError as error:
        raise HTTPException(status_code=error.status_code, detail=str(error)) from error
