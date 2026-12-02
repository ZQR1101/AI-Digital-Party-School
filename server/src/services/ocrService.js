/**
 * PaddleOCR 适配器：以受控子进程方式调用可选 Python 服务。
 * - execFile（不经 shell）：用户文件名绝不进入参数，仅传入服务端生成的临时图片绝对路径。
 * - 超时 / 并发上限 / 线程数限制 / 输出大小限制，避免 OCR 拖垮 Node 服务。
 * - 未安装或调用失败时抛 OcrUnallowedError，页面标记失败，绝不使用猜测内容冒充识别结果。
 */
const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

const ROOT = path.resolve(__dirname, '../..');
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
  return fs.existsSync(SCRIPT);
}

/**
 * 识别一页图片。返回 { text, confidence, engine, lines }。
 * @param {string} imagePath 服务端生成的绝对图片路径（须位于 allowedRoot 内）
 * @param {string} allowedRoot 允许访问的临时目录
 */
async function recognize(imagePath, allowedRoot) {
  if (!isConfigured()) {
    throw new OcrUnavailableError('未找到 PaddleOCR 脚本，请配置 OCR_SCRIPT', { reason: 'script_missing' });
  }
  const image = path.resolve(imagePath);
  const root = path.resolve(allowedRoot);
  if (!image.startsWith(`${root}${path.sep}`)) {
    throw new OcrUnavailableError('OCR 图片路径超出允许范围', { reason: 'path_scope' });
  }

  await acquire();
  try {
    const args = [SCRIPT, '--image', image, '--allowed-root', root, '--lang', LANG, '--min-confidence', String(MIN_CONFIDENCE)];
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
  } finally {
    release();
  }
}

module.exports = { recognize, isConfigured, OcrUnavailableError, config: { script: SCRIPT, timeoutMs: TIMEOUT_MS, maxConcurrent: MAX_CONCURRENT, minConfidence: MIN_CONFIDENCE } };
