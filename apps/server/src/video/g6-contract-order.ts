import { sha256Json } from "@hyperreality/video-studio";

/** Same identifier alphabet/limit as the native hand-off. Also protect case-insensitive archives. */
export function shotOrderError(ids: readonly unknown[]): string | undefined {
  if (!ids.length) return "SHOT_LIST_EMPTY";
  const seen = new Set<string>();
  for (const [index, id] of ids.entries()) {
    if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(id) || id.includes("..")) {
      return "SHOT_ID_INVALID:" + (index + 1);
    }
    const key = id.toLowerCase();
    if (seen.has(key)) return "SHOT_ID_DUPLICATE:" + id;
    seen.add(key);
  }
}

export function contractFileNames(id: string): string[] {
  if (shotOrderError([id])) return [];
  const name = (value: string) => "prompt-contract-" + value + ".json";
  return id.length > 120 ? [name(id), name(id.slice(0, 120))] : [name(id)];
}

/**
 * The legacy sorted digest is deliberately unchanged. Only the original
 * gate's ordered, hashed contract references can restore a serialized order.
 * Undefined means no evidence (only a singleton can be unambiguous). An
 * empty array signals corrupt evidence and must never trigger a fallback.
 */
export function legacyPromptOrder(gate: unknown): string[] | undefined {
  const proof = (gate as { promptQuality?: { evidence?: {
    contracts?: Array<{ shotId: string; sha256: string; contract?: { shotId?: string } }>;
    sha256?: { contracts?: string; order?: string };
    orderedShotIds?: string[];
  } } } | undefined)?.promptQuality?.evidence;
  if (proof === undefined) return undefined;
  const refs = proof?.contracts;
  if (!Array.isArray(refs) || refs.some(ref => !ref || typeof ref.sha256 !== "string"
    || !/^[a-f0-9]{64}$/u.test(ref.sha256) || ref.contract?.shotId !== ref.shotId)
    || sha256Json(refs.map(({ shotId, sha256 }) => ({ shotId, sha256 }))) !== proof.sha256?.contracts) return [];
  const ids = refs.map(ref => ref.shotId);
  if (shotOrderError(ids)) return [];
  if (proof.orderedShotIds !== undefined || proof.sha256.order !== undefined) {
    if (!Array.isArray(proof.orderedShotIds) || proof.orderedShotIds.length !== ids.length
      || ids.some((id, index) => proof.orderedShotIds![index] !== id) || proof.sha256.order !== sha256Json(ids)) return [];
  }
  return ids;
}
