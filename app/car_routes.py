"""车机版全部接口的汇总路由。

main.py 只引入这一个路由：
    from app.car_routes import router as car_router
    app.include_router(car_router)
以后新增车机接口都挂到这里，不用再改 main.py。

开源版没有账号和登录：部署的人自己用，接口不设关卡。知道网址的人都能用，
用的是部署者自己的高德额度，所以网址不要外传。
"""

from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import RedirectResponse

from app import car_amap, car_diag, car_link, car_route, car_track


CAR_PAGE = "/static/car/index.html"

router = APIRouter()
router.include_router(car_link.router)
router.include_router(car_diag.router)
router.include_router(car_route.router)
router.include_router(car_amap.search_router)
router.include_router(car_amap.map_router)
router.include_router(car_track.router)
router.include_router(car_track.page_router)  # 手机扫码下载轨迹，靠链接里的随机令牌


@router.get("/car", include_in_schema=False)
def open_car_page(request: Request) -> RedirectResponse:
    """短网址：/car → 车机页面，保留网址里的参数。"""
    query = request.url.query
    return RedirectResponse(CAR_PAGE + ("?" + query if query else ""), status_code=302)
