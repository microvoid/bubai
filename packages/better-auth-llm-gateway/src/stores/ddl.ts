/**
 * PostgreSQL / PGlite DDL for the `@bubai/better-auth-llm-gateway` plugin.
 * Table `llm_usage_bucket` stores per-scope, per-window token accounting and atomic reservations.
 */
export const LLM_GATEWAY_DDL = `
CREATE TABLE IF NOT EXISTS "llm_usage_bucket" (
  id text PRIMARY KEY,
  scope_id text NOT NULL,
  window_kind text NOT NULL,
  window_start timestamptz NOT NULL,
  prompt_tokens bigint NOT NULL DEFAULT 0,
  completion_tokens bigint NOT NULL DEFAULT 0,
  total_tokens bigint NOT NULL DEFAULT 0,
  reserved_tokens bigint NOT NULL DEFAULT 0,
  request_count integer NOT NULL DEFAULT 0,
  reserved_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "llm_usage_bucket_scope_window_uidx"
  ON "llm_usage_bucket" (scope_id, window_kind, window_start);
CREATE INDEX IF NOT EXISTS "llm_usage_bucket_updated_at_idx"
  ON "llm_usage_bucket" (updated_at);
`;
