import { useState } from "react";
import { trpc } from "../../../../lib/trpc";
import { fieldLabel } from "./model";

type Report=Awaited<ReturnType<typeof trpc.video.production.shots.query>>;
type Entry=Report["shots"][number];
type Readback={row:Entry;run:string;attempt:number;revision?:string};
type Props={projectId:string;shotId:string;fields?:Record<string,unknown>;text?:string;duration?:number};

function difference(a:string,b:string){
  let i=0;
  while(i<a.length && i<b.length && a[i]===b[i])i++;
  return i;
}

/** Deliberately separate literal comparison from acceptance or authorization. */
export default function ServiceComparison({projectId,shotId,fields,text,duration}:Props){
  const [reading,setReading]=useState(false);
  const [error,setError]=useState("");
  const [source,setSource]=useState<Readback|null>(null);
  async function read(){
    if(reading)return;
    setReading(true);setError("");setSource(null);
    try{
      const result=await trpc.video.production.shots.query({projectId});
      const matching=result.shots.filter(s=>s.shotId===shotId);
      if(result.projectId!==projectId || matching.length!==1)throw Error("未找到项目内唯一对应的正式镜头");
      setSource({row:matching[0]!,run:result.sourceStageRunId,attempt:result.sourceAttempt,revision:result.sourceRevision});
    }catch(e){setError(e instanceof Error?e.message:"镜头读取失败");}
    finally{setReading(false);}
  }
  return <div className="sc-box mt-3 min-w-0 break-words text-caption">
    <button type="button" disabled={reading || !shotId} className="rounded-md border border-line px-3 py-2 hover:border-holo disabled:opacity-50"
      onClick={()=>void read()}>{reading?"正在读取…":source?"刷新正式镜头":"对照正式镜头"}</button>
    {error && <p role="alert" className="text-alert">{error}</p>}
    {source && <>
      <p>只读快照 · {source.run} · 第 {source.attempt} 次 · {source.row.durationSec} 秒</p>
      <p>正式正文 {source.row.prompt.length} 字符。字面相同不能证明已发送或通过验收。</p>
      {duration!==undefined && duration!==source.row.durationSec && <p role="alert">计划镜长 {duration} 秒，与正式镜头不同。</p>}
      {text!==undefined && <p>{text===source.row.prompt?"正文逐字一致。":"正文有差异，首处差异从第 "+(difference(text,source.row.prompt)+1)+" 个字符开始。"}</p>}
      <details>
        <summary className="cursor-pointer py-2">查看正式正文和摘要</summary>
        <p>SHA-256　{source.row.promptSha256}</p>
        {source.revision && <p>来源版本　{source.revision}</p>}
        <pre className="max-h-72 overflow-auto whitespace-pre-wrap">{source.row.prompt}</pre>
      </details>
      <details>
        <summary className="cursor-pointer py-2">字段逐项对照</summary>
        <p>保留结构化原值。对象、缺值和仅部分文字相同的项需逐项复核。</p>
        {[...new Set([...Object.keys(fields??{}),...Object.keys(source.row.fields)])].map(k=>{
          const local=fields?.[k],remote=source.row.fields[k];
          const match=typeof local==="string" && local===remote;
          return <div key={k} className="sc-field border-t border-line py-2">
            <b>{fieldLabel(k)} · {match?"值相同":"待比对"}</b>
            <p>本地　{local===undefined?"未提供":JSON.stringify(local)}</p>
            <p>正式　{remote===undefined?"未提供":JSON.stringify(remote)}</p>
            {typeof local==="string" && !!local && <p>{source.row.prompt.includes(local)?"正式正文含此原句":"未在正文找到完整原句"}</p>}
          </div>;
        })}
      </details>
    </>}
  </div>;
}
