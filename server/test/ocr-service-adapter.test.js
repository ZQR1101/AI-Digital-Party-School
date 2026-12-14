// OCR HTTP 适配器契约测试：验证 Node 适配器对“成功/认证失败/未就绪/服务错误/超时/连接失败”
// 的响应映射。使用本地 HTTP 桩服务器 + 子进程隔离加载，桩仅测试适配器协议处理，
// 绝不代表真实 OCR 识别能力；真实识别由 deploy/ocr-integration-test.sh 用真实 PaddleOCR 验收。
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');

const TOKEN = 'test-internal-token';
const PROBE = path.join(__dirname, 'helpers', 'ocr-adapter-probe.js');

function makeTempImage() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-adapter-'));
  const image = path.join(dir, 'page.png');
  // 适配器不解析像素，仅上传字节；真实图片格式校验由 OCR 服务负责。
  fs.writeFileSync(image, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  return { dir, image };
}

test('适配器：成功/认证失败/未就绪/服务错误/超时/连接失败 契约映射', async () => {
  let mode = 'ok';
  const server = http.createServer((req, res) => {
    if (req.headers['x-ocr-token'] !== TOKEN) { res.writeHead(401); res.end('{}'); return; }
    if (mode === 'ok') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true, text: '模拟协议响应', confidence: 0.9, engine: 'stub',
        lines: [{ text: '模拟协议响应', confidence: 0.9 }],
      }));
    } else if (mode === 'not_ready') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'MODEL_NOT_READY' }));
    } else if (mode === 'error') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'OCR_FAILED' }));
    } else if (mode === 'timeout') {
      return; // 不响应，触发适配器超时
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}`;

  const run = (m) => new Promise((resolve) => {
    execFile(process.execPath, [PROBE, url, TOKEN, m], {
      env: {
        ...process.env, OCR_MODE: 'service', OCR_SERVICE_URL: url,
        OCR_INTERNAL_TOKEN: TOKEN, OCR_TIMEOUT_MS: '800',
      },
    }, (err, out, errOut) => resolve({
      code: err ? 1 : 0, out: String(out || '').trim(), err: String(errOut || '').trim(),
    }));
  });

  const { dir, image } = makeTempImage();
  try {
    let r = await run('ok');
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /"text":"模拟协议响应"/);
    assert.match(r.out, /"engine":"stub"/);

    r = await run('unauthorized');
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /reason":"unauthorized"/);

    mode = 'not_ready';
    r = await run('ok');
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /reason":"not_ready"/);

    mode = 'error';
    r = await run('ok');
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /reason":"service_error"/);

    mode = 'timeout';
    r = await run('ok');
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /reason":"service_timeout"/);

    mode = 'ok';
    r = await run('connection'); // 探测脚本把 URL 替换为不可达端口
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /reason":"connection_failed"|reason":"service_timeout"/);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
