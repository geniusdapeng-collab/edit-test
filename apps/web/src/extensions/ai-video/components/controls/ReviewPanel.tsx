import { useEffect, useRef, useState } from "react";
import { observationFile, reviewControlWindows } from "../../../../../../../packages/video-studio/src/control-observations";
import type { ShotControlPlan } from "./model";

type RecordFile = ReturnType<typeof observationFile.parse>;
type Item = RecordFile["observations"][number];
type Report = ReturnType<typeof reviewControlWindows>;
type Slot = Report["windows"][number];
const equal = (a:Slot|Item,b:Slot|Item) => a.stage===b.stage && a.shotId===b.shotId && a.eventId===b.eventId;
const stageLabel = {raw:"原片",final:"成片"};
const stateLabel = {pending:"待观察",reported:"已记录",obscured:"看不清或听不清",mismatch:"不符"};
const message = (e:unknown) => e instanceof Error ? e.message.slice(0,350) : "读取失败";
type Props = { plan:ShotControlPlan; version:number; digest:string|null; selected:number; active:boolean; filePrefix:string;
  unsaved:(dirty:boolean)=>void };

/** Imported measurements and reviewer notes stay in memory. Never grant approval. */
export default function ReviewPanel({plan,version,digest,selected,active,filePrefix,unsaved}:Props){
  const [clock,setClock]=useState<unknown>();
  const [report,setReport]=useState<Report>();
  const [records,setRecords]=useState<RecordFile>({version:1,observations:[]});
  const [stage,setStage]=useState<Slot["stage"]>("raw");
  const [eventId,setEventId]=useState("");
  const [error,setError]=useState("");
  const [busy,setBusy]=useState(false);
  const [notice,setNotice]=useState("");
  const [player,setPlayer]=useState<{file:File;sha:string}>();
  const video=useRef<HTMLVideoElement>(null);
  const shot=plan.shots[selected];
  const slots=report?.windows.filter(w=>w.stage===stage && w.shotId===shot?.shotId)??[];
  const slot=slots.find(w=>(w.eventId??"")===eventId)??slots[0];
  const row=slot && records.observations.find(r=>equal(r,slot));
  const source=active && slot && player?.sha===slot.mediaSha256?player.file:null;

  useEffect(()=>{
    const node=video.current;
    if(!node || !source)return;
    let url:string;
    try{
      url=URL.createObjectURL(source);node.src=url;
    }catch(e){setError(message(e));return;}
    return ()=>{node.pause();node.removeAttribute("src");URL.revokeObjectURL(url);};
  },[source]);

  function replace(nextClock:unknown,next:RecordFile){
    const proof=reviewControlWindows(plan,nextClock,next);
    setClock(nextClock);setReport(proof);setRecords(next);
  }
  async function choose(input:HTMLInputElement,kind:"media"|"clock"|"records"){
    const file=input.files?.[0]; input.value="";
    if(!file || busy)return;
    setBusy(true);setError("");setNotice("");
    try{
      if(kind==="media"){
        setPlayer(undefined);
        if(!slot)throw Error("需要先读取时间与摘要");
        if(!crypto.subtle || file.size>128*1024*1024)throw Error("本机预览需安全网页上下文且文件不超过 128 MiB。可在外部核对原件后填写时间。");
        const digest=await crypto.subtle.digest("SHA-256",await file.arrayBuffer());
        const sha=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,"0")).join("");
        if(sha!==slot.mediaSha256)throw Error("文件摘要与当前时间窗不一致，请核对版本和镜号");
        setPlayer({file,sha});setNotice("本地文件摘要与所选时间窗一致。");
      }else{
        if(file.size>128*1024*1024)throw Error("记录文件过大，请仅提供时间数据或观察记录。");
        const value:unknown=JSON.parse(await file.text());
        if(kind==="clock"){
          if(!digest || !value || typeof value!=="object" || !("mediaClock" in value) ||
            !("planSha256" in value) || value.planSha256!==digest)throw Error("验片文件缺少当前计划摘要或版本内容不一致");
          replace(value.mediaClock,records);setPlayer(undefined);setNotice("已读入时间与摘要，仍需复核原件。");
        }else{
          const imported=observationFile.parse(value);
          replace(clock,{version:1,observations:[...records.observations,...imported.observations]});
          if(imported.observations.length)unsaved(true);
          setNotice("已合并 "+imported.observations.length+" 条记录。");
        }
      }
    }catch(e){setError(message(e));}
    finally{setBusy(false);}
  }
  function store(next:Item){
    if(!slot)return;
    setError("");setNotice("");
    try{
      const copy=observationFile.parse({version:1,observations:[...records.observations.filter(r=>!equal(r,slot)),next]});
      replace(clock,copy);unsaved(true);setNotice("仅记入本地，请导出记录。");
    }catch(e){setError(message(e));}
  }
  function download(){
    setError("");
    try{
      const link=document.createElement("a");
      link.href=URL.createObjectURL(new Blob([JSON.stringify(records,null,2)],{type:"application/json"}));
      link.download=filePrefix+"-v"+version+"-observations.json";
      link.click(); setTimeout(()=>URL.revokeObjectURL(link.href),1000);
      setNotice("已请求下载。离开前请核对本地文件。");unsaved(false);
    }catch(e){setError(message(e));}
  }
  return <section hidden={!active} aria-label="本地验片">
    <h3>第 {version} 版 · 原片和成片</h3>
    <p>先读取后期核对输出（含计划摘要和时间窗），按镜号、事件分别核对。文件只在本机读取。观察记录不授予资格，验收仍需核对原件。</p>
    <div className="sc-form">
      <label>时间与摘要 JSON<input type="file" accept=".json" disabled={busy} onChange={e=>void choose(e.target,"clock")}/></label>
      <label>合并观察 JSON<input type="file" accept=".json" disabled={busy || !report} onChange={e=>void choose(e.target,"records")}/></label>
    </div>
    {busy && <p role="status">正在读取本地文件…</p>}
    {error && <p role="alert" className="sc-error">{error}</p>}
    {notice && <p role="status" className="sc-notice">{notice}</p>}
    {report && slot && <>
      <div className="sc-box">
        {report.groups.map(g=><p key={g.stage}>{stageLabel[g.stage]} · 待观察 {g.pending} · 不清 {g.unclear} · 不符 {g.mismatches} · 符合记录 {g.reported}</p>)}
        <button type="button" disabled={busy || !records.observations.length} onClick={download}>导出观察记录（{records.observations.length}）</button>
      </div>
      <div className="sc-pills">
        {(["raw","final"] as const).map(k=><button type="button" key={k} disabled={busy}
          aria-pressed={stage===k} onClick={()=>{setStage(k);setError("");setNotice("");}}>{stageLabel[k]}</button>)}
      </div>
      <label>核对范围<select disabled={busy} value={slot.eventId??""} onChange={e=>setEventId(e.target.value)}>
        {slots.map(s=><option key={s.eventId??""} value={s.eventId??""}>{s.eventId??"整镜"} · {stateLabel[s.state]}</option>)}
      </select></label>
      <p>{slot.shotId} · {stageLabel[stage]} {slot.start} – {slot.end} 秒 · {slot.eventId?shot?.events?.find(e=>e.id===slot.eventId)?.action:shot?.action}</p>
      <p>SHA-256　{slot.mediaSha256}</p>
      <label>本地对照播放（可选）<input type="file" accept="video/*" disabled={busy} onChange={e=>void choose(e.target,"media")}/></label>
      {source && <><p>已载入　{source.name}</p><video controls playsInline ref={video}
        onError={()=>setError("无法播放当前视频，请核对本地文件。")}/></>}
      <ObservationForm key={JSON.stringify([slot.stage,slot.shotId,slot.eventId,slot.mediaSha256,row])}
        slot={slot} row={row} store={store} position={source?()=>video.current?.currentTime:undefined}/>
    </>}
  </section>;
}

function ObservationForm({slot,row,store,position}:{
  slot:Slot; row?:Item; store:(item:Item)=>void; position?:(()=>number|undefined)
}){
  const [start,setStart]=useState(String(row?.start??""));
  const [end,setEnd]=useState(String(row?.end??""));
  const [visual,setVisual]=useState<Item["visual"]|"">(row?.visual??"");
  const [audio,setAudio]=useState<Item["audio"]|"">(row?.audio??"");
  const [reviewer,setReviewer]=useState(row?.reviewer??"");
  const [note,setNote]=useState(row?.note??"");
  const valid=!!start && !!end && +start>=slot.start && +end<=slot.end && +end>+start;
  const verdict=<><option value="">请选择</option><option value="pass">符合</option><option value="fail">不符</option><option value="unclear">无法判断</option></>;
  return <div className="sc-box">
    <p>在窗口内按实际观察填起止秒。原片按本镜位置，成片按全片位置。播放器时间仅作参考。</p>
    <div className="sc-form">
      <label>观察起点<input type="number" min={slot.start} step="any" value={start} onChange={e=>setStart(e.target.value)}/></label>
      <label>观察终点<input type="number" max={slot.end} step="any" value={end} onChange={e=>setEnd(e.target.value)}/></label>
      {position && <>
        <button type="button" onClick={()=>setStart(String(position()??""))}>取播放位置作起点</button>
        <button type="button" onClick={()=>setEnd(String(position()??""))}>取播放位置作终点</button>
      </>}
      {start && end && !valid && <p role="alert" className="sc-error sc-span">起止需落在当前窗口内且终点晚于起点。</p>}
      <label>画面判断<select value={visual} onChange={e=>setVisual(e.target.value as Item["visual"])}>{verdict}</select></label>
      <label>声音判断<select value={audio} onChange={e=>setAudio(e.target.value as Item["audio"])}>
        {verdict}{!slot.soundRequired && <option value="na">不适用</option>}</select></label>
      <label className="sc-span">观察人<input maxLength={120} value={reviewer} onChange={e=>setReviewer(e.target.value)}/></label>
      <label className="sc-span">所见与所听<input maxLength={1000} value={note} onChange={e=>setNote(e.target.value)}/></label>
    </div>
    <button type="button" disabled={!valid || !visual || !audio || !reviewer.trim() || !note.trim()}
      onClick={()=>{if(visual && audio)store({stage:slot.stage,shotId:slot.shotId,eventId:slot.eventId,
        mediaSha256:slot.mediaSha256,start:+start,end:+end,visual,audio,reviewer,note});}}>{row?"更新这条观察":"记录这段观察"}</button>
    <p>切换镜头或事件前先记录。离开或保存新版计划前请导出。</p>
  </div>;
}
