export type OsFamily = "windows" | "linux" | "macos" | "any";
export type ShellFamily = "powershell-5.1" | "pwsh-7+" | "cmd" | "bash" | "zsh" | "sh" | "any";
export type ErratumStatus = "active" | "stale" | "superseded" | "archived";
export type TrustTier = "agent_verified" | "human_verified";
export type EnforcementMode = "advisory" | "deny";
export type ScopeLevel = "workspace" | "ecosystem" | "global";
export type ActorType = "agent" | "human" | "system";
export type EventOp =
  | "record"
  | "upsert_confirm"
  | "verify"
  | "promote"
  | "supersede"
  | "mark_stale"
  | "archive"
  | "restore";

export interface VersionConstraint {
  name: string;
  semver_range: string;
}

export interface ExcludePredicates {
  os_family?: Exclude<OsFamily, "any">[];
  shell?: Exclude<ShellFamily, "any">[];
  runtime?: VersionConstraint[];
  packages?: VersionConstraint[];
}

export interface PredicatesSpec {
  os_family?: OsFamily;
  shell?: ShellFamily;
  runtime?: VersionConstraint[];
  packages?: VersionConstraint[];
  exclude?: ExcludePredicates;
}

export type InvalidatorSpec =
  | { kind: "package_version"; name: string; fixed_in: string }
  | { kind: "file_sha256"; rel_path: string; recorded_sha256: string };

export interface LiveEnvironment {
  os_family?: Exclude<OsFamily, "any">;
  shell?: Exclude<ShellFamily, "any">;
  runtime?: Record<string, string>;
  packages?: Record<string, string>;
}

export interface ErratumRow {
  rowid?: number;
  id: string;
  schema_version: number;
  status: ErratumStatus;
  trust_tier: TrustTier;
  enforcement: EnforcementMode;
  scope_level: ScopeLevel;
  proposed_scope: ScopeLevel;
  workspace_slug: string;
  fingerprint_hash: string | null;
  error_class: string;
  error_code: string;
  normalized_signature: string;
  raw_excerpt: string;
  title: string;
  what_failed: string;
  root_cause: string;
  verified_fix: string;
  verification_evidence: string;
  predicates_json: string;
  command_patterns_json: string;
  path_globs_json: string;
  context_notes: string;
  invalidators_json: string;
  keywords: string;
  confirm_count: number;
  false_positive_count: number;
  superseded_by: string | null;
  archived_at: string | null;
  archived_by: string | null;
  archive_reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface RecordErratumInput {
  id?: string;
  title: string;
  what_failed: string;
  root_cause: string;
  verified_fix?: string;
  verification_evidence?: string;
  error_text?: string;
  fingerprint_hash?: string | null;
  error_class?: string;
  error_code?: string;
  normalized_signature?: string;
  raw_excerpt?: string;
  scope_level?: ScopeLevel;
  propose_scope?: ScopeLevel;
  enforcement?: EnforcementMode;
  workspace_slug?: string;
  workspace_path?: string;
  predicates?: PredicatesSpec;
  command_patterns?: string[];
  path_globs?: string[];
  context_notes?: string;
  invalidators?: InvalidatorSpec[];
  keywords?: string;
}

export interface CheckQueryInput {
  query?: string;
  error_text?: string;
  action?: string;
  workspace_slug?: string;
  workspace_path?: string;
  files?: string[];
  env?: LiveEnvironment;
  limit?: number;
  mode?: "mcp" | "hook";
}

export interface MatchResult {
  id: string;
  tier: 0 | 1 | 2;
  match: "EXACT" | "PARTIAL";
  unverified: string[];
  status: ErratumStatus;
  invalidated_in_workspace: string[];
  trust_tier: TrustTier;
  enforcement: EnforcementMode;
  scope_level: ScopeLevel;
  title: string;
  what_failed: string;
  root_cause: string;
  verified_fix: string;
  context_notes: string;
  predicates: PredicatesSpec;
  confirm_count: number;
  false_positive_count: number;
  fp_rate: number;
  bm25_score: number;
  cosine_score: number | null;
  rerank_logit: number | null;
  final_score: number;
}

export interface CheckResult {
  path: "post_error" | "pre_action";
  stage_resolved: "tier0" | "bm25" | "hybrid" | "reranked";
  query_ms: number;
  matches: MatchResult[];
  xml: string;
}

export interface EmbeddingProvider {
  readonly modelId: string;
  readonly dim: number;
  readonly queryPrefix: string;
  isWarm(): boolean;
  embedQuery(text: string, timeoutMs?: number): Promise<Float32Array | null>;
  embedDocument(text: string, timeoutMs?: number): Promise<Float32Array | null>;
  embedBatch(texts: string[], timeoutMs?: number): Promise<Array<Float32Array | null>>;
  warmupAsync(): void;
  shutdown(): Promise<void>;
}

export interface RerankerProvider {
  readonly modelId: string;
  isWarm(): boolean;
  scorePairs(
    query: string,
    docs: Array<{ id: string; text: string }>,
    softTimeoutMs?: number
  ): Promise<Map<string, number> | null>;
  shutdown(): Promise<void>;
}
