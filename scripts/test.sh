#!/usr/bin/env bash
# 跑全部测试：前端（Node.js 18+）和后端（Python）。
#
#   scripts/test.sh
#
# 后端用项目的 .venv（没有就先建一个，装 requirements.txt）。
# tests/test_main.py 和 tests/test_static_map.py 要用到成都一带的真实高程块 data/dem/srtm_57_06.img，没有时先下载：
#   python3 scripts/download_dem.py --bbox 100,30,105,35
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT}"

echo "== 前端"
node --test tests/js/core.test.js

PY="${PYTHON:-${ROOT}/.venv/bin/python}"
if [ ! -x "${PY}" ]; then
  echo "建立虚拟环境 .venv"
  python3 -m venv "${ROOT}/.venv"
  "${ROOT}/.venv/bin/pip" install --quiet -r requirements.txt httpx
  PY="${ROOT}/.venv/bin/python"
fi

echo "== 后端"
PATTERN="test_*.py"
if [ ! -f "${DEM_DATA_DIR:-data/dem}/srtm_57_06.img" ]; then
  echo "（没有 data/dem/srtm_57_06.img，跳过 tests/test_main.py 和 tests/test_static_map.py；下载方法见本文件开头）"
  PATTERN="test_car_*.py"
fi
GC_SKIP_LOCAL_ENV=1 "${PY}" -m unittest discover -s tests -p "${PATTERN}"
