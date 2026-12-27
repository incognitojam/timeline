/**
 * Score the labelled retrieval-eval corpus against the current semantic index.
 *
 * Usage: bun run src/scripts/eval-semantic-search.ts [--json] [--mode=events|windows|both] [--k=N]
 *
 * --mode picks the hits scored: single events (the default), conversation
 * windows, or both merged by distance. --k sets the depth for conversation
 * and passage coverage (default 10).
 */

import { existsSync } from "node:fs";
import { getAppStateDbPath, getTimelineDbPath } from "../db/paths";
import { openReadonlyDbAtPath, openReadonlyTimelineDb } from "../db/readonly";
import { getEvalCase, listEvalCases, type EvalCaseDetail } from "../db/eval";
import { hydrateEventsById } from "../db/events";
import { type QueryExecutor, wrapDatabase } from "../db/pool";
import {
  getEmbeddingsDb,
  getEmbeddingsDbPath,
  getModelProfile,
  openVectorSearchDb,
  type ContentProfile,
  type ModelProfile,
} from "../embeddings/db";
import { type EmbeddingsConfig, loadConfig } from "../config";
import { notConfiguredMessage, resolveEmbeddingProfile } from "../embeddings/config";
import { configureBunSqliteForSqliteVec } from "../embeddings/sqlite-vec";
import {
  DEFAULT_SEARCH_EXCLUDED_SOURCES,
  getSemanticSearchCandidateIds,
  postProcessSemanticSearch,
  type SemanticSearch,
  searchEmbeddingsWithWindows,
} from "../embeddings/search";
import {
  aggregateEvalQueryScores,
  type ConversationCoverage,
  type EvalQueryScore,
  type EvalSearchHit,
  type PassageEvent,
  scoreConversationCoverage,
  scoreEvalQuery,
  scorePassages,
} from "../eval/scoring";

type EvalMode = "events" | "windows" | "both";

interface ScoredHit extends EvalSearchHit {
  kind: "event" | "window";
  sourceAccount?: string | null;
  distance: number;
}

interface IndexedContentProfile extends Pick<ContentProfile, "name" | "version"> {}

interface QueryResult extends EvalQueryScore {
  id: number;
  text: string;
  hits: Array<{ kind: ScoredHit["kind"]; event_id: number; distance: number }>;
  conversation_coverage: ConversationCoverage | null;
  passage_coverage: Exclude<ReturnType<typeof scorePassages>, string>;
  passage_skip_reason?: string;
}

interface CoverageSummary {
  conversations_at_k: number | null;
  passages_at_k: number | null;
  outside_targets_at_k: number | null;
}

interface CaseResult extends CoverageSummary {
  id: number;
  name: string;
  category: string;
  queries: QueryResult[];
  scored_query_count: number;
  skipped_query_count: number;
  recall_at_10: number | null;
  mrr: number | null;
  negatives_retrieved: number;
}

interface EvalRunResult {
  mode: EvalMode;
  k: number;
  model_profile: Pick<ModelProfile, "name" | "model" | "dimensions">;
  content_profiles: IndexedContentProfile[];
  cases: CaseResult[];
  overall: CoverageSummary & {
    query_count: number;
    skipped_query_count: number;
    total_query_count: number;
    recall_at_10: number | null;
    mrr: number | null;
    negatives_retrieved: number;
  };
}

function summarizeCoverage(queries: QueryResult[]): CoverageSummary {
  const conversations = queries.flatMap(q => q.conversation_coverage ?? []);
  const passages = queries.flatMap(q => q.passage_coverage ?? []);
  const mean = (rows: ConversationCoverage[]) =>
    rows.length ? rows.reduce((sum, row) => sum + row.found / row.expected, 0) / rows.length : null;
  return {
    conversations_at_k: mean(conversations),
    passages_at_k: mean(passages),
    outside_targets_at_k: passages.length
      ? passages.reduce((sum, row) => sum + row.retrieved_events - row.matched_events, 0) / passages.length : null,
  };
}

export async function evaluatePassages(
  db: QueryExecutor, expectations: EvalCaseDetail["expectations"], hits: ScoredHit[], k: number,
): Promise<Pick<QueryResult, "passage_coverage" | "passage_skip_reason">> {
  const top = hits.slice(0, k);
  const ids = new Set(top.flatMap(hit => hit.event_ids ?? [hit.event_id]));
  const members = await db.query<PassageEvent & { source_account: string | null }>(
    "SELECT id, source, source_account, conversation_id, timestamp FROM events WHERE id IN (SELECT value FROM json_each(?))",
    JSON.stringify([...ids]),
  );
  const coverage = scorePassages(expectations, members);
  if (typeof coverage === "string") return { passage_coverage: null, passage_skip_reason: coverage };
  if (coverage) {
    if (members.length !== ids.size) return { passage_coverage: null, passage_skip_reason: "Missing indexed event" };
    const byId = new Map(members.map(row => [row.id, row]));
    for (const hit of top) {
      if (hit.event_ids?.some(id => {
        const row = byId.get(id);
        return !row || row.source !== hit.source || row.source_account !== hit.sourceAccount ||
          row.conversation_id !== hit.conversation_id;
      })) return { passage_coverage: null, passage_skip_reason: "Stale window membership" };
    }
  }
  return { passage_coverage: coverage };
}

function requireDatabase(path: string, label: string): void {
  if (!existsSync(path)) throw new Error(`${label} is missing: ${path}`);
}

function formatMetric(value: number | null): string {
  return value === null ? "skipped" : value.toFixed(3);
}

function loadEvalCases(appStatePath: string): EvalCaseDetail[] {
  const appStateDb = openReadonlyDbAtPath(appStatePath);
  try {
    const summaries = listEvalCases(appStateDb);
    if (summaries.length === 0) {
      throw new Error(`Eval tables are empty in ${appStatePath}: no eval cases found`);
    }
    const cases = summaries.map((summary) => {
      const detail = getEvalCase(appStateDb, summary.id);
      if (!detail) throw new Error(`Eval case ${summary.id} disappeared while loading`);
      return detail;
    });
    const queryCount = cases.reduce((count, evalCase) => count + evalCase.queries.length, 0);
    const expectationCount = cases.reduce((count, evalCase) => count + evalCase.expectations.length, 0);
    if (queryCount === 0 || expectationCount === 0) {
      throw new Error(
        `Eval tables are empty in ${appStatePath}: found ${queryCount} queries and ${expectationCount} expectations`,
      );
    }
    return cases;
  } finally {
    appStateDb.close();
  }
}

function loadIndexProfiles(embeddingsConfig: EmbeddingsConfig | undefined, embeddingsPath: string): {
  modelProfile: Pick<ModelProfile, "name" | "model" | "dimensions">;
  contentProfiles: IndexedContentProfile[];
} {
  const config = resolveEmbeddingProfile(embeddingsConfig);
  const embeddingsDb = getEmbeddingsDb(embeddingsPath, { readonly: true });
  try {
    const modelProfile = getModelProfile(embeddingsDb, config.name);
    if (!modelProfile) {
      throw new Error(`Embedding model profile "${config.name}" is not indexed in ${embeddingsPath}`);
    }
    if (
      modelProfile.model !== config.model ||
      modelProfile.dimensions !== config.dimensions ||
      modelProfile.document_prefix !== config.document_prefix
    ) {
      throw new Error(
        `Embedding model profile "${config.name}" does not match the configured model, dimensions, or document prefix`,
      );
    }
    const contentProfiles = embeddingsDb
      .prepare(
        `SELECT DISTINCT cp.name, cp.version
         FROM content_profiles cp
         JOIN embedding_documents ed ON ed.content_profile_id = cp.id
         JOIN embedding_vectors ev ON ev.document_id = ed.id
         WHERE ev.model_profile_id = ?
         ORDER BY cp.name, cp.version`,
      )
      .all(modelProfile.id) as IndexedContentProfile[];
    if (contentProfiles.length === 0) {
      throw new Error(`Embedding model profile "${config.name}" has no indexed content in ${embeddingsPath}`);
    }
    return {
      modelProfile: {
        name: modelProfile.name,
        model: modelProfile.model,
        dimensions: modelProfile.dimensions,
      },
      contentProfiles,
    };
  } finally {
    embeddingsDb.close();
  }
}

async function run(mode: EvalMode, k: number): Promise<EvalRunResult> {
  // Both must precede every bun:sqlite open in this process: setCustomSQLite
  // throws once SQLite has auto-loaded, the eval tables are read before the
  // sqlite-vec-backed embeddings DB, and TIMELINE_SQLITE_LIBRARY_PATH usually
  // arrives from ~/.config/timeline/env rather than the caller's shell.
  const embeddingsConfig = (await loadConfig()).embeddings;
  configureBunSqliteForSqliteVec();
  const timelinePath = getTimelineDbPath();
  const appStatePath = getAppStateDbPath(timelinePath);
  const embeddingsPath = getEmbeddingsDbPath(timelinePath);
  requireDatabase(timelinePath, "Timeline database");
  requireDatabase(appStatePath, "App-state database");
  const evalCases = loadEvalCases(appStatePath);
  requireDatabase(embeddingsPath, "Embeddings database");
  const { modelProfile, contentProfiles } = loadIndexProfiles(embeddingsConfig, embeddingsPath);
  if (!embeddingsConfig) throw new Error(notConfiguredMessage());
  if (mode !== "events" && !contentProfiles.some((profile) => profile.name.startsWith("conversation-window:"))) {
    throw new Error(`--mode=${mode} needs conversation windows, and ${embeddingsPath} has none for this model`);
  }
  const depth = Math.max(10, k);
  const vectorDb = openVectorSearchDb(embeddingsPath);
  const search: SemanticSearch = { config: embeddingsConfig, embeddingsDb: async () => wrapDatabase(vectorDb) };
  const timelineDb = openReadonlyTimelineDb();
  const readDb = wrapDatabase(timelineDb);
  const excludedSources = new Set<string>(DEFAULT_SEARCH_EXCLUDED_SOURCES);

  try {
    const cases: CaseResult[] = [];
    for (const evalCase of evalCases) {
      const queries: QueryResult[] = [];
      for (const query of evalCase.queries) {
        // Fetch past depth, since excluded sources are dropped after the nearest-neighbour search.
        const candidates = Math.max(100, depth * 2);
        const { hits, windows, windowsError } = await searchEmbeddingsWithWindows(search, query.text, candidates, candidates);
        if (mode !== "events" && windowsError !== undefined) throw new Error("Could not evaluate conversation windows", { cause: windowsError });
        const { events } = await hydrateEventsById(readDb, getSemanticSearchCandidateIds(hits));
        const eventHits: ScoredHit[] = postProcessSemanticSearch(hits, events, excludedSources, depth).map((hit) => ({
          kind: "event",
          distance: hit.distance,
          event_id: hit.id,
          source: hit.source,
          conversation_id: hit.conversation_id,
          timestamp: hit.timestamp,
        }));
        const windowHits: ScoredHit[] = windows
          .filter((hit) => !excludedSources.has(hit.source))
          .flatMap((hit) => {
            const first = hit.eventIds[0];
            if (first === undefined) return [];
            return [{
              kind: "window" as const,
              distance: hit.distance,
              event_id: first,
              event_ids: hit.eventIds,
              source: hit.source,
              sourceAccount: hit.sourceAccount,
              conversation_id: hit.conversationId,
              timestamp: hit.start,
              end_timestamp: hit.end,
            }];
          });
        // Both kinds share the model's vector space, so "both" merges them by distance.
        const scored = (mode === "events" ? eventHits : mode === "windows" ? windowHits : [...eventHits, ...windowHits])
          .sort((left, right) => left.distance - right.distance)
          .slice(0, depth);
        const score = scoreEvalQuery(evalCase.expectations, scored.slice(0, 10));
        queries.push({
          ...await evaluatePassages(readDb, evalCase.expectations, scored, k),
          id: query.id,
          text: query.text,
          hits: scored.slice(0, 10).map((hit) => ({ kind: hit.kind, event_id: hit.event_id, distance: hit.distance })),
          conversation_coverage: scoreConversationCoverage(evalCase.expectations, scored, k),
          ...score,
        });
      }
      const aggregate = aggregateEvalQueryScores(queries);
      cases.push({
        id: evalCase.id,
        name: evalCase.name,
        category: evalCase.category,
        queries,
        scored_query_count: aggregate.query_count,
        skipped_query_count: aggregate.skipped_query_count,
        recall_at_10: aggregate.recall_at_10,
        mrr: aggregate.mrr,
        negatives_retrieved: queries.reduce((count, query) => count + query.negatives_retrieved, 0),
        ...summarizeCoverage(queries),
      });
    }
    const queries = cases.flatMap((evalCase) => evalCase.queries);
    const aggregate = aggregateEvalQueryScores(queries);
    return {
      mode,
      k,
      model_profile: modelProfile,
      content_profiles: contentProfiles,
      cases,
      overall: {
        query_count: aggregate.query_count,
        skipped_query_count: aggregate.skipped_query_count,
        total_query_count: queries.length,
        recall_at_10: aggregate.recall_at_10,
        mrr: aggregate.mrr,
        negatives_retrieved: queries.reduce((count, query) => count + query.negatives_retrieved, 0),
        ...summarizeCoverage(queries),
      },
    };
  } finally {
    timelineDb.close();
    vectorDb.close();
  }
}

function printHuman(result: EvalRunResult): void {
  const contentProfiles = result.content_profiles.map((profile) => `${profile.name}:v${profile.version}`).join(", ");
  console.log(`Embedding model: ${result.model_profile.name} (${result.model_profile.model}, ${result.model_profile.dimensions}d)`);
  console.log(`Content profile: ${contentProfiles}`);
  console.log(`Hits scored: ${result.mode}`);
  console.log(`\nCase | Query | Recall@10 | MRR rank | Negatives | Conversations@${result.k} | Passages@${result.k} | Events outside targets@${result.k}`);
  console.log("--- | --- | ---: | ---: | ---: | ---: | ---: | ---:");
  for (const evalCase of result.cases) {
    for (const query of evalCase.queries) {
      const coverage = query.conversation_coverage;
      const passage = query.passage_coverage;
      console.log([
        evalCase.name, query.text,
        `${formatMetric(query.recall_at_10)}${query.skip_reason ? ` (${query.skip_reason})` : ""}`,
        query.first_grade_2_rank ?? "-", query.negatives_retrieved,
        coverage ? `${coverage.found}/${coverage.expected}` : "-",
        passage ? `${passage.found}/${passage.expected}` : query.passage_skip_reason ?? "-",
        passage ? passage.retrieved_events - passage.matched_events : "-",
      ].join(" | "));
    }
    console.log(
      `${evalCase.name} (average) | ${evalCase.scored_query_count} scored, ${evalCase.skipped_query_count} skipped | ${formatMetric(evalCase.recall_at_10)} | ${formatMetric(evalCase.mrr)} | ${evalCase.negatives_retrieved} | ${formatMetric(evalCase.conversations_at_k)} | ${formatMetric(evalCase.passages_at_k)} | ${formatMetric(evalCase.outside_targets_at_k)}`,
    );
  }
  console.log(
    `\nOverall (${result.overall.query_count} scored queries, ${result.overall.skipped_query_count} skipped unlabelled of ${result.overall.total_query_count} total): recall@10 ${formatMetric(result.overall.recall_at_10)}, MRR ${formatMetric(result.overall.mrr)}, negatives ${result.overall.negatives_retrieved}, conversations@${result.k} ${formatMetric(result.overall.conversations_at_k)}, passages@${result.k} ${formatMetric(result.overall.passages_at_k)}, events outside targets@${result.k} ${formatMetric(result.overall.outside_targets_at_k)}`,
  );
}

if (import.meta.main) {
  const USAGE = "Usage: bun run src/scripts/eval-semantic-search.ts [--json] [--mode=events|windows|both] [--k=N]";
  const args = process.argv.slice(2);
  let mode: EvalMode = "events";
  let k = 10;
  for (const arg of args) {
    if (arg === "--json") continue;
    const [flag, value] = arg.split("=", 2);
    if (flag === "--mode" && (value === "events" || value === "windows" || value === "both")) mode = value;
    else if (flag === "--k" && value && Number.isInteger(Number(value)) && Number(value) > 0) k = Number(value);
    else throw new Error(USAGE);
  }

  const result = await run(mode, k);
  if (args.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else printHuman(result);
}
