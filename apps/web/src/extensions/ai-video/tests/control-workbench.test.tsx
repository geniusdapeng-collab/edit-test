// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { canonical, controlImpact, controlLockIssues, emptyPlan, fieldLabel, newShot, precision, readPlan, resolveControls,
  setField, textForScope, eventDetails, type ShotControlPlan } from "../components/controls/model";

const api=vi.hoisted(()=>({read:vi.fn(),save:vi.fn(),shots:vi.fn(),list:vi.fn(),script:vi.fn(),saveScript:vi.fn(),approve:vi.fn(),
  write:true,ready:"ready",identity:"workspace:operator"}));
vi.mock("../../../lib/trpc",()=>({ensureDemoLogin:async()=>true,trpc:{video:{cms:{
  controlPlan:{query:api.read},saveControlPlan:{mutate:api.save},listScripts:{query:api.list},
  getScript:{query:api.script},saveScriptVersion:{mutate:api.saveScript},approveScript:{mutate:api.approve}
},production:{shots:{query:api.shots}}}}}));
vi.mock("../../../shell/NavigationAccess",()=>({useNavigationAccess:()=>({
  identityKey:api.identity,status:api.ready,canAction:(key:string)=>api.write && key==="workspace.write"})}));
vi.mock("../../../shell/Bridge",()=>({Bridge:({children}:Record<string,ReactNode>)=><>{children}</>}));
vi.mock("../../../components/hud",()=>({BannerAlert:({children}:{children:ReactNode})=><p role="alert">{children}</p>,
  Skeleton:()=>null,EmptyState:()=>null}));
import Assets from "../pages/Assets";

const base={subject:"嫩芽",cast:false,scene:"山坡",action:"叶片抬起",line:null};
const plan:ShotControlPlan={version:1,defaults:{lighting:"早晨"},scenes:{坡:{lighting:"逆光"}},shots:[
  {...base,shotId:"S01",duration:6,sceneId:"坡"},
  {...base,shotId:"S02",duration:4,sceneId:"坡",events:[{id:"E1",action:"露珠滑落",start:1,end:3,protectCut:true}]},
]};
const digest="a".repeat(64);
const saved={version:2,plan,digest};
const script={id:"s-v1",script_key:"s",version:1,status:"draft",project_id:"P",shot_id:"S01",md:"原稿",fields:{action:"抬起"},char_check:{}};
const address="/ai-video/assets?project=P&tab=controls";
let host:HTMLDivElement;
let root:Root;
beforeEach(()=>{
  Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
  host=document.createElement("div");
  document.body.append(host);
  root=createRoot(host);
  vi.resetAllMocks();
  api.ready="ready";api.write=true;api.identity="workspace:operator";
  api.read.mockResolvedValue(saved);
  api.save.mockImplementation(async({expectedVersion,plan})=>({version:expectedVersion+1,plan,digest:"b".repeat(64)}));
  api.list.mockResolvedValue([script]);api.script.mockResolvedValue(script);
});
afterEach(async()=>{await act(async()=>root.unmount());host.remove();});
async function open(path=address){
  await act(async()=>root.render(<MemoryRouter initialEntries={[path]}><Assets/></MemoryRouter>));
}
const button=(text:string)=>[...host.querySelectorAll("button")].find(b=>b.textContent?.includes(text))!;
const input=(text:string)=>[...host.querySelectorAll("label")].find(b=>b.textContent?.startsWith(text))!
  .querySelector<HTMLInputElement|HTMLTextAreaElement>("input,textarea")!;
const click=async(text:string)=>act(async()=>button(text).click());
async function fill(node:HTMLInputElement|HTMLTextAreaElement,value:string){
  await act(async()=>{
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(node),"value")!.set!.call(node,value);
    node.dispatchEvent(new Event("input",{bubbles:true}));
  });
}

it("keeps five authored choices distinct from six optional choices and supplies only missing durations",()=>{
  const clip=readPlan(JSON.stringify({shots:[base,{...base,duration:4}]}),{duration:10,min:4,max:9});
  expect(clip.shots).toEqual([{...base,shotId:"S01",duration:6},{...base,shotId:"S02",duration:4}]);
  for(const [name,,key] of precision){
    const modified=setField(clip,0,"shot",key,"仅限本镜");
    expect(textForScope(modified.shots[0]!,key,"shot",modified)).toBe("仅限本镜");
    expect(modified.shots[0]![name]).toBe("仅限本镜");
    expect(modified.shots[1]).toBe(clip.shots[1]);
    expect(fieldLabel(key)).not.toBe(key);
  }
  expect(()=>readPlan(JSON.stringify({shots:[base,base]}),{duration:7,min:4,max:9})).toThrow("TIMING_UNSAT");
  expect(newShot([clip.shots[0]!,{...base,shotId:"S03",duration:4}]).shotId).toBe("S02");
});

it("rejects authority, unknown fields, duplicate IDs, malformed/oversize scope, references and invalid locked histories",()=>{
  for(const invalid of [{...plan,approved:true},{...plan,defaults:{portraits:"fake"}},{...plan,shots:[...plan.shots,...plan.shots]},
    {...plan,shots:[{...plan.shots[0],subject:"【注入】"}]},{...plan,shots:[{...plan.shots[0],subject:"https://fixture.invalid/a"}]},
    {...plan,shots:[{...plan.shots[0],extra:"new"}]},{...plan,shots:[]},{...plan,defaults:{lighting:""}}]){
    expect(()=>readPlan(JSON.stringify(invalid))).toThrow();
  }
  expect(()=>readPlan('{"__proto__":{}}')).toThrow("非法属性");
  expect(()=>readPlan(" ".repeat(1000001))).toThrow("100 万");
  expect(()=>setField(emptyPlan(),0,"scene","lighting","白天")).toThrow("场景编号");
  expect(resolveControls(emptyPlan()).issues.length).toBeGreaterThan(0);
  const before={...plan,shots:[{...plan.shots[0]!,locked:["lighting"]}]};
  expect(controlLockIssues(before,setField(before,0,"project","lighting","不影响有同场设定的镜头"))).toEqual([]);
  expect(controlLockIssues(before,setField(before,0,"scene","lighting","改变锁定值"))[0]?.code).toBe("LOCKED_FIELD");
});

it("keeps scene, project, shot and local resets independent",()=>{
  const shot=setField(plan,0,"shot","lighting","反射补光");
  const scene=setField(shot,0,"scene","lighting","暮色");
  expect(resolveControls(scene).shots.map(s=>s.fields.lighting)).toEqual(["反射补光","暮色"]);
  const reset=setField(scene,0,"shot","lighting");
  expect(resolveControls(reset).shots.map(s=>s.fields.lighting)).toEqual(["暮色","暮色"]);
  expect(new Set(controlImpact(plan,reset))).toEqual(new Set(["S01","S02"]));
  expect(canonical(plan)).toBe(canonical({...plan,shots:plan.shots.map(s=>({...s,subject:"  "+s.subject}))}));
  expect(canonical(plan)).not.toBe(canonical({...plan,shots:[...plan.shots].reverse()}));
});

it("selects the exact shot, opens 25 or 30 fields and keeps invalid drafts away from persistence",async()=>{
  await open(address+"&shot=S02");
  expect(host.textContent).toContain("本镜 3 秒前不可切出");
  await click("逐项精调");
  expect(host.querySelectorAll("details.sc-field")).toHaveLength(25);
  await click("S01");await click("简卡");
  await act(async()=>input("独立片头").click());
  await click("逐项精调");
  expect(host.querySelectorAll("details.sc-field")).toHaveLength(30);
  await click("添加镜头");
  expect(button("保存新版本").disabled).toBe(true);
  await click("保存新版本");
  expect(api.save).not.toHaveBeenCalled();
  await click("删除");await click("确认移除");await click("保存新版本");
  expect(api.save).toHaveBeenCalledExactlyOnceWith({projectId:"P",expectedVersion:2,plan:expect.any(Object)});
  expect(host.textContent).toContain("第 3 版已保存");
  expect(host.querySelector("pre")?.textContent).toContain('"controlVersion": 3');
});

it("keeps a history restore in the local draft and appends only after a separate save",async()=>{
  api.read.mockResolvedValueOnce(saved).mockResolvedValueOnce({version:1,digest,plan:{...plan,defaults:{}}});
  await open();
  await fill(input("历史版号"),"1");
  await click("查看历史");
  expect(api.read).toHaveBeenLastCalledWith({projectId:"P",version:1});
  await click("恢复为草稿");
  expect(api.save).not.toHaveBeenCalled();
  await click("保存新版本");
  expect(api.save).toHaveBeenCalledExactlyOnceWith({projectId:"P",expectedVersion:2,plan:{...plan,defaults:{}}});
});

it("writes and independently locks fourteen optional event choices, including both hands",async()=>{
  const pass:ShotControlPlan={version:1,shots:[{...base,shotId:"S01",cast:true,subject:"甲乙",duration:6,
    events:[{id:"E1",start:1,end:3,kind:"handoff",object:"杯子",actor:"甲",action:"递出茶杯"}]}]};
  api.read.mockResolvedValueOnce({...saved,plan:pass});
  await open();
  await click("镜内事件");
  const detail=(label:string)=>host.querySelector<HTMLInputElement>('[aria-label="'+label+'"]')!;
  expect(detail("接物手").disabled).toBe(true);
  await fill(input("接收者"),"乙");
  expect(detail("接物手").disabled).toBe(false);
  expect(eventDetails).toHaveLength(14);
  for (const [key,title,hint] of eventDetails) {
    const node=detail(title),lock=detail("锁定"+title);
    expect(lock.disabled).toBe(true);
    if (key==="actorHand"||key==="recipientHand") {
      expect(Array.from(node.querySelectorAll("option"),o=>o.value)).toEqual(["","左手","右手","双手"]);
      await act(async()=>{
        node.value=key==="actorHand"?"右手":"左手";
        node.dispatchEvent(new Event("change",{bubbles:true}));
      });
    } else await fill(node,hint);
    expect(lock.disabled).toBe(false);
    await act(async()=>lock.click());
    expect(node.disabled).toBe(true);
    expect(fieldLabel("events.E1."+key)).toContain(title);
  }
  expect(input("施动者").disabled).toBe(true);
  expect(input("接收者").disabled).toBe(true);
  await click("保存新版本");
  expect(api.save).toHaveBeenCalledTimes(1);
  const data=api.save.mock.calls[0]![0].plan;
  const event=data.shots[0].events[0];
  expect(event.locked).toEqual(eventDetails.map(([key])=>key));
  expect(event).toMatchObject({actorHand:"右手",recipientHand:"左手"});
  expect(canonical(readPlan(JSON.stringify(data)))).toBe(canonical(data));
  for (const [key] of eventDetails) {
    const changed=structuredClone(data);
    changed.shots[0].events[0][key]=key.endsWith("Hand")?"双手":"改写";
    expect(controlLockIssues(data,changed).map(i=>i.field)).toEqual(["events.E1."+key]);
  }
});

it("blocks a discontinuous actor state, missing actor and unsupported hand until repaired",async()=>{
  const sequence:ShotControlPlan={version:1,shots:plan.shots.map((s,i)=>({...s,cast:true,subject:"甲",events:[
    {id:"E1",start:0,end:1,kind:"hold",object:"杯子",actor:"甲",actorHand:"右手",action:"拿杯",
      ...(i?{enterState:"面朝东"}:{exitState:"面朝东"})}]}))};
  api.read.mockResolvedValueOnce({...saved,plan:sequence});
  await open(address+"&shot=S02");
  await click("镜内事件");
  const state=host.querySelector<HTMLInputElement>('[aria-label="人物入镜状态"]')!;
  await fill(state,"面朝西");
  expect(button("保存新版本").disabled).toBe(true);
  expect(host.textContent).toContain("入镜状态不同");
  await fill(state,"面朝东");
  await fill(input("施动者"),"");
  expect(button("保存新版本").disabled).toBe(true);
  await fill(input("施动者"),"甲");
  await fill(input("动作与结果"),"举杯");
  expect(button("保存新版本").disabled).toBe(false);
  expect(()=>readPlan(JSON.stringify(sequence).replace("右手","单手"))).toThrow("计划格式");
});

it("recovers a lost response by reading the current version and never retries a save automatically",async()=>{
  api.save.mockRejectedValue(new Error("连接中断"));
  await open();
  await fill(input("画面主体"),"果实");
  await click("保存新版本");
  expect(host.textContent).toContain("保存结果需核对");
  expect(button("保存新版本").disabled).toBe(true);
  api.read.mockResolvedValueOnce({version:3,plan:api.save.mock.calls[0]![0].plan,digest});
  await click("核对服务版本");
  expect(host.textContent).toContain("未重复保存");
  expect(api.save).toHaveBeenCalledTimes(1);
});

it("retains local edits after a concurrent change, requiring a deliberate replacement",async()=>{
  api.save.mockRejectedValue(new Error("STALE_REVISION"));
  await open();
  await fill(input("画面主体"),"本地修改");await click("保存新版本");
  api.read.mockResolvedValueOnce({version:3,plan,digest});
  await click("核对服务版本");
  expect(input("画面主体").value).toBe("本地修改");
  expect(host.textContent).toContain("服务已有第 3 版");
  await click("放弃本地修改");
  expect(input("画面主体").value).toBe("嫩芽");
  expect(api.save).toHaveBeenCalledTimes(1);
});

it("hides the plan while scope cannot be verified and never saves as a viewer",async()=>{
  api.ready="loading";await open();expect(api.read).not.toHaveBeenCalled();
  api.ready="ready";api.write=false;await open();
  expect(host.textContent).toContain("只读模式");
  expect(input("画面主体").matches(":disabled")).toBe(true);
  expect(button("添加镜头").disabled).toBe(true);
  await click("保存新版本");expect(api.save).not.toHaveBeenCalled();
  api.ready="error";await open();expect(host.textContent).not.toContain("嫩芽");
});

it("shows a retry on read failure and distinguishes a stale deep link from an exact selection",async()=>{
  api.read.mockRejectedValueOnce(new Error("没有权限"));await open(address+"&shot=stale");
  expect(host.textContent).toContain("没有权限");
  await click("重新读取");
  expect(host.textContent).toContain("当前计划没有镜头 stale");
  expect(api.save).not.toHaveBeenCalled();
});

it("blocks approval and handoff after manual MD changes, showing the service comparison separately",async()=>{
  const changed={...script,id:"s-v2",version:2,parent_version:1,md:"修改",fields:{},char_check:{requiresRecompile:true}};
  api.saveScript.mockResolvedValue(changed);
  api.list.mockResolvedValueOnce([script]).mockResolvedValue([script,changed]);
  api.shots.mockResolvedValue({projectId:"P",sourceStageRunId:"g",sourceAttempt:2,shots:[
    {shotId:"S01",durationSec:6,prompt:"原稿",fields:script.fields,promptSha256:digest}]});
  await open("/ai-video/assets?project=P");
  await fill(host.querySelector("textarea")!,"修改");
  expect(button("审核工作稿").disabled).toBe(true);
  await click("保存为新版本");
  expect(api.saveScript).toHaveBeenCalledExactlyOnceWith({scriptKey:"s",expectedVersion:1,md:"修改",diffSummary:"工作台手工编辑"});
  expect(button("审核工作稿").disabled).toBe(true);
  expect(button("在生成工作室打开当前镜头").disabled).toBe(true);
  await click("对照正式镜头");expect(host.textContent).toContain("正文有差异");
  expect(api.approve).not.toHaveBeenCalled();
  api.shots.mockResolvedValueOnce({projectId:"other",shots:[]});
  await click("刷新正式镜头");expect(host.textContent).toContain("未找到项目内唯一对应");
});
