/** Offline review of the current local files. Never issue an approval, create a
 * provider request, alter a manifest, or assign an authenticated identity. */
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { inspectGenerationManifest } from "./generation-quality.mjs";
import { assertFilmCoverProof } from "./lib/film-cover-proof.mjs";
import { verifyServiceSources } from "./lib/service-film-receipt.mts";
import { assertControlHandoff, checkedControlFile, inspectControlMedia } from "./lib/control-review.mjs";

async function review() {
  const { values } = parseArgs({ options: {
    shotlist: { type: "string" }, manifest: { type: "string" }, observations: { type: "string" },
    "service-receipt": { type: "string" },
  }, allowPositionals: false, strict: true });
  if (!values.shotlist || !values.manifest) throw new Error("CONTROL_ARGUMENTS_REQUIRED");
  const source = checkedControlFile(values.shotlist);
  const release = checkedControlFile(values.manifest);
  const entries = values.observations === undefined ? undefined
    : checkedControlFile(values.observations, { maxBytes: 128 * 1024 * 1024 });
  const sheet = source.data, manifest = release.data, root = dirname(release.path);
  const controlled = assertControlHandoff(sheet);
  if (!controlled || sheet.schemaVersion !== "workloom.preproduction-cli-handoff/v1"
    || sheet.source?.projectId !== sheet.projectId || sheet.source.issuer !== "workloom.studio-worker"
    || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/u.test(sheet.projectId) || sheet.projectId.includes("..")
    || manifest.schemaVersion !== "workloom.generation-delivery/v1" || manifest.projectId !== sheet.projectId
    || manifest.sourceShotlistSha256 !== source.sha256) throw new Error("CONTROL_SHEET_MISMATCH");
  let serviceReceipt = "unverified";
  if (values["service-receipt"] !== undefined) {
    const receipt = checkedControlFile(values["service-receipt"], { maxBytes: 1024 * 1024 });
    const proof = verifyServiceSources({ path: receipt.path, postOnly: true, projectId: sheet.projectId,
      shotlist: sheet, shotlistSha256: source.sha256, clipDir: join(dirname(source.path), "film-work", "clips", sheet.projectId) });
    const pinned = manifest.generationQuality?.sources;
    if (proof.sha256 !== receipt.sha256 || proof.sha256 !== manifest.assembly?.serviceReceiptSha256
      || proof.shots.size !== pinned?.length || [...proof.shots.values()].some((clip, i) =>
        pinned[i]?.id !== clip.shotId || pinned[i]?.sha256 !== clip.sha256)) throw new Error("CONTROL_SERVICE_MISMATCH");
    serviceReceipt = "verified-against-supplied-key";
  }
  const bins = { ffmpeg: process.env.WL_FFMPEG || "ffmpeg", ffprobe: process.env.WL_FFPROBE || "ffprobe" };
  const quality = await inspectGenerationManifest({ root, manifest, bins, phase: "control-review" });
  if (!quality.passed) throw new Error("CONTROL_TECHNICAL_QUALITY_FAILED");
  assertFilmCoverProof({ root, manifest, profile: controlled.profile });
  const result = inspectControlMedia({ root, sheet, shotlistSha256: source.sha256, manifest,
    observations: entries?.data, ffprobe: bins.ffprobe });
  checkedControlFile(source.path, { expected: source.sha256 });
  checkedControlFile(release.path, { expected: release.sha256 });
  const report = { ...result, manifestSha256: release.sha256, observationsSha256: entries?.sha256 ?? null,
    technicalQuality: "passed", serviceReceipt, scope: "local-files-only" };
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  if (entries && result.nextAction !== "independent-review") process.exitCode = 2;
}

try { await review(); }
catch (error) {
  const code = String(error?.message).split(":")[0];
  process.stderr.write(JSON.stringify({ error: /^(?:CONTROL|SERVICE_SOURCE|FILM)_[A-Z_]+$/u.test(code)
    ? code : "CONTROL_INSPECTION_FAILED", automaticApproval: false }) + "\n");
  process.exitCode = 1;
}
