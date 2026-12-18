import { controlReceipt } from "@hyperreality/video-studio/control-projection";
import { resolveControls, type ShotControlPlan } from "@hyperreality/video-studio/shot-controls";
import { sha256Text, type PromptContract } from "@hyperreality/video-studio";
import { happyWanWirePrompt } from "./gen/happywan.js";

/** Run the actual text adapter without URLs, credentials, or a network call. A projection is not a dispatch. */
export function controlDelivery(plan: ShotControlPlan, contracts: readonly PromptContract[]) {
  const projection = controlReceipt(plan, contracts);
  const resolved = resolveControls(plan);
  const transport = contracts.map((contract, i) => {
    const { request, bindings, shotId } = contract;
    const hashes = bindings.flatMap((binding) => binding.assets?.map((a) => a.sha256) ?? []);
    const happy = request.provider === "happywan";
    const text = happy
      ? happyWanWirePrompt(contract.prompt, hashes.length, contract.sceneReference)
      : contract.prompt;
    for (const [key, value] of Object.entries(resolved.shots[i]!.fields)) {
      if (key === "portraits") continue;
      const label = bindings.find((b) => b.field === key)?.promptSpan?.label;
      if (!label || !text.split("\n").some((line) => line.includes(label) && line.includes(value))) {
        throw new Error("CONTROL_ADAPTER_DRIFT:" + shotId + ":" + key);
      }
    }
    return {
      shotId,
      provider: request.provider,
      stage: happy ? "adapter-preview" : "contract",
      orderedAssets: hashes,
      textSha256: sha256Text(text),
      sourceChars: Array.from(contract.prompt).length,
      outputChars: Array.from(text).length,
    };
  });
  return { ...projection, transport };
}
