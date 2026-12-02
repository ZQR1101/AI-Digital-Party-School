// PDF + OCR 知识库 V1：真实 PDF 解析、权限、发布/撤销、索引原子切换与 RBAC 验收。
// 扫描页一律走真实 PaddleOCR；无 OCR 环境只接受明确失败，不接受猜测内容。
process.env.NODE_ENV = 'test';
process.env.QDRANT_ENABLED = 'false';
// 离线确定性：不调用外部 Embedding/Rerank 服务，避免测试消耗真实 Key 与网络波动。
process.env.EMBEDDING_API_URL = '';
process.env.RERANKER_API_URL = '';
process.env.PDF_KNOWLEDGE_DIR = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'pdfkb-'));
process.env.OCR_TIMEOUT_MS = '180000';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

const store = require('../src/services/pdfKnowledgeStore');
const service = require('../src/services/pdfIngestService');
const ocrService = require('../src/services/ocrService');
const RagService = require('../src/services/ragService');
const { AIClient } = require('../src/services/aiClient');

// 测试进程禁止调用外部 LLM，问答走确定性兜底；检索与引用路径仍为真实实现。
AIClient.generateRagAnswer = async () => { throw new Error('测试环境禁用外部 LLM'); };
AIClient.generatePersonalizedRagAnswer = async () => { throw new Error('测试环境禁用外部 LLM'); };

const FIXTURES = path.resolve(__dirname, 'fixtures/pdf');
const readPdf = (name) => fs.readFileSync(path.join(FIXTURES, name));
let textDocId;
let scannedDocId;
let mixedDocId;

function assertNoGuessedContent(doc) {
  const failed = doc.pages.filter((p) => p.status !== 'ok');
  for (const page of failed) {
    assert.ok(page.error && page.error.length > 0, `第 ${page.page} 页失败必须有明确原因`);
  }
}

let httpServer;
let httpBase;

async function startHttpApp() {
  const auth = require('../src/middleware/auth');
  auth.authenticate = (req, res, next) => {
    const header = String(req.headers.authorization || '');
    if (!header.startsWith('Bearer ')) return res.status(401).json({ code: 401, message: '未登录', data: null });
    req.user = { userId: 1, role: header === 'Bearer member' ? 'member' : 'admin', organizationId: 1, status: 1 };
    next();
  };
  auth.loadCurrentUser = (req, res, next) => next();
  // AI 审计写 MySQL；本机无数据库时仅验证检索与授权链路。
  const audit = require('../src/services/aiAuditService');
  audit.record = async () => {};

  const app = express();
  app.use(express.json());
  app.use('/api/admin/knowledge', require('../src/routes/admin/knowledge'));
  app.use('/api/ai', require('../src/routes/ai'));
  httpServer = http.createServer(app);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  httpBase = `http://127.0.0.1:${httpServer.address().port}`;
}

async function stopHttpApp() {
  if (httpServer) await new Promise((resolve) => httpServer.close(resolve));
  httpServer = null;
}

test.before(async () => {
  await store.resetForTest();
  await RagService.setPdfChunks([], 0);
});

test('普通文字版 PDF：逐页提取文本并保留页码/片段元数据', async () => {
  const doc = await service.upload({
    buffer: readPdf('text-only.pdf'),
    originalName: 'text-only.pdf',
    mime: 'application/pdf',
    title: '组织生活制度',
    uploadedBy: 1,
  });
  const parsed = await service.parseDocument(doc.id);
  textDocId = parsed.id;
  assert.equal(parsed.status, 'draft');
  assert.equal(parsed.pageCount, 2);
  assert.ok(parsed.pages.every((p) => p.method === 'text'));
  assert.ok(parsed.chunks.some((c) => c.pageStart === 1 && c.content.includes('组织生活会')));
  assert.ok(parsed.chunks.every((c) => c.documentId === doc.id && c.chunkId && c.pageEnd >= c.pageStart));
});

test('纯扫描版 PDF：无文本层页面走真实 OCR，失败也必须明确标记', async () => {
  const doc = await service.upload({
    buffer: readPdf('scanned-only.pdf'),
    originalName: 'scanned-only.pdf',
    mime: 'application/pdf',
    title: '发展党员细则扫描件',
    uploadedBy: 1,
    organizationId: 2,
  });
  const parsed = await service.parseDocument(doc.id);
  scannedDocId = parsed.id;
  assert.equal(parsed.pages.length, 1);
  if (parsed.status === 'draft') {
    assert.equal(parsed.pages[0].method, 'ocr');
    assert.match(parsed.pages[0].text, /预备期为一年/);
    assert.ok(parsed.pages[0].confidence >= 0.7);
  } else {
    assertNoGuessedContent(parsed);
    assert.notEqual(parsed.status, 'published');
  }
});

test('混合版 PDF：文字页与扫描页分别处理，不因某页有文字跳过扫描页', async () => {
  const doc = await service.upload({
    buffer: readPdf('mixed.pdf'),
    originalName: 'mixed.pdf',
    mime: 'application/pdf',
    title: '混合文档',
    uploadedBy: 1,
  });
  const parsed = await service.parseDocument(doc.id);
  mixedDocId = parsed.id;
  assert.equal(parsed.pages.length, 2);
  assert.equal(parsed.pages[0].method, 'text');
  assert.equal(parsed.pages[1].method, 'ocr');
  if (parsed.status === 'draft') {
    assert.match(parsed.pages[1].text, /党员大会选举产生/);
  } else {
    assertNoGuessedContent(parsed);
  }
});

test('无 OCR 环境：明确标记失败并禁止发布，不得用猜测内容替代', async () => {
  const ocr = require('../src/services/ocrService');
  const original = ocr.recognize;
  ocr.recognize = async () => { throw new ocr.OcrUnavailableError('PaddleOCR 未安装'); };
  try {
    const variant = Buffer.concat([readPdf('scanned-only.pdf'), Buffer.from('\n% ocr-missing-variant')]);
    const doc = await service.upload({
      buffer: variant,
      originalName: 'ocr-missing.pdf',
      mime: 'application/pdf',
      title: '无 OCR 环境测试',
      uploadedBy: 1,
    });
    const parsed = await service.parseDocument(doc.id);
    assert.notEqual(parsed.status, 'draft');
    assert.ok(parsed.pages[0].status === 'failed');
    assert.match(parsed.pages[0].error, /PaddleOCR/);
    assert.equal(parsed.pages[0].text, '');
    await assert.rejects(() => service.publish(doc.id), (err) => err.statusCode === 409);
    await service.remove(doc.id);
  } finally {
    ocr.recognize = original;
  }
});

test('重复文件与无效 PDF 被拒绝，未解析草稿不可发布', async () => {
  await assert.rejects(() => service.upload({
    buffer: readPdf('text-only.pdf'),
    originalName: 'text-only.pdf',
    mime: 'application/pdf',
    title: '重复上传',
    uploadedBy: 1,
  }), (err) => err.statusCode === 409 && /重复文件/.test(err.message));

  await assert.rejects(() => service.upload({
    buffer: readPdf('invalid.pdf'),
    originalName: 'invalid.pdf',
    mime: 'application/pdf',
    title: '伪装 PDF',
    uploadedBy: 1,
  }), (err) => err.statusCode === 400 && /签名/.test(err.message));

  const draft = await service.upload({
    buffer: Buffer.from('%PDF-1.4\n%dummy for validation path only'),
    originalName: 'draft.pdf',
    mime: 'application/pdf',
    title: '未解析草稿',
    uploadedBy: 1,
  }).catch(() => null);
  if (draft) {
    await assert.rejects(() => service.publish(draft.id), (err) => err.statusCode === 409);
    await service.remove(draft.id);
  }
});

test('发布/撤销与组织范围过滤：候选阶段拦截越权文档，引用带页码', async () => {
  await service.publish(textDocId);
  if (store.get(scannedDocId).status === 'draft') await service.publish(scannedDocId);

  const globalHit = await RagService.hybridSearch('组织生活会每年至少召开一次', { topK: 5, actor: { userId: 3, organizationId: 1, role: 'member' } });
  assert.ok(globalHit.some((h) => h.chunk.documentId === textDocId && h.chunk.pageStart >= 1));

  if (store.get(scannedDocId).status === 'published') {
    const own = await RagService.hybridSearch('预备党员预备期', { topK: 5, actor: { userId: 4, organizationId: 2, role: 'member' } });
    const other = await RagService.hybridSearch('预备党员预备期', { topK: 5, actor: { userId: 5, organizationId: 9, role: 'member' } });
    assert.ok(own.some((h) => h.chunk.documentId === scannedDocId));
    assert.ok(!other.some((h) => h.chunk.documentId === scannedDocId), '组织外成员不得在候选阶段命中私有文档');

    const asked = await RagService.ask('预备党员预备期是多久？', { actor: { userId: 4, organizationId: 2, role: 'member' } });
    const cited = asked.sources.find((s) => s.documentId === scannedDocId);
    assert.ok(cited, '问答来源必须包含文档 ID');
    assert.ok(cited.pageStart >= 1 && cited.pageEnd >= cited.pageStart, '问答来源必须包含页码范围');
    assert.ok(cited.originalName && cited.title, '问答来源必须包含标题与原始文件信息');

    await service.revoke(scannedDocId);
    const afterRevoke = await RagService.hybridSearch('预备党员预备期', { topK: 5, actor: { userId: 4, organizationId: 2, role: 'member' } });
    assert.ok(!afterRevoke.some((h) => h.chunk.documentId === scannedDocId), '撤销后不得被新检索命中');
  }
});

test('并发索引更新为单飞，容器重启后可从持久化元数据恢复', async () => {
  const before = RagService.getPdfIndexStatus();
  const [a, b] = await Promise.all([service.reindex(), service.reindex()]);
  assert.deepEqual(a, b);
  assert.equal(RagService.getPdfIndexStatus().generation, before.generation + 1);

  await RagService.setPdfChunks([], 999);
  assert.equal(RagService.getPdfIndexStatus().chunkCount, 0);
  await service.reindex();
  assert.ok(RagService.getPdfIndexStatus().chunkCount > 0, '重建容器后应从 store.json 恢复已发布片段');
});

test('HTTP RBAC：未登录 401、党员 403、管理员可访问', async () => {
  await startHttpApp();
  const base = `${httpBase}/api/admin/knowledge`;
  try {
    const anon = await fetch(base);
    assert.equal(anon.status, 401);
    const member = await fetch(base, { headers: { Authorization: 'Bearer member' } });
    assert.equal(member.status, 403);
    const admin = await fetch(base, { headers: { Authorization: 'Bearer admin' } });
    assert.equal(admin.status, 200);
    const body = await admin.json();
    assert.equal(body.code, 0);
    assert.ok(Array.isArray(body.data.list));
  } finally {
    await stopHttpApp();
  }
});

test('HTTP 全链路：上传 → 解析 → 发布 → 党员提问命中文档与页码', async () => {
  await startHttpApp();
  try {
    const form = new FormData();
    const e2ePdf = Buffer.concat([readPdf('text-only.pdf'), Buffer.from('\n% e2e-variant')]);
    form.append('file', new Blob([e2ePdf], { type: 'application/pdf' }), 'e2e-text.pdf');
    form.append('title', '端到端组织生活制度');
    form.append('source', '真实端到端验收');

    const uploadRes = await fetch(`${httpBase}/api/admin/knowledge/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin' },
      body: form,
    });
    assert.equal(uploadRes.status, 200);
    const uploaded = await uploadRes.json();
    assert.equal(uploaded.code, 0, uploaded.message);
    const doc = uploaded.data;
    assert.equal(doc.status, 'draft');

    const publishRes = await fetch(`${httpBase}/api/admin/knowledge/${doc.id}/publish`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin' },
    });
    assert.equal(publishRes.status, 200);
    assert.equal((await publishRes.json()).data.status, 'published');

    const askRes = await fetch(`${httpBase}/api/ai/knowledge/ask`, {
      method: 'POST',
      headers: { Authorization: 'Bearer member', 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '组织生活会每年至少召开一次' }),
    });
    const askText = await askRes.text();
    assert.equal(askRes.status, 200, askText);
    const ask = JSON.parse(askText);
    assert.equal(ask.code, 0, ask.message);
    const cited = ask.data.sources.find((s) => s.documentId === doc.id);
    assert.ok(cited, '党员问答必须命中已发布 PDF');
    assert.ok(cited.pageStart >= 1 && cited.pageEnd >= cited.pageStart);
    assert.equal(cited.originalName, 'e2e-text.pdf');
  } finally {
    await stopHttpApp();
  }
});

test.after(async () => {
  await store.resetForTest();
  await RagService.setPdfChunks([], 0);
});
