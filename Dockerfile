FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    GC_SKIP_LOCAL_ENV=1 \
    DEM_DATA_DIR=/data/dem \
    GC_CAR_DATA_DIR=/data/app

WORKDIR /srv/app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
COPY static ./static
COPY scripts ./scripts

# 数据目录是挂进来的宿主机目录（./data），用 root 跑免得宿主机目录的权限对不上
RUN mkdir -p /data/dem /data/app

EXPOSE 8000
# 单进程：高程计算有一个进程内的排队（app/car_route.py），开多个进程会让排队失效
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
