# 独立 PaddleOCR CPU 服务镜像
# 基础镜像必须为 Debian slim：PaddlePaddle 依赖 glibc + libgomp(OpenMP) + libglib，
# Alpine 的 musl libc 无法运行官方 paddlepaddle wheel，故不使用 alpine。
FROM python:3.11-slim-bookworm

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    OMP_NUM_THREADS=1 \
    MKL_NUM_THREADS=1 \
    OPENBLAS_NUM_THREADS=1 \
    FLAGS_use_mkldnn=0 \
    PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=True \
    PADDLE_PDX_MODEL_SOURCE=bos \
    PADDLE_PDX_CACHE_HOME=/models \
    OCR_PORT=8000 \
    OCR_TMP_DIR=/tmp/ocr-incoming

WORKDIR /app

# paddlepaddle CPU wheel 需要的系统库
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libgomp1 \
      libglib2.0-0 \
      curl \
 && rm -rf /var/lib/apt/lists/*

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY ocr_engine.py server.py ./

RUN mkdir -p /models /tmp/ocr-incoming

EXPOSE 8000

# liveness：仅进程存活；readiness（模型就绪）由 Compose healthcheck 走 /health/ready，
# start_period 放宽到 15 分钟以容纳首次模型下载。
HEALTHCHECK --interval=15s --timeout=5s --start-period=900s --retries=5 \
  CMD curl -fsS http://127.0.0.1:8000/health/ready > /dev/null 2>&1 || exit 1

CMD ["python", "server.py"]
