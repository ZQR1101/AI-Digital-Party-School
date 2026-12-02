# PDF + OCR 智能知识库 V1

管理员上传普通或扫描版 PDF，系统逐页判断文本层质量：可用文本直接提取，低质量/无文本页渲染为图片后调用真实 PaddleOCR。解析结果先进入草稿，管理员确认后才发布；发布/撤销会受控重建索引并原子切换，不影响在线查询。

## 组件

- `server/src/routes/admin/knowledge.js`：独立管理接口（`/api/admin/knowledge`），仅管理员可访问，与学习内容上传接口分离。
- `server/src/services/pdfIngestService.js`：上传校验、逐页解析、草稿/发布/撤销/删除、索引重建。
- `server/src/services/ocrService.js` + `server/ocr/paddle_ocr.py`：受控 PaddleOCR 子进程（execFile，无 shell，超时/并发/线程限制）。
- `server/src/services/pdfKnowledgeStore.js`：`server/pdf-knowledge/` 下 JSON 元数据 + 非公开原始 PDF；原子写 + 串行锁。
- `server/src/services/ragService.js`：PDF 索引与基础 `knowledge/` 索引独立；候选阶段按组织过滤，复用 BM25/VectorStore/RRF/Reranker。

## 启用真实 OCR（CPU）

```bash
python -m pip install paddleocr paddlepaddle
```

可选环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `OCR_PYTHON` | `python` | Python 解释器路径 |
| `OCR_SCRIPT` | `server/ocr/paddle_ocr.py` | OCR 子进程脚本 |
| `OCR_TIMEOUT_MS` | `90000` | 单页识别超时 |
| `OCR_MAX_CONCURRENT` | `2` | 并发上限 |
| `OCR_MIN_CONFIDENCE` | `0.5` | 单文本行最低置信度 |
| `OCR_LANG` | `ch` | 识别语言 |
| `PDF_KNOWLEDGE_DIR` | `server/pdf-knowledge` | 原始 PDF 与元数据目录 |

未安装 PaddleOCR 时，扫描页会被标记为 `failed`/`partial_failed`，接口返回明确错误，发布被拒绝；**不会用 Mock 或猜测文本冒充识别结果**。

## 管理接口

- `POST /api/admin/knowledge/upload`（multipart：`file`、`title`、`source`、`organizationId`）
- `GET /api/admin/knowledge`、`GET /api/admin/knowledge/:id`
- `GET /api/admin/knowledge/:id/original`（服务端鉴权后的原始 PDF）
- `POST /api/admin/knowledge/:id/reparse|publish|revoke`
- `DELETE /api/admin/knowledge/:id`
- `POST /api/admin/knowledge/reindex`、`POST /api/admin/knowledge/test-query`

党员端沿用既有 `/api/ai/knowledge/search` 与 `/api/ai/knowledge/ask`：只会命中已发布文档，私有文档在检索候选阶段按组织过滤，返回的来源包含文件标题、文档 ID、页码范围、章节标题与原始文件名。

## 测试

`server/test/pdf-knowledge.test.js` 使用三类真实 PDF（`text-only.pdf`、`scanned-only.pdf`、`mixed.pdf`，由 `test/fixtures/pdf/generate-fixtures.py` 生成）覆盖上传、真实 OCR、混合页、重复/无效文件、无 OCR 明确失败、权限、发布/撤销、并发重建、重启恢复与 HTTP 全链路问答。

容器部署通过 `pdf_knowledge_data` 卷持久化 `/app/pdf-knowledge`，重建容器后数据保留；OCR 子进程需要容器内具备 Python + PaddleOCR 运行时（或将 Python 环境挂载到容器）。
