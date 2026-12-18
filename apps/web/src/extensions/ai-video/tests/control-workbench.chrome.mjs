/** Offline UI regression. Build the actual shell, navigation, Assets and controls.
 * Fixtures replace server responses, identity and unrelated screens only. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium } from "@playwright/test";
import tailwind from "@tailwindcss/vite";
import { build } from "vite";

const web = resolve(import.meta.dirname, "../../../..");
const src = join(web, "src");
const read = file => readFileSync(join(src, file), "utf8");
const out = process.argv[2] ? resolve(process.argv[2]) : mkdtempSync(join(tmpdir(),"control-images-"));
if (process.argv[2]) mkdirSync(out,{ mode:0o700 });
const temp = mkdtempSync(join(tmpdir(),"control-bundle-"));
const fixture = {
  version:1, defaults:{ camera_movement:"固定机位", lighting:"晨光从左后方照入" }, scenes:{ 林坡:{ lighting:"右侧透过枝叶的散射光" } },
  shots:[{ shotId:"S01", duration:5, subject:"山脊与薄雾", cast:false, scene:"山顶", action:"雾气移向右侧", line:null },
    {shotId:"S02",duration:6,subject:"一只黑褐山羊",cast:false,sceneId:"林坡",scene:"山坡林缘，清晨",
      action:"山羊仰头咬住嫩叶，松口后枝梢轻轻弹回。",line:"山里的一天开始了。",voice:"普通话女声，轻缓",locked:["scene"],
      events:[{id:"E01",start:1.2,end:2.9,kind:"contact",object:"枝梢",focus:"羊嘴和叶尖",action:"咬住嫩叶"},
        {id:"E02",start:3.6,end:3.9,after:"E01",kind:"release",object:"枝梢",action:"松口",sound:"枝叶摩擦声"},
        {id:"E03",start:3.9,end:4.2,after:"E02",kind:"rebound",object:"枝梢",action:"轻轻弹回",protectCut:true,locked:["order"]}]},
    {shotId:"S03",duration:4,subject:"远处的村落",cast:false,scene:"山脚",action:"清烟升起",line:null}],
};

async function bundle() {
  const api = `
    let data={version:2,plan:${JSON.stringify(fixture)},digest:"a".repeat(64)};
    export const ensureDemoLogin=async()=>true;
    export const trpc={video:{cms:{
      controlPlan:{query:async ({version})=>version===1?{version:1,plan:{...data.plan,defaults:{}}}:data},
      saveControlPlan:{mutate:async ({expectedVersion,plan})=>{
        if(expectedVersion!==data.version)throw Error('conflict');
        data={version:expectedVersion+1,plan,digest:"b".repeat(64)};return data;
      }}
    },production:{shots:{query:async({projectId})=>({projectId,sourceStageRunId:"fixture",sourceAttempt:1,
      shots:[{shotId:"S02",durationSec:6,prompt:"右侧透过枝叶的散射光",promptSha256:"e".repeat(64),
        fields:{lighting:"右侧透过枝叶的散射光"}}]})}}}};
  `;
  const shell = read("App.tsx");
  const layout = shell.slice(shell.indexOf("<div data-workloom-client="),shell.indexOf("<NavigationAccessBoundary pathname="))
    .replace(/^.*<(LoomMate|StarRing).*$/gm,"");
  assert.ok(layout.includes("<SideNav") && layout.includes("wl-page-host"));
  const main = read("main.tsx").replace(/import App.*\n|import \{ BackendGate .*\n/g,"")
    .replace("<BackendGate>","").replace("</BackendGate>","").replace("<App />","<Subject />");
  const entry = main + `
    import { SideNav } from "./shell/SideNav";
    import { useAskRailPadding } from "./lib/useAskRail";
    import AssetsOrStudio from "./extensions/ai-video/pages/AssetsOrStudio";
    function Subject() {
      const bare=false,railW=useAskRailPadding();
      return (${layout}<AssetsOrStudio /></div></div>);
    }`;
  const result = await build({root:web,configFile:false,envFile:false,publicDir:false,cacheDir:join(temp,"cache"),logLevel:"error",
    plugins:[{name:"local-control-test",enforce:"pre",load(id) {
      if(id===join(src,"main.tsx"))return entry;
      if(id===join(src,"lib/trpc.ts"))return api;
      if(id===join(src,"shell/NavigationAccess.tsx"))return `export const useNavigationAccess=()=>({
        entries:[{capabilityId:"ai-video.assets",title:"片库",route:"/ai-video/assets",group:"operations",icon:"play",order:1}],
        identityKey:"fixture",status:"ready",canAction:()=>true })`;
      if(/extensions\/ai-video\/pages\/(Delivery|Studio)\.tsx$/u.test(id))return "export default function Other(){return null}";
      if(id===join(src,"shell/Bridge.tsx")) return "export const Bridge=({children})=>children";
    }},tailwind()],
    build:{write:false,outDir:join(temp,"out"),cssCodeSplit:false,rollupOptions:{input:join(src,"main.tsx")}}});
  const files = new Map(result.output.map(o=>["/"+o.fileName,o]));
  const css = result.output.filter(o=>o.fileName.endsWith(".css")).map(o=>'<link href="/'+o.fileName+'" rel="stylesheet">').join("");
  const js = result.output.find(o=>o.isEntry).fileName;
  const html = `<!doctype html><html lang="zh-CN" data-wl-theme="dark"><head><meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">${css}</head>
    <body><div id="root"></div><script type="module" src="/${js}"></script></body></html>`;
  return {files,html};
}

const report={checks:[],errors:[],blockedRequests:[]};
let browser;
try {
  process.chdir(web);
  const {files,html}=await bundle();
  const raw=join(temp,"source.mp4");
  execFileSync(process.env.WL_FFMPEG||"ffmpeg",["-nostdin","-v","error","-f","lavfi","-i",
    "smptebars=size=640x360:rate=24:d=6","-c:v","libx264","-pix_fmt","yuv420p",raw]);
  const sha=createHash("sha256").update(readFileSync(raw)).digest("hex");
  const clock={planSha256:"a".repeat(64),mediaClock:{fps:24,finalSha256:"f".repeat(64),finalFrames:360,introFrames:0,shots:
    fixture.shots.map(({shotId,duration},i)=>({shotId,mediaSha256:i===1?sha:"c".repeat(64),sourceSeconds:duration,
      hasAudio:false,startFrame:[0,120,264][i],endFrame:[120,264,360][i],overlapFrames:0}))}};
  browser=await chromium.launch({ channel:"chrome", headless:false, args:["--disable-background-networking","--disable-sync"] });
  report.browser=browser.version();
  for(const [width,height] of [[390,844],[1440,900],[320,568],[821,980],[1920,1080]]){
    const ctx=await browser.newContext({viewport:{width,height},deviceScaleFactor:1,locale:"zh-CN",offline:true,serviceWorkers:"block"});
    await ctx.route("**/*",route=>{
      const url=new URL(route.request().url());
      if(url.origin==="https://fixture.invalid"){
        const file=files.get(url.pathname);
        if(url.pathname==="/ai-video/assets")return route.fulfill({contentType:"text/html",body:html});
        if(file)return route.fulfill({contentType:file.type==="chunk"?"text/javascript":"text/css",body:file.code??file.source});
      }
      report.blockedRequests.push(url.pathname);
      return route.abort();
    });
    const page=await ctx.newPage();
    page.on("pageerror",e=>report.errors.push(e.message));
    page.setDefaultTimeout(30000);
    const capture=async mode=>{
      await page.screenshot({path:join(out,width+"-"+mode+".png")});
      const overflow=await page.evaluate(()=>{
        const nodes=[document.documentElement,...document.querySelectorAll(".wl-page-host,.sc-work,.sc-layout,.sc-layout>*,.sc-form")];
        return Math.max(...nodes.map(n=>n.scrollWidth-n.clientWidth));
      });
      report.checks.push({width,height,mode,overflow});
      assert.equal(overflow,0);
    };
    const button=name=>page.getByRole("button",{name,exact:true});
    await page.goto("https://fixture.invalid/ai-video/assets?tab=controls&project=山林短片&shot=S02");
    await page.getByText("本镜 4.2 秒前不可切出").waitFor();
    await page.evaluate(()=>document.fonts.ready);
    await capture("card");
    await button("编译对照").click();
    await button("对照正式镜头").click();
    await page.getByText("字段逐项对照").click();
    await page.getByText("灯光 · 值相同").waitFor();
    await button("验片记录").click();
    await page.getByLabel("时间与摘要 JSON").setInputFiles({
      name:"stale.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify({...clock,planSha256:"b".repeat(64)}))});
    await page.getByText(/验片文件缺少当前计划摘要或版本内容不一致/).waitFor();
    await page.getByLabel("时间与摘要 JSON").setInputFiles({
      name:"clock.json",mimeType:"application/json",buffer:Buffer.from(JSON.stringify(clock))});
    await page.getByLabel("核对范围").selectOption("E03");
    await page.getByLabel("本地对照播放",{exact:false}).setInputFiles(raw);
    const video=page.locator("video");
    await video.waitFor();
    await video.evaluate(v=>v.readyState>=3||new Promise((resolve,reject)=>{
      v.addEventListener("canplay",resolve,{once:true});
      v.addEventListener("error",()=>reject(Error("fixture metadata")),{once:true});
    }));
    await video.evaluate(v=>new Promise((resolve,reject)=>{
      v.addEventListener("seeked",resolve,{once:true});
      v.addEventListener("error",()=>reject(Error("fixture seek")),{once:true});
      v.currentTime=3.9;
    }));
    await button("取播放位置作起点").click();
    await page.getByLabel("观察终点").fill("4.2");
    await page.getByLabel("画面判断").selectOption("fail");
    await page.getByLabel("声音判断").selectOption("na");
    await page.getByLabel("观察人").fill("本地离线测试");
    await page.getByLabel("所见与所听").fill("测试色条，没有真实动作。");
    await button("记录这段观察").click();
    await video.evaluate(e=>e.scrollIntoView({block:"center"}));
    await capture("review");
    const download=page.waitForEvent("download");
    await button("导出观察记录（1）").click();
    const path=await (await download).path();
    assert.deepEqual(JSON.parse(readFileSync(path,"utf8")),{version:1,observations:[{stage:"raw",shotId:"S02",eventId:"E03",
      mediaSha256:sha,start:3.9,end:4.2,visual:"fail",audio:"na",note:"测试色条，没有真实动作。",reviewer:"本地离线测试"}]});
    await button("成片").click();
    await page.getByLabel("本地对照播放",{exact:false}).setInputFiles(raw);
    await page.getByText(/文件摘要与当前时间窗不一致/).waitFor();
    await button("逐项精调").click();
    assert.equal(await page.locator("details.sc-field").count(),25);
    await page.getByLabel("筛选字段").fill("灯光");
    await page.locator("summary").filter({hasText:"灯光"}).click();
    const text=page.getByLabel("本镜 · 灯光");
    await text.fill("保留背光，提亮枝梢");
    await text.evaluate(e=>e.scrollIntoView({block:"center"}));
    await capture("override");
    await button("锁定本镜").click();
    assert.ok(await text.isDisabled());
    await button("镜内事件").click();
    const event=page.getByRole("group",{name:"事件 E03"});
    await event.getByText("事件锁定",{exact:false}).click();
    await event.getByLabel("起止秒数").check();
    assert.ok(await event.getByLabel("结束秒数").isDisabled());
    await event.evaluate(e=>e.scrollIntoView({block:"start"}));
    await capture("event");
    await event.getByText("事件详情",{exact:false}).click();
    const lens=event.getByLabel("镜头焦距",{exact:true});
    await lens.fill("85 mm，压缩背景");
    await event.getByLabel("光圈",{exact:true}).fill("f/2.8，枝梢清楚");
    await event.getByLabel("运动轨迹",{exact:true}).fill("沿枝梢向右轻移");
    await event.getByLabel("运镜速度",{exact:true}).fill("逐渐减速");
    await event.getByLabel("落幅",{exact:true}).fill("停在枝梢特写");
    await event.getByLabel("锁定镜头焦距",{exact:true}).check();
    assert.ok(await lens.isDisabled());
    assert.ok(await event.getByLabel("接物手",{exact:true}).isDisabled());
    assert.ok(await event.getByLabel("人物入镜状态",{exact:true}).isDisabled());
    await event.getByText("摄影与用光",{exact:true}).evaluate(e=>e.scrollIntoView({block:"start"}));
    await capture("details");
    await button("保存新版本").click();
    await page.getByText(/第 3 版已保存/).waitFor();
    await page.getByText("查看或恢复历史版本").click();
    await page.getByLabel(/历史版号/).fill("1");
    await button("查看历史").click();
    await button("恢复为草稿").click();
    await page.getByText(/第 1 版载入本地/).waitFor();
    await button("撤销").click();
    assert.ok(await button("保存新版本").isDisabled());
    await ctx.close();
    console.log(width,"passed");
  }
  assert.deepEqual(report.errors,[]);
  assert.deepEqual(report.blockedRequests,[]);
} finally {
  await browser?.close();
  writeFileSync(join(out,"measurements.json"),JSON.stringify(report,null,2)+"\n");
  rmSync(temp,{recursive:true});
  console.log("Results",out);
}
