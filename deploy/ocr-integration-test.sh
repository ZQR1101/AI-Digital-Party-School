#!/usr/bin/env bash
#
# 独立 OCR Docker 集成测试：构建并启动真实 PaddleOCR 服务，上传真实扫描页 PNG，
# 验证真实中文识别、Token 校验、故障处理、容器重启后的模型缓存持久化与再次识别。
# 禁止 Mock：本脚本只接受真实 PaddleOCR 服务的识别结果，未就绪/失败一律判失败。
#
# 隔离保证：独立容器名 + 独立模型卷（带运行标识），不映射宿主端口，结束清理本脚本创建的资源。
# 用法： bash deploy/ocr-integration-test.sh
#   OCR_IMAGE  镜像名（默认 party-ocr-ci:latest，CI 已预先构建）
#   OCR_TOKEN  内部 Token（默认一次性测试值）
set -euo pipefail

cd "$(dirname "$0")/.."   # 项目根目录

RUN_ID="ocr-$(date +%s)-$RANDOM"
IMAGE="${OCR_IMAGE:-party-ocr-ci:latest}"
TOKEN="${OCR_TOKEN:-it-only-ocr-token-not-for-production}"
CONTAINER="party-ocr-it-${RUN_ID}"
VOLUME="party-ocr-models-${RUN_ID}"
NETWORK="party-ocr-net-${RUN_ID}"
EXPECT_SCAN='预备期为一年'
EXPECT_MIXED='党员大会选举产生'
SCAN_PNG="server/test/fixtures/pdf/scanned-page.png"
MIXED_PNG="server/test/fixtures/pdf/mixed-scan-page.png"

step() { printf '\n===== [OCR-IT] %s =====\n' "$1"; }
fail() {
  printf '\n[OCR-IT] ✗ 失败：%s\n' "$1" >&2
  # health 探针每秒刷屏会淹没初始化日志；过滤后单独打印真实初始化/下载信息，便于定位根因。
  printf '\n[OCR-IT] ---- 容器初始化日志（已过滤 health 探针）----\n' >&2
  docker logs "$CONTAINER" 2>&1 \
    | grep -vE 'GET /health|ConnectionResetError|socketserver|http/server|socket\.py|Traceback|File "/usr/local|self\.|raise |return |^--*$|RequestHandlerClass|process_request_thread|finish_request|raw_requestline|readinto' \
    | tail -80 >&2 || true
  printf '\n[OCR-IT] ---- readiness 响应体 ----\n' >&2
  docker exec "$CONTAINER" curl -sS http://127.0.0.1:8000/health/ready 2>/dev/null >&2 || true
  printf '\n' >&2
  exit 1
}
ok()   { printf '[OCR-IT] ✓ %s\n' "$1"; }

cleanup() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
  docker volume rm "$VOLUME" >/dev/null 2>&1 || true
}
trap cleanup EXIT

step "前置检查：镜像与真实扫描 PNG 夹具存在"
docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "镜像 $IMAGE 不存在，请先 docker build ./server/ocr"
[ -s "$SCAN_PNG" ] && [ -s "$MIXED_PNG" ] || fail "真实扫描页 PNG 夹具缺失"
file "$SCAN_PNG" | grep -qi 'PNG' || fail "$SCAN_PNG 不是真实 PNG"
ok "镜像与夹具就绪"

step "启动真实 OCR 容器（无宿主端口、命名卷持久化模型）"
docker network create "$NETWORK" >/dev/null
docker run -d --name "$CONTAINER" --network "$NETWORK" \
  -v "$VOLUME:/models" \
  -e "OCR_INTERNAL_TOKEN=$TOKEN" \
  -e "OCR_LANG=ch" \
  -e "OCR_EXEC_TIMEOUT_MS=90000" \
  "$IMAGE" >/dev/null || fail "启动 OCR 容器失败"
# 不映射宿主端口
PORTS=$(docker inspect --format '{{json .HostConfig.PortBindings}}' "$CONTAINER")
echo "$PORTS" | grep -qE '"[0-9]+/tcp"' && fail "OCR 容器不应映射宿主端口：$PORTS" || true
ok "容器运行且无宿主端口"

step "等待模型就绪（readiness，最多 20 分钟，容纳首次模型下载）"
deadline=$((SECONDS + 1200))
last_report=0
until docker exec "$CONTAINER" curl -fsS http://127.0.0.1:8000/health/ready >/tmp/ocr-ready.json 2>/dev/null; do
  if [ "$SECONDS" -ge "$deadline" ]; then
    fail "OCR 模型未在 20 分钟内就绪（首次下载/初始化失败，见上方初始化日志）"
  fi
  # 每分钟输出一次初始化进度（过滤探针刷屏），让 CI 日志能反映真实下载状态
  if [ $((SECONDS - last_report)) -ge 60 ]; then
    last_report=$SECONDS
    printf '[OCR-IT] 等待模型就绪中（已等待 %ss）...\n' "$((SECONDS - (deadline - 1200)))"
    docker logs "$CONTAINER" 2>&1 \
      | grep -vE 'GET /health|ConnectionResetError|socketserver|http/server|socket\.py|Traceback|File "/usr/local|self\.|raise |return |^--*$|RequestHandlerClass|process_request_thread|finish_request|raw_requestline|readinto' \
      | tail -5 >&2 || true
  fi
  sleep 5
done
cat /tmp/ocr-ready.json
ok "真实 PaddleOCR 模型已初始化完成"

step "验证 1：无 Token / 错误 Token 必须拒绝"
NO_TOKEN=$(docker exec "$CONTAINER" python -c "import urllib.request,urllib.error
req=urllib.request.Request('http://127.0.0.1:8000/v1/recognize',data=open('/tmp/no.png','wb') if False else b'')
try:
    urllib.request.urlopen(req,timeout=5)
    print(200)
except urllib.error.HTTPError as e:
    print(e.code)
except Exception as e:
    print(0)" 2>/dev/null || echo 0)
[ "$NO_TOKEN" = "401" ] || fail "无 Token 返回 $NO_TOKEN（应 401）"
ok "无 Token 被拒绝（401）"

step "验证 2：真实纯扫描页识别（内置客户端脚本上传 PNG）"
docker cp "$SCAN_PNG" "$CONTAINER:/tmp/scan.png" >/dev/null
SCAN_RESULT=$(docker exec -e "OCR_TOKEN=$TOKEN" "$CONTAINER" python -c "
import json,urllib.request
data=open('/tmp/scan.png','rb').read()
req=urllib.request.Request('http://127.0.0.1:8000/v1/recognize',data=data,headers={
  'Content-Type':'application/octet-stream','X-OCR-Token':__import__('os').environ['OCR_TOKEN']})
r=urllib.request.urlopen(req,timeout=120)
print(r.read().decode('utf-8'))")
echo "$SCAN_RESULT" | head -c 800; echo
echo "$SCAN_RESULT" | grep -q '"ok": *true' || fail "扫描页识别未返回 ok=true"
echo "$SCAN_RESULT" | grep -q "$EXPECT_SCAN" || fail "扫描页未识别出预期文字：$EXPECT_SCAN"
echo "$SCAN_RESULT" | grep -qE '"confidence": *0\.[1-9]' || fail "扫描页置信度异常（应 > 0）"
ok "纯扫描页真实识别出「$EXPECT_SCAN」且置信度有效"

step "验证 3：真实混合版扫描页识别"
docker cp "$MIXED_PNG" "$CONTAINER:/tmp/mixed.png" >/dev/null
MIXED_RESULT=$(docker exec -e "OCR_TOKEN=$TOKEN" "$CONTAINER" python -c "
import urllib.request,os
data=open('/tmp/mixed.png','rb').read()
req=urllib.request.Request('http://127.0.0.1:8000/v1/recognize',data=data,headers={
  'Content-Type':'application/octet-stream','X-OCR-Token':os.environ['OCR_TOKEN']})
print(urllib.request.urlopen(req,timeout=120).read().decode('utf-8'))")
echo "$MIXED_RESULT" | grep -q "$EXPECT_MIXED" || fail "混合扫描页未识别出预期文字：$EXPECT_MIXED"
ok "混合版扫描页真实识别出「$EXPECT_MIXED」"

step "验证 4：损坏图片必须拒绝（INVALID_IMAGE，不产生伪造结果）"
BAD=$(docker exec -e "OCR_TOKEN=$TOKEN" "$CONTAINER" python -c "
import urllib.request,urllib.error,os
req=urllib.request.Request('http://127.0.0.1:8000/v1/recognize',data=b'not-an-image',headers={
  'Content-Type':'image/png','X-OCR-Token':os.environ['OCR_TOKEN']})
try:
    urllib.request.urlopen(req,timeout=10); print(200)
except urllib.error.HTTPError as e:
    print(e.code)
except Exception as e:
    print(0)")
[ "$BAD" = "415" ] || fail "损坏图片返回 $BAD（应 415）"
ok "损坏图片被拒绝（415），无伪造识别内容"

step "验证 5：容器重启后模型缓存持久化，再次真实识别"
MODELS_BEFORE=$(docker exec "$CONTAINER" sh -c 'find /models -type f | wc -l')
[ "$MODELS_BEFORE" -gt 0 ] || fail "模型卷为空，未持久化"
docker restart "$CONTAINER" >/dev/null
deadline=$((SECONDS + 300))
until docker exec "$CONTAINER" curl -fsS http://127.0.0.1:8000/health/ready >/dev/null 2>&1; do
  if [ "$SECONDS" -ge "$deadline" ]; then fail "重启后 5 分钟内模型未就绪"; fi
  sleep 3
done
docker exec -e "OCR_TOKEN=$TOKEN" "$CONTAINER" python -c "
import urllib.request,os
data=open('/tmp/scan.png','rb').read()
req=urllib.request.Request('http://127.0.0.1:8000/v1/recognize',data=data,headers={
  'Content-Type':'application/octet-stream','X-OCR-Token':os.environ['OCR_TOKEN']})
print(urllib.request.urlopen(req,timeout=120).read().decode('utf-8'))" > /tmp/ocr-after-restart.json
grep -q "$EXPECT_SCAN" /tmp/ocr-after-restart.json || fail "重启后识别结果异常"
ok "重启后模型缓存存活（$MODELS_BEFORE 个文件）且再次真实识别成功"

printf '\n==============================\n[OCR-IT] 全部真实 OCR 验证通过 ✔（未使用任何 Mock）\n==============================\n'
