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

const REPARSE_QUERY = '组织生活会每年至少召开一次';

async function createPublishedDoc(name, title) {
  const pdf = Buffer.concat([
    readPdf('text-only.pdf'),
    Buffer.from(`\n% ${name}-${Date.now()}-${Math.random()}`),
  ]);
  const doc = await service.upload({
    buffer: pdf,
    originalName: `${name}.pdf`,
    mime: 'application/pdf',
    title,
    uploadedBy: 1,
  });
  await service.parseDocument(doc.id);
  await service.publish(doc.id);
  return doc.id;
}

async function hitsDocument(query, documentId) {
  const hits = await RagService.hybridSearch(query, { topK: 20 });
  return hits.some((h) => h.chunk.documentId === documentId);
}

test('已发布文档重新解析成功后进入 draft，旧索引撤下，人工重发才恢复', async () => {
  const id = await createPublishedDoc('reparse-ok', '重解析成功验证');
  assert.ok(await hitsDocument(REPARSE_QUERY, id), '发布后应可检索');

  const reparsed = await service.parseDocument(id);
  assert.equal(reparsed.status, 'draft', '重新解析成功后必须回到草稿，不能自动恢复发布');
  assert.equal(store.get(id).status, 'draft');
  assert.ok(!(await hitsDocument(REPARSE_QUERY, id)), '重新解析后旧版本不得继续命中');

  await service.publish(id);
  assert.ok(await hitsDocument(REPARSE_QUERY, id), '人工重新发布后才重新命中');
  await service.remove(id);
});

test('已发布文档重新解析失败时旧索引同样撤下', async () => {
  const original = ocrService.recognize;
  try {
    // 仅用于构造失败路径；真实扫描识别验收由前述纯扫描版/混合版测试覆盖。
    ocrService.recognize = async () => ({
      text: '预备党员预备期为一年，这是用于构造已发布文档的识别文本',
      confidence: 0.95,
    });
    const pdf = Buffer.concat([readPdf('scanned-only.pdf'), Buffer.from('\n% reparse-fail')]);
    const doc = await service.upload({
      buffer: pdf,
      originalName: 'reparse-fail.pdf',
      mime: 'application/pdf',
      title: '重解析失败验证',
      uploadedBy: 1,
    });
    const parsed = await service.parseDocument(doc.id);
    assert.equal(parsed.status, 'draft', '需先解析为草稿才能发布');
    await service.publish(doc.id);
    assert.ok(await hitsDocument('预备党员预备期', doc.id), '发布后应可检索');

    ocrService.recognize = async () => { throw new ocrService.OcrUnavailableError('模拟 OCR 失败'); };
    const failed = await service.parseDocument(doc.id);
    assert.notEqual(failed.status, 'draft', '重新解析失败不得回到草稿');
    assert.ok(!(await hitsDocument('预备党员预备期', doc.id)), '重新解析失败后旧版本不得留在索引');
    await service.remove(doc.id);
  } finally {
    ocrService.recognize = original;
  }
});

test('并发索引重建期间的状态变化不会被旧快照覆盖', async () => {
  const a = await createPublishedDoc('conc-a', '并发撤销A');
  const b = await createPublishedDoc('conc-b', '并发保留B');
  assert.ok(await hitsDocument(REPARSE_QUERY, a));
  assert.ok(await hitsDocument(REPARSE_QUERY, b));

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  service.setBuildHookForTest(async () => {
    calls += 1;
    if (calls === 1) await gate;
  });
  try {
    const first = service.reindex();
    await new Promise((resolve) => setImmediate(resolve));
    const revoking = service.revoke(a);
    await new Promise((resolve) => setImmediate(resolve));
    const second = service.reindex();
    release();
    await Promise.all([first, revoking, second]);
  } finally {
    service.setBuildHookForTest(null);
  }

  assert.ok(calls >= 2, '重建期间的状态变化必须触发新一轮构建');
  assert.ok(!(await hitsDocument(REPARSE_QUERY, a)), '撤销的文档不得留在最终索引');
  assert.ok(await hitsDocument(REPARSE_QUERY, b), '未变更的文档必须仍在最终索引');
  await service.remove(b);
});

test('并发发布与删除后最终索引与 published 文档一致', async () => {
  const ids = await Promise.all([
    'batch-1', 'batch-2', 'batch-3', 'batch-4',
  ].map((name) => createPublishedDoc(name, name)));

  const extra = await Promise.all(['extra-1', 'extra-2'].map(async (name) => {
    const pdf = Buffer.concat([
      readPdf('text-only.pdf'),
      Buffer.from(`\n% ${name}-${Date.now()}-${Math.random()}`),
    ]);
    const doc = await service.upload({
      buffer: pdf,
      originalName: `${name}.pdf`,
      mime: 'application/pdf',
      title: name,
      uploadedBy: 1,
    });
    await service.parseDocument(doc.id);
    return doc.id;
  }));

  await Promise.all([
    service.publish(extra[0]),
    service.remove(ids[2]),
    service.publish(extra[1]),
    service.reindex(),
  ]);

  const expected = [
    [ids[0], true], [ids[1], true], [ids[2], false], [ids[3], true],
    [extra[0], true], [extra[1], true],
  ];
  for (const [id, shouldHit] of expected) {
    assert.equal(await hitsDocument(REPARSE_QUERY, id), shouldHit, `文档 ${id} 的索引状态与 store 不一致`);
  }
  for (const id of [...ids, ...extra]) {
    try { await service.remove(id); } catch { /* 已删除 */ }
  }
});

test('A 队列退出边界提交新请求不丢失 dirty，generation 收敛且队列释放', async () => {
  const id = await createPublishedDoc('race-boundary', '退出竞态验证');
  const genBefore = RagService.getPdfIndexStatus().generation;
  let boundaryRequest = null;
  let hookFired = false;

  service.setLoopExitHookForTest(() => {
    if (hookFired) return;
    hookFired = true;
    service.setLoopExitHookForTest(null);
    // 旧队列退出边界注入微任务提交新请求：恰好落在 Promise 完成与引用清理之间。
    queueMicrotask(() => { boundaryRequest = service.reindex(); });
  });
  try {
    const first = await service.reindex();
    // 调用方 waiter 在 hook 注入微任务之前已 resolve，让出一个微任务观察边界请求。
    await Promise.resolve();
    assert.ok(hookFired, '退出边界 hook 应被触发');
    assert.ok(first && first.generation >= genBefore);
    assert.ok(boundaryRequest, '边界请求应已提交');
    const second = await boundaryRequest;

    assert.ok(second.generation > first.generation, '边界请求必须触发一次新的构建');
    const status = service.getIndexStatus();
    assert.equal(status.status, 'ready');
    assert.equal(status.activeGeneration, status.targetGeneration, '最终 generation 与目标一致');
    assert.equal(status.pending, false);
    const queue = service.getQueueStateForTest();
    assert.equal(queue.dirty, false, '不得遗留 dirty=true 且无人处理');
    assert.equal(queue.loopActive, false, '队列引用应已释放');
    assert.equal(queue.waiters, 0);
  } finally {
    service.setLoopExitHookForTest(null);
  }
  await service.remove(id);
});

test('B 索引构建失败：保留旧索引、明确反馈失败、恢复后 ready', async () => {
  const id = await createPublishedDoc('build-fail', '构建失败验证');
  assert.ok(await hitsDocument(REPARSE_QUERY, id), '失败前应可检索');
  const before = RagService.getPdfIndexStatus();

  let shouldFail = true;
  service.setBuildHookForTest(async () => {
    if (shouldFail) throw new Error('模拟索引构建故障');
  });
  try {
    await assert.rejects(
      () => service.reindex(),
      (err) => err.code === 'PDF_INDEX_BUILD_FAILED'
        && err.statusCode === 503
        && /模拟索引构建故障/.test(err.message),
    );
    const failed = service.getIndexStatus();
    assert.equal(failed.status, 'failed');
    assert.match(failed.lastBuildError, /模拟索引构建故障/);
    assert.equal(failed.activeGeneration, before.generation, '旧索引 generation 不得被覆盖');
    assert.ok(failed.chunkCount > 0, '上一份完整索引必须保留');
    assert.equal(failed.pending, true, '存在待同步代次应标记 pending');
    assert.equal(RagService.getPdfIndexStatus().generation, before.generation);

    shouldFail = false;
    service.setBuildHookForTest(null);
    const recovered = await service.reindex();
    assert.ok(recovered.generation > before.generation, 'generation 必须单调递增');
    const ready = service.getIndexStatus();
    assert.equal(ready.status, 'ready');
    assert.equal(ready.pending, false);
    assert.equal(ready.lastBuildError, null);
    assert.ok(ready.lastSuccessfulBuildAt);
  } finally {
    service.setBuildHookForTest(null);
  }
  await service.remove(id);
});

test('C 撤销期间索引构建失败：旧索引保留但已撤销文档不可检索/引用', async () => {
  const id = await createPublishedDoc('revoke-fail', '撤销失败验证');
  assert.ok(await hitsDocument(REPARSE_QUERY, id), '撤销前应可检索');

  let shouldFail = true;
  service.setBuildHookForTest(async () => {
    if (shouldFail) throw new Error('撤销后构建故障');
  });
  try {
    await assert.rejects(
      () => service.revoke(id),
      (err) => err.code === 'PDF_INDEX_BUILD_FAILED',
    );
    assert.equal(service.get(id).status, 'revoked');
    const failed = service.getIndexStatus();
    assert.equal(failed.status, 'failed');
    assert.ok(failed.chunkCount > 0, '旧索引仍需服务其他文档');
    assert.ok(!(await hitsDocument(REPARSE_QUERY, id)), '撤销文档不得经旧索引被检索');

    const asked = await RagService.ask('组织生活会每年至少召开一次', {
      actor: { userId: 9, organizationId: 1, role: 'member' },
    });
    assert.ok(!asked.sources.some((s) => s.documentId === id), '问答来源不得引用已撤销文档');

    shouldFail = false;
    service.setBuildHookForTest(null);
    await service.reindex();
    assert.equal(service.getIndexStatus().status, 'ready');
    assert.ok(!(await hitsDocument(REPARSE_QUERY, id)), '重建后撤销文档仍不得命中');
  } finally {
    service.setBuildHookForTest(null);
  }
  await service.remove(id);
});

test('D 并发发布/撤销/删除交错：收敛最新状态、generation 单调、失败后队列继续', async () => {
  const published = await Promise.all([
    createPublishedDoc('mix-1', '交错1'),
    createPublishedDoc('mix-2', '交错2'),
    createPublishedDoc('mix-3', '交错3'),
  ]);
  const drafts = await Promise.all(['mix-4', 'mix-5'].map(async (name) => {
    const pdf = Buffer.concat([
      readPdf('text-only.pdf'),
      Buffer.from(`\n% ${name}-${Date.now()}-${Math.random()}`),
    ]);
    const doc = await service.upload({
      buffer: pdf, originalName: `${name}.pdf`, mime: 'application/pdf', title: name, uploadedBy: 1,
    });
    await service.parseDocument(doc.id);
    return doc.id;
  }));

  const genBefore = service.getIndexStatus().activeGeneration;
  let failOnce = true;
  service.setBuildHookForTest(async () => {
    if (failOnce) {
      failOnce = false;
      throw new Error('一次瞬时构建故障');
    }
  });
  let settled;
  try {
    settled = await Promise.allSettled([
      service.revoke(published[0]),
      service.publish(drafts[0]),
      service.remove(published[1]),
      service.reindex(),
      service.publish(drafts[1]),
    ]);
  } finally {
    service.setBuildHookForTest(null);
  }
  assert.ok(settled.some((r) => r.status === 'rejected'), '瞬时故障必须被至少一个调用方感知');

  const finalBuild = await service.reindex();
  assert.ok(finalBuild.generation > genBefore, 'generation 不得回退');
  const status = service.getIndexStatus();
  assert.equal(status.status, 'ready');
  assert.equal(status.pending, false);
  assert.equal(status.activeGeneration, status.targetGeneration);
  const queue = service.getQueueStateForTest();
  assert.deepEqual(queue, { dirty: false, loopActive: false, waiters: 0 }, '失败后队列应正确释放');

  const expected = [
    [published[0], false], [published[1], false], [published[2], true],
    [drafts[0], true], [drafts[1], true],
  ];
  for (const [id, shouldHit] of expected) {
    assert.equal(await hitsDocument(REPARSE_QUERY, id), shouldHit, `文档 ${id} 未收敛到最新状态`);
  }
  for (const id of [...published, ...drafts]) {
    try { await service.remove(id); } catch { /* 已删除 */ }
  }
});

test.after(async () => {
  service.setBuildHookForTest(null);
  service.setLoopExitHookForTest(null);
  await store.resetForTest();
  await RagService.setPdfChunks([], 0);
});
