import { nativeProductionResponseCurrent, sameNativeProductionRoute } from "./llm-adapter.js";

type Row = Record<string, unknown>;

/** Allow a single measured correction for an original response, inside the
 * original BaseAgent timer and limiter. Unknown outcomes never unlock a send. */
export function productionCorrection(send: (prompt: string, schema: Row, options: Row) => Promise<unknown>, options: Row) {
  const end = Math.min(Date.now() + Number(options.timeoutMs),
    options.deadlineMs === null ? Infinity : Number(options.deadlineMs));
  let used = false;
  return async (prior: unknown, prompt: string, schema: Row) => {
    if (used || !nativeProductionResponseCurrent(prior)) throw new Error("PRODUCTION_CORRECTION_UNVERIFIED");
    const timeoutMs = Math.min(Number(options.timeoutMs), end - Date.now());
    if (!Number.isFinite(timeoutMs) || timeoutMs < 5000) throw new Error("PRODUCTION_CORRECTION_EXPIRED");
    used = true;
    const next = await send(prompt, schema, { ...options, timeoutMs });
    if (Date.now() >= end || !sameNativeProductionRoute(prior, next)) throw new Error("PRODUCTION_CORRECTION_UNVERIFIED");
    return next;
  };
}
