// 子进程探针：隔离加载 ocrService（service 模式），对一张临时 PNG 调用 recognize，
// 输出 JSON 结果或 OcrUnavailableError.details，仅供适配器契约测试使用；不产出 OCR 识别内容。
const fs = require('fs');
const os = require('os');
const path = require('path');

const [url, token, scenario] = process.argv.slice(2);
if (scenario === 'connection') process.env.OCR_SERVICE_URL = 'http://127.0.0.1:1';
else process.env.OCR_SERVICE_URL = url;
process.env.OCR_MODE = 'service';
// unauthorized 场景：适配器配置错误 Token，服务端应返回 401
process.env.OCR_INTERNAL_TOKEN = scenario === 'unauthorized' ? 'wrong-token' : token;
process.env.OCR_TIMEOUT_MS = '800';

const ocr = require('../../src/services/ocrService');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-probe-'));
const image = path.join(dir, 'page.png');
fs.writeFileSync(image, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));

(async () => {
  try {
    const result = await ocr.recognize(image, dir);
    console.log(JSON.stringify({ ok: true, result }));
  } catch (err) {
    console.log(JSON.stringify({ ok: false, name: err.name, details: err.details || { reason: err.message } }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();
