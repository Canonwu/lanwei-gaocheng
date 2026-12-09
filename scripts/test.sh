#!/usr/bin/env bash
# 跑全部测试：前端（Node.js 18+）和后端（Python）。
#
#   scripts/test.sh
#
# 后端用项目的 .venv（没有或依赖不全时，用 Python 3.10～3.13 重建，装 requirements.txt）。
# 想用别的 Python 时设 PYTHON=/path/to/python。
# tests/test_main.py 和 tests/test_static_map.py 要用到成都一带的真实高程块 data/dem/srtm_57_06.img，没有时先下载：
#   python3 scripts/download_dem.py --bbox 100,30,105,35
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

echo "== 前端"
node --test tests/js/core.test.js

# rasterio 1.4.3 只给 Python 3.9～3.13 出了现成的安装包；用 3.14 会改成从源码编译，要本机装 GDAL，多半失败。
# 所以建 .venv 时挑一个 3.10～3.13 的 Python（Docker 里是 3.11）：
# 先找 python3.13 / 3.12 / 3.11 / 3.10，再看 python3 本身，最后问 uv（装了 uv 但没有合适版本时，uv 会自己下载一个）。
find_python() {
  local cand
  for cand in python3.13 python3.12 python3.11 python3.10 python3; do
    if command -v "${cand}" >/dev/null 2>&1 &&
      "${cand}" -c 'import sys; sys.exit(not ((3, 10) <= sys.version_info[:2] <= (3, 13)))' 2>/dev/null; then
      command -v "${cand}"
      return 0
    fi
  done
  if command -v uv >/dev/null 2>&1; then
    uv python find '>=3.10,<3.14' 2>/dev/null && return 0
    uv python install 3.12 >&2 && uv python find 3.12 && return 0
  fi
  return 1
}

if [ -n "${PYTHON:-}" ]; then
  PY="${PYTHON}"
else
  PY="${ROOT}/.venv/bin/python"
  # .venv 不存在，或者是以前用不合适的 Python 建的、依赖没装全，就重建
  if ! "${PY}" -c 'import fastapi, rasterio, httpx' 2>/dev/null; then
    BASE_PY="$(find_python)" || {
      echo "找不到 Python 3.10～3.13（rasterio 1.4.3 不支持 3.14）。装一个再跑，比如：brew install python@3.12，或者装 uv。" >&2
      exit 1
    }
    echo "建立虚拟环境 .venv（$("${BASE_PY}" --version)）"
    rm -rf "${ROOT}/.venv"
    "${BASE_PY}" -m venv "${ROOT}/.venv"
    "${ROOT}/.venv/bin/pip" install --quiet --disable-pip-version-check -r requirements.txt httpx
  fi
fi

echo "== 后端"
PATTERN="test_*.py"
if [ ! -f "${DEM_DATA_DIR:-data/dem}/srtm_57_06.img" ]; then
  echo "（没有 data/dem/srtm_57_06.img，跳过 tests/test_main.py 和 tests/test_static_map.py；下载方法见本文件开头）"
  PATTERN="test_car_*.py"
fi
GC_SKIP_LOCAL_ENV=1 "${PY}" -m unittest discover -s tests -p "${PATTERN}"
