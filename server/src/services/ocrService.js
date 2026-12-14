/**
 * PaddleOCR 适配器：双模式。
 *
 * 生产（Docker Compose）：OCR_MODE=service —— 读取本地临时 PNG，经内部 HTTP API 上传给独立
 *   PaddleOCR 服务（http://ocr:8000/v1/recognize），携带内部 Token；认证失败 / 连接失败 /
 *   超时 / 模型未就绪统一抛 OcrUnavailableError，绝不降级为假识别或本地猜测。
 *
 * 本地开发：OCR_MODE=local（默认）—— 以受控 execFile 子进程调用 ocr/paddle_ocr.py（不经 shell，
 *   用户文件名绝不进入参数）。子进程模式每次加载模型，仅适合开发，生产必须用独立服务。
 *
 * 两种模式共用：图片目录范围校验、并发上限、超时、统一返回结构 { text, confidence, engine, lines }。
 */
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
const MODE = (process.env.OCR_MODE || 'local').toLowerCase();
const SERVICE_URL = (process.env.OCR_SERVICE_URL || 'http://ocr:8000').replace(/\/$/, '');
const INTERNAL_TOKEN = process.env.OCR_INTERNAL_TOKEN || '';
const SCRIPT = process.env.OCR_SCRIPT
  ? path.resolve(process.env.OCR_SCRIPT)
  : path.join(ROOT, 'ocr', 'paddle_ocr.py');
const PYTHON = process.env.OCR_PYTHON || 'python';
const TIMEOUT_MS = Math.max(1000, Number(process.env.OCR_TIMEOUT_MS || 90000));
const MAX_CONCURRENT = Math.max(1, Number(process.env.OCR_MAX_CONCURRENT || 2));
const MIN_CONFIDENCE = Math.min(0.99, Math.max(0, Number(process.env.OCR_MIN_CONFIDENCE || 0.5)));
const LANG = process.env.OCR_LANG || 'ch';

class OcrUnavailableError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'OcrUnavailableError';
    this.statusCode = 503;
    this.code = 'OCR_UNAVAILABLE';
    this.details = details;
  }
}

let active = 0;
const waiting = [];
function acquire() {
  return new Promise((resolve) => {
    if (active < MAX_CONCURRENT) {
      active += 1;
      resolve();
      return;
    }
    waiting.push(resolve);
  });
}
function release() {
  const next = waiting.shift();
  if (next) next();
  else active -= 1;
}

function isConfigured() {
  if (MODE === 'service') return Boolean(SERVICE_URL);
  return fs.existsSync(SCRIPT);
}

function assertScope(imagePath, allowedRoot) {
  const image = path.resolve(imagePath);
  const root = path.resolve(allowedRoot);
  if (!image.startsWith(`${root}${path.sep}`)) {
    throw new OcrUnavailableError('OCR 图片路径超出允许范围', { reason: 'path_scope' });
  }
  return image;
}

/** HTTP 服务模式：上传图片二进制到内部 PaddleOCR 服务。 */
async function recognizeViaService(image, minConfidence) {
  let body;
  try {
    body = fs.readFileSync(image);
  } catch {
    throw new OcrUnavailableError('OCR 图片读取失败', { reason: 'read_failed' });
  }

  let response;
  try {
    response = await fetch(`${SERVICE_URL}/v1/recognize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-OCR-Token': INTERNAL_TOKEN,
        'X-Min-Confidence': String(minConfidence),
      },
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    const reason = err?.name === 'TimeoutError' ? 'service_timeout' : 'connection_failed';
    throw new OcrUnavailableError(`PaddleOCR 服务不可用：${err?.message || err}`, { reason });
  }

  if (response.status === 401 || response.status === 403) {
    throw new OcrUnavailableError('PaddleOCR 服务认证失败', { reason: 'unauthorized', status: response.status });
  }
  if (response.status === 503) {
    let detail = 'MODEL_NOT_READY';
    try { detail = (await response.json()).error || detail; } catch { /* ignore */ }
    throw new OcrUnavailableError(`PaddleOCR 服务未就绪：${detail}`, { reason: 'not_ready', status: 503 });
  }
  if (!response.ok) {
    throw new OcrUnavailableError(`PaddleOCR 服务返回 ${response.status}`, { reason: 'service_error', status: response.status });
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw new OcrUnavailableError('PaddleOCR 服务返回非结构化结果', { reason: 'invalid_json' });
  }
  if (!result?.ok) {
    throw new OcrUnavailableError(`PaddleOCR 识别失败：${result?.error || 'unknown'}`, { reason: result?.error || 'unknown' });
  }
  return {
    text: String(result.text || '').trim(),
    confidence: Number(result.confidence) || 0,
    engine: result.engine || 'paddleocr',
    lines: Array.isArray(result.lines) ? result.lines : [],
  };
}

/** 本地子进程模式：开发用，每次调用加载模型。 */
async function recognizeViaLocal(image, root, minConfidence) {
  if (!fs.existsSync(SCRIPT)) {
    throw new OcrUnavailableError('未找到 PaddleOCR 脚本，请配置 OCR_SCRIPT', { reason: 'script_missing' });
  }
  const args = [SCRIPT, '--image', image, '--allowed-root', root, '--lang', LANG, '--min-confidence', String(minConfidence)];
  const stdout = await new Promise((resolve, reject) => {
    execFile(PYTHON, args, {
      timeout: TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      cwd: ROOT,
      env: {
        ...process.env,
        OMP_NUM_THREADS: '1',
        MKL_NUM_THREADS: '1',
        OPENBLAS_NUM_THREADS: '1',
        PYTHONUNBUFFERED: '1',
      },
      windowsHide: true,
      shell: false,
    }, (err, out) => {
      if (err) {
        const detail = String(out || '').slice(0, 500) || err.message;
        reject(new OcrUnavailableError(`PaddleOCR 执行失败：${detail}`, { reason: 'exec_failed', exitCode: err.code }));
        return;
      }
      resolve(out);
    });
  });
  let result;
  try {
    result = JSON.parse(String(stdout).trim().split('\n').pop());
  } catch {
    throw new OcrUnavailableError('PaddleOCR 返回非结构化结果', { reason: 'invalid_json' });
  }
  if (!result?.ok) {
    throw new OcrUnavailableError(`PaddleOCR 不可用：${result?.error || 'unknown'}`, { reason: result?.error || 'unknown' });
  }
  return {
    text: String(result.text || '').trim(),
    confidence: Number(result.confidence) || 0,
    engine: result.engine || 'paddleocr',
    lines: Array.isArray(result.lines) ? result.lines : [],
  };
}

/**
 * 识别一页图片。返回 { text, confidence, engine, lines }。
 * @param {string} imagePath 服务端生成的绝对图片路径（须位于 allowedRoot 内）
 * @param {string} allowedRoot 允许访问的临时目录
 */
async function recognize(imagePath, allowedRoot) {
  const root = path.resolve(allowedRoot);
  const image = assertScope(imagePath, root);
  if (!isConfigured()) {
    throw new OcrUnavailableError(
      MODE === 'service' ? '未配置 OCR_SERVICE_URL' : '未找到 PaddleOCR 脚本，请配置 OCR_SCRIPT',
      { reason: MODE === 'service' ? 'service_missing' : 'script_missing' },
    );
  }

  await acquire();
  try {
    return MODE === 'service'
      ? await recognizeViaService(image, MIN_CONFIDENCE)
      : await recognizeViaLocal(image, root, MIN_CONFIDENCE);
  } finally {
    release();
  }
}

module.exports = {
  recognize,
  isConfigured,
  OcrUnavailableError,
  config: {
    mode: MODE,
    serviceUrl: MODE === 'service' ? SERVICE_URL : null,
    script: SCRIPT,
    timeoutMs: TIMEOUT_MS,
    maxConcurrent: MAX_CONCURRENT,
    minConfidence: MIN_CONFIDENCE,
  },
};
