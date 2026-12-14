#!/usr/bin/env python3
"""独立 PaddleOCR HTTP 服务。

- GET  /health/live  进程存活（不依赖模型）
- GET  /health/ready 模型是否已初始化完成（ readiness 探针 / 启动等待）
- POST /v1/recognize 上传单张图片二进制，返回结构化 OCR 结果

生产化约束：
- 内部 Token 校验（X-OCR-Token，恒定时间比较），不暴露公网端口（由 Compose 保证）。
- 请求体大小上限、并发上限、排队上限、执行超时；图片按 magic bytes 校验真实格式，不信任 MIME。
- 安全临时文件（Random 命名，限定在私有临时目录，识别后即删除）。
- 模型在启动时初始化一次，请求阶段绝不重复加载，绝不使用 Mock 结果。
"""
import os
import sys
import tempfile
import time
import hmac
import threading
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler

from ocr_engine import (
    init_engine, recognize, is_ready, engine_info, OcrNotReadyError,
)

HOST = os.environ.get('OCR_BIND_HOST', '0.0.0.0')
PORT = int(os.environ.get('OCR_PORT', '8000'))
TOKEN = os.environ.get('OCR_INTERNAL_TOKEN', '')
LANG = os.environ.get('OCR_LANG', 'ch')
MIN_CONFIDENCE = float(os.environ.get('OCR_MIN_CONFIDENCE', '0.5'))
MAX_BODY = int(os.environ.get('OCR_MAX_BODY_BYTES', str(12 * 1024 * 1024)))  # 12MB
MAX_CONCURRENT = max(1, int(os.environ.get('OCR_MAX_CONCURRENT', '2')))
MAX_QUEUE = max(0, int(os.environ.get('OCR_MAX_QUEUE', '4')))
EXEC_TIMEOUT = float(os.environ.get('OCR_EXEC_TIMEOUT_MS', '60000')) / 1000.0
TMP_DIR = os.environ.get('OCR_TMP_DIR', '/tmp/ocr-incoming')

# 允许的真实图片魔数（不信任 Content-Type）
MAGIC = [
    (b'\x89PNG\r\n\x1a\n', 'png'),
    (b'\xff\xd8\xff', 'jpeg'),
    (b'BM', 'bmp'),
    (b'II*\x00', 'tiff'),
    (b'MM\x00*', 'tiff'),
]

# 并发闸门：信号量控制执行并发；有界排队计数避免请求无限堆积
_exec_sem = threading.BoundedSemaphore(MAX_CONCURRENT)
_queue_lock = threading.Lock()
_queue_depth = 0
_engine_meta = {'info': None, 'error': None}


def _validate_image(data):
    if len(data) < 8 or len(data) > MAX_BODY:
        return None
    for magic, _ in MAGIC:
        if data.startswith(magic):
            # 二次校验：用 Pillow 真实解码，防止伪造头部的损坏图片
            try:
                from io import BytesIO
                from PIL import Image
                with Image.open(BytesIO(data)) as img:
                    img.verify()
                return True
            except Exception:  # noqa: BLE001
                return None
    return None


def _authorized(handler):
    if not TOKEN:
        return False
    supplied = handler.headers.get('X-OCR-Token', '')
    return hmac.compare_digest(supplied, TOKEN)


def _json(handler, status, payload):
    import json
    body = json.dumps(payload, ensure_ascii=False).encode('utf-8')
    handler.send_response(status)
    handler.send_header('Content-Type', 'application/json; charset=utf-8')
    handler.send_header('Content-Length', str(len(body)))
    handler.end_headers()
    handler.wfile.write(body)


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):  # 精简日志
        sys.stderr.write('[ocr] %s - %s\n' % (self.address_string(), fmt % args))

    def do_GET(self):
        path = self.path.split('?', 1)[0]
        if path == '/health/live':
            _json(self, 200, {'ok': True, 'live': True})
            return
        if path == '/health/ready':
            if is_ready() and not _engine_meta['error']:
                _json(self, 200, {'ok': True, 'ready': True, 'engine': engine_info(), 'meta': _engine_meta['info']})
            else:
                _json(self, 503, {
                    'ok': False, 'ready': False,
                    'error': 'MODEL_NOT_READY',
                    'detail': _engine_meta['error'],
                })
            return
        _json(self, 404, {'ok': False, 'error': 'NOT_FOUND'})

    def do_POST(self):
        path = self.path.split('?', 1)[0]
        if path != '/v1/recognize':
            _json(self, 404, {'ok': False, 'error': 'NOT_FOUND'})
            return
        if not _authorized(self):
            _json(self, 401, {'ok': False, 'error': 'UNAUTHORIZED'})
            return
        if not is_ready():
            _json(self, 503, {'ok': False, 'error': 'MODEL_NOT_READY', 'detail': _engine_meta['error']})
            return

        # 请求体大小：先按 Content-Length 快速拒绝，再按实际读取上限兜底
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY:
            _json(self, 413, {'ok': False, 'error': 'BODY_TOO_LARGE'})
            return

        # 排队上限：超过立即拒绝，避免拖垮整个服务
        global _queue_depth
        with _queue_lock:
            if _queue_depth >= MAX_QUEUE:
                _json(self, 503, {'ok': False, 'error': 'QUEUE_FULL'})
                return
            _queue_depth += 1
        acquired = False
        tmp_path = None
        started = time.monotonic()
        try:
            if not _exec_sem.acquire(timeout=max(0.1, EXEC_TIMEOUT)):
                _json(self, 503, {'ok': False, 'error': 'BUSY'})
                return
            acquired = True
            data = self.rfile.read(length)
            if len(data) != length or not _validate_image(data):
                _json(self, 415, {'ok': False, 'error': 'INVALID_IMAGE'})
                return
            os.makedirs(TMP_DIR, exist_ok=True)
            fd, tmp_path = tempfile.mkstemp(prefix='ocr-', suffix='.png', dir=TMP_DIR)
            with os.fdopen(fd, 'wb') as f:
                f.write(data)
            min_conf = MIN_CONFIDENCE
            header_conf = self.headers.get('X-Min-Confidence')
            if header_conf:
                try:
                    min_conf = min(0.99, max(0.0, float(header_conf)))
                except ValueError:
                    pass
            result = recognize(tmp_path, min_conf)
            result['durationMs'] = int((time.monotonic() - started) * 1000)
            _json(self, 200, result)
        except OcrNotReadyError as exc:
            _json(self, 503, {'ok': False, 'error': 'MODEL_NOT_READY', 'detail': str(exc)})
        except Exception as exc:  # noqa: BLE001
            _json(self, 500, {'ok': False, 'error': 'OCR_FAILED', 'detail': str(exc)[:300]})
        finally:
            if acquired:
                _exec_sem.release()
            with _queue_lock:
                _queue_depth -= 1
            if tmp_path:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass


def main():
    os.makedirs(TMP_DIR, exist_ok=True)
    # 模型初始化在启动阶段一次性完成；失败则以未就绪状态对外（进程存活但 ready=503），
    # 由编排层健康检查决定是否重启；绝不返回伪造识别结果。
    try:
        _engine_meta['info'] = init_engine(LANG)
        sys.stdout.write('[ocr] PaddleOCR 模型初始化完成: %s\n' % _engine_meta['info'])
        sys.stdout.flush()
    except Exception as exc:  # noqa: BLE001
        _engine_meta['error'] = str(exc)[:500]
        sys.stderr.write('[ocr] 模型初始化失败: %s\n' % _engine_meta['error'])
        sys.stderr.flush()

    if not TOKEN:
        sys.stderr.write('[ocr] 警告：OCR_INTERNAL_TOKEN 未设置，所有 /v1/recognize 请求将被拒绝\n')
        sys.stderr.flush()

    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    sys.stdout.write('[ocr] 服务监听 %s:%d（maxConcurrent=%d maxQueue=%d execTimeout=%.1fs）\n'
                     % (HOST, PORT, MAX_CONCURRENT, MAX_QUEUE, EXEC_TIMEOUT))
    sys.stdout.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == '__main__':
    main()
