import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { SHOT_FIELD_SCHEMA_V1 as v1, SHOT_FIELD_SCHEMA_V2 as v2 } from "../../packages/video-studio/src/prompt-contract.js";

const script = fileURLToPath(new URL("./render-project.mts", import.meta.url));
const dirs:string[]=[];
afterEach(()=>{for(const dir of dirs.splice(0))rmSync(dir,{recursive:true});});
function run(value:unknown) {
  const dir=mkdtempSync(join(tmpdir(),"render-field-preview-"));dirs.push(dir);
  const input=join(dir,"cards.json");
  writeFileSync(input,JSON.stringify(value));
  const result=spawnSync(process.execPath,["--import","tsx",script,"--dry-run","--allow-spec-fail","--project","card-preview",
    "--total-seconds","18","--shots",input],{encoding:"utf8",timeout:15000,
    env:{PATH:process.env.PATH,HR_WORK_DIR:dir,HR_CHARACTER_LIBRARY:dir,WORKLOOM_API:"http://127.0.0.1:1",WORKLOOM_TOKEN:""}});
  expect(result.error).toBeUndefined();
  return {dir,result};
}
const intro={shotId:"SC00",sceneType:"opening",duration:6,scene:"无人山脊空镜"};

it("reports the actual field policy in the dry-run output, JSON and Markdown in a mixed file",()=>{
  const {dir,result}=run({shots:[intro,{...intro,shotId:"B",fieldSchema:v2},
    {...intro,shotId:"C",sceneType:"content",fieldSchemaVersion:v2}]});
  expect(result.status,result.stderr).toBe(0);
  expect(result.stdout).toContain(v1+" 片头25");
  expect(result.stdout).toContain(v2+" 片头30");
  expect(result.stdout).toContain(v2+" 内容25");
  const json=JSON.parse(readFileSync(join(dir,"render-summary.json"),"utf8"));
  expect(json.productionQualified).toBe(false);
  expect(json.shots).toMatchObject([{spec:{fieldSchema:v1,fieldCount:25}},
    {spec:{fieldSchema:v2,fieldCount:30}},{spec:{fieldSchema:v2,fieldCount:25}}]);
  const report=readFileSync(join(dir,"render-spec-report.md"),"utf8");
  for(const part of ["SC00 | v1 | 片头(25)","B | v2 | 片头(30)","C | v2 | 内容(25)"])expect(report).toContain(part);
  expect(report).not.toContain("25 字段内容镜 / 30 字段片头");
},20000);

it.each([
  [{fieldSchema:v2,shots:[{...intro,fieldSchema:v1}]},"PREVIEW_SCHEMA_CONFLICT"],
  [{fieldSchema:"unrecognized",shots:[intro]},"PREVIEW_SCHEMA_INVALID"],
])("rejects an ambiguous or unknown schema (%s)",(fixture,code)=>{
  const {result}=run(fixture);
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(code);
},20000);
