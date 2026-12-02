/**
 * PDF 知识库元数据存储：独立 JSON 文件 + 原子替换 + 进程内串行写锁。
 * 与 MySQL 业务库解耦，避免本机未启动 MySQL 时无法验收；容器通过卷持久化目录即可跨重启保留。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '../..');
const BASE_DIR = process.env.PDF_KNOWLEDGE_DIR
  ? path.resolve(process.env.PDF_KNOWLEDGE_DIR)
  : path.resolve(ROOT, 'pdf-knowledge');
const DOCUMENT_DIR = path.join(BASE_DIR, 'documents');
const TEMP_DIR = path.join(BASE_DIR, 'tmp');
const STORE_FILE = path.join(BASE_DIR, 'store.json');

function ensureDirs() {
  for (const dir of [BASE_DIR, DOCUMENT_DIR, TEMP_DIR]) {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  }
}

function emptyState() {
  return { version: 1, documents: {} };
}

function readRaw() {
  ensureDirs();
  if (!fs.existsSync(STORE_FILE)) return emptyState();
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.documents !== 'object') return emptyState();
    return parsed;
  } catch (err) {
    throw Object.assign(new Error('PDF 知识库元数据损坏，请人工检查 store.json'), { statusCode: 500 });
  }
}

function writeRaw(state) {
  ensureDirs();
  const temp = path.join(BASE_DIR, `.store-${crypto.randomUUID()}.tmp`);
  fs.writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, STORE_FILE);
}

// 所有写操作串行化，避免并发发布/撤销时元数据互相覆盖。
let writeQueue = Promise.resolve();
function withWrite(handler) {
  const task = writeQueue.then(async () => {
    const state = readRaw();
    const result = await handler(state);
    writeRaw(state);
    return result;
  });
  writeQueue = task.catch(() => {});
  return task;
}

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

module.exports = {
  BASE_DIR,
  DOCUMENT_DIR,
  TEMP_DIR,
  STORE_FILE,
  ensureDirs,
  read() {
    return readRaw();
  },
  get(id) {
    return clone(readRaw().documents[id] || null);
  },
  list() {
    return Object.values(readRaw().documents)
      .map(clone)
      .sort((a, b) => String(b.uploadedAt).localeCompare(String(a.uploadedAt)));
  },
  findBySha256(sha256) {
    return Object.values(readRaw().documents).find((d) => d.sha256 === sha256) || null;
  },
  update(id, handler) {
    return withWrite((state) => {
      const doc = state.documents[id];
      if (!doc) return null;
      const result = handler(doc);
      return clone(result === undefined ? doc : result);
    });
  },
  create(doc) {
    return withWrite((state) => {
      state.documents[doc.id] = doc;
      return clone(doc);
    });
  },
  remove(id) {
    return withWrite((state) => {
      const doc = state.documents[id] || null;
      delete state.documents[id];
      return clone(doc);
    });
  },
  resetForTest() {
    if (process.env.NODE_ENV !== 'test') throw new Error('resetForTest 仅允许测试环境调用');
    withWrite((state) => {
      state.documents = {};
      return null;
    });
    return writeQueue;
  },
};
