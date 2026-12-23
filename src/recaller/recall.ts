/**
 * graph-memory — 跨对话召回
 *
 * By: adoresever
 * Email: Wywelljob@gmail.com
 *
 * Query recall is deliberately relevance-first: vector ranking is preserved,
 * with FTS5 as an exact-term/failure fallback. Graph centrality is useful for
 * offline graph inspection, but must not displace the memories most similar
 * to the current user question.
 *
 * 第三阶段改造：召回前先做作用域过滤（global/workspace/project/task），再计算相关性；
 * 导航词只作为候选线索，最终必须关联 gm_turn_memories 并再次按作用域过滤。
 */

import { type DatabaseSyncInstance } from "../store/sqlite.ts";
import { createHash } from "crypto";
import type { GmConfig, RecallResult, GmNode, GmTurnMemory, GmRecallScope } from "../types.ts";
import type { EmbedFn } from "../engine/embed.ts";
import {
  searchNodes, vectorSearchWithScore,
  graphWalk,
  saveVector, getVectorHash,
  searchTurnMemories, turnMemoryVectorSearchWithScore,
  nodesForTurnMemories, saveTurnVector, getTurnVectorHash,
  getNavigationTriplesForMemories,
  findNavigationSeedTermIds, navigationCandidateTermIds,
  rankTurnMemoryIdsByNavigation, navigationMemoryScores, getTurnMemoriesByIds,
  hasTurnMemories, getScopedMemoryIds,
} from "../store/store.ts";
import { personalizedScopedNavigationPageRank } from "../graph/pagerank.ts";

export class Recaller {
  private embed: EmbedFn | null = null;
  private embeddingFingerprint = "";

  constructor(private db: DatabaseSyncInstance, private cfg: GmConfig) {}

  setEmbedFn(fn: EmbedFn, fingerprint = ""): void {
    this.embed = fn;
    this.embeddingFingerprint = fingerprint;
  }

  async recall(query: string, scope: GmRecallScope = {}): Promise<RecallResult> {
    const limit = this.recallLimit();
    let queryVector: number[] | undefined;
    if (this.embed) {
      try {
        queryVector = await this.embed(query, "query");
      } catch {
        // The lexical path remains available when the embedding provider is
        // temporarily unavailable.
      }
    }

    // 1) 作用域内词法 + 语义召回（SQL 先过滤 scope/status）。
    const directMemories = this.recallTurnMemories(query, limit, scope, queryVector);
    // 2) 导航词只在当前作用域可访问的记忆里找种子；种子为空时回退到直接命中的记忆端点。
    const seedIds = findNavigationSeedTermIds(
      this.db,
      query,
      directMemories.map(memory => memory.id),
      scope,
    );
    let graphMemories: GmTurnMemory[] = [];
    let navigationScores = new Map<string, number>();
    if (seedIds.length) {
      const scopedIds = getScopedMemoryIds(this.db, scope);
      const candidateTermIds = navigationCandidateTermIds(this.db, seedIds, scope);
      navigationScores = personalizedScopedNavigationPageRank(
        this.db,
        scopedIds,
        seedIds,
        candidateTermIds,
        this.cfg,
      ).scores;
      const memoryScoreMap = navigationMemoryScores(this.db, navigationScores, scope);
      const rankedIds = rankTurnMemoryIdsByNavigation(this.db, navigationScores, scope);
      // 3) 低相关拒绝：只保留相对最高分足够高的图扩展，不为了凑数引入弱关联记忆。
      const maxScore = Math.max(0, ...Array.from(memoryScoreMap.values()));
      const minRelative = maxScore > 0 ? maxScore * 0.2 : 0;
      const relevantIds = rankedIds.filter(id => {
        const score = memoryScoreMap.get(id) ?? 0;
        return score > 0 && score >= minRelative;
      });
      graphMemories = getTurnMemoriesByIds(this.db, relevantIds, scope);
    }
    const turnMemories = this.mergeTurnMemoryRanks(directMemories, graphMemories, limit);
    if (turnMemories.length) {
      const memoryIds = turnMemories.map(memory => memory.id);
      const nodes = nodesForTurnMemories(
        this.db,
        memoryIds,
        limit,
      );
      const { edges } = graphWalk(this.db, nodes.map(node => node.id), 0);
      return {
        nodes,
        edges,
        turnMemories,
        triples: getNavigationTriplesForMemories(this.db, memoryIds, navigationScores),
      };
    }

    // Databases created before the turn-memory migration remain searchable.
    // The same confidence rule applies; a legacy node match cannot bypass it.
    // 旧节点图没有 workspace/project 字段，因此只允许显式全局作用域或启用历史查询的当前工作区访问。
    const projectScoped = Boolean(scope.projectId || scope.taskId);
    const legacyAllowed = Boolean(
      scope.includeHistory
      && scope.workspaceId
      && (!projectScoped || scope.historyScope === "workspace"),
    ) || Boolean((scope as { globalOnly?: boolean }).globalOnly);
    return this.recallPrecise(query, limit, queryVector, hasTurnMemories(this.db), legacyAllowed);
  }

  private recallLimit(): number {
    // DSH 默认 recallMaxMemories=8；旧配置若只给 recallMaxNodes 则保持兼容。
    return Math.max(1, this.cfg.recallMaxMemories ?? this.cfg.recallMaxNodes ?? 8);
  }

  /**
   * Fuse independent summary and graph ranks without mixing incomparable
   * cosine and PageRank score scales. A memory supported by both routes rises;
   * exact summary matches keep tie priority over graph-only expansion.
   */
  private mergeTurnMemoryRanks(
    direct: GmTurnMemory[],
    graph: GmTurnMemory[],
    limit: number,
  ): GmTurnMemory[] {
    const candidates = new Map<string, {
      memory: GmTurnMemory;
      score: number;
      directRank: number;
    }>();
    const seenSummaries = new Set<string>();
    const push = (memory: GmTurnMemory, score: number, directRank: number) => {
      const summaryKey = memory.summary.replace(/\s+/g, " ").trim().toLowerCase();
      if (seenSummaries.has(summaryKey)) {
        const existing = candidates.get(memory.id);
        if (existing) existing.score += score;
        return;
      }
      seenSummaries.add(summaryKey);
      candidates.set(memory.id, { memory, score, directRank });
    };
    direct.forEach((memory, index) => push(memory, 1 / (index + 1), index));
    graph.forEach((memory, index) => {
      const existing = candidates.get(memory.id);
      if (existing) {
        existing.score += 1 / (index + 1);
      } else {
        push(memory, 1 / (index + 1), Number.POSITIVE_INFINITY);
      }
    });
    return Array.from(candidates.values())
      .sort((left, right) =>
        right.score - left.score
        || left.directRank - right.directRank
        || right.memory.updatedAt - left.memory.updatedAt
        || left.memory.id.localeCompare(right.memory.id)
      )
      .slice(0, limit)
      .map(candidate => candidate.memory);
  }

  private recallTurnMemories(
    query: string,
    limit: number,
    scope: GmRecallScope,
    queryVector?: number[],
  ): GmTurnMemory[] {
    const lexical = searchTurnMemories(this.db, query, limit, scope);
    const threshold = this.cfg.semanticScoreThreshold;
    const semantic = queryVector && threshold !== undefined
      ? turnMemoryVectorSearchWithScore(this.db, queryVector, limit, threshold, scope)
      : [];
    const selected: GmTurnMemory[] = [];
    const seen = new Set<string>();
    const append = (memory: GmTurnMemory) => {
      if (selected.length >= limit || seen.has(memory.id)) return;
      seen.add(memory.id);
      selected.push(memory);
    };
    for (const { memory } of semantic) append(memory);
    for (const memory of lexical) append(memory);
    return selected;
  }

  /**
   * Preserve semantic rank. FTS5 contributes exact terms and is the complete
   * fallback when the embedding provider is absent or temporarily fails.
   */
  private async recallPrecise(
    query: string,
    limit: number,
    queryVector?: number[],
    legacyOnly = false,
    legacyAllowed = false,
  ): Promise<RecallResult> {
    if (!legacyAllowed) return { nodes: [], edges: [], turnMemories: [], triples: [] };
    const lexical = searchNodes(this.db, query, limit, legacyOnly);
    const threshold = this.cfg.semanticScoreThreshold;
    const semantic = queryVector && threshold !== undefined
      ? vectorSearchWithScore(
          this.db,
          queryVector,
          limit,
          threshold,
          legacyOnly,
        )
      : [];
    const selected: GmNode[] = [];
    const selectedIds = new Set<string>();
    const append = (node: GmNode) => {
      if (selected.length >= limit || selectedIds.has(node.id)) return;
      selected.push(node);
      selectedIds.add(node.id);
    };
    for (const { node } of semantic) append(node);
    for (const node of lexical) append(node);
    if (!selected.length) return { nodes: [], edges: [], turnMemories: [], triples: [] };

    // Depth zero asks the store only for edges whose two endpoints are direct
    // query matches. No unrelated graph hub is allowed to enter the prompt.
    const { edges } = graphWalk(this.db, selected.map(node => node.id), 0);
    return { nodes: selected, edges, turnMemories: [], triples: [] };
  }

  /** 异步同步 embedding，不阻塞主流程 */
  async syncEmbed(node: GmNode): Promise<void> {
    if (!this.embed) return;
    const temporal = Object.keys(node.temporal).length ? `\n时间语义: ${JSON.stringify(node.temporal)}` : "";
    const text = `${node.name}: ${node.description}\n${node.content}${temporal}`;
    const hashInput = this.embeddingFingerprint ? `${this.embeddingFingerprint}\0${text}` : text;
    const hash = createHash("md5").update(hashInput).digest("hex");
    if (getVectorHash(this.db, node.id) === hash) return;
    try {
      const vec = await this.embed(text, "db");
      if (vec.length) saveVector(this.db, node.id, hashInput, vec);
    } catch { /* 不影响主流程 */ }
  }

  /** Keep the compact episodic layer independently searchable. */
  async syncTurnMemoryEmbed(memory: GmTurnMemory): Promise<void> {
    if (!this.embed) return;
    const text = `${memory.outcome}: ${memory.summary}`;
    const hashInput = this.embeddingFingerprint ? `${this.embeddingFingerprint}\0${text}` : text;
    const hash = createHash("md5").update(hashInput).digest("hex");
    if (getTurnVectorHash(this.db, memory.id) === hash) return;
    try {
      const vec = await this.embed(text, "db");
      if (vec.length) saveTurnVector(this.db, memory.id, hashInput, vec);
    } catch { /* 不影响主流程 */ }
  }
}
