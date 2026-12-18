import { check, record, type Settlement } from "./provider-budget-policy.js";

// Verify any redundant accounting fields against the provider-specific usage
// parser. A missing cache count earns no discount. Conflicts retain the hold.
export function weekendUsage(usage: Settlement, raw: unknown): Settlement {
  check(usage.kind === "llm" && record(raw) && !Object.hasOwn(raw, "server_tool_use"),
    "BUDGET_UPSTREAM_USAGE_UNVERIFIED", 502);
  const hit = usage.cachedInputTokens ?? 0;
  const matches = (field: unknown, value: number) => field === undefined || field === value;
  for (const details of [raw.prompt_tokens_details, raw.input_tokens_details]) {
    check(details === undefined || record(details) && matches(details.cached_tokens, hit),
      "BUDGET_UPSTREAM_USAGE_UNVERIFIED", 502);
  }
  check(matches(raw.input_tokens, usage.inputTokens) && matches(raw.prompt_tokens, usage.inputTokens)
    && matches(raw.output_tokens, usage.outputTokens) && matches(raw.completion_tokens, usage.outputTokens)
    && matches(raw.prompt_cache_hit_tokens, hit) && matches(raw.prompt_cache_miss_tokens, usage.inputTokens - hit),
  "BUDGET_UPSTREAM_USAGE_UNVERIFIED", 502);
  return { ...usage, microCny: Math.ceil(usage.microCny / 2) };
}
