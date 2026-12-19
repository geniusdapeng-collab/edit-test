/** Host-verified data for re-entering a narrative preproduction gate.
 *
 * This is private server input: the server first proves the source attempt,
 * the rejected gate and the hashes of the passed gate reports. The theme and
 * (for G4) the exact G3 discovery/requirements objects are restored so the
 * vendor can continue from the failed gate without re-running its predecessor.
 */
export type NarrativeGateResumeGate = "G3_INSIGHT" | "G4_PRD";

export interface NarrativeGateResume {
  resumeGate: NarrativeGateResumeGate;
  /** The theme task from the approved G2 confirmation. */
  theme: Record<string, unknown>;
  /** Exact approved G2 confirmation summary; replaying the theme must equal it. */
  g2Text: string;
  /** G4 only: the exact requirementDiscovery.data snapshot and G3 list. */
  requirements?: Record<string, unknown>;
  discovery?: Record<string, unknown>;
  /** G4 only: exact approved G3 report; replay must equal it after time normalization. */
  g3Text?: string;
}

/** The only wall-clock value in RequirementDiscoveryEngine.generateMarkdown(). */
export function narrativeInsightComparable(text: string): string {
  return text.replace(/^(# 业务需求对齐清单\r?\n\r?\n> 系统: [^\n]*\n> 生成时间: )[^\n]*\n/u,
    "$1<generated-at>\n");
}

/** Exact byte comparison (time line normalized for G3) for a restored gate. */
export function narrativeGateReplayAccepted(restored: NarrativeGateResume, gate: "G2_THEME" | "G3_INSIGHT", contentMd: string): boolean {
  if (gate === "G2_THEME") return contentMd === restored.g2Text;
  return restored.resumeGate === "G4_PRD" && typeof restored.g3Text === "string"
    && narrativeInsightComparable(contentMd) === narrativeInsightComparable(restored.g3Text);
}
