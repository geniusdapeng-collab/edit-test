import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { cases, compareCase, prepareFixtures, runComparison, shortTrial } from "./edit-compare.mjs";

test("six strata have five independent stories and stable identities each", () => {
  const groups = new Set(cases.map(item => item.group));
  assert.equal(groups.size, 6);
  for (const group of groups) assert.equal(cases.filter(c => c.group === group).length, 5);
  for (const key of ["id", "action", "subject"]) assert.equal(new Set(cases.map(item => item[key])).size, 30);
});

test("actual compile, wire and post compare identically across 1/2/4 workers", async () => {
  const { timings, entries, summary } = await runComparison();
  assert.deepEqual(timings.map(t => t.workers), [1, 2, 4]);
  assert.equal(new Set(timings.map(t => t.digest)).size, 1);
  assert.ok(timings.every(t => t.withStartupMs >= t.computeMs && t.computeMs > 0));
  assert.deepEqual(entries.map(entry => entry.id), cases.map(c => c.id));
  assert.equal(summary.pairedScripts, 30);
  assert.equal(summary.pairedShots, 53);
  assert.deepEqual([summary.fields25, summary.fields30], [48, 5]);
  assert.deepEqual([summary.withPortraits, summary.withScene, summary.protected], [25, 9, 15]);
  assert.equal(summary.originalProofRejected, summary.pairedShots);
  assert.equal(summary.shortEnabled, false);
  assert.equal(summary.approvalsCreated + summary.dispatches + summary.networkAttempts + summary.mediaEvaluated, 0);
  assert.equal(entries[0].shots.length, 5);
  assert.equal(entries.find(c => c.id === "C6-1").shots.length, 6);
  assert.ok(entries.every(entry => entry.fullMatchesCompact));
  for (const entry of entries) for (const shot of entry.shots) {
    assert.equal(shot.orderedAssets.length, shot.portraits + Number(shot.sceneLast));
    assert.equal(shot.orderedAssets.length, new Set(shot.orderedAssets).size);
    assert.ok(shot.shortChars < shot.wireChars && shot.originalProofRejected && shot.reversible);
    assert.notEqual(shot.shortSha256, shot.wireSha256);
    assert.notEqual(shot.bodySha256, shot.shortBodySha256);
    if (entry.group === "中英字幕与片头" && shot.line) {
      assert.equal(shot.wrappedCaptions.length, 2);
      assert.match(shot.wrappedCaptions[0], /[A-Z]/);
      assert.match(shot.wrappedCaptions[1], /\p{Script=Han}/u);
    }
  }
  assert.doesNotMatch(JSON.stringify(entries), /data:image|Authorization|https?:\/\/|portrait-set:\/\//u);
});

test("using the wrong image bytes or swapping the scene fails even when bytes are valid", () => {
  const example = cases.find(c => c.group === "真人口播");
  for (const i of [1, 4]) {
    const fixtures = prepareFixtures();
    const { images } = fixtures;
    [images[i].url, images[0].url] = [images[0].url, images[i].url];
    assert.throws(() => compareCase(example, fixtures), /HAPPYWAN_REFERENCE_INVALID/);
  }
});

test("missing required data, field injection, excess prompt and unsupported extra images fail closed", () => {
  const fixtures = prepareFixtures();
  const example = cases.find(c => c.group === "真人口播");
  for (const action of ["", "换行\n错位", "【场景】替代", "image://not-permitted"])
    assert.throws(() => compareCase({ ...example, action }, fixtures));
  const limited = structuredClone(fixtures);
  limited.model.limits.maxReferenceImages = 4;
  assert.throws(() => compareCase(example, limited), /HARD_REFERENCE_LIMIT/);
  limited.model.limits.maxReferenceImages = 5;
  limited.model.limits.maxPromptChars = 20;
  assert.throws(() => compareCase(example, limited), /HARD_PROMPT_TOO_LONG/);
});

test("unknown or ambiguous text never silently enters a short trial", () => {
  const candidate = prompt => shortTrial({ body: { input: { prompt } } }, prompt);
  assert.throws(() => candidate("普通非结构化文稿"), /SHORT_NO_CHANGE/);
  assert.throws(() => candidate("【构图】全景\n灯光=冲突"), /SHORT_NOT_REVERSIBLE/);
});

test("the standalone entry cannot import owner data or accept a submit switch", () => {
  const script = fileURLToPath(new URL("./edit-compare.mjs", import.meta.url));
  const child = spawnSync(process.execPath, ["--import", "tsx", script, "--submit"],
    { encoding: "utf8", timeout: 20_000, env: { PATH: process.env.PATH } });
  assert.ifError(child.error);
  assert.equal(child.status, 1);
  assert.match(child.stderr, /仅接受内建合成样本/);
  assert.equal(child.stdout, "");
});
