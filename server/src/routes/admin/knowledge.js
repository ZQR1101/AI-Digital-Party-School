/**
 * 管理后台 · AI 知识库（PDF + OCR）独立接口。
 * 与学习内容上传 /api/admin/contents/upload 分离；仅管理员可访问。
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const logger = require('../../utils/logger');
const ResponseHelper = require('../../utils/response');
const { authenticate, loadCurrentUser, requireAdmin } = require('../../middleware/auth');
const PdfIngestService = require('../../services/pdfIngestService');

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = String(file.mimetype || '').toLowerCase();
    if (ext !== '.pdf' || !['application/pdf', 'application/x-pdf', 'application/octet-stream'].includes(mime)) {
      cb(new Error('仅支持 PDF 文件'));
      return;
    }
    cb(null, true);
  },
  limits: { fileSize: 30 * 1024 * 1024, files: 1 },
});

router.use(authenticate, loadCurrentUser, requireAdmin);

function handle(res, err, fallback) {
  const status = Number(err?.statusCode) || 500;
  if (status >= 500) logger.error('[PDF Knowledge] ' + fallback, err);
  return ResponseHelper.error(res, err?.message || fallback, status, status);
}

async function route(res, action, fallback) {
  try {
    return ResponseHelper.success(res, await action());
  } catch (err) {
    return handle(res, err, fallback);
  }
}

router.get('/', (req, res) => route(res, () => ({ list: PdfIngestService.list() }), '获取知识库列表失败'));

router.get('/status', (req, res) => route(res, async () => ({
  index: require('../../services/ragService').getPdfIndexStatus(),
  sync: PdfIngestService.getIndexStatus(),
  ocr: require('../../services/ocrService').config,
}), '获取索引状态失败'));

router.post('/reindex', (req, res) => route(res, () => PdfIngestService.reindex(), '重建索引失败'));

router.post('/test-query', (req, res) => route(
  res,
  () => PdfIngestService.testQuery(req.body?.query, req.user),
  '测试查询失败',
));

router.post('/upload', (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) return ResponseHelper.badRequest(res, err.message || '文件上传失败');
    next();
  });
}, (req, res) => route(res, async () => {
  if (!req.file) throw Object.assign(new Error('请选择 PDF 文件'), { statusCode: 400 });
  const doc = await PdfIngestService.upload({
    buffer: req.file.buffer,
    originalName: req.file.originalname,
    mime: req.file.mimetype,
    title: req.body?.title,
    source: req.body?.source,
    organizationId: req.body?.organizationId,
    uploadedBy: req.user.userId,
  });
  // 上传即开始解析；解析失败不阻断响应，前台通过状态/失败信息展示。
  try {
    return await PdfIngestService.parseDocument(doc.id);
  } catch (err) {
    logger.warn('[PDF Knowledge] 上传后解析失败', { documentId: doc.id, error: err.message });
    await PdfIngestService.store.update(doc.id, (d) => {
      d.status = 'failed';
      d.error = err.message;
      return d;
    });
    return PdfIngestService.get(doc.id);
  }
}, 'PDF 上传失败'));

router.get('/:id/original', (req, res) => {
  try {
    const doc = PdfIngestService.get(req.params.id);
    if (!doc) return ResponseHelper.notFound(res, '知识文档不存在');
    if (!/^[0-9a-f-]{36}\.pdf$/i.test(doc.storedName)) return ResponseHelper.badRequest(res, '存储文件名非法');
    const file = path.join(require('../../services/pdfKnowledgeStore').DOCUMENT_DIR, doc.storedName);
    if (!fs.existsSync(file)) return ResponseHelper.notFound(res, '原始文件不存在');
    const safeName = encodeURIComponent(doc.originalName || 'document.pdf');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${safeName}`);
    return res.sendFile(file);
  } catch (err) {
    return handle(res, err, '读取原始文件失败');
  }
});

router.get('/:id', (req, res) => route(res, () => {
  const doc = PdfIngestService.get(req.params.id);
  if (!doc) throw Object.assign(new Error('知识文档不存在'), { statusCode: 404 });
  return doc;
}, '获取知识文档失败'));

router.post('/:id/reparse', (req, res) => route(res, () => PdfIngestService.parseDocument(req.params.id), '重新解析失败'));
router.post('/:id/publish', (req, res) => route(res, () => PdfIngestService.publish(req.params.id), '发布失败'));
router.post('/:id/revoke', (req, res) => route(res, () => PdfIngestService.revoke(req.params.id), '撤销发布失败'));
router.delete('/:id', (req, res) => route(res, () => PdfIngestService.remove(req.params.id), '删除失败'));

module.exports = router;
