#!/usr/bin/env python3
"""PaddleOCR 受控子进程：输入单张页面图片，输出结构化 JSON 文本识别结果。

仅接受 --allowed-root 之下的绝对路径；不做任何文件名拼接或 shell 调用。
未安装 PaddleOCR 时返回 exit=3 与明确错误，由 Node 侧标记为 ocr_unavailable，绝不伪造识别结果。
"""
import argparse
import json
import os
import sys
from pathlib import Path

# Windows + Python 3.13 + PaddlePaddle 3.3 的 oneDNN 后端存在 PIR 属性转换缺陷，
# CPU 模式显式关闭 oneDNN 可稳定跑通；不影响识别结果。
os.environ.setdefault('FLAGS_use_mkldnn', '0')
os.environ.setdefault('PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK', 'True')


def fail(message, code=2):
    print(json.dumps({"ok": False, "error": message}, ensure_ascii=False))
    sys.exit(code)


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument('--image', required=True)
    parser.add_argument('--allowed-root', required=True)
    parser.add_argument('--lang', default='ch')
    parser.add_argument('--min-confidence', type=float, default=0.5)
    return parser.parse_args()


def resolve_image(image_arg, root_arg):
    root = Path(root_arg).resolve()
    image = Path(image_arg).resolve()
    try:
        image.relative_to(root)
    except ValueError:
        fail('OCR_IMAGE_OUT_OF_SCOPE', 4)
    if not image.is_file():
        fail('OCR_IMAGE_NOT_FOUND', 4)
    return image


def run_ocr(image, lang, min_confidence):
    try:
        from paddleocr import PaddleOCR
    except ImportError as exc:
        fail('PADDLEOCR_NOT_INSTALLED: ' + str(exc), 3)

    engine = 'paddleocr'
    ocr = PaddleOCR(
        use_doc_orientation_classify=False,
        use_doc_unwarping=False,
        use_textline_orientation=False,
        lang=lang,
        # paddlepaddle 3.3 的 oneDNN 后端在部分 Windows CPU 上崩溃，显式关闭
        enable_mkldnn=False,
    )
    raw = None
    if hasattr(ocr, 'predict'):
        raw = ocr.predict(str(image))
    elif hasattr(ocr, 'ocr'):
        raw = ocr.ocr(str(image))
    else:
        fail('PADDLEOCR_UNSUPPORTED_API', 3)

    lines = []
    # PaddleOCR 3.x: list[OCRResult]，其中 json['res'] 含 rec_texts / rec_scores / rec_polys
    for item in raw or []:
        payload = getattr(item, 'json', None) or {}
        if not isinstance(payload, dict):
            continue
        # PaddleOCR 3.x 的结果为 {"res": {...}}，兼容直接平铺的历史格式。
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

    # 兼容 PaddleOCR 2.x: [[ [box, (text, score)], ... ]]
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
    text = '\n'.join(line['text'] for line in lines)
    confidence = round(sum(line['confidence'] for line in lines) / len(lines), 4) if lines else 0.0
    return {'ok': True, 'text': text, 'confidence': confidence, 'lines': lines, 'engine': engine}


def main():
    args = parse_args()
    image = resolve_image(args.image, args.allowed_root)
    try:
        result = run_ocr(image, args.lang, args.min_confidence)
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001 - 子进程任何异常都必须转成结构化错误
        fail('PADDLEOCR_RUNTIME_ERROR: ' + str(exc), 5)
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
