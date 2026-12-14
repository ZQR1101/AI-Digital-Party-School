#!/usr/bin/env python3
"""生成三类真实测试 PDF（普通文字版 / 纯扫描版 / 文字+扫描混合版）。

需要 pip install pymupdf pillow。扫描页先绘制为图片再插入 PDF，确保页面本身没有文本层，
可用于验证真实 PaddleOCR，而不是用 Mock 冒充识别结果。
"""
from pathlib import Path

import pymupdf as fitz
from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).resolve().parent
FONT_CANDIDATES = [
    Path('C:/Windows/Fonts/msyh.ttc'),
    Path('C:/Windows/Fonts/simsun.ttc'),
    Path('/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc'),
    Path('/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc'),
]


def load_font(size):
    for candidate in FONT_CANDIDATES:
        if candidate.exists():
            return ImageFont.truetype(str(candidate), size)
    raise RuntimeError('未找到可用中文字体，无法生成扫描页')


def scan_image(lines):
    width, height = 1400, 1900
    image = Image.new('RGB', (width, height), 'white')
    draw = ImageDraw.Draw(image)
    font = load_font(46)
    y = 180
    for line in lines:
        draw.text((120, y), line, fill='black', font=font)
        y += 110
    return image


def add_scanned_page(doc, lines):
    image = scan_image(lines)
    page = doc.new_page(width=595, height=842)
    page.insert_image(page.rect, stream=_png_bytes(image))
    return page


def _png_bytes(image):
    import io
    buffer = io.BytesIO()
    image.save(buffer, format='JPEG', quality=85)
    return buffer.getvalue()


def add_text_page(doc, lines, title):
    page = doc.new_page(width=595, height=842)
    # 嵌入真实字体并子集化：pdf.js/pdf-parse 依赖 ToUnicode 才能提取中文文本层。
    font_path = next(p for p in FONT_CANDIDATES if p.exists())
    font = fitz.Font(fontfile=str(font_path))
    page.insert_font(fontname='cjk', fontbuffer=font.buffer)
    y = 120
    page.insert_text((60, y), title, fontname='cjk', fontsize=24)
    y += 80
    for line in lines:
        page.insert_text((60, y), line, fontname='cjk', fontsize=17)
        y += 42
    return page


def main():
    doc = fitz.open()
    add_text_page(doc, [
        '组织生活会每年至少召开一次，党员应当开展批评与自我批评。',
        '支部委员会会议由书记召集，每季度至少召开一次。',
    ], '组织生活制度（文字版）')
    add_text_page(doc, [
        '党员教育管理应当坚持教育与管理相结合。',
        '党费收缴应当按月计算、按月交纳。',
    ], '党员教育管理（文字版）')
    doc.subset_fonts()
    doc.save(HERE / 'text-only.pdf')
    doc.close()

    # 扫描页图像单独落盘为 PNG：像素与插入 PDF 的图像完全一致，
    # 供独立 OCR 服务的 Docker 集成测试直接上传真实扫描图（非 Mock）。
    scanned_lines = [
        '发展党员工作细则：预备党员预备期为一年。',
        '预备党员的义务和权利与正式党员相同。',
    ]
    scan_image(scanned_lines).save(HERE / 'scanned-page.png')

    doc = fitz.open()
    add_scanned_page(doc, scanned_lines)
    doc.save(HERE / 'scanned-only.pdf')
    doc.close()

    mixed_scan_lines = [
        '支部委员会由党员大会选举产生。',
        '委员会任期一般为三年至五年。',
    ]
    scan_image(mixed_scan_lines).save(HERE / 'mixed-scan-page.png')

    doc = fitz.open()
    add_text_page(doc, [
        '党课应当聚焦党的理论和路线方针政策。',
        '党支部应当每月开展一次主题党日。',
    ], '混合文档文字页')
    add_scanned_page(doc, mixed_scan_lines)
    doc.subset_fonts()
    doc.save(HERE / 'mixed.pdf')
    doc.close()

    print('已生成 text-only.pdf / scanned-only.pdf / mixed.pdf')


if __name__ == '__main__':
    main()
