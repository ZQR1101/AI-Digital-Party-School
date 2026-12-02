/**
 * PDF 知识库导入服务：上传校验 → 逐页文本/OCR 解析 → 草稿审核 → 发布/撤销 → 索引原子切换。
 * 复用 RagService 的 BM25 / VectorStore / RRF / Reranker，不另建平行 RAG 架构。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('../utils/logger');
const store = require('./pdfKnowledgeStore');
const ocrService = require('./ocrService');
const RagService = require('./ragService');

let PDFParse = null;
try { ({ PDFParse } = require('pdf-parse')); } catch { /* 依赖缺失时在上传阶段给出明确错误 */ }

const MAX_FILE_BYTES = 30 * 1024 * 1024;
const MAX_PAGES = 60;
const MIN_PAGE_CHARS = 20;
const PUBLISH_OCR_CONFIDENCE = 0.7;
const ALLOWED_MIMES = new Set(['application/pdf', 'application/x-pdf', 'application/octet-stream']);

function httpError(statusCode, message, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

function cleanTitle(value, originalName) {
  const raw = typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim() : '';
  const fallback = path.basename(originalName || '未命名文档', '.pdf').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return (raw || fallback || '未命名文档').slice(0, 200);
}

function assertPdf(buffer, originalName, mime) {
  const ext = path.extname(originalName || '').toLowerCase();
  if (ext !== '.pdf') throw httpError(400, '仅支持 .pdf 文件');
  if (!ALLOWED_MIMES.has(String(mime || '').toLowerCase())) throw httpError(400, 'PDF MIME 类型不被接受');
  if (!buffer?.length || buffer.length > MAX_FILE_BYTES) throw httpError(400, `PDF 大小须在 1 字节至 ${MAX_FILE_BYTES / 1024 / 1024}MB 之间`);
  if (!buffer.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw httpError(400, '文件签名不是有效 PDF');
  if (!PDFParse) throw httpError(503, '服务端缺少 PDF 解析依赖');
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function pageQuality(text) {
  const compact = String(text || '').replace(/\s+/g, '');
  if (compact.length < MIN_PAGE_CHARS) return { usable: false, reason: 'text_too_short', length: compact.length };
  const meaningful = (compact.match(/[\u4e00-\u9fa5A-Za-z0-9]/g) || []).length;
  const ratio = meaningful / compact.length;
  if (ratio < 0.5) return { usable: false, reason: 'low_text_quality', length: compact.length, ratio };
  return { usable: true, length: compact.length, ratio };
}

function sectionTitleOf(text, docTitle, page) {
  const first = String(text || '').split('\n').map((line) => line.trim()).find(Boolean);
  if (!first) return `${docTitle} 第${page}页`;
  return first.replace(/^#+\s*/, '').slice(0, 80);
}

function chunkPage(text, docTitle, page, docId, organizationId, originalName) {
  const cleaned = String(text || '').replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').trim();
  if (!cleaned) return [];
  const chunks = [];
  const size = 450;
  const overlap = 80;
  const sectionTitle = sectionTitleOf(cleaned, docTitle, page);
  let start = 0;
  let index = 0;
  while (start < cleaned.length) {
    let end = Math.min(start + size, cleaned.length);
    if (end < cleaned.length) {
      const slice = cleaned.slice(start, end);
      const boundaries = ['\n', '。', '！', '？', '；'].map((mark) => slice.lastIndexOf(mark));
      const last = Math.max(...boundaries);
      if (last > size * 0.6) end = start + last + 1;
    }
    const content = cleaned.slice(start, end).trim();
    if (content.length > 20) {
      const chunkId = crypto.createHash('sha256')
        .update(`${docId}|${page}|${index}|${content.slice(0, 40)}`).digest('hex').slice(0, 16);
      chunks.push({
        id: `pdf-${chunkId}`,
        chunkId,
        documentId: docId,
        sourceType: 'pdf',
        source: docTitle,
        title: docTitle,
        originalName,
        organizationId: organizationId ?? null,
        category: 'PDF 知识库',
        sectionTitle,
        pageStart: page,
        pageEnd: page,
        chunkIndex: index,
        content,
        length: content.length,
      });
      index += 1;
    }
    if (end >= cleaned.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return chunks;
}

async function getPageText(parser, page) {
  const result = await parser.getText({ partial: [page] });
  return String(result?.text || '');
}

async function ocrPage(parser, page, imagePath) {
  const result = await parser.getScreenshot({
    partial: [page],
    scale: 2,
    imageDataUrl: false,
    imageBuffer: true,
  });
  const raw = result?.pages?.[0]?.data;
  if (!raw || !raw.length) throw httpError(500, `第 ${page} 页渲染失败`);
  // pdf-parse 返回 Uint8Array，不是 Node Buffer。
  fs.writeFileSync(imagePath, Buffer.from(raw));
  return ocrService.recognize(imagePath, store.TEMP_DIR);
}

/**
 * 上传并落盘为草稿。返回文档元数据（尚未解析）。
 */
async function upload({ buffer, originalName, mime, title, source, organizationId, uploadedBy }) {
  assertPdf(buffer, originalName, mime);
  const hash = sha256(buffer);
  const duplicate = store.findBySha256(hash);
  if (duplicate) {
    throw httpError(409, `重复文件：已在知识库中存在文档 ${duplicate.id}（${duplicate.title}）`, { duplicateId: duplicate.id });
  }

  const parser = new PDFParse({ data: buffer });
  let pageCount = 0;
  try {
    const info = await parser.getText({ partial: [1] });
    pageCount = Number(info?.total || 0);
  } finally {
    await parser.destroy();
  }
  if (!Number.isFinite(pageCount) || pageCount < 1 || pageCount > MAX_PAGES) {
    throw httpError(400, `PDF 页数须在 1 至 ${MAX_PAGES} 页之间，当前 ${pageCount}`);
  }

  store.ensureDirs();
  const id = crypto.randomUUID();
  const storedName = `${id}.pdf`;
  const storedPath = path.join(store.DOCUMENT_DIR, storedName);
  fs.writeFileSync(storedPath, buffer);

  const org = organizationId == null || organizationId === ''
    ? null
    : Number(organizationId);
  if (org !== null && (!Number.isSafeInteger(org) || org < 1)) {
    fs.unlinkSync(storedPath);
    throw httpError(400, 'organizationId 必须为正整数');
  }

  const doc = {
    id,
    sha256: hash,
    title: cleanTitle(title, originalName),
    originalName: path.basename(originalName || storedName),
    source: typeof source === 'string' && source.trim() ? source.trim().slice(0, 300) : null,
    uploadedBy: uploadedBy ?? null,
    uploadedAt: new Date().toISOString(),
    pageCount,
    organizationId: org,
    status: 'parsing',
    version: 1,
    progress: { processed: 0, total: pageCount },
    storedName,
    pages: [],
    chunks: [],
    error: null,
    publishedAt: null,
    revokedAt: null,
    reparseCount: 0,
  };
  await store.create(doc);
  return doc;
}

/**
 * 逐页解析：文本层可用则直接提取，否则渲染为图片走真实 PaddleOCR。
 * 混合 PDF 逐页独立决策，不因某页有文字而跳过其他扫描页。
 */
async function parseDocument(id) {
  const doc = store.get(id);
  if (!doc) throw httpError(404, '知识文档不存在');
  const wasPublished = doc.status === 'published';
  await store.update(id, (d) => {
    d.status = 'parsing';
    d.error = null;
    d.pages = [];
    d.chunks = [];
    d.progress = { processed: 0, total: d.pageCount };
    return d;
  });
  // 已发布文档一旦开始重新解析，旧版本立即从在线索引撤下，避免解析期间继续命中过期内容。
  if (wasPublished) await reindex();

  const buffer = fs.readFileSync(path.join(store.DOCUMENT_DIR, doc.storedName));
  const parser = new PDFParse({ data: buffer });
  const tempImages = [];
  const pages = [];
  let failure = null;
  try {
    for (let page = 1; page <= doc.pageCount; page += 1) {
      const entry = { page, method: 'text', status: 'ok', confidence: null, text: '', sectionTitle: '', error: null, quality: null };
      try {
        const layer = await getPageText(parser, page);
        const quality = pageQuality(layer);
        entry.quality = quality;
        if (quality.usable) {
          entry.text = layer.trim();
        } else {
          const imagePath = path.join(store.TEMP_DIR, `${doc.id}-p${page}-${crypto.randomUUID()}.png`);
          tempImages.push(imagePath);
          entry.method = 'ocr';
          const ocr = await ocrPage(parser, page, imagePath);
          entry.text = ocr.text;
          entry.confidence = ocr.confidence;
          entry.quality = { ...quality, ocrConfidence: ocr.confidence };
          if (!entry.text) {
            entry.status = 'failed';
            entry.error = 'OCR 未识别到文字';
          } else if (ocr.confidence < PUBLISH_OCR_CONFIDENCE) {
            entry.status = 'low_confidence';
            entry.error = `OCR 置信度 ${ocr.confidence} 低于发布阈值 ${PUBLISH_OCR_CONFIDENCE}`;
          }
        }
        entry.sectionTitle = sectionTitleOf(entry.text, doc.title, page);
      } catch (err) {
        entry.status = 'failed';
        entry.method = entry.method === 'ocr' ? 'ocr' : 'text';
        entry.error = err?.message || '页面解析失败';
        failure = failure || entry.error;
        logger.warn('[PDF Knowledge] 页面解析失败', { documentId: id, page, error: entry.error });
      }
      pages.push(entry);
      await store.update(id, (d) => {
        d.progress = { processed: pages.length, total: doc.pageCount, currentPage: page, method: entry.method };
        return d;
      });
    }
  } finally {
    await parser.destroy();
    for (const file of tempImages) {
      try { fs.unlinkSync(file); } catch { /* 临时图片清理失败不影响主流程 */ }
    }
  }

  const chunks = pages.flatMap((p) => (
    p.status === 'ok' || p.status === 'low_confidence'
      ? chunkPage(p.text, doc.title, p.page, doc.id, doc.organizationId, doc.originalName)
      : []
  ));
  const okPages = pages.filter((p) => p.status === 'ok').length;
  const status = pages.length && okPages === pages.length ? 'draft' : (chunks.length ? 'partial_failed' : 'failed');

  const updated = await store.update(id, (d) => {
    d.pages = pages;
    d.chunks = chunks;
    d.status = status;
    d.error = status === 'draft' ? null : (failure || '存在需人工确认的低置信度或未识别页面');
    d.reparseCount += 1;
    d.version += 1;
    d.progress = { processed: pages.length, total: doc.pageCount, done: true };
    return d;
  });
  // 重新解析结束即为新草稿；状态已在开始时撤下旧索引，这里兜底确保任何失败/部分失败都不残留旧版本。
  if (wasPublished) await reindex();
  return updated;
}

function assertPublishable(doc) {
  if (!doc) throw httpError(404, '知识文档不存在');
  if (!['draft', 'failed'].includes(doc.status)) throw httpError(409, `当前状态 ${doc.status} 不能发布，请先解析为草稿`);
  if (!doc.pages.length) throw httpError(409, '尚未解析完成，不能发布');
  const bad = doc.pages.filter((p) => p.status !== 'ok');
  if (bad.length) {
    const detail = bad.map((p) => `第${p.page}页(${p.status}${p.error ? ':' + p.error : ''})`).join('；');
    throw httpError(409, `存在未通过审核的页面，不能发布：${detail}`);
  }
  if (!doc.chunks.length) throw httpError(409, '没有可索引的文本片段，不能发布');
}

// dirty-loop 串行队列：重建期间的新状态变化会标脏并触发下一轮，不能用旧 Promise 覆盖后续状态。
let reindexLoop = null;
let dirty = false;
let generation = 0;
let waiters = [];
let buildHook = null;
let loopExitHook = null;
const INDEX_STATE = {
  status: 'ready', // ready | rebuilding | failed | pending
  targetGeneration: 0,
  activeGeneration: 0,
  lastBuildError: null,
  lastBuildAt: null,
  lastSuccessfulBuildAt: null,
};

/**
 * 仅供测试注入：buildHook 可抛错模拟构建失败；loopExitHook 在队列退出边界注入新请求。
 * 两者都不暴露到生产 API。
 */
function setBuildHookForTest(hook) { buildHook = hook; }
function setLoopExitHookForTest(hook) { loopExitHook = hook; }

function indexBuildError(err) {
  return Object.assign(
    new Error(`PDF 索引构建失败，已保留上一份完整可用索引：${err?.message || String(err)}`),
    { statusCode: 503, code: 'PDF_INDEX_BUILD_FAILED', cause: err },
  );
}

function getIndexStatus() {
  const live = RagService.getPdfIndexStatus();
  const target = Math.max(INDEX_STATE.targetGeneration, live.generation);
  return {
    status: INDEX_STATE.status,
    activeGeneration: live.generation,
    targetGeneration: target,
    pending: dirty || waiters.length > 0 || target > live.generation,
    lastBuildError: INDEX_STATE.lastBuildError,
    lastBuildAt: INDEX_STATE.lastBuildAt,
    lastSuccessfulBuildAt: INDEX_STATE.lastSuccessfulBuildAt,
    chunkCount: live.chunkCount,
    documentCount: live.documentCount,
  };
}

/** 仅供测试断言队列未遗留 dirty=true 且无人处理的状态。 */
function getQueueStateForTest() {
  return { dirty, loopActive: Boolean(reindexLoop), waiters: waiters.length };
}

async function buildIndexOnce() {
  const published = store.list().filter((d) => d.status === 'published');
  const chunks = published.flatMap((d) => d.chunks);
  INDEX_STATE.targetGeneration = Math.max(generation, RagService.pdfGeneration) + 1;
  INDEX_STATE.lastBuildAt = new Date().toISOString();
  if (buildHook) await buildHook({ documentIds: published.map((d) => d.id) });
  // generation 单调递增；构建全部完成后才原子切换，旧索引在失败时保持不变。
  const nextGeneration = Math.max(generation, RagService.pdfGeneration) + 1;
  await RagService.setPdfChunks(chunks, nextGeneration);
  generation = nextGeneration;
  INDEX_STATE.status = 'ready';
  INDEX_STATE.activeGeneration = nextGeneration;
  INDEX_STATE.lastBuildError = null;
  INDEX_STATE.lastSuccessfulBuildAt = new Date().toISOString();
  return { generation: nextGeneration, documentCount: published.length, chunkCount: chunks.length };
}

/** 受控重建 + 原子切换：新索引构建完成后一次性替换引用，检索请求不中断。 */
function reindex() {
  return new Promise((resolve, reject) => {
    waiters.push({ resolve, reject });
    dirty = true;
    if (!reindexLoop) {
      reindexLoop = (async () => {
        // 让出一次微任务，合并同一轮同步调用中的并发请求，避免无状态变化时重复重建。
        await Promise.resolve();
        try {
          while (dirty) {
            dirty = false;
            const batch = waiters.splice(0);
            INDEX_STATE.status = 'rebuilding';
            try {
              const built = await buildIndexOnce();
              for (const waiter of batch) waiter.resolve(built);
            } catch (err) {
              // 失败保留旧索引（setPdfChunks 未被调用），明确告知全部本轮调用方。
              INDEX_STATE.status = 'failed';
              INDEX_STATE.lastBuildError = err?.message || String(err);
              logger.warn('[PDF Knowledge] 索引重建失败', { error: INDEX_STATE.lastBuildError });
              for (const waiter of batch) waiter.reject(indexBuildError(err));
              // 队列不终止：期间新到达的请求仍由 while(dirty) 触发重试。
            }
          }
          if (loopExitHook) loopExitHook();
          if (INDEX_STATE.status !== 'failed') INDEX_STATE.status = 'ready';
        } finally {
          reindexLoop = null;
          // 关闭退出边界竞态：清理引用后若又有 dirty，立即启动新循环处理，不能遗留无人处理的标记。
          if (dirty && !reindexLoop) reindex();
        }
      })();
    }
  });
}

async function publish(id) {
  const doc = store.get(id);
  assertPublishable(doc);
  const updated = await store.update(id, (d) => {
    d.status = 'published';
    d.publishedAt = new Date().toISOString();
    d.revokedAt = null;
    d.version += 1;
    return d;
  });
  await reindex();
  return updated;
}

async function revoke(id) {
  const doc = store.get(id);
  if (!doc) throw httpError(404, '知识文档不存在');
  if (doc.status !== 'published') throw httpError(409, '仅已发布文档可以撤销');
  const updated = await store.update(id, (d) => {
    d.status = 'revoked';
    d.revokedAt = new Date().toISOString();
    d.version += 1;
    return d;
  });
  await reindex();
  return updated;
}

async function remove(id) {
  const removed = await store.remove(id);
  if (!removed) throw httpError(404, '知识文档不存在');
  try { fs.unlinkSync(path.join(store.DOCUMENT_DIR, removed.storedName)); } catch { /* 文件已不存在 */ }
  await reindex();
  return removed;
}

async function testQuery(query, actor) {
  const q = String(query || '').trim();
  if (!q || q.length > 300) throw httpError(400, '查询词须为 1 至 300 字');
  const hits = await RagService.hybridSearch(q, { topK: 5, actor });
  return {
    query: q,
    results: hits.map((hit, index) => ({
      rank: index + 1,
      title: hit.chunk.title,
      documentId: hit.chunk.documentId || null,
      source: hit.chunk.source,
      originalName: hit.chunk.originalName || null,
      pageStart: hit.chunk.pageStart ?? null,
      pageEnd: hit.chunk.pageEnd ?? null,
      sectionTitle: hit.chunk.sectionTitle || null,
      organizationId: hit.chunk.organizationId ?? null,
      content: hit.chunk.content,
      relevanceScore: hit.relevanceScore,
    })),
  };
}

module.exports = {
  upload,
  parseDocument,
  publish,
  revoke,
  remove,
  reindex,
  getIndexStatus,
  setBuildHookForTest,
  setLoopExitHookForTest,
  getQueueStateForTest,
  testQuery,
  get: (id) => store.get(id),
  list: () => store.list(),
  store,
  config: { MAX_FILE_BYTES, MAX_PAGES, PUBLISH_OCR_CONFIDENCE },
};
