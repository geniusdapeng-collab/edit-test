import { Fragment } from "react";
import { eventDetails, handChoices, nextId, type ControlShot, type ControlEvent } from "./model";

const kinds = {other:"动作", approach:"接近", contact:"接触", hold:"持有", release:"分离", rebound:"回弹", handoff:"交接"};
const protections = {
  order:"相对顺序",window:"起止秒数",action:"动作",object:"物件与双方",focus:"焦点",
  camera:"机位",sound:"动作声",visible:"可见条件",protectCut:"切点保护",
};
type Lock=NonNullable<ControlEvent["locked"]>[number];
const tracks = [
  ["object", "物件编号", "跨镜使用同一编号"],
  ["actor", "施动者", "例如 甲"],
  ["recipient", "接收者", "交接时填写"],
  ["focus", "焦点", "移到枝梢"],
  ["camera", "机位运动", "跟随至此停止"],
  ["sound", "动作声", "叶片摩擦声"],
  ["visible", "可见条件", "接触处不得被遮挡"],
] as const;

export default function EventEditor({shot, change}: {shot:ControlShot; change:(patch:Partial<ControlShot>)=>void}) {
  const events = shot.events ?? [];
  const replace = (index: number, patch: Partial<ControlEvent>) =>
    change({events:events.map((event,i)=>i===index?{...event,...patch}:event)});
  function append() {
    const start = events.at(-1)?.end ?? 0;
    change({events:[...events,{ id:nextId("E",events.map(e=>e.id)), action:"", start,
      end:Math.min(shot.duration,start+1), kind:"other" }]});
  }
  return <section className="sc-events" aria-label="镜内事件">
    <div className="sc-line"><h3>镜内事件</h3><button type="button" disabled={events.length >= 64 || shot.duration <= 0}
      onClick={append}>＋ 添加事件</button></div>
    <p>起止时间相对本镜。多个事件可共用物件，焦点和机位可分别控制。</p>
    {!events.length && <p className="sc-empty">{shot.duration > 0 ? "尚无事件，时间轴将沿用整镜动作。" : "请先在简卡中填写本镜秒数。"}</p>}
    {events.map((event, i) => {
      const locked=event.locked ?? [];
      const has=(key:Lock)=>locked.includes(key);
      const lock=(key:Lock,on:boolean)=>replace(i,{locked:on?[...locked,key]:locked.filter(k=>k!==key)});
      const active=eventDetails.filter(([key])=>event[key]).length;
      const basicLocks=locked.filter(key=>Object.hasOwn(protections,key)).length;
      const holder=!!event.actor?.trim() && !!event.object?.trim() && ["contact","hold","handoff","release"].includes(event.kind??"");
      const exchange=holder && event.kind==="handoff" && !!event.recipient?.trim() && event.actor!==event.recipient;
      const handsLocked=has("actorHand")||has("recipientHand");
      const actorLocked=handsLocked||has("pose")||has("gaze")||has("enterState")||has("exitState");
      return <div key={event.id} className="sc-event" role="group" aria-label={"事件 " + event.id}>
      <div className="sc-line"><b>{event.id}　{event.start} – {event.end} 秒</b>
        <button type="button" disabled={!!locked.length} onClick={() => change({events:events.filter((_,j)=>j!==i)})}>移除事件</button>
      </div>
      <div className="sc-form">
        <label>动作类型<select disabled={has("action")} value={event.kind ?? "other"} onChange={e=>replace(i,{kind:e.target.value as ControlEvent["kind"]})}>
          {Object.entries(kinds).map(([k,v])=><option key={k} value={k}>{v}</option>)}
        </select></label>
        <label>在此事件之后<select disabled={has("order")} value={event.after ?? ""} onChange={e=>replace(i,{after:e.target.value || undefined})}>
          <option value="">仅按时间排序</option>
          {events.slice(0,i).map(e=><option key={e.id}>{e.id}</option>)}
          {event.after && !events.slice(0,i).some(e=>e.id===event.after) && <option value={event.after}>{event.after} 已不可用</option>}
        </select></label>
        <label>开始秒数<input type="number" disabled={has("window")} min="0" step="any" value={event.start}
          onChange={e=>replace(i,{start:Number(e.target.value)})}/></label>
        <label>结束秒数<input type="number" disabled={has("window")} min="0" step="any" max={shot.duration} value={event.end || ""}
          onChange={e=>replace(i,{end:Number(e.target.value)})}/></label>
        <label className="sc-span">动作与结果<input disabled={has("action")} value={event.action} placeholder="写清接触、松开或状态变化" onChange={e=>replace(i,{action:e.target.value})}/></label>
        {tracks.map(([key,title,hint])=><label key={key}>{title}<input value={event[key] ?? ""} placeholder={hint}
          disabled={has(key==="actor"||key==="recipient"?"object":key) || (key==="actor"&&actorLocked)
            || ((key==="object"||key==="recipient")&&handsLocked)} onChange={e=>replace(i,{[key]:e.target.value || undefined})}/></label>)}
        <label className="sc-check sc-span"><input type="checkbox" disabled={has("protectCut")} checked={!!event.protectCut}
          onChange={e=>replace(i,{protectCut:e.target.checked})}/>保留至事件结束后再切镜</label>
      </div>
      <details className="sc-field">
        <summary>事件详情 · 可选<span className="sc-source">已填 {active} / {eventDetails.length} · {locked.length - basicLocks} 项锁定</span></summary>
        <div className="sc-form">
          {eventDetails.map(([key,title,hint])=>{
            const hand=key==="actorHand"||key==="recipientHand";
            const needsActor=key==="enterState"||key==="exitState";
            const ready=hand?(key==="actorHand"?holder:exchange):!needsActor||!!event.actor?.trim();
            const value=event[key] ?? "";
            const changeValue=(text:string)=>replace(i,{[key]:text || undefined});
            return <Fragment key={key}>
              {key==="lens" && <div className="sc-span"><b>摄影与用光</b><p>焦距、光圈等数值表达拍摄意图，实际效果需在原片和成片中核验。</p></div>}
              {key==="pose" && <div className="sc-span"><b>表演与连续性</b><p>入镜和出镜状态须先填写施动者。同一人物下一镜的入镜状态要逐字匹配前一镜的出镜状态。</p></div>}
              {key==="actorHand" && <div className="sc-span"><b>物件交接</b><p>填写物件和施动者后，接触、持有、分离或交接可指定持物手。交接时填入另一位接收者，可指定接物手。</p></div>}
              <div>
              <div className="sc-line">
                <b>{title}</b>
                <label className="sc-check"><input type="checkbox" aria-label={"锁定"+title} checked={has(key)}
                  disabled={!value.trim()&&!has(key)} onChange={e=>lock(key,e.target.checked)}/>锁定</label>
              </div>
              {hand ? <select aria-label={title} value={value} disabled={has(key)||(!ready&&!value)} onChange={e=>changeValue(e.target.value)}>
                <option value="">未指定</option>
                {handChoices.map(option=><option key={option} disabled={!ready}>{option}</option>)}
              </select> : <input aria-label={title} value={value} placeholder={hint} maxLength={2400}
                disabled={has(key)||(!ready&&!value)} onChange={e=>changeValue(e.target.value)}/>}
              </div>
            </Fragment>;
          })}
        </div>
      </details>
      <details><summary>事件锁定 · {basicLocks} 项</summary>
        <p>相对顺序与绝对秒数可分别锁定。解锁后需先单独保存。</p>
        <div className="sc-form">{(Object.keys(protections) as (keyof typeof protections)[]).map(key=>
          <label className="sc-check" key={key}><input type="checkbox" checked={has(key)}
            onChange={e=>lock(key,e.target.checked)}/>{protections[key]}</label>)}</div>
      </details>
    </div>;})}
  </section>;
}
