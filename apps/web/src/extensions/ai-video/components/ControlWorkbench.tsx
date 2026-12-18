import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { ensureDemoLogin, trpc } from "../../../lib/trpc";
import { useNavigationAccess } from "../../../shell/NavigationAccess";
import EventEditor from "./controls/EventEditor";
import ServiceComparison from "./controls/ServiceComparison";
import ReviewPanel from "./controls/ReviewPanel";
import { FieldEditor, ShotCard } from "./controls/FieldEditor";
import {
  canonical, controlImpact, controlLockIssues, emptyPlan, fieldLabel, newShot, readPlan, resolveControls,
  type ControlShot, type ShotControlPlan,
} from "./controls/model";
import "./controls/workbench.css";

interface Props { projectId:string; requestedShot:string|null }
type Snapshot = {version:number;plan:ShotControlPlan|null;digest:string|null};
const tabs = ["简卡", "逐项精调", "镜内事件", "编译对照", "验片记录"];
const detail = (err:unknown)=>err instanceof Error ? err.message : "服务暂时不可用";
const slug = (s:string)=>s.replace(/[^a-zA-Z0-9_-]/g,"_").slice(0,80);
const hint:Record<string,string>={
  subject:"请写明画面主体", scene:"请填场景", action:"请填动作", duration:"镜长需为 1 至 7200 的整数秒",
  shotId:"请填 1 至 128 位镜号，以英文字母或数字开头，可用点、横线和下划线，不得含连续两点",
  line:"请填写台词，或在声源选择无台词", sceneId:"编号请用文字、数字、点、横线或下划线",
};

export default function ControlWorkbench(props:Props) {
  const access=useNavigationAccess();
  if(access.status!=="ready")return <p role="status">{access.status==="loading"?"正在核对工作区…":"无法核对工作区权限。"}</p>;
  return <Editor key={[access.scope?.tenantId,access.identityKey,props.projectId].join(":")} {...props} canWrite={access.canAction("workspace.write")}/>;
}

function Editor({projectId,requestedShot,canWrite}:Props & {canWrite:boolean}) {
  const nav=useNavigate();
  const [snapshot,setSnapshot]=useState<Snapshot|null>(null);
  const [plan,setPlan]=useState<ShotControlPlan>(emptyPlan);
  const [selected,setSelected]=useState(0);
  const [tab,setTab]=useState(0);
  const [busy,setBusy]=useState<"loading"|"saving"|"history"|null>("loading");
  const [version,setVersion]=useState("");
  const [history,setHistory]=useState<Snapshot|null>(null);
  const [notice,setNotice]=useState("");
  const [error,setError]=useState("");
  const [undo,setUndo]=useState<ShotControlPlan[]>([]);
  const [deleting,setDeleting]=useState(false);
  const [file,setFile]=useState<ShotControlPlan|null>(null);
  const [limits,setLimits]=useState({duration:0,min:0,max:0});
  const [compact,setCompact]=useState(false);
  const [unknown,setUnknown]=useState(false);
  const [unexported,setUnexported]=useState(false);
  const [reload,setReload]=useState(0);
  const [compare,setCompare]=useState<Snapshot|null>(null);
  const [reading,setReading]=useState(false);
  const generation=useRef(0);
  const list=useRef<HTMLDivElement>(null);
  const dirty=!!snapshot && (snapshot.plan ? canonical(plan)!==canonical(snapshot.plan) : canonical(plan)!==canonical(emptyPlan()));
  const shot=plan.shots[selected]!;
  const result=useMemo(()=>resolveControls(plan),[plan]);
  const current=result.shots[selected];
  const original=snapshot?.plan;
  const baseline=useMemo(()=>original?resolveControls(original).shots:[],[original]);
  const previous=baseline.find(s=>s.shotId===shot.shotId);
  const issues=useMemo(()=>[...result.issues,...(original && result.shots.length ? controlLockIssues(original,plan):[]),
    ...(new TextEncoder().encode(JSON.stringify(plan)).length>512*1024?
      [{shotId:"项目",code:"SIZE_LIMIT",field:"plan",message:"草稿超过 512 KiB，请拆分项目"}]:[])],[plan,original,result]);
  const affected=useMemo(()=>original?controlImpact(original,plan):plan.shots.map(s=>s.shotId),[original,plan]);
  const changes=Object.entries(current?.fields ?? {}).filter(([k,v])=>previous?.fields[k]!==v);
  const total=plan.shots.reduce((sum,s)=>sum+s.duration,0);
  const readonly=!!busy || !canWrite || unknown || reading;
  const exit=()=>nav("/ai-video/assets?project="+encodeURIComponent(projectId));
  const [leave,setLeave]=useState(false);
  const isSaved=!!snapshot?.plan && !dirty && !unknown && !busy;
  const parameters=JSON.stringify({projectId,controlVersion:snapshot?.version},null,2);
  const canReadHistory=!!snapshot && !busy && Number.isSafeInteger(+version) && +version>0 && +version<snapshot.version;

  function adopt(next:Snapshot,preferred:string|null) {
    const value=next.plan ?? emptyPlan();
    const match=value.shots.findIndex(s=>s.shotId===preferred);
    setPlan(value); setSnapshot(next); setUndo([]); setSelected(Math.max(0,match)); setDeleting(false); setUnexported(false);
    setCompare(null); setError(""); setUnknown(false); setFile(null); setLeave(false); setHistory(null); setVersion("");
    setNotice(preferred && match<0 ? "当前计划没有镜头 "+preferred+"。正在显示 "+value.shots[0]!.shotId+"，未替换服务镜头。" : "");
  }

  useEffect(()=>{
    const token=++generation.current;
    setBusy("loading"); setError("");
    (async()=>{
      await ensureDemoLogin();
      const read=await trpc.video.cms.controlPlan.query({projectId});
      if (token===generation.current) adopt(read,requestedShot);
    })().catch(e=>{ if(token===generation.current)setError("计划读取失败 · "+detail(e)); })
      .finally(()=>{if(token===generation.current)setBusy(null);});
    return ()=>{ generation.current++; };
  },[projectId,reload]);

  useEffect(()=>{
    if(!snapshot || !requestedShot)return;
    const i=plan.shots.findIndex(s=>s.shotId===requestedShot);
    if(i>=0)setSelected(i);
    else setNotice("当前草稿中没有 "+requestedShot+"，未替换镜头。");
  },[requestedShot]);

  useEffect(()=>{
    if(!dirty && !unexported)return;
    const warn=(event:BeforeUnloadEvent)=>event.preventDefault();
    window.addEventListener("beforeunload",warn);
    return ()=>window.removeEventListener("beforeunload",warn);
  },[dirty,unexported]);

  useEffect(()=>{
    const pane=list.current;
    const item=pane?.children[selected] as HTMLElement|undefined;
    if(!pane || !item)return;
    if(pane.scrollWidth>pane.clientWidth){
      pane.scrollLeft += item.getBoundingClientRect().left-pane.getBoundingClientRect().left-(pane.clientWidth-item.offsetWidth)/2;
    }else if(pane.scrollHeight>pane.clientHeight){
      pane.scrollTop += item.getBoundingClientRect().top-pane.getBoundingClientRect().top-(pane.clientHeight-item.offsetHeight)/2;
    }
  },[selected,snapshot]);

  function commit(next:ShotControlPlan) {
    if(readonly)return;
    setUndo(old=>[...old.slice(-49),plan]); setPlan(next); setNotice(""); setError(""); setDeleting(false); setLeave(false);
  }
  function change(patch:Partial<ControlShot>) {
    commit({...plan,shots:plan.shots.map((s,i)=>i===selected?{...s,...patch}:s)});
  }
  function add() {
    commit({...plan,shots:[...plan.shots,newShot(plan.shots)]});
    setSelected(plan.shots.length); setTab(0);
  }
  function move(step:number) {
    const shots=plan.shots.slice();
    shots.splice(selected,1); shots.splice(selected+step,0,shot);
    commit({...plan,shots}); setSelected(selected+step);
  }
  async function save() {
    if (!snapshot || readonly || issues.length || !dirty || compare)return;
    if (unexported && !window.confirm("本地验片记录尚未导出。保存计划会清空本地记录，仍要保存吗？"))return;
    setBusy("saving"); setError(""); setNotice("");
    try {
      const receipt=await trpc.video.cms.saveControlPlan.mutate({projectId,expectedVersion:snapshot.version,plan});
      if(receipt.version!==snapshot.version+1 || !receipt.plan || !/^[a-f0-9]{64}$/u.test(receipt.digest)
        || canonical(receipt.plan)!==canonical(plan))throw Error("版本、摘要或正文与保存回执有差异");
      adopt(receipt,shot.shotId);
      setNotice("第 "+receipt.version+" 版已保存。需重新预生产与审核，未发起生成。");
    } catch(e) {
      setUnknown(true); setError("保存结果需核对 · "+detail(e));
    } finally {setBusy(null);}
  }
  async function previewHistory() {
    if(!canReadHistory)return;
    setBusy("history"); setHistory(null); setError("");
    try {
      const value=await trpc.video.cms.controlPlan.query({projectId,version:+version});
      if(value.version!==+version || !value.plan)throw Error("未能匹配指定版本");
      setHistory(value);
    }catch(e){setError("历史版本读取失败 · "+detail(e));}
    finally {setBusy(null);}
  }
  async function copyStart(){
    if(!isSaved)return;
    try{
      await navigator.clipboard.writeText(parameters);
      setNotice("已复制项目与版本，未启动任务。");
    }catch(e){setError("复制失败，请在预生产参数中手动选取 · "+detail(e));}
  }
  async function check() {
    if(!snapshot || busy)return;
    setBusy("loading"); setError("");
    try {
      const server=await trpc.video.cms.controlPlan.query({projectId});
      if(server.version===snapshot.version && canonical(server.plan)===canonical(snapshot.plan)){
        setUnknown(false); setNotice("当前版本未变化，修改已保留。");
      }else if(server.plan && canonical(server.plan)===canonical(plan)) {
        adopt(server,shot.shotId); setNotice("已核对第 "+server.version+" 版，未重复保存。");
      }else{setCompare(server); setUnknown(true);}
    } catch(e){setError("未能回读版本 · "+detail(e));}
    finally {setBusy(null);}
  }
  function download() {
    try {
      const link=document.createElement("a");
      link.href=URL.createObjectURL(new Blob([JSON.stringify(plan,null,2)],{type:"application/json"}));
      link.download=slug(projectId)+"-v"+snapshot?.version+(dirty?"-draft":"")+".json";
      link.click(); setTimeout(()=>URL.revokeObjectURL(link.href),1000);
    }catch(e){setError("导出失败 · "+detail(e));}
  }
  async function pick(input:HTMLInputElement) {
    const f=input.files?.[0]; input.value="";
    if(!f || readonly)return;
    setFile(null); setReading(true); setError("");
    try {
      if(f.size>1_000_000)throw Error("文件超过 1 MB");
      setFile(readPlan(await f.text(),compact?limits:undefined));
    } catch(e) {setError("无法导入 · "+detail(e));}
    finally {setReading(false);}
  }

  return <div className="sc-work">
    <header>
      <button type="button" disabled={!!busy} onClick={()=>dirty||unexported?setLeave(true):exit()}>← 返回片库</button>
      <div className="sc-grow"><h2>逐镜精控</h2><p>{projectId}　{snapshot ? (snapshot.version?"第 "+snapshot.version+" 版":"新计划") : ""}
        {dirty && " · 未保存"}</p></div>
      {snapshot && <>
        <button type="button" disabled={readonly || !undo.length} onClick={()=>{
          const prior=undo.at(-1)!; setUndo(undo.slice(0,-1)); setPlan(prior);
          setSelected(Math.max(0,prior.shots.findIndex(s=>s.shotId===shot.shotId))); setDeleting(false);
        }}>撤销</button>
        <button type="button" className="sc-primary" disabled={readonly || !dirty || !!issues.length || !!compare}
          onClick={()=>void save()}>{busy==="saving"?"正在保存…":"保存新版本"}</button>
      </>}
    </header>
    {leave && <div role="alert" className="sc-line sc-notice">仍有本地修改，离开后将丢失。
      <button type="button" onClick={()=>setLeave(false)}>继续编辑</button><button type="button" onClick={exit}>放弃并离开</button></div>}
    {error && <p role="alert" className="sc-error">{error}</p>}
    {notice && <p role="status" className="sc-notice">{notice}</p>}
    {unknown && <button type="button" disabled={!!busy} onClick={()=>void check()}>核对服务版本</button>}
    {compare && <div className="sc-box"><p>服务已有第 {compare.version} 版。请先导出本地稿，对照后再载入。</p>
      <details><summary>查看服务版本</summary><pre>{JSON.stringify(compare.plan,null,2)}</pre></details>
      <button type="button" onClick={()=>adopt(compare,shot.shotId)}>放弃本地修改，载入服务版</button></div>}
    {!snapshot ? busy ? <p role="status">正在读取项目与计划…</p> :
      <button type="button" onClick={()=>setReload(n=>n+1)}>重新读取</button> :
      <>
        {!canWrite && <p role="status">只读模式。保存计划需要工作区写入权限。</p>}
        <div className="sc-layout">
          <nav aria-label="镜头序列">
            <div className="sc-line"><h3>{plan.shots.length} 镜</h3><b>共 {Number(total.toFixed(3))} 秒</b></div>
            <div className="sc-shots" ref={list}>
              {plan.shots.map((s,i)=><button type="button" key={i} aria-pressed={selected===i}
                onClick={()=>{setSelected(i); setDeleting(false);}}>
                <span>{s.shotId || "未命名"} · {s.duration || "未定"} 秒</span>
                <b>{s.subject || "填写主体"}</b>
                <span>{s.opening?"独立片头":s.sceneId || "本镜"}　{(s.events??[]).length} 个事件</span>
              </button>)}
            </div>
            <button type="button" disabled={readonly || plan.shots.length>=200} onClick={add}>＋ 添加镜头</button>
            <div className="sc-line">
              <button type="button" disabled={readonly || selected===0} onClick={()=>move(-1)}>前移</button>
              <button type="button" disabled={readonly || selected===plan.shots.length-1} onClick={()=>move(1)}>后移</button>
              <button type="button" disabled={readonly || plan.shots.length===1} onClick={()=>setDeleting(true)}>删除</button>
            </div>
            {deleting && <div className="sc-box"><p>移除 {shot.shotId} 及其事件？</p>
              <button type="button" disabled={readonly} onClick={()=>{
                commit({...plan,shots:plan.shots.filter((_,i)=>i!==selected)});setSelected(Math.max(0,selected-1));setTab(0);
              }}>确认移除</button><button type="button" onClick={()=>setDeleting(false)}>取消</button></div>}
          </nav>
          <main>
            <div className="sc-line"><h3>{shot.shotId} · {shot.opening?"独立片头":"内容镜头"}</h3>
              <span>{shot.locked?.length??0} 项锁定 · {shot.opening?30:25} 项控制</span></div>
            <div className="sc-pills">
              {tabs.map((label,i)=><button key={label} type="button" aria-pressed={tab===i}
                onClick={()=>setTab(i)}>{label}</button>)}
            </div>
            <fieldset key={selected} disabled={readonly}>
              {tab===0 && <ShotCard shot={shot} index={selected} change={change}/>}
              {tab===1 && <FieldEditor plan={plan} index={selected} current={current} previous={previous} commit={commit} basic={()=>setTab(0)}/>}
              {tab===2 && <EventEditor shot={shot} change={change}/>}
            </fieldset>
            {original && <ReviewPanel key={snapshot.version} plan={original} version={snapshot.version} digest={snapshot.digest} selected={selected}
              filePrefix={slug(projectId)} active={tab===4 && isSaved} unsaved={setUnexported}/>}
            {tab===4 && !isSaved && <p>请先保存或撤销草稿，核对已保存的版本后再登记观察。</p>}
            {tab===3 && <section>
              <h3>要求与证据</h3>
              <p>当前仅核对计划。正式参数、素材和生成资格由服务另行核定。</p>
              <ol className="sc-evidence">
                <li>创作决定<b>{issues.length?"待修订":"已填写"}</b></li>
                <li>计划展开<b>{current && !issues.length?Object.keys(current.fields).length+" 项":"待核对"}</b></li>
                <li>正式编译与实际请求<b>待核对</b></li>
                <li>原片可见或可听<b>待验</b></li>
                <li>成片保留<b>待验</b></li>
              </ol>
              <ServiceComparison key={shot.shotId} projectId={projectId} shotId={shot.shotId}
                fields={current?.fields} duration={shot.duration}/>
              {shot.events?.map(e=><div key={e.id} className="sc-box"><b>{e.start} – {e.end} 秒 · {e.action}</b>
                <p>{[e.object,e.visible,e.focus,e.sound,e.protectCut?"动作结束前不得切出":""].filter(Boolean).join(" · ")}</p>
              </div>)}
              {Object.entries(current?.fields ?? {}).map(([k,v])=><div className="sc-field" key={k}><b>{fieldLabel(k)} · {current?.sources[k]}</b><p>{v}</p></div>)}
            </section>}
          </main>
          <aside>
            <h3>本次检查</h3>
            {issues.length ? <div className="sc-issues" role="status">
              <b>{issues.length} 处待处理</b>
              <ul>{issues.map((issue,i)=><li key={i}>
                <strong>{issue.shotId} · {fieldLabel(issue.field)}</strong>
                <p>{issue.code==="CONTROL_INPUT" && hint[issue.field] ? hint[issue.field] : issue.message}</p>
              </li>)}</ul>
            </div> : <p className="sc-ok">计划检查通过，尚未进入正式审核。</p>}
            <div className="sc-box"><h3>切点保护</h3><p>{current?.earliestCut ? "本镜 "+current.earliestCut+" 秒前不可切出" : "未指定最早切出时刻"}</p></div>
            <div className="sc-box"><h3>影响范围</h3><p>{dirty ? affected.length ? "需核对 "+affected.join("、") : "有效值未变化，仍需核对版本" : "当前没有改动"}</p>
            {dirty && changes.length>0 && <details><summary>本镜变化 · {changes.length} 项</summary>
              {changes.map(([k,v])=><div key={k}><b>{fieldLabel(k)}</b>
                {previous?.fields[k] && <p>原值　{previous.fields[k]}</p>}<p>新值　{v}</p></div>)}
            </details>}
            <p>修改后重查关联时序、素材与审核。保存不会提交生成。</p></div>
            {snapshot.version>1 && <details className="sc-box">
              <summary>查看或恢复历史版本</summary>
              <label>历史版号（1 至 {snapshot.version-1}）
                <input type="number" disabled={!!busy} min="1" max={snapshot.version-1} value={version}
                  onChange={e=>{setVersion(e.target.value);setHistory(null);}}/>
              </label>
              <button type="button" disabled={!canReadHistory} onClick={()=>void previewHistory()}>{busy==="history"?"正在读取…":"查看历史"}</button>
              {history?.plan && <>
                <p>第 {history.version} 版 · {history.plan.shots.length} 镜</p>
                <pre>{JSON.stringify(history.plan,null,2)}</pre>
                <p>仅替换本地草稿。保存时会追加版本并检查现有锁定。</p>
                <button type="button" disabled={readonly} onClick={()=>{
                  commit(history.plan!); setTab(0);setSelected(0); setHistory(null);
                  setNotice("已将第 "+history.version+" 版载入本地，可对照、撤销或另存。");
                }}>恢复为草稿</button>
              </>}
            </details>}
            <details className="sc-box">
              <summary>预生产参数</summary>
              {isSaved ? <>
                <p>启动预生产时，需将这两个值一并传给 video.studio.start，并填写原有任务参数。启动前会复核最新版。</p>
                <pre>{parameters}</pre>
                <button type="button" onClick={()=>void copyStart()}>复制项目与版本</button>
              </> : <p>先保存并核对本项目的最新版本。</p>}
              <p>新建项目可将导出的可用计划放入 metadata.shotControlPlan。两种方式均需经过正式审核。</p>
            </details>
            <div className="sc-box">
              <h3>计划文件</h3>
              <button type="button" onClick={download}>导出 JSON</button>
              <label className="sc-check"><input type="checkbox" checked={compact} disabled={readonly}
                onChange={e=>{setCompact(e.target.checked);setFile(null);}}/>导入简卡并分配镜长</label>
              {compact && <>
                <p>请按任务填总时长和模型限制。缺少的镜长将自动分配，缺少的镜号按 S01 起排。保留已给值。</p>
                {([["duration","总秒数"],["min","单镜最短秒数"],["max","单镜最长秒数"]] as const).map(([key,label])=>
                  <label key={key}>{label}<input type="number" min="1" max="7200" step="1" value={limits[key]||""} disabled={readonly}
                    onChange={e=>{setLimits({...limits,[key]:Number(e.target.value)});setFile(null);}}/></label>)}
              </>}
              <label>{reading?"正在读取…":"导入 JSON"}<input type="file" disabled={readonly} accept=".json,application/json" onChange={e=>void pick(e.currentTarget)}/></label>
              {file && <><p>导入 {file.shots.length} 镜将替换本地稿。</p>
                <button type="button" disabled={readonly} onClick={()=>{commit(file); setSelected(0);setTab(0);setFile(null);}}>载入并对照</button>
                <button type="button" onClick={()=>setFile(null)}>取消</button></>}
            </div>
          </aside>
        </div>
      </>}
  </div>;
}
