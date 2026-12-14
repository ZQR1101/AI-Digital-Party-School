#!/usr/bin/env python3
"""PaddleOCR 推理引擎：进程启动时初始化模型一次，后续请求复用同一实例。

与 paddle_ocr.py（本地子进程模式的 CLI 入口）共享同一套结果解析逻辑：
- PaddleOCR 3.x: ocr.predict(path) -> [OCRResult]，item.json['res'] 含 rec_texts / rec_scores / rec_polys
- PaddleOCR 2.x: ocr.ocr(path) -> [[ [box, (text, score)], ... ]]
不在每次请求重新加载模型；CPU 推理并显式关闭 oneDNN（部分 CPU 上 PIR 属性转换缺陷）。
"""
import os

# 必须在 import paddleocr 之前设置：3.x 基于 PaddleX，模型缓存目录由此变量决定。
os.environ.setdefault('FLAGS_use_mkldnn', '0')
os.environ.setdefault('PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK', 'True')
# 默认使用百度 BOS 源：HuggingFace 在部分网络（含 CI）下载不完整，只拿到 det 而缺 rec，
# 会导致首次 predict 时读到空的 rec 配置报 JSON 解析错误。BOS 提供完整的 det+rec tar 包。
# 仍可通过环境变量覆盖（如 PADDLE_PDX_MODEL_SOURCE=huggingface）。
os.environ.setdefault('PADDLE_PDX_MODEL_SOURCE', 'bos')
CACHE_HOME = os.environ.get('PADDLE_PDX_CACHE_HOME', '/models')
os.environ.setdefault('PADDLE_PDX_CACHE_HOME', CACHE_HOME)

_ENGINE = None
_ENGINE_LANG = None

# PaddleOCR 3.x (PaddleX) OCR pipeline 实际使用的 det + rec 模型。
# 3.x 构造实例时只懒加载 det，rec 在首次 predict 才拉取；因此必须显式预下载并校验两者。
_REQUIRED_MODELS = ('PP-OCRv6_medium_det', 'PP-OCRv6_medium_rec')


class OcrNotReadyError(RuntimeError):
    pass


def ensure_models_downloaded():
    """显式预下载并校验 det+rec 模型完整，返回 {模型名: 目录}。

    直接调用 PaddleX 的 official_models 下载接口，而不依赖 predict 的隐式懒加载：
    后者在缓存不完整时只下载 det，首次识别才失败（且此时服务已误报 ready）。
    任一模型缺失或文件不完整即抛异常，由健康检查标记未就绪，绝不伪造识别能力。
    """
    try:
        from paddlex.inference.utils.official_models import official_models
    except Exception as exc:  # PaddleOCR 2.x 无 PaddleX，无需预下载
        return {'paddleocr2': 'builtin'}
    result = {}
    for name in _REQUIRED_MODELS:
        path = official_models.get_model_path(name)
        if not path or not os.path.isdir(str(path)):
            raise RuntimeError('MODEL_DOWNLOAD_INCOMPLETE: %s' % name)
        marker = os.path.join(str(path), 'inference.json')
        if os.path.exists(marker) and os.path.getsize(marker) == 0:
            raise RuntimeError('MODEL_FILE_EMPTY: %s' % name)
        result[name] = str(path)
    return result


def init_engine(lang='ch'):
    """在服务启动阶段调用一次；返回引擎信息。失败时抛出异常，由健康检查标记为未就绪。

    重要：PaddleOCR 3.x 构造实例时只加载检测模型（det），识别模型（rec）在首次
    predict 时才懒加载。若模型缓存不完整（例如首次下载中断只拿到 det），构造仍会
    成功，但首次真实识别会失败。因此在启动阶段用一张内存中的极小空白图做一次预热
    推理，强制 det + rec 全部就绪后，readiness 才返回 200。预热失败即抛异常，
    绝不让"伪 ready"的服务接收识别请求。
    """
    global _ENGINE, _ENGINE_LANG
    # 先把 det+rec 两个模型显式下载完整并校验，再构造引擎与预热，避免"只下 det 的伪 ready"。
    models = ensure_models_downloaded()
    from paddleocr import PaddleOCR
    kwargs = dict(
        use_doc_orientation_classify=False,
        use_doc_unwarping=False,
        use_textline_orientation=False,
        lang=lang,
        enable_mkldnn=False,  # paddlepaddle 3.x 的 oneDNN 在部分 CPU 上崩溃，显式关闭
    )
    engine = PaddleOCR(**kwargs)  # 先构造到局部变量，预热成功后再赋值给全局
    # 预热：1x1 白色 PNG（合法图片，触发 det+rec 完整加载；无文本时返回空结果属正常）
    import base64
    warmup_png = base64.b64decode(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    )
    tmp_path = None
    try:
        import tempfile
        fd, tmp_path = tempfile.mkstemp(prefix='ocr-warmup-', suffix='.png')
        with os.fdopen(fd, 'wb') as f:
            f.write(warmup_png)
        if hasattr(engine, 'predict'):
            engine.predict(str(tmp_path))
        elif hasattr(engine, 'ocr'):
            engine.ocr(str(tmp_path))
    finally:
        if tmp_path:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
    # 预热成功，正式发布引擎引用；此前 is_ready() 始终为 False
    _ENGINE = engine
    _ENGINE_LANG = lang
    try:
        import paddle
        paddle_version = paddle.__version__
    except Exception:  # noqa: BLE001
        paddle_version = 'unknown'
    try:
        import paddleocr as _po
        paddleocr_version = getattr(_po, '__version__', 'unknown')
    except Exception:  # noqa: BLE001
        paddleocr_version = 'unknown'
    return {
        'engine': 'paddleocr',
        'lang': lang,
        'paddleocrVersion': str(paddleocr_version),
        'paddlepaddleVersion': str(paddle_version),
        'modelCache': CACHE_HOME,
        'models': {k: os.path.basename(v) for k, v in models.items()},
    }


def is_ready():
    return _ENGINE is not None


def engine_info():
    return {
        'engine': 'paddleocr',
        'lang': _ENGINE_LANG,
        'ready': _ENGINE is not None,
        'modelCache': CACHE_HOME,
    }


def _parse_result(raw, min_confidence):
    """解析 PaddleOCR 2.x/3.x 原始结果，返回按版面排序的 lines。"""
    lines = []
    # PaddleOCR 3.x
    for item in raw or []:
        payload = getattr(item, 'json', None) or {}
        if not isinstance(payload, dict):
            continue
        if isinstance(payload.get('res'), dict):
            payload = payload['res']
        texts = payload.get('rec_texts') or []
        scores = payload.get('rec_scores') or []
        polys = payload.get('rec_polys') or []
        for idx, text in enumerate(texts):
            score = float(scores[idx]) if idx < len(scores) else 0.0
            if score < min_confidence or not str(text).strip():
                continue
            top = 0.0
            if idx < len(polys) and len(polys[idx]):
                try:
                    top = float(min(float(p[1]) for p in polys[idx]))
                except (TypeError, ValueError, IndexError):
                    top = 0.0
            lines.append({'text': str(text).strip(), 'confidence': round(score, 4), 'top': top})

    # PaddleOCR 2.x
    if not lines and isinstance(raw, list):
        for group in raw:
            for entry in group or []:
                if not isinstance(entry, (list, tuple)) or len(entry) < 2:
                    continue
                box, pair = entry[0], entry[1]
                text, score = (pair if isinstance(pair, (list, tuple)) and len(pair) == 2 else (pair, 0.0))
                score = float(score)
                if score < min_confidence or not str(text).strip():
                    continue
                try:
                    top = float(min(float(p[1]) for p in box))
                except (TypeError, ValueError, IndexError):
                    top = 0.0
                lines.append({'text': str(text).strip(), 'confidence': round(score, 4), 'top': top})

    lines.sort(key=lambda line: line['top'])
    return [{'text': l['text'], 'confidence': l['confidence']} for l in lines]


def recognize(image_path, min_confidence=0.5):
    """复用全局引擎识别一张图片。返回 {ok, text, confidence, lines, engine}。"""
    if _ENGINE is None:
        raise OcrNotReadyError('PaddleOCR 模型尚未初始化完成')
    if hasattr(_ENGINE, 'predict'):
        raw = _ENGINE.predict(str(image_path))
    elif hasattr(_ENGINE, 'ocr'):
        raw = _ENGINE.ocr(str(image_path))
    else:
        raise RuntimeError('PaddleOCR_UNSUPPORTED_API')
    lines = _parse_result(raw, min_confidence)
    text = '\n'.join(line['text'] for line in lines)
    confidence = round(sum(l['confidence'] for l in lines) / len(lines), 4) if lines else 0.0
    return {
        'ok': True,
        'text': text,
        'confidence': confidence,
        'lines': lines,
        'engine': 'paddleocr',
    }
