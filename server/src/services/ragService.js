const path = require('path');
const DocumentParser = require('../rag/documentParser');
const { BM25Retriever } = require('../rag/bm25');
const { VectorStore, EmbeddingClient } = require('../rag/vectorStore');
const { reciprocalRankFusion } = require('../rag/fusion');
const Reranker = require('../rag/reranker');
const { AIClient } = require('./aiClient');
const { hasTopicEvidence } = require('../rag/evidenceGate');
const LearningProfileService = require('./learningProfileService');

// 知识库目录可通过 KNOWLEDGE_DIR 覆盖（如 V4 扩展库），默认仍为生产 knowledge，
// 评测用独立目录避免扩展语料污染 V1.1.0 历史基线与生产行为。
const KNOWLEDGE_DIR = process.env.KNOWLEDGE_DIR
  ? path.resolve(process.env.KNOWLEDGE_DIR)
  : path.resolve(__dirname, '../../knowledge');
const RELEVANCE_THRESHOLD = 0.28;
// 本地回退向量是哈希非语义，分数整体偏低（实测有效问题 0.26~0.28、无关问题 ≤0.20），
// 若沿用语义阈值会把正常个性化问题全部拒答；回退模式下调阈值仅影响本地降级环境，
// 且该模式下答案为摘录式兜底，不存在模型幻觉风险。
const FALLBACK_RELEVANCE_THRESHOLD = 0.24;

function currentRelevanceThreshold() {
  return EmbeddingClient.isApiConfigured() ? RELEVANCE_THRESHOLD : FALLBACK_RELEVANCE_THRESHOLD;
}

class RagService {
  static isInitialized = false;
  static chunks = [];
  static bm25 = new BM25Retriever();
  static vectorStore = new VectorStore();
  // PDF 知识库独立索引：发布/撤销时整体替换引用（原子切换），基础 knowledge/ 索引始终不动。
  static pdfIndex = null;
  static pdfGeneration = 0;

  static async init(force = false) {
    if (this.isInitialized && !force) return;

    this.chunks = await DocumentParser.loadFromDirectoryAsync(KNOWLEDGE_DIR);
    this.bm25.index(this.chunks);
    await this.vectorStore.index(this.chunks);
    this.isInitialized = true;
  }

  /**
   * PDF 知识库索引原子切换：先完整构建新索引，再一次性替换旧引用。
   * 构建期间在线查询仍走旧索引，不会因重建而中断或命中半套索引。
   */
  static async setPdfChunks(chunks, generation = this.pdfGeneration + 1) {
    const bm25 = new BM25Retriever();
    bm25.index(chunks);
    const vectorStore = new VectorStore();
    await vectorStore.index(chunks);
    this.pdfIndex = { generation, chunks, bm25, vectorStore };
    this.pdfGeneration = generation;
    return this.getPdfIndexStatus();
  }

  static getPdfIndexStatus() {
    return {
      generation: this.pdfGeneration,
      chunkCount: this.pdfIndex?.chunks.length || 0,
      documentCount: new Set((this.pdfIndex?.chunks || []).map((c) => c.documentId).filter(Boolean)).size,
    };
  }

  /**
   * 当前权威的已发布 PDF 文档 ID 集合。索引构建失败时旧索引仍保留，
   * 因此查询阶段必须以 store 的实时状态为准，不能信任索引里的历史发布状态。
   */
  static getAuthoritativePdfIds() {
    try {
      const store = require('./pdfKnowledgeStore');
      return new Set(store.list().filter((d) => d.status === 'published').map((d) => d.id));
    } catch (err) {
      // 权威状态不可读时 fail-closed：宁可暂时不返回 PDF 内容，也不泄漏撤销/删除文档。
      return new Set();
    }
  }

  /** 权限过滤必须在候选融合之前完成，不能等答案生成后再过滤。 */
  static canAccessChunk(chunk, actor, publishedIds = null) {
    if (chunk?.sourceType !== 'pdf') return true;
    // 撤销/删除/重新解析进入 draft 的文档，即使仍残留在旧索引中也不得命中。
    const ids = publishedIds instanceof Set ? publishedIds : this.getAuthoritativePdfIds();
    if (chunk.documentId && !ids.has(chunk.documentId)) return false;
    const orgId = chunk.organizationId;
    if (orgId == null) return true;
    return actor?.organizationId != null && Number(orgId) === Number(actor.organizationId);
  }

  /**
   * 问答证据门禁：与 ask / personalizedAsk 共用同一判定，评测可从外部复用而不改变策略。
   */
  static isAnswerable(question, results, trace = {}) {
    const evidence = hasTopicEvidence(question, results.map((r) => r.chunk), { topK: 3 });
    trace.evidenceGate = evidence;
    return results.length > 0
      && results[0].relevanceScore >= currentRelevanceThreshold()
      && evidence.pass;
  }

  /**
   * 混合检索 (BM25 + 向量检索 + RRF 融合 + Reranker 重排)
   */
  static async hybridSearch(query, options = {}) {
    await this.init();

    if (!query || (!this.chunks.length && !this.pdfIndex?.chunks.length)) return [];

    const topK = options.topK || 4;
    const topN = options.topN || 20;
    const bm25Weight = options.bm25Weight ?? 1.0;
    const vectorWeight = options.vectorWeight ?? 1.0;
    // 每次检索读取一次权威发布状态，保证候选融合前就剔除旧索引中的撤销/删除文档。
    const publishedPdfIds = this.getAuthoritativePdfIds();
    const canAccess = (hit) => this.canAccessChunk(hit?.chunk, options.actor, publishedPdfIds);

    // 1. 并行执行双路召回；PDF 发布索引与基础索引独立，候选阶段即完成组织范围过滤。
    const [baseBm25, baseVector, pdfBm25, pdfVector] = await Promise.all([
      this.bm25.search(query, topN),
      this.vectorStore.search(query, topN),
      this.pdfIndex ? this.pdfIndex.bm25.search(query, topN) : [],
      this.pdfIndex ? this.pdfIndex.vectorStore.search(query, topN) : [],
    ]);
    const bm25Hits = [...baseBm25, ...pdfBm25].filter(canAccess);
    const vectorHits = [...baseVector, ...pdfVector].filter(canAccess);

    // 2. RRF 倒数排名融合算法消除量纲差异
    const rrfCandidates = reciprocalRankFusion(bm25Hits, vectorHits, {
      k: 60,
      topN,
      bm25Weight,
      vectorWeight
    });

    // 3. Reranker 深度语义精排
    const reranked = await Reranker.rerank(query, rrfCandidates, topK);
    return reranked;
  }

  /**
   * 检索后端诊断：暴露 Embedding/Reranker 实际使用的模型与是否语义检索。
   * 用于评测报告与运维排障，确认真实模型是否生效。
   */
  static getBackendStatus() {
    return {
      embedding: EmbeddingClient.getBackendInfo(),
      reranker: Reranker.getBackendInfo(),
      chunkCount: this.chunks.length,
      vectorDim: this.vectorStore.vectorDim,
      initialized: this.isInitialized
    };
  }

  /**
   * 校验模型回答中的引用编号：仅保留指向实际检索来源的 [n]，
   * 防止模型编造 [7]、[0] 等不存在来源造成误导。
   */
  static sanitizeCitations(answer, validCount) {
    const invalid = [];
    const cleaned = String(answer || '').replace(/\[(\d+)\]/g, (match, digits) => {
      const n = Number(digits);
      // 四位数字方括号通常是正文年份（如 [2026] 年修订版），不是模型引用编号；
      // 两位以内（以及确实落在有效来源范围内的三位数）才按引用编号处理。
      const looksLikeCitation = digits.length <= 2 || (digits.length === 3 && n <= validCount);
      if (!looksLikeCitation) return match;
      if (n >= 1 && n <= validCount) return match;
      invalid.push(n);
      return '';
    });
    return { answer: cleaned, invalidCitations: [...new Set(invalid)] };
  }

  /** 检索上下文中的来源标签：PDF 来源必须带页码范围，便于模型与人工核对。 */
  static citationLabel(chunk) {
    if (chunk?.sourceType !== 'pdf') return `《${chunk?.source}》- ${chunk?.title}`;
    const pages = chunk.pageStart === chunk.pageEnd
      ? `第${chunk.pageStart}页`
      : `第${chunk.pageStart}-${chunk.pageEnd}页`;
    return `《${chunk.title}》（文档ID ${chunk.documentId}，${pages}${chunk.sectionTitle ? '，' + chunk.sectionTitle : ''}）`;
  }

  static sourceDescriptor(chunk, id, relevanceScore, rrfScore) {
    const common = {
      id,
      title: chunk.title,
      source: chunk.source,
      excerpt: String(chunk.content || '').slice(0, 160).replace(/\n/g, ' ') + '...',
      relevanceScore,
      rrfScore: rrfScore == null ? undefined : Math.round(rrfScore * 10000) / 10000,
    };
    if (chunk.sourceType !== 'pdf') return common;
    return {
      ...common,
      documentId: chunk.documentId || null,
      originalName: chunk.originalName || null,
      pageStart: chunk.pageStart ?? null,
      pageEnd: chunk.pageEnd ?? null,
      sectionTitle: chunk.sectionTitle || null,
      organizationId: chunk.organizationId ?? null,
      sourceType: 'pdf',
    };
  }

  /**
   * 保持旧接口完全向下兼容
   */
  static async search(query, topK = 3) {
    const hits = await this.hybridSearch(query, { topK });
    return hits.map(item => ({
      title: item.chunk.title,
      source: item.chunk.source,
      content: item.chunk.content,
      score: item.relevanceScore
    }));
  }

  /**
   * 党务问答：带来源引用的智能解答与防幻觉兜底
   */
  static async ask(question, options = {}) {
    const trace = options.trace || {};
    const topK = options.topK || 4;

    const results = await this.hybridSearch(question, { topK, actor: options.actor });

    // 防模型幻觉门禁：保留原相关性阈值，同时要求检索分块中出现问题的核心主题短语。
    // 避免「党的二十大」「三严三实」等知识库未收录问题仅靠通用字词重叠被误判为有依据。
    const isRelevant = this.isAnswerable(question, results, trace);
    if (!isRelevant) {
      trace.ragOutcome = 'no_relevant_knowledge';
      return {
        scene: 'knowledge_qa',
        question,
        answer: '党校知识库中暂未收录与该问题直接相关的规章制度或学习资料，无法为您准确解答。请查阅权威党务文献或向所在党组织管理员咨询。',
        sources: [],
        isGrounded: false,
        relevantCount: 0,
        generatedAt: new Date().toISOString()
      };
    }

    // 构建带序号的上下文资料
    const context = results.map((r, i) => `[${i + 1}] ${this.citationLabel(r.chunk)}\n${r.chunk.content}`).join('\n\n');

    let generatedAnswer = null;
    try {
      generatedAnswer = await AIClient.generateRagAnswer({ question, context }, trace);
    } catch (err) {
      trace.ragAiError = err.message;
    }

    // 模型可能生成越界引用编号，按实际来源数量校验后再返回
    if (generatedAnswer) {
      const sanitized = this.sanitizeCitations(generatedAnswer, results.length);
      generatedAnswer = sanitized.answer;
      if (sanitized.invalidCitations.length) trace.invalidCitations = sanitized.invalidCitations;
    }

    // 确定性事实兜底（当大模型服务不可用时，基于重排第一条及相关条款生成结构化摘要）
    const answer = generatedAnswer || this.buildFallbackAnswer(results, question);

    return {
      scene: 'knowledge_qa',
      question,
      answer,
      sources: results.map((r, i) => this.sourceDescriptor(r.chunk, i + 1, r.relevanceScore, r.rrfScore)),
      isGrounded: true,
      relevantCount: results.length,
      generatedAt: new Date().toISOString()
    };
  }

  /**
   * 学习画像 + RAG 个性化问答联动
   * 读取学员学习画像，检测薄弱知识点，检索知识库材料，生成有针对性的学习建议
   */
  static async personalizedAsk(question, actor, trace = {}) {
    if (!actor?.userId) {
      throw Object.assign(new Error('学员身份无效，无法读取学习画像'), { statusCode: 401 });
    }

    // 1. 读取学员学习画像
    const profile = await LearningProfileService.getProfile(actor.userId);
    const weakCategories = profile.weakCategories || [];
    const weakTopicNames = weakCategories.map(w => w.category);
    const profileSummary = {
      userName: profile.userName,
      completionRate: profile.completionRate,
      weakCategories: weakCategories.slice(0, 3)
    };
    const suggestions = weakCategories.slice(0, 3).map(w => ({
      title: `强化 ${w.category} 学习`,
      content: `当前错题率为 ${w.wrongRate}%，建议结合知识库专题资料进行专项强化复习。`
    }));

    // 2. 根据学员画像薄弱点检索针对性学习材料
    const searchQuery = weakTopicNames.length
      ? `${question} ${weakTopicNames.slice(0, 2).join(' ')}`
      : question;

    const results = await this.hybridSearch(searchQuery, { topK: 4, actor });

    // 相关性拒答门禁：与知识问答一致，保留原阈值并增加主题证据校验。
    // 个性化问答实际用 searchQuery（问题 + 学习画像薄弱点）检索，证据校验必须使用同一查询，
    // 否则「我最近哪些知识点掌握得不好」这类依赖画像补全的问题会被误判为无来源。
    const isRelevant = this.isAnswerable(searchQuery, results, trace);
    if (!isRelevant) {
      trace.ragOutcome = 'no_relevant_knowledge';
      const weakHint = weakCategories.length
        ? `从学习记录看，您在【${weakCategories.slice(0, 3).map(w => w.category).join('】、【')}】等知识点上错题率偏高，建议先梳理基础概念。`
        : '从学习记录看，您近期暂未出现明显薄弱知识点，建议保持当前学习节奏。';
      return {
        scene: 'learning_evaluation',
        question,
        answer: `${weakHint}\n\n党校知识库中暂未收录与该问题直接相关的学习资料，无法给出有据可查的具体建议。请查阅权威党务文献或向所在党组织管理员咨询。`,
        profileSummary,
        sources: [],
        suggestions,
        isGrounded: false,
        relevantCount: 0,
        generatedAt: new Date().toISOString()
      };
    }

    const context = results.map((r, i) => `[${i + 1}] ${this.citationLabel(r.chunk)}\n${r.chunk.content}`).join('\n\n');

    const profileFacts = {
      userName: profile.userName,
      completionRate: profile.completionRate,
      completedTasks: profile.completedTasks,
      totalTasks: profile.totalTasks,
      weakKnowledgePoints: weakCategories.slice(0, 4).map(w => ({
        category: w.category,
        wrongRate: `${w.wrongRate}%`,
        wrongCount: w.wrongCount
      })),
      recentWrongQuestions: (profile.recentWrongQuestions || []).slice(0, 3).map(q => q.category)
    };

    let generatedAnswer = null;
    try {
      generatedAnswer = await AIClient.generatePersonalizedRagAnswer({
        question,
        profile: profileFacts,
        context
      }, trace);
    } catch (err) {
      trace.personalizedRagAiError = err.message;
    }

    // 同样校验模型生成的引用编号，只保留真实存在的来源编号
    if (generatedAnswer) {
      const sanitized = this.sanitizeCitations(generatedAnswer, results.length);
      generatedAnswer = sanitized.answer;
      if (sanitized.invalidCitations.length) trace.invalidCitations = sanitized.invalidCitations;
    }

    const answer = generatedAnswer || this.buildFallbackPersonalizedAnswer(profile, results, question);

    return {
      scene: 'learning_evaluation',
      question,
      answer,
      profileSummary,
      sources: results.map((r, i) => this.sourceDescriptor(r.chunk, i + 1, r.relevanceScore, r.rrfScore)),
      suggestions,
      isGrounded: true,
      relevantCount: results.length,
      generatedAt: new Date().toISOString()
    };
  }

  static buildFallbackAnswer(results, question) {
    const top = results[0];
    let answer = `根据党校知识库资料《${top.chunk.source}》（${top.chunk.title}）[1]：\n\n${top.chunk.content}`;
    if (results.length > 1) {
      const second = results[1];
      answer += `\n\n补充参考《${second.chunk.source}》（${second.chunk.title}）[2]：\n${second.chunk.content.slice(0, 200)}...`;
    }
    return answer;
  }

  static buildFallbackPersonalizedAnswer(profile, results, question) {
    const weakList = (profile.weakCategories || []).slice(0, 3);
    let answer = `结合您的学习画像分析：`;
    if (weakList.length) {
      answer += `您当前主要在【${weakList.map(w => w.category).join('】、【')}】等知识点上存在错题（错题率分别为 ${weakList.map(w => `${w.category}: ${w.wrongRate}%`).join('，')}）。\n\n针对薄弱环节，为您检索了重点学习材料：\n`;
      results.slice(0, 2).forEach((r, i) => {
        answer += `\n[${i + 1}] 《${r.chunk.source}》${r.chunk.title}：${r.chunk.content.slice(0, 180)}...\n`;
      });
      answer += `\n建议：优先温习上述知识要点，结合错题进行针对性查漏补缺，提升理论掌握度。`;
    } else {
      answer += `您近期的学习完成情况良好，各项考核暂未出现明显薄弱点。建议继续保持学习节奏，重点阅读《${results[0]?.chunk.source || '党规党纪要点'}》强化理论深度。`;
    }
    return answer;
  }
}

module.exports = RagService;
