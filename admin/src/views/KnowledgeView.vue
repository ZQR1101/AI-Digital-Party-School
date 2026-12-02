<script setup>
import { onMounted, reactive, ref } from 'vue'
import { Delete, Document, Refresh, Search, UploadFilled } from '@element-plus/icons-vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import request from '@/api/request'

const documents = ref([])
const detail = ref(null)
const detailVisible = ref(false)
const indexStatus = ref(null)
const busy = ref(false)
const uploadVisible = ref(false)
const uploadForm = reactive({ file: null, title: '', source: '', organizationId: '' })
const testQuery = ref('')
const testResults = ref([])
const testing = ref(false)

const statusMeta = {
  parsing: { label: '解析中', type: 'warning' },
  draft: { label: '草稿', type: 'info' },
  ready: { label: '待发布', type: 'primary' },
  partial_failed: { label: '部分失败', type: 'danger' },
  failed: { label: '解析失败', type: 'danger' },
  published: { label: '已发布', type: 'success' },
  revoked: { label: '已撤销', type: 'info' },
}

function meta(status) {
  return statusMeta[status] || { label: status || '未知', type: 'info' }
}

function pageLabel(page) {
  if (page.status === 'ok' && page.method === 'text') return '直接文本提取'
  if (page.status === 'ok' && page.method === 'ocr') return 'OCR 识别'
  if (page.status === 'low_confidence') return 'OCR 低置信度'
  if (page.status === 'failed') return '解析失败'
  return page.status
}

async function load() {
  try {
    const [list, status] = await Promise.all([
      request.get('/admin/knowledge'),
      request.get('/admin/knowledge/status'),
    ])
    documents.value = list.list || []
    indexStatus.value = status.index
  } catch (error) {
    ElMessage.error(error.message || '加载知识库失败')
  }
}

function onFileChange(file) {
  uploadForm.file = file.raw
  if (!uploadForm.title) uploadForm.title = file.name.replace(/\.pdf$/i, '')
}

async function submitUpload() {
  if (!uploadForm.file) {
    ElMessage.warning('请选择 PDF 文件')
    return
  }
  busy.value = true
  const formData = new FormData()
  formData.append('file', uploadForm.file)
  formData.append('title', uploadForm.title || '')
  formData.append('source', uploadForm.source || '')
  if (uploadForm.organizationId !== '') formData.append('organizationId', uploadForm.organizationId)
  try {
    const doc = await request.post('/admin/knowledge/upload', formData, { timeout: 180000 })
    uploadVisible.value = false
    uploadForm.file = null
    uploadForm.title = ''
    uploadForm.source = ''
    uploadForm.organizationId = ''
    ElMessage.success(`上传完成：${meta(doc.status).label}`)
    await load()
    if (doc.status !== 'draft') await openDetail(doc)
  } catch (error) {
    ElMessage.error(error.message || '上传失败')
  } finally {
    busy.value = false
  }
}

async function openDetail(doc) {
  try {
    detail.value = await request.get(`/admin/knowledge/${doc.id || doc}`)
    detailVisible.value = true
  } catch (error) {
    ElMessage.error(error.message || '读取解析结果失败')
  }
}

async function action(doc, name, label, confirmText) {
  if (confirmText) {
    try {
      await ElMessageBox.confirm(confirmText, label, { type: 'warning' })
    } catch {
      return
    }
  }
  busy.value = true
  try {
    const updated = await request.post(`/admin/knowledge/${doc.id}/${name}`)
    ElMessage.success(`${label}成功`)
    await load()
    if (updated?.pages) detail.value = updated
    if (detailVisible.value && detail.value?.id === doc.id) detail.value = await request.get(`/admin/knowledge/${doc.id}`)
  } catch (error) {
    ElMessage.error(error.message || `${label}失败`)
  } finally {
    busy.value = false
  }
}

async function removeDoc(doc) {
  try {
    await ElMessageBox.confirm(`确认删除《${doc.title}》？此操作不可恢复。`, '删除知识文档', { type: 'warning' })
  } catch {
    return
  }
  busy.value = true
  try {
    await request.delete(`/admin/knowledge/${doc.id}`)
    detailVisible.value = false
    ElMessage.success('删除成功')
    await load()
  } catch (error) {
    ElMessage.error(error.message || '删除失败')
  } finally {
    busy.value = false
  }
}

async function runQuery() {
  if (!testQuery.value.trim()) return
  testing.value = true
  try {
    const result = await request.post('/admin/knowledge/test-query', { query: testQuery.value })
    testResults.value = result.results || []
  } catch (error) {
    ElMessage.error(error.message || '测试查询失败')
  } finally {
    testing.value = false
  }
}

function originalUrl(id) {
  return `/api/admin/knowledge/${id}/original`
}

onMounted(load)
</script>

<template>
  <section class="knowledge-page">
    <header class="page-heading">
      <div>
        <h2>AI 知识库</h2>
        <p>上传 PDF → 逐页解析/真实 OCR → 审核发布 → 带页码引用检索</p>
      </div>
      <div class="heading-actions">
        <el-button :icon="Refresh" :loading="busy" @click="load">刷新</el-button>
        <el-button type="primary" :icon="UploadFilled" @click="uploadVisible = true">上传 PDF</el-button>
      </div>
    </header>

    <el-alert
      v-if="indexStatus"
      class="index-alert"
      type="info"
      :closable="false"
      show-icon
      :title="`在线索引：第 ${indexStatus.generation} 代 · ${indexStatus.documentCount} 份文档 · ${indexStatus.chunkCount} 个片段（OCR 并发 ${indexStatus.ocr.maxConcurrent}，超时 ${indexStatus.ocr.timeoutMs}ms）`"
    />

    <el-table :data="documents" v-loading="busy" border stripe>
      <el-table-column prop="title" label="文档标题" min-width="180" />
      <el-table-column prop="originalName" label="原始文件" min-width="150" />
      <el-table-column prop="pageCount" label="页数" width="80" />
      <el-table-column label="解析状态" width="150">
        <template #default="{ row }">
          <el-tag :type="meta(row.status).type" size="small">{{ meta(row.status).label }}</el-tag>
          <div v-if="row.status === 'parsing' && row.progress" class="progress-hint">
            {{ row.progress.processed }}/{{ row.progress.total }} 页
          </div>
        </template>
      </el-table-column>
      <el-table-column label="OCR 页" width="100">
        <template #default="{ row }">{{ (row.pages || []).filter(p => p.method === 'ocr').length }}</template>
      </el-table-column>
      <el-table-column prop="uploadedAt" label="上传时间" width="180" />
      <el-table-column label="操作" min-width="330" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" @click="openDetail(row)">预览</el-button>
          <el-button link :icon="Document">
            <a :href="originalUrl(row.id)" target="_blank" rel="noopener">原文件</a>
          </el-button>
          <el-button link :icon="Refresh" :disabled="busy" @click="action(row, 'reparse', '重新解析')">重解析</el-button>
          <el-button v-if="row.status !== 'published'" link type="success" :disabled="busy" @click="action(row, 'publish', '发布')">发布</el-button>
          <el-button v-if="row.status === 'published'" link type="warning" :disabled="busy" @click="action(row, 'revoke', '撤销发布')">撤销</el-button>
          <el-button link type="danger" :icon="Delete" :disabled="busy" @click="removeDoc(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-card class="query-card" shadow="never">
      <template #header>知识库测试查询</template>
      <el-input v-model="testQuery" placeholder="输入问题，验证命中文档与页码" @keyup.enter="runQuery">
        <template #append>
          <el-button :icon="Search" :loading="testing" @click="runQuery">查询</el-button>
        </template>
      </el-input>
      <div v-for="item in testResults" :key="item.rank" class="query-hit">
        <strong>[{{ item.rank }}] {{ item.title }}</strong>
        <span v-if="item.documentId"> · 文档ID {{ item.documentId }}</span>
        <span v-if="item.pageStart"> · 第{{ item.pageStart }}-{{ item.pageEnd }}页</span>
        <p>{{ item.content.slice(0, 180) }}…</p>
      </div>
      <el-empty v-if="!testResults.length && !testing" description="暂无查询结果" :image-size="60" />
    </el-card>

    <el-dialog v-model="uploadVisible" title="上传 PDF 知识文档" width="520px">
      <el-form label-width="96px">
        <el-form-item label="PDF 文件" required>
          <el-upload
            class="upload-box"
            drag
            accept="application/pdf,.pdf"
            :auto-upload="false"
            :show-file-list="false"
            :on-change="onFileChange"
          >
            <el-icon class="el-icon--upload"><UploadFilled /></el-icon>
            <div class="el-upload__text">拖拽 PDF 到此处，或<em>点击选择</em></div>
          </el-upload>
          <div v-if="uploadForm.file" class="file-name">{{ uploadForm.file.name }}</div>
        </el-form-item>
        <el-form-item label="文档标题">
          <el-input v-model="uploadForm.title" maxlength="200" placeholder="留空则使用文件名" />
        </el-form-item>
        <el-form-item label="来源说明">
          <el-input v-model="uploadForm.source" maxlength="300" placeholder="例如：2026 年支部工作文件" />
        </el-form-item>
        <el-form-item label="组织 ID">
          <el-input v-model="uploadForm.organizationId" placeholder="留空为全组织可见，填写后仅该组织可见" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="uploadVisible = false">取消</el-button>
        <el-button type="primary" :loading="busy" @click="submitUpload">上传并解析</el-button>
      </template>
    </el-dialog>

    <el-drawer v-model="detailVisible" :title="detail ? `解析预览 · ${detail.title}` : '解析预览'" size="62%">
      <template v-if="detail">
        <el-descriptions :column="2" border size="small">
          <el-descriptions-item label="状态"><el-tag :type="meta(detail.status).type" size="small">{{ meta(detail.status).label }}</el-tag></el-descriptions-item>
          <el-descriptions-item label="SHA256">{{ detail.sha256?.slice(0, 24) }}…</el-descriptions-item>
          <el-descriptions-item label="页数">{{ detail.pageCount }}</el-descriptions-item>
          <el-descriptions-item label="片段数">{{ detail.chunks?.length || 0 }}</el-descriptions-item>
        </el-descriptions>
        <el-alert v-if="detail.error" class="detail-error" type="error" :closable="false" :title="detail.error" />
        <h4>逐页解析</h4>
        <div v-for="page in detail.pages" :key="page.page" class="page-card">
          <div class="page-head">
            <strong>第 {{ page.page }} 页</strong>
            <el-tag size="small" :type="page.status === 'ok' ? 'success' : (page.status === 'low_confidence' ? 'warning' : 'danger')">{{ pageLabel(page) }}</el-tag>
            <span v-if="page.confidence != null">置信度 {{ page.confidence }}</span>
          </div>
          <p v-if="page.error" class="page-error">{{ page.error }}</p>
          <pre class="page-text">{{ page.text || '（无可展示文本）' }}</pre>
        </div>
      </template>
    </el-drawer>
  </section>
</template>

<style scoped>
.knowledge-page { display: flex; flex-direction: column; gap: 16px; }
.page-heading { display: flex; align-items: center; justify-content: space-between; }
.page-heading h2 { margin: 0 0 4px; font-size: 20px; }
.page-heading p { margin: 0; color: #7a6a66; font-size: 13px; }
.heading-actions { display: flex; gap: 8px; }
.index-alert { border-radius: 8px; }
.progress-hint { margin-top: 4px; font-size: 11px; color: #8a6d3b; }
.query-card { margin-top: 4px; }
.query-hit { padding: 10px 4px; border-bottom: 1px solid #f0eded; font-size: 13px; }
.query-hit p { margin: 4px 0 0; color: #63504d; line-height: 1.5; }
.upload-box { width: 100%; }
.file-name { margin-top: 6px; color: #4a3d3a; font-size: 12px; }
.detail-error { margin: 12px 0; }
.page-card { margin-bottom: 12px; padding: 12px; border: 1px solid #ebe6e5; border-radius: 8px; }
.page-head { display: flex; align-items: center; gap: 10px; font-size: 13px; }
.page-error { margin: 8px 0; color: #c45656; font-size: 12px; }
.page-text { margin: 8px 0 0; max-height: 180px; overflow: auto; white-space: pre-wrap; font-size: 12px; line-height: 1.6; }
</style>
