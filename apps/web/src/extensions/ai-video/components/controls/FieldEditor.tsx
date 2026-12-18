import { useState } from "react";
import {
  CONTROL_FIELDS, OPENING_CONTROLS, precision, setField, textForScope,
  type Scope, type ShotControlPlan, type ControlShot, type resolveControls,
} from "./model";

type Resolution = ReturnType<typeof resolveControls>["shots"][number];
const modes = {direct:"创作", inherit:"可继承", derive:"按要求组装"};
const basics = new Set(["scene","character","action","dialogue"]);
const sources: Record<string,string> = {
  constraint:"交付规格由项目与服务核定，须在原项目修改。",
  portraits:"定妆照由授权档案绑定，禁止在工作稿填写素材地址。",
};
const destinations: Record<string,string> = {
  constraint:"请求参数与交付核对", portraits:"参考图与授权核对", dialogue:"台词与声轨",
  timeline:"镜内节拍与剪辑", transition:"落幅与后期剪辑", audio:"声音与混音",
  negative:"生成禁项与适用范围", depth_of_field:"焦点目标，实际清晰范围待验",
};
const scopes: [Scope,string][] = [["shot","本镜"],["scene","同场景"],["project","项目"]];

export function FieldEditor({plan, index, current, previous, commit, basic}:{
  plan:ShotControlPlan; index:number; current?:Resolution; previous?:Resolution;
  commit:(next:ShotControlPlan)=>void; basic:()=>void;
}) {
  const [scope,setScope]=useState<Scope>("shot");
  const [filter,setFilter]=useState("");
  const shot=plan.shots[index]!;
  const fields=shot.opening?[...CONTROL_FIELDS,...OPENING_CONTROLS]:CONTROL_FIELDS;
  const locks=shot.locked ?? [];
  const change=(patch:Partial<ControlShot>)=>commit({...plan,shots:plan.shots.map((s,i)=>i===index?{...s,...patch}:s)});
  const target=scope==="scene" && !shot.sceneId ? "shot" : scope;
  const rows=fields.map((field,i)=>({...field,number:String(i+1).padStart(2,"0")}))
    .filter(f=>[f.key,f.label,f.number].some(str=>str.includes(filter.trim())));
  return <section aria-label="逐项精调">
    <div className="sc-line"><h3>逐项精调 · {fields.length}</h3>
      <label className="sc-search"><input type="search" value={filter} placeholder="编号或名称" aria-label="筛选字段" onChange={e=>setFilter(e.target.value)}/></label>
    </div>
    <div className="sc-pills">
      {scopes.map(([k,label])=><button key={k} type="button" disabled={k==="scene" && !shot.sceneId}
        aria-pressed={target===k} onClick={()=>setScope(k)}>{label}</button>)}
    </div>
    <p>{target==="project"?"编辑项目共享值。场景与单镜可另有要求，禁项逐级合并。":
      target==="scene"?"用于场景 "+shot.sceneId+"，保留单镜覆盖。":"展开可查看来源并锁定本镜的有效值。解锁需先保留原值单独保存。"}
      {!shot.sceneId && " 在简卡填写场景编号可启用同场继承。"}</p>
    {!rows.length && <p className="sc-empty">没有匹配字段，请更换关键词。</p>}
    {rows.map(({key:k,label,mode,number})=>{
      const locked=locks.includes(k);
      const local=textForScope(shot,k,target,plan);
      const value=current?.fields[k];
      const old=previous?.fields[k];
      const disabledReason=sources[k] ?? (basics.has(k) ? "该项从基础简卡读取。" :
        k==="timeline" && shot.events?.length ? "本镜时间轴已由镜内事件决定。" :
        !shot.cast && target==="shot" && ["costume","makeup"].includes(k) ? "无人镜不需要人物妆造。" : "");
      const reset=()=>commit(setField(plan,index,target,k));
      const source=current?.sources[k] ?? (sources[k]?"正式来源":"待补充");
      return <details key={k} className="sc-field">
        <summary><span className="sc-n">{number}</span><b>{label}</b>
          <span className="sc-source">{locked?"已锁定 · ":""}{source}</span></summary>
        <div className="sc-body">
          <p>{modes[mode]} · 预定去向为{destinations[k] ?? "镜头提示词"}。</p>
          <p><b>当前值　</b>{value ?? (current ? "等待已审来源或创作补充" : "请先补齐简卡和事件")}</p>
          {old && old!==value && <p><b>原版本　</b>{old}</p>}
          {disabledReason ? <p>{disabledReason} {basics.has(k) && <button type="button" onClick={basic}>去简卡</button>}</p> :
            <label>{scopes.find(([id])=>target===id)?.[1]} · {label}
              <textarea rows={2} disabled={target==="shot"&&locked} value={local ?? ""}
                placeholder="填写本层要求，或选择恢复继承"
                onChange={e=>commit(setField(plan,index,target,k,e.target.value))}/>
            </label>}
          <div className="sc-line">
            <button type="button" disabled={target!=="shot" || (!locked && !value)} aria-pressed={locked}
              onClick={()=>change({locked:locked?locks.filter(x=>x!==k):[...locks,k]})}>{locked?"解除锁定":"锁定本镜"}</button>
            {!basics.has(k) && !sources[k] && <button type="button" disabled={local==null || (target==="shot"&&locked)}
              onClick={reset}>{target==="project"?"清除共享值":"恢复继承"}</button>}
          </div>
        </div>
      </details>;
    })}
  </section>;
}

export function ShotCard({shot, index, change}:{
  shot:ControlShot; index:number; change:(patch:Partial<ControlShot>)=>void;
}) {
  const lock=(key:string)=>shot.locked?.includes(key) ?? false;
  const speech=shot.speech ?? (shot.line===null?"none":shot.cast?"sync":"voiceover");
  return <section aria-label="基础简卡">
    <div className="sc-line"><h3>基础简卡</h3>
      {(index===0 || shot.opening) && <label className="sc-check">
        <input type="checkbox" checked={!!shot.opening} onChange={e=>change({opening:e.target.checked})}/>独立片头</label>}
    </div>
    <div className="sc-form">
      <label>镜号<input value={shot.shotId} placeholder="与正式分镜保持一致"
        disabled={!!shot.locked?.length || shot.events?.some(e=>!!e.locked?.length)} onChange={e=>change({shotId:e.target.value})}/></label>
      <label>镜长（秒）<input type="number" min="1" step="1" max="7200" placeholder="输入计划时长"
        disabled={lock("timeline")} value={shot.duration || ""} onChange={e=>change({duration:Number(e.target.value)})}/></label>
      <label>场景编号<input value={shot.sceneId ?? ""} placeholder="同场景共享，例如 林坡" onChange={e=>change({sceneId:e.target.value || undefined})}/></label>
      <label>人物出镜<select value={String(shot.cast)} disabled={lock("character") || lock("portraits")}
        onChange={e=>change({cast:e.target.value==="true", speech})}><option value="false">无人物出镜</option><option value="true">有人物出镜</option></select></label>
      <label className="sc-span">画面主体<input value={shot.subject} disabled={lock("character")} placeholder="主体、数量、外观" onChange={e=>change({subject:e.target.value})}/></label>
      <label className="sc-span">场景<input value={shot.scene} disabled={lock("scene")} placeholder="地点、时段与空间关系" onChange={e=>change({scene:e.target.value})}/></label>
      <label className="sc-span">动作<textarea value={shot.action} rows={2} disabled={lock("action")} placeholder="按发生顺序写清动作与结果" onChange={e=>change({action:e.target.value})}/></label>
      <label>声源<select disabled={lock("dialogue")} value={speech} onChange={e=>{
        const next=e.target.value as ControlShot["speech"];
        change(next==="none"?{speech:next,line:null,voice:undefined}:{speech:next,line:shot.line ?? ""});
      }}><option value="voiceover">画外旁白</option><option value="sync">同期对白</option><option value="none">明确无台词</option></select></label>
      <label>声音要求<input disabled={lock("audio") || speech==="none"} value={shot.voice ?? ""}
        placeholder="语言、音色与语气" onChange={e=>change({voice:e.target.value || undefined})}/></label>
      {speech!=="none" && <label className="sc-span">台词原文<input value={shot.line ?? ""} disabled={lock("dialogue")}
        placeholder="逐字录入，静默镜请选择无台词" onChange={e=>change({line:e.target.value})}/></label>}
    </div>
    <details className="sc-box"><summary>摄影与声音 · 六项补充</summary>
      <div className="sc-form">{precision.map(([k,title,key,hint])=>{
        const overwritten=shot.overrides?.[key]!==undefined;
        return <label key={k}>{title}{overwritten && " · 已有覆盖，去逐项精调修改"}
          <input disabled={overwritten || lock(key)} value={shot[k] ?? ""} placeholder={hint}
          onChange={e=>change({[k]:e.target.value || undefined})}/></label>;
      })}</div>
    </details>
  </section>;
}
