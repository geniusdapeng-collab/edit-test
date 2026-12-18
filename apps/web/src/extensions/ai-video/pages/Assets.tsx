/**
 * P10 片库 · 内容资产（F12：video.cms/render 端点接线；fusion-design §6 逐条对账）
 *  - 脚本列表：按项目分组（script_key 链聚合）、状态 chip（draft/approved/submitted/rendering/done/failed）、版本链
 *  - MD 详情：工作台展示（getScript）+ 受控文本本地编辑（§6 本地编辑纪律：保存即新版本，不原地改）
 *  - 保存为新版本（cms.saveScriptVersion：parent_version 链 + diff 摘要 + 服务端统计工作稿字符数）
 *  - 工作稿审核（cms.approveScript：仅 draft 可审；版本即审批对象）
 *  - 三档模式交给生成工作室，审核服务镜头、授权及提交生成
 * 状态变体：加载骨架 G10 / 空态（无脚本引导）/ 错误横幅（围栏拒绝原因展示）
 * 轮询口径（D6）：脚本列表 15s 静默刷新
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { ensureDemoLogin, trpc } from "../../../lib/trpc";
import ControlWorkbench from "../components/ControlWorkbench";
import ServiceComparison from "../components/controls/ServiceComparison";
import { Bridge } from "../../../shell/Bridge";
import { BannerAlert, EmptyState, Skeleton } from "../../../components/hud";

interface ScriptRow {
  id: string; project_id: string; shot_id: string; script_key: string; version: number;
  parent_version: number | null; status: string; md: string; fields?: Record<string, unknown>;
  char_check: Record<string, unknown>; diff_summary: string | null;
  created_by: string; created_at: string;
}

/** 状态 chip 口径（语义四色 §2.2：青=进行中/信息，绿=已完成，琥珀=待审，红=失败，灰=草稿） */
const STATUS_META: Record<string, { label: string; cls: string }> = {
  draft: { label: "草稿", cls: "border-line text-ink3" },
  approved: { label: "已审批", cls: "border-go/45 text-go" },
  submitted: { label: "已提交", cls: "border-holo/45 text-holo" },
  rendering: { label: "渲染中", cls: "border-holo/45 text-holo" },
  done: { label: "已完成", cls: "border-go/45 text-go" },
  failed: { label: "失败", cls: "border-alert/55 text-alert" },
};

/** 三档提交模式（§6：manual 手动单镜 / batch 整片批量 / auto 全自动连锁） */
const SUBMIT_MODES = [
  { key: "manual", label: "🖱 手动单镜", hint: "当前镜头通过完整请求审核后提交生成" },
  { key: "batch", label: "📦 批量任务", hint: "为当前镜头记录批量任务模式；其余镜头分别审核提交" },
  { key: "auto", label: "⚡ 自动模式", hint: "为当前镜头记录自动模式；成本上限和审批规则仍然生效" },
] as const;
type SubmitMode = (typeof SUBMIT_MODES)[number]["key"];

export default function P10() {
  const [params] = useSearchParams();
  const projectId = params.get("project") || "vp-demo-001";
  if (params.get("tab") === "controls") {
    return <ControlWorkbench key={projectId} projectId={projectId} requestedShot={params.get("shot")} />;
  }
  return <AssetLibrary key={projectId} projectId={projectId} />;
}

function AssetLibrary({ projectId }: { projectId: string }) {
  const nav = useNavigate();
  const [ready, setReady] = useState(false);
  const [scripts, setScripts] = useState<ScriptRow[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [detail, setDetail] = useState<ScriptRow | null>(null);
  const [mode, setMode] = useState<SubmitMode>("manual");
  const [text, setText] = useState("");
  const dirty = !!detail && text !== detail.md;
  const detached = detail?.char_check?.requiresRecompile === true;
  const currentVersion = scripts.filter(r => r.script_key === selectedKey).at(-1)?.version;
  const stale = !!detail && currentVersion !== undefined && currentVersion !== detail.version;
  const [busy, setBusy] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ level: "alert" | "warn" | "info"; text: string } | null>(null);
  const selection = useRef(0);
  const requestSeq = useRef(0);

  const load = useCallback(async (silent = false) => {
    const request = ++requestSeq.current;
    if (!silent) setReady(false);
    try {
      await ensureDemoLogin();
      const rows = await trpc.video.cms.listScripts.query({ projectId }) as unknown as ScriptRow[];
      if (request !== requestSeq.current) return;
      setScripts(rows);
      setSelectedKey((cur) => cur ?? rows[rows.length - 1]?.script_key ?? null); // 缺省选最新一条链
    } catch (e) {
      setBanner({ level: "alert", text: `片库加载失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setReady(true);
    }
  }, [projectId]);

  useEffect(() => { void load(); }, [load]);
  // 轮询口径（D6）：片库 15s 静默刷新
  useEffect(() => {
    const t = setInterval(() => void load(true), 15_000);
    return () => clearInterval(t);
  }, [load]);

  /* ---------- 按 script_key 聚合成版本链（listByProject 已按 script_key, version 排序） ---------- */
  const chains = useMemo(() => {
    const m = new Map<string, ScriptRow[]>();
    for (const r of scripts) {
      const arr = m.get(r.script_key) ?? [];
      arr.push(r);
      m.set(r.script_key, arr);
    }
    return [...m.entries()].map(([key, versions]) => ({ key, versions, head: versions[versions.length - 1]! }));
  }, [scripts]);

  /* ---------- 选中链头 → getScript 拉详情（MD 正文 + 字段 JSON + 字符数校验快照） ---------- */
  const selectChain = useCallback(async (scriptKey: string) => {
    const request = ++selection.current;
    setSelectedKey(scriptKey);
    setText("");
    setDetail(null);
    const head = scripts.filter((r) => r.script_key === scriptKey).sort((a, b) => b.version - a.version)[0];
    if (!head) return;
    try {
      const row = await trpc.video.cms.getScript.query({ scriptId: head.id }) as unknown as ScriptRow | null;
      if (request !== selection.current) return;
      if (!row || row.id !== head.id || row.project_id !== projectId) throw new Error("脚本不在当前项目或版本已变化");
      setDetail(row);
      setText(row.md);
    } catch (e) {
      setBanner({ level: "alert", text: `脚本详情加载失败：${e instanceof Error ? e.message : String(e)}` });
    }
  }, [scripts, projectId]);

  useEffect(() => {
    if (selectedKey && scripts.length > 0) void selectChain(selectedKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey]);

  const controls = new URLSearchParams({tab:"controls", project:projectId});
  if (detail) controls.set("shot", detail.shot_id);
  const openControls = () => nav(`/ai-video/assets?${controls}`);

  /** 保存即新版本（§6：parent_version 链 + diff 摘要；新版本回 draft，审核结果按版本记录） */
  const saveVersion = useCallback(async () => {
    if (!detail || !dirty || stale || !text.trim() || busy) return;
    setBusy("save");
    try {
      const r = await trpc.video.cms.saveScriptVersion.mutate({
        scriptKey: detail.script_key,
        expectedVersion: detail.version,
        md: text,
        diffSummary: "工作台手工编辑",
      }) as unknown as ScriptRow;
      if (r.script_key !== detail.script_key || r.project_id !== projectId || r.parent_version !== detail.version
        || r.md !== text || r.char_check?.requiresRecompile !== true) throw new Error("未核实本次保存，请先重新读取版本链");
      ++selection.current;
      setBanner({ level: "info", text: `第 ${r.version} 版已保存。结构字段已分离，请在逐镜精控中核对并重编。` });
      setDetail(r);
      setText(r.md);
      await load(true);
    } catch (e) {
      setBanner({ level: "alert", text: `保存失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setBusy(null);
    }
  }, [detail, load, projectId, busy, text, stale, dirty]);

  /** 审核当前工作稿版本（仅 draft 可审）。 */
  const approve = useCallback(async () => {
    if (!detail || busy || detached || stale || dirty) return;
    setBusy("approve");
    try {
      await trpc.video.cms.approveScript.mutate({ scriptKey: detail.script_key, version: detail.version });
      setBanner({ level: "info", text: `第 ${detail.version} 版工作稿已审核。付费生成请到生成工作室申请授权。` });
      await load(true);
      await selectChain(detail.script_key);
    } catch (e) {
      setBanner({ level: "alert", text: `审批失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setBusy(null);
    }
  }, [detail, load, selectChain, busy, dirty, stale, detached]);

  /** 当前工作稿必须与服务镜头一致；正式输入由服务档案编译，浏览器不上传正文。 */
  const submit = useCallback(async () => {
    if (!detail || busy || detached || stale) return;
    if (dirty) { setBanner({ level: "warn", text: "请先保存工作稿；正式生成使用当前服务预生产镜头，编辑内容需重新预生产后才能生效。" }); return; }
    setBusy("qualify");
    try {
      const current = await trpc.video.production.shots.query({ projectId: detail.project_id });
      const source = current.shots.find(shot => shot.shotId === detail.shot_id);
      if (!source || source.prompt !== detail.md) throw new Error("当前工作稿与服务预生产镜头不一致，请重新预生产，或在生成工作室选择当前服务镜头。");
      const studio = new URLSearchParams({ tab: "studio", project: detail.project_id, shot: detail.shot_id, mode });
      nav(`/ai-video/assets?${studio}`);
    } catch (e) {
      setBanner({ level: "alert", text: `打开镜头失败：${e instanceof Error ? e.message : String(e)}` });
    } finally {
      setBusy(null);
    }
  }, [detail, dirty, busy, mode, nav, detached, stale]);

  /* ---------- 左栏：项目分组脚本列表（状态 chip + 版本链） ---------- */
  const left = (
    <>
      <div className="mb-2 px-1 text-[11px] tracking-[.2em] text-ink3">片库</div>
      <div className="mb-1.5 rounded-lg border border-gline bg-gold/5 px-3 py-2.5">
        <div className="text-caption text-gold">{projectId}</div>
        <div className="mt-0.5 text-micro text-ink3">当前项目</div>
      </div>
      {chains.map((c) => {
        const meta = STATUS_META[c.head.status] ?? STATUS_META.draft!;
        const active = c.key === selectedKey;
        return (
          <button
            key={c.key}
            type="button"
            disabled={!!busy || dirty}
            onClick={() => void selectChain(c.key)}
            className={`mb-1.5 block w-full cursor-pointer rounded-lg border px-3 py-2.5 text-left ${
              active ? "border-gline bg-gold/6" : "border-line bg-card hover:border-gline"
            }`}
          >
            <div className="flex items-center justify-between">
              <span className="font-mono text-[11px] text-ink3">{c.head.shot_id}</span>
              <span className={`rounded border px-1.5 py-0.5 text-micro ${meta.cls}`}>{meta.label}</span>
            </div>
            <div className="mt-1 text-body text-ink2">{c.head.shot_id} 脚本版本链</div>
            {/* 版本链（parent_version 链投影；当前=head） */}
            <div className="mt-1 flex flex-wrap items-center gap-1 font-mono text-micro text-ink3">
              {c.versions.map((v, i) => (
                <span key={v.id} className={v.version === c.head.version ? "text-goldhi" : ""}>
                  {i > 0 && "→ "}v{v.version}
                </span>
              ))}
            </div>
          </button>
        );
      })}
      {ready && chains.length === 0 && (
        <div className="rounded-lg border border-dashed border-line px-3 py-4 text-center text-caption text-ink3">
          该项目还没有渲染脚本——提示词工程师交付后逐镜建立首版
        </div>
      )}
      <button
        type="button"
        onClick={() => nav("/ai-video/assets?tab=studio&project=" + encodeURIComponent(projectId))}
        className="mt-2 w-full cursor-pointer rounded-md gold-grad px-3 py-2 text-caption font-bold text-ongold"
      >
        🎬 打开生成工作室（选模型 · 报价 · 出片 · 发布）
      </button>
      <button
        type="button"
        onClick={() => nav("/")}
        className="mt-2 w-full cursor-pointer rounded-lg border border-line px-3 py-2 text-caption text-ink3 hover:border-holo/40 hover:text-ink2"
      >
        ← 返回工作台
      </button>
    </>
  );

  /* ---------- 右栏：提交纪律 + 围栏口径 ---------- */
  const right = (
    <>
      <div className="mb-2 px-1 text-[11px] tracking-[.2em] text-ink3">提交纪律</div>
      <div className="rounded-lg border border-line bg-card p-3 text-caption leading-relaxed text-ink2">
        保存即新版本，每个工作稿版本单独审核。
      </div>
      <div className="mt-2.5 rounded-lg border border-line bg-card p-3 text-caption leading-relaxed text-ink3">
        <div className="mb-1 text-micro font-bold text-ink2">G8 烧额度门</div>
        在生成工作室核对当前预生产镜头、审核完整生成请求。正式付费渲染须经人工授权，再单独提交。
      </div>
      <div className="mt-2.5 rounded-lg border border-line bg-card p-3 text-caption text-ink3">
        <div className="mb-1 text-micro font-bold text-ink2">工作稿长度</div>
        含标题与排版。正式生成按模型和实际请求另行检查。
      </div>
      <div className="mt-2.5 rounded-lg border border-line bg-card p-3 text-caption text-ink3">
        <div className="mb-1 text-micro font-bold text-ink2">围栏基线</div>
        <span className="text-holo">视频生产围栏基线 · 第一版</span>
      </div>
    </>
  );

  return (
    <Bridge left={left} right={right}>
      <div className="px-1">
        <div className="mb-4 flex min-w-0 flex-wrap items-baseline gap-3">
          <h2 className="break-words text-[20px] font-black text-ink">片库 · 内容资产</h2>
          <span className="text-caption text-ink3">每镜一脚本 · 版本链管理 · 三档提交</span>
          <button type="button" className="ml-auto rounded-md gold-grad px-4 py-2 text-caption font-bold text-ongold hover:brightness-110 active:brightness-90 disabled:opacity-50"
            disabled={dirty || !!busy} onClick={openControls}>逐镜精控 →</button>
        </div>

        {banner && (
          <div className="mb-3">
            <BannerAlert level={banner.level} actionLabel="知道了" onAction={() => setBanner(null)}>
              {banner.text}
            </BannerAlert>
          </div>
        )}

        {!ready ? (
          <Skeleton count={5} height={72} /> /* 加载态 G10 */
        ) : chains.length === 0 ? (
          <div><EmptyState icon="🎬" title="还没有工作稿" hint="预生产完成后，可直接在生成工作室选择服务镜头并审核生成，无需手工建立脚本。" /><button type="button" onClick={() => nav("/ai-video/assets?tab=studio&project=" + encodeURIComponent(projectId))} className="mt-3 rounded-md gold-grad px-4 py-2 text-caption font-bold text-ongold">打开生成工作室</button></div>
        ) : (
          <>
            {/* 三档提交切换（render.submit mode 参数） */}
            <div className="mb-3 flex flex-wrap gap-2">
              {SUBMIT_MODES.map((m) => (
                <button
                  key={m.key}
                  type="button"
                  disabled={busy !== null}
                  onClick={() => { setMode(m.key); setBanner({ level: "info", text: `当前档位：${m.hint}` }); }}
                  className={`cursor-pointer rounded-md border px-3 py-1.5 text-caption font-bold ${
                    mode === m.key
                      ? "border-gline bg-gold/8 text-goldhi"
                      : "border-line bg-card text-ink2 hover:border-gline"
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>

            {!detail ? (
              <Skeleton count={4} height={56} />
            ) : (
              <div className="rounded-lg border border-line bg-card p-4">
                {/* 工作台头：镜头 / 版本链 / 状态 / 字数校验 */}
                <div className="mb-3 flex flex-wrap items-center gap-2.5">
                  <b className="min-w-0 break-words text-h2 text-ink">镜头 {detail.shot_id} · 第 {detail.version} 版</b>
                  <span className={`rounded border px-1.5 py-0.5 text-micro ${(STATUS_META[detail.status] ?? STATUS_META.draft!).cls}`}>
                    {(STATUS_META[detail.status] ?? STATUS_META.draft!).label}
                  </span>
                  <span className="font-mono text-micro text-ink3">
                    {detail.parent_version ? `第 ${detail.parent_version} 版 → ` : ""}第 {detail.version} 版（当前）
                  </span>
                  <span className="text-caption text-ink2">工作稿 {text.length.toLocaleString()} 字符</span>
                  {dirty && <button type="button" disabled={!!busy} onClick={() => setText(detail.md)} className="text-caption text-holo underline hover:text-ink">撤销本次修改</button>}
                  {detail.diff_summary && (
                    <span className="text-micro text-ink3">变更摘要：{detail.diff_summary}</span>
                  )}
                  <span className="flex-1" />
                  <button
                    type="button"
                    disabled={busy !== null || !dirty || !text.trim() || stale}
                    onClick={() => void saveVersion()}
                    className="cursor-pointer rounded-md border border-gline bg-bg800/60 px-3 py-1.5 text-caption font-bold text-goldhi hover:border-gold/60 disabled:opacity-40"
                  >
                    ✎ 保存为新版本
                  </button>
                  {detail.status === "draft" && (
                    <button
                      type="button"
                      disabled={busy !== null || dirty || stale || detached}
                      onClick={() => void approve()}
                      className="cursor-pointer rounded-md border border-go/50 px-3 py-1.5 text-caption font-bold text-go hover:bg-go/10 disabled:opacity-40"
                    >
                      ✓ 审核工作稿
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy !== null || dirty || stale || detached}
                    onClick={() => void submit()}
                    className="cursor-pointer rounded-md gold-grad px-3.5 py-1.5 text-caption font-bold text-ongold disabled:opacity-40"
                  >
                    {busy === "qualify" ? "正在核对服务镜头…" : "在生成工作室打开当前镜头"}
                  </button>
                </div>

                {stale && <p role="alert" className="mb-2 text-caption text-warn">
                  已有第 {currentVersion} 版。请保留本地修改后再
                  <button type="button" className="underline" disabled={!!busy} onClick={() => void selectChain(detail.script_key)}>读取最新版</button>。
                </p>}
                <textarea value={text} disabled={busy !== null} spellCheck={false} rows={14}
                  aria-label="工作稿正文" onChange={e => setText(e.currentTarget.value)}
                  className="w-full resize-y rounded-lg border border-line bg-bg900 p-3.5 font-mono text-caption leading-relaxed text-ink2 focus:border-holo"/>
                {!text.trim() && <p role="alert" className="text-alert">请填写工作稿正文。</p>}
                <p className="mt-2 text-caption leading-relaxed text-ink2">
                  {dirty ? "修改未保存。保存后将生成独立草稿，需重新编译和审核。" :
                    detached ? "正文已修改，旧版字段与批准记录未沿用。请在逐镜精控核对变更，再重新预生产。" :
                    "工作稿与生成请求分别审核。编辑后只保存草稿，正式生成使用服务预生产版本。"}
                </p>
                <ServiceComparison key={detail.id} projectId={projectId} shotId={detail.shot_id}
                  fields={dirty ? undefined : detail.fields} text={text}/>
              </div>
            )}
          </>
        )}
      </div>
    </Bridge>
  );
}
