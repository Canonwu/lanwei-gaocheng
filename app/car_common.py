"""车机版后端各模块共用的小工具。只依赖标准库。"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Mapping, Optional


def data_dir(base_dir: Optional[Path] = None) -> Path:
    """车机版数据（路线码库、搜索缓存、行车日志）放在哪个目录。

    GC_CAR_DATA_DIR 优先（相对路径按项目根目录算）；没设置时用项目里的 data/。
    """
    root = base_dir or Path(__file__).resolve().parents[1]
    explicit = os.environ.get("GC_CAR_DATA_DIR")
    if explicit:
        path = Path(explicit).expanduser()
        return path if path.is_absolute() else root / path
    return root / "data"


def trust_cloudflare() -> bool:
    """只有服务器确实在 Cloudflare 后面时才信 cf-connecting-ip（GC_TRUST_CLOUDFLARE=1）。
    不在 Cloudflare 后面时，这个头谁都能随便填，信了就能绕过按地址的限流。"""
    return os.environ.get("GC_TRUST_CLOUDFLARE", "").strip().lower() in ("1", "true", "yes", "on")


def client_ip(headers: Mapping[str, str], peer_host: Optional[str]) -> str:
    """访问者的真实地址，只用于限流。

    后端在反向代理（Caddy / nginx）后面时，直接看连接地址只会看到代理自己，
    所以用代理填的 X-Forwarded-For 的第一个地址。Caddy 默认会丢掉访问者自己带来的这个头、换成真实地址；
    用别的代理时，要让它也这样做（nginx：proxy_set_header X-Forwarded-For $remote_addr）。
    """
    if trust_cloudflare():
        cloudflare = (headers.get("cf-connecting-ip") or "").strip()
        if cloudflare:
            return cloudflare
    forwarded = (headers.get("x-forwarded-for") or "").split(",")[0].strip()
    if forwarded:
        return forwarded
    return peer_host or "unknown"
