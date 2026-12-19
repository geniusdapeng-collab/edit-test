// @ts-nocheck
// Ported from edit-mini main 8b5c5fa (advanced-motion.mjs), including the deterministic 30% cool quota.
// Version 2 planning over the versioned advanced camera library.
// It keeps the original motion-v1 planner untouched for existing projects.
import { COOL_MIN_SHARE, MOTION_BY_ID, MOTION_LIBRARY } from './library.js'

const fps = 24
const own = Object.hasOwn
const record = v => v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype
const has = (v, keys) => keys.some(k => own(v, k))

function check(ok, where, detail, code = 'MOTION_INVALID') {
  if (!ok) throw Error(code + ' ' + where + ' ' + detail)
}
function shape(value, keys, where) {
  check(record(value), where, 'expected object')
  for (const key of Object.keys(value)) check(keys.includes(key), where, 'unknown key ' + key)
}
function choice(value, key, values, where) {
  if (own(value, key)) check(values.includes(value[key]), where, key + ' must be one of ' + values.join(', '))
}
function text(value, where) {
  check(typeof value === 'string' && value.isWellFormed() && value === value.trim() && value.length > 0 &&
    value.length <= 160 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}【】{}\\]|:\/\/|data:|待生成|占位符|^(?:null|undefined|todo)$/iu.test(value),
    where, 'expected a short plain description')
}

const shotKeys = ['motion_id','locked','view','opening','landing','cue','focus','match','subjectDirection','window','modelFields']
export function validateAdvancedMotion(config, count) {
  shape(config, ['version','genre','intensity','shots'], 'motion')
  choice(config, 'version', [2], 'motion')
  choice(config, 'genre', ['auto','travel','portrait','product','action'], 'motion')
  choice(config, 'intensity', ['calm','balanced','bold'], 'motion')
  if (!own(config, 'shots')) return
  check(record(config.shots), 'motion.shots', 'expected an object keyed by shot ID')
  for (const [id, o] of Object.entries(config.shots)) {
    check(/^S(?:0[1-9]|[1-8]\d|90)$/.test(id) && (count === undefined || Number(id.slice(1)) <= count), id, 'unknown shot')
    shape(o, shotKeys, id)
    choice(o, 'locked', [true, false], id)
    choice(o, 'view', ['open','single','multi'], id)
    choice(o, 'subjectDirection', ['left','right','up','down','none'], id)
    for (const k of ['opening','landing','cue','match']) if (own(o, k)) text(o[k], id + '.' + k)
    if (own(o, 'motion_id')) {
      check(typeof o.motion_id === 'string' && own(MOTION_BY_ID, o.motion_id), id, 'unknown motion_id')
    }
    check(!o.locked || own(o, 'motion_id'), id, 'locked version-2 shot requires an explicit motion_id', 'MOTION_CONFLICT')
    check(id !== 'S01' || !own(o, 'match'), id, 'first shot has no incoming cut')
    if (own(o, 'focus')) {
      shape(o.focus, ['from','to'], id + '.focus')
      text(o.focus.from, id + '.focus.from')
      text(o.focus.to, id + '.focus.to')
      check(o.focus.from !== o.focus.to, id, 'focus needs two different targets')
    }
    if (own(o, 'window')) {
      const w = o.window
      check(Array.isArray(w) && w.length === 2 && Number.isSafeInteger(w[0]) && Number.isSafeInteger(w[1]) &&
        w[0] >= 0 && w[1] > w[0] && w[1] <= 45 * fps, id, 'invalid window [startFrame,endFrame)')
    }
    if (own(o, 'modelFields')) {
      const a = o.modelFields
      check(Array.isArray(a) && a.length > 0 && new Set(a).size === a.length &&
        a.every(k => ['framing','purpose'].includes(k)), id, 'invalid model field provenance for version 2')
    }
  }
}

// Preferences encode intent matching, not image quality. Lower is a better fit.
// All catalog entries remain available unless a hard visibility or speech-safety
// constraint excludes them. A cool entry means the advanced, high-impact tier
// used by the 30% quota (A4–A7 plus every B and D entry).
const PREFERENCES = {
  travel: {
    establish: ['B8','A7','D1','B2','A1','B1','B13','D5','A2','D4','D7'],
    observe: ['A1','A3','B7','B1','D7','D6','B4','A8','D1','A4'],
    reveal: ['B8','B2','A6','D1','B9','B1','D4','B7','A7'],
    resolve: ['B7','A6','B2','A7','D7','B1','B8','B4','A8'],
    detail: ['D6','B1','A6','B4','D4','A4','D7','A1'],
    pursuit: ['D1','B4','B3','B9','B12','B7','A5','B5','B14'],
    speech: ['A8','A6','B4','D2','A1','B7','D7','A4','B1']
  },
  portrait: {
    establish: ['A8','B2','A6','D4','A1','D5','B8','D2'],
    observe: ['A8','D2','A1','D7','A3','B1','D6','B4'],
    reveal: ['B2','A6','B8','D1','B4','A8','D4','B1'],
    resolve: ['A8','B2','A6','B7','D2','D7'],
    detail: ['D6','B1','D4','A6','B4','A4'],
    pursuit: ['B4','D2','B5','B12','D1','B9','A5'],
    speech: ['A8','A6','B4','D2','A1','B1','D7']
  },
  product: {
    establish: ['D4','A2','A1','B8','D5','A7','B2','B4'],
    observe: ['A1','B1','D7','A3','A8','B7','D6'],
    reveal: ['A6','D4','B1','B2','B8'],
    resolve: ['B7','D7','A6','D4','B2','B4'],
    detail: ['D6','B1','D4','A6','A4','B4','D7'],
    pursuit: ['B4','D4','A6','B1','D1','A5'],
    speech: ['A8','A6','B4','D2','A1']
  },
  action: {
    establish: ['D1','B8','B4','B3','B9','A7','B5','D5'],
    observe: ['B1','B4','D7','A1','B7','A8','B12','D6'],
    reveal: ['B2','B8','D1','A6','B6','B16','B5'],
    resolve: ['B7','A6','B2','B4','D7','A7'],
    detail: ['D6','B1','B4','D4','A6'],
    pursuit: ['B4','D1','B3','B12','B5','B14','B15','B9','B7'],
    speech: ['A8','A6','B4','D2','B1']
  }
}
const axes = {
  A1:'horizontal', A2:'vertical', A3:'mixed', A4:'in', A5:'horizontal', A6:'in', A7:'mixed', A8:'none',
  B1:'horizontal', B2:'orbit', B3:'in', B4:'mixed', B5:'orbit', B6:'in', B7:'out', B8:'mixed',
  B9:'mixed', B10:'orbit', B11:'arc', B12:'mixed', B13:'orbit', B14:'orbit', B15:'mixed', B16:'in',
  D1:'mixed', D2:'none', D3:'orbit', D4:'arc', D5:'mixed', D6:'none', D7:'horizontal'
}
const roleIntent = {
  zh: {
    speech: '用真实的目光和有朝气的表情接住口播，把观众当成同行的人。',
    detail: '让细节的变化清楚可辨，给观众一个想靠近看的瞬间。',
    pursuit: '把动作的方向、速度和去向讲清楚，让节奏带着观众往前。',
    reveal: '借近处的轮廓打开空间，让下一秒有发现感。',
    establish: '用有行动感的开场把观众带进现场。',
    resolve: '在动作结束处留一口气，让余味继续。',
    observe: '让观众看清动作的起止，也留一点想象。'
  },
  en: {
    speech: 'Hold the spoken moment with direct eyes and lively expression, as if addressing a friend.',
    detail: 'Make the changing detail legible and give the audience a reason to lean in.',
    pursuit: 'Make direction, speed and destination clear so the motion pulls the viewer forward.',
    reveal: 'Use the near contour to open the space and make the next beat feel discovered.',
    establish: 'Open with movement that brings the viewer into the scene.',
    resolve: 'Leave a breath after the action so the feeling keeps going.',
    observe: 'Keep the start and end of the action legible, with a little room to wonder.'
  }
}

function directionOf(value) {
  if (/\bleft to right\b/i.test(value)) return 'right'
  if (/\bright to left\b/i.test(value)) return 'left'
  const z = []
  if (/向左|往左|右往左|右至左|右到左|\bleft\b/iu.test(value)) z.push('left')
  if (/向右|往右|左往右|左至右|左到右|\bright\b/iu.test(value)) z.push('right')
  if (/向上|往上|仰拍|抬升|\bup(?:wards?)?\b/iu.test(value)) z.push('up')
  if (/向下|往下|俯拍|下降|\bdown(?:wards?)?\b/iu.test(value)) z.push('down')
  return z.length === 1 ? z[0] : 'unknown'
}

function spokenSeconds(line, en) {
  if (!line) return 0
  return en ? (line.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu) ?? []).length / 2.5 :
    [...line.replace(/[\p{P}\s]/gu, '')].length / 4.2
}

function profileShot(brief, shot, i) {
  const c = shot.card
  const raw = brief.beats[i] ?? {}
  const o = brief.motion.shots?.[shot.id] ?? {}
  const id = shot.id
  const authoredCamera = has(raw, ['camera','cameraMovement','camera_movement'])
  check(!authoredCamera, id, 'version 2 selects by motion_id; omit free-text camera', 'MOTION_CONFLICT')
  const framed = has(raw, ['framing','composition'])
  const authoredPurpose = has(raw, ['purpose','director_instruction'])
  const frames = shot.seconds * fps
  const en = brief.language === 'en'
  const visual = [c.subject,c.scene,c.action,c.purpose].filter(Boolean).join('。')
  const speech = c.line ? spokenSeconds(c.line, en) : 0
  const talking = Boolean(c.cast && c.line)
  const dense = talking && shot.seconds - speech < 1.5
  const askedGenre = brief.motion.genre ?? 'auto'
  const dynamic = /冲刺|奔跑|飞过|飞向|飞掠|越过|驶过|疾驰|飞驰|滑行|追赶|冲进|冲向|跳起|蹦|sprint|rac(e|ing)|flies|flying|running|speeds past|slides past|rush/i.test(c.action + '。' + c.purpose)
  const detail = /特写|纹理|细节|工艺|边缘|微距|食物|蒸汽|热气|质感|香气|米粉|拌粉|瓦罐|面条|汤|小吃|close[- ]up|detail|texture|macro|steam/i.test(visual)
  const vertical = /上方|高耸|高塔|楼顶|塔尖|飞檐|檐角|柱顶|山峰|山巅|耸立|tower|summit|spire|canopy|rooftop/i.test(visual)
  const topic = askedGenre !== 'auto' ? askedGenre : brief.product ? 'product' :
    (c.cast && c.line) ? 'portrait' : dynamic ? 'action' : detail ? 'product' : 'travel'
  const role = talking ? 'speech' : (o.focus || detail || topic === 'product') ? 'detail' :
    (dynamic || topic === 'action') ? 'pursuit' : vertical ? 'reveal' :
      i === 0 ? 'establish' : i === brief.beats.length - 1 ? 'resolve' : 'observe'
  const subjectDirection = o.subjectDirection ?? directionOf(c.action.replace(/(?:焦点|焦距|相机|镜头|摄影机|\b(?:focus|camera)\b)[^，。；,;]*/giu, ''))
  return { i, id, c, raw, o, frames, seconds: shot.seconds, start: shot.start, en, framed, authoredPurpose,
    talking, dense, topic, role, dynamic, detail, visual, vertical, subjectDirection,
    frameText: en ? 'en' : 'zh' }
}

function frameWindow(s) {
  if (s.o.window) return [...s.o.window]
  const n = s.frames
  const cue = s.o.cue, line = s.c.line
  const position = cue && line ? line.indexOf(cue) : -1
  const start = position < 0 ? Math.round(n * (s.o.focus ? .38 : .18)) :
    Math.min(n - 24, Math.max(8, Math.round(n * position / line.length)))
  const end = s.o.focus || position >= 0 ? Math.min(n - 6, start + Math.max(12, Math.round(n * (s.o.focus ? .18 : .35)))) : Math.round(n * .78)
  return [Math.max(0, start), Math.max(start + 1, end)]
}

function visibilityRule(t, view) {
  if (view === 'single' && t.trajectory.space !== 'single') return '单一视角不能推断画外空间'
  if (view !== 'multi' && t.trajectory.space === 'multi') return '该运镜需要多视角依据'
  return null
}
function cueMatched(t, s) {
  if (!t.cues?.length) return false
  return t.cues.some(cue => s.visual.includes(cue) || (s.o.cue ?? '').includes(cue) || (s.o.opening ?? '').includes(cue) || (s.o.landing ?? '').includes(cue))
}

function localOptions(s, intensity, total) {
  const all = [], rejected = []
  const pref = PREFERENCES[s.topic]?.[s.role] ?? []
  function reject(id, reason) { rejected.push({ motion_id: id, reason }) }
  for (const t of MOTION_LIBRARY.motions) {
    const id = t.motion_id
    const explicit = s.o.motion_id === id
    if (s.o.motion_id && !explicit) { reject(id, '已有指定 motion_id'); continue }
    const vis = visibilityRule(t, s.o.view ?? 'open')
    if (vis) {
      if (explicit) check(false, s.id, id + ' ' + vis, 'MOTION_VIEW_MISMATCH')
      reject(id, vis); continue
    }
    if (t.requiresCast && !s.c.cast) {
      if (explicit) check(false, s.id, id + ' requires an on-camera character', 'MOTION_CONFLICT')
      reject(id, '需要出镜人物'); continue
    }
    if (!explicit) {
      if (s.o.locked) { reject(id, '已锁定其他运镜'); continue }
      if (s.frames < t.minSeconds * fps) { reject(id, `镜头短于${t.minSeconds}秒，优先主体可读`); continue }
      if (t.needsPrevious && s.i === 0) { reject(id, '首镜没有上一镜可接力'); continue }
      if (t.needsNext && s.i === total - 1) { reject(id, '末镜没有下一镜可接力'); continue }
      if (t.requiresMatch && !s.o.match) { reject(id, '需要明确的前后遮挡/构图接力线索 match'); continue }
      if (t.cues?.length && !cueMatched(t, s)) { reject(id, '缺少该装置的语义触发线索：' + t.cues.join('/')); continue }
      if (s.dense && !['A8','D2'].includes(id)) { reject(id, '密集口播只保留脸部和口型稳定'); continue }
      if (s.o.focus && !['A8','D6','D2'].includes(id)) { reject(id, '本镜已有移焦任务，镜头运动须让位或交给移轴焦平面'); continue }
      if ((t.group === 'A' || t.group === 'D' || t.group === 'B') && t.trajectory.space === 'multi' && s.o.view !== 'multi') {
        reject(id, '多视角未声明'); continue
      }
    }
    let cost = pref.indexOf(id)
    const matched = []
    if (cost < 0) cost = 7
    else matched.push(s.en ? s.topic + ' ' + s.role : `${s.topic === 'travel' ? '旅行' : s.topic === 'portrait' ? '人物' : s.topic === 'product' ? '细节' : '动作'}·${{establish:'开场建立',observe:'观察',reveal:'揭示',resolve:'收束',detail:'细节',pursuit:'追逐',speech:'口播'}[s.role]}`)
    if (t.cues?.length && cueMatched(t, s)) { cost -= 1.5; matched.push(s.en ? 'semantic cue matched' : '动作线索命中') }
    if (s.o.focus && id === 'D6') { cost -= 2; matched.push(s.en ? 'owns the focus shift' : '由焦平面承担移焦') }
    if (s.dense && id === 'D2') { cost -= 1; matched.push(s.en ? 'face stays locked' : '脸部锁定，保护口型') }
    if (s.talking && ['D2','A8','A6'].includes(id)) { cost -= .5; matched.push(s.en ? 'protects the spoken eyeline' : '保护口播视线') }
    if (id === 'D1' && s.i === 0 && s.topic === 'travel') { cost -= .5; matched.push(s.en ? 'city fly-through hook' : '开场一条路冲进城市') }
    if (id === 'B8' && s.i === 0 && s.topic === 'travel') { cost -= .5; matched.push(s.en ? 'opens the world' : '从局部打开整座城') }
    if (s.o.match && ['A1','A2','A3','A4','A5'].includes(id)) { cost -= 1; matched.push(s.en ? 'uses the supplied match cue' : '使用给定接镜线索') }
    if (s.o.motion_id) { cost = -4; matched.push(s.en ? 'explicit motion_id' : '遵循指定 motion_id') }
    if (t.cool) cost += intensity === 'bold' ? -0.75 : intensity === 'calm' ? 1.5 : 0
    if (s.o.locked) cost -= .25
    all.push({ motion_id: id, name: t.name, cost: Number(cost.toFixed(2)), cool: t.cool, matched,
      tech: t, explicit })
  }
  if (!all.length) check(false, s.id, 'no compatible advanced motion', 'MOTION_CONFLICT')
  all.sort((a,b) => a.cost - b.cost || MOTION_LIBRARY.motions.findIndex(m => m.motion_id === a.motion_id) - MOTION_LIBRARY.motions.findIndex(m => m.motion_id === b.motion_id))
  // Keep the public shortlist small but never hide the only cool choices.
  let shortlist = all.slice(0, 5)
  if (!shortlist.some(x => x.cool)) {
    const firstCool = all.find(x => x.cool)
    if (firstCool) shortlist = [...shortlist.slice(0, 4), firstCool]
  }
  if (s.o.motion_id) shortlist = all.filter(x => x.explicit)
  for (const x of all) if (!shortlist.includes(x)) {
    reject(x.motion_id, x.cool ? '综合适配与连续性成本高于入选短名单' : '综合适配成本高于入选短名单')
  }
  return { shortlist, rejected }
}

function edgeCost(prev, next, prevS, nextS) {
  const repeats = prev.motion_id === next.motion_id
  const reverse = !repeats && ((axes[prev.motion_id] === 'in' && axes[next.motion_id] === 'out') ||
    (axes[prev.motion_id] === 'out' && axes[next.motion_id] === 'in'))
  const crosses = false
  let cost = 0
  const reasons = []
  if (repeats) { cost += 6; reasons.push('同一运镜连续重复，增加切换成本') }
  if (reverse) { cost += 2; reasons.push('推拉方向反转，增加连续成本') }
  if (nextS.o.match) { cost -= 1.25; reasons.push('使用给定接镜线索') }
  if (['A1','A2','A3'].includes(next.motion_id)) {
    if (prevS && nextS.o.match) cost -= 1.25
    else if (prevS) cost += 1
  }
  if (prev.cool && next.cool && prev.tech.group === next.tech.group && !repeats) cost += .25
  if (next.role === 'speech' && prev.cool && next.cool) cost += .25
  return { cost: Number(cost.toFixed(3)), repeats, reverse, crosses, reasons }
}

function choose(rows, intensity) {
  const n = rows.length
  const minCool = Math.max(1, Math.ceil(n * COOL_MIN_SHARE))
  let layer = new Map()
  for (const [j, c] of rows[0].options.entries()) {
    const used = c.cool ? 1 : 0
    layer.set(`${used}|${j}`, { cost: c.cost, used, j, prev: null })
  }
  const parents = [layer]
  for (let i = 1; i < n; i++) {
    const next = new Map()
    for (const [prevKey, state] of layer) {
      const prev = rows[i - 1].options[state.j]
      for (const [j, c] of rows[i].options.entries()) {
        const e = edgeCost(prev, c, rows[i - 1].row, rows[i].row)
        const used = state.used + (c.cool ? 1 : 0)
        const cost = state.cost + c.cost + e.cost
        const key = `${used}|${j}`
        const old = next.get(key)
        if (!old || cost < old.cost) next.set(key, { cost, used, j, prev: prevKey })
      }
    }
    parents.push(next); layer = next
  }
  let best = null
  for (const [key, state] of layer) if (state.used >= minCool && (!best || state.cost < best.cost)) best = { ...state, key }
  if (!best) {
    check(false, 'motion', `cool quota cannot be met: need ${minCool}/${n} cool shots; unlock or add compatible shots`, 'MOTION_COOL_QUOTA')
  }
  const chosen = Array(n)
  let key = best.key
  for (let i = n - 1; i >= 0; i--) {
    const state = parents[i].get(key)
    chosen[i] = rows[i].options[state.j]
    key = state.prev
  }
  const count = chosen.filter(c => c.cool).length
  return { chosen, minCool, count, share: count / n, cost: Number(best.cost.toFixed(2)) }
}

function pickText(s, zh, en) { return s.en ? en : zh }
function frameSeconds(f) { return Number((f / fps).toFixed(3)) }
const trimEnd = value => String(value).replace(/[\s。．.!！?？；;，,]+$/u, '')

function project(s, selected, prevS, incoming, policy) {
  const { c, o, en } = s
  const t = selected.tech
  const n = s.frames
  const [a,b] = frameWindow(s)
  const framing = s.framed ? c.framing :
    s.talking ? pickText(s, '平视中近景，眼睛清晰，嘴部无遮挡', 'Eye-level medium close-up with clear eyes and mouth') :
    s.topic === 'product' ? pickText(s, '近景，保留轮廓和细节，留出字幕区', 'Close view with legible outlines and caption space') :
    s.topic === 'action' ? pickText(s, '中景，运动方向前方留白', 'Medium view with lead room') :
    s.c.cast ? pickText(s, '中景，眼睛靠近上三分线', 'Medium view with eyes near the upper third') :
    pickText(s, '全景，近处轮廓与远处层次分明', 'Wide view with distinct near and far planes')
  const opening = trimEnd(o.opening ?? (s.framed ? c.framing : (en ? `Clear opening for ${t.motion_id}` : t.start_end.start)))
  const landing = trimEnd(o.landing ?? (s.framed ? c.framing : (en ? `Clear landing for ${t.motion_id}` : t.start_end.end)))
  const camera = (en ? `${t.motion_id} ${t.name}: ` : `高级运镜 ${t.motion_id}「${t.name}」：`) + (en ? t.control.prompt_en : t.control.prompt)
  const focus = o.focus ? { from: o.focus.from, to: o.focus.to } : null
  const depth = focus ? pickText(s, `焦点从${focus.from}一次移至${focus.to}，不回跳`, `Shift focus once from ${focus.from} to ${focus.to} without hunting`) :
    t.motion_id === 'D6' ? pickText(s, '移轴焦平面形成清晰楔形区，沿斜面连续扫过主体，焦点不回跳', 'Tilt-shift focal plane forms a wedge of clarity that sweeps across the subject and never jumps back') :
    t.motion_id === 'A6' ? pickText(s, '推拉变焦时保持主体大小和眼睛清晰，焦点不来回找', 'During the dolly zoom keep the subject the same size and eyes sharp; do not hunt for focus') :
    t.motion_id === 'A8' ? pickText(s, '手持中低速，主体和眼睛清晰，背景保留自然层次', 'Handheld at a medium-low pace: keep eyes and subject sharp with natural background depth') :
    t.motion_id === 'D1' ? pickText(s, '使用超广角第一人称全景深，让江面、远岸和鸟影层次清楚，地平线稳定', 'Use a deep-focus ultra-wide first-person view with clear near and far layers and a steady horizon') :
    pickText(s, '主体保持清晰，背景层次稳定，符合该运镜的景深关系', 'Keep the subject sharp with stable background layers that suit this motion')
  const speed = en ? `Follow the ${t.motion_id} speed profile and keep the action legible from start to finish.` :
    `${trimEnd(t.speed_profile.detail)}；动作方向与速度趋势连续，起落清楚。`
  const composition = pickText(s, `${opening}；落幅：${landing}`, `Start: ${opening}. End: ${landing}`)
  const intent = s.authoredPurpose ? c.purpose : pickText(s, roleIntent.zh[s.role], roleIntent.en[s.role])
  const director = intent
  const beats = []
  function beat(phase, lo, hi, instruction) { if (hi > lo) beats.push({ phase, frames: [lo, hi], instruction }) }
  beat('prepare', 0, a, pickText(s, '起幅：', 'Start on ') + opening)
  const moveParts = [
    a === 0 && o.opening, s.o.cue ? pickText(s, `以“${o.cue}”为节拍`, `Cue on “${o.cue}”`) : '',
    c.action, camera, focus ? depth : '', b === n && o.landing
  ].filter(Boolean).map(trimEnd).filter(Boolean)
  beat('move', a, b, moveParts.join(pickText(s, '。', '. ')))
  beat('settle', b, n, pickText(s, '落幅：', 'End on ') + landing)
  const timeline = beats.map(({ frames:[lo,hi], instruction }) =>
    `${frameSeconds(lo)}${en ? 's' : '秒'}${en ? ' to ' : '至'}${frameSeconds(hi)}${en ? 's' : '秒'}${en ? ', ' : '，'}${instruction}`).join(pickText(s, '。', '. '))
  const transition = !prevS ? pickText(s, '首镜直接开始，不做叠化', 'Open directly without a dissolve') :
    o.match ? pickText(s, `沿用上一镜的${o.match}直切进入，保持方向一致`, `Carry the previous ${o.match} through a straight cut and keep direction consistent`) :
    incoming?.repeats ? pickText(s, '与上一镜相似的动作接住，保持同向，不重新起步', 'Continue the same direction without restarting the action') :
    incoming?.reverse ? pickText(s, '先看清空间关系，再以直切收束，方向不突兀反转', 'Reestablish spatial direction and finish on a straight cut without a jarring reverse') :
    pickText(s, '承接上一镜的落点与动势，直接切入', 'Keep the previous landing point and momentum through a straight cut')
  const fields = {
    camera_movement: camera,
    composition,
    action: c.action,
    depth_of_field: depth,
    timeline,
    pacing: speed,
    director_instruction: director,
    transition
  }
  const startEnd = { start: opening, end: landing, reference: en ? `${t.motion_id} start/end rule` : `${t.motion_id}：${t.start_end.detail}` }
  const control = {
    keyframes: [...new Set([0, a, b, n - 1])].sort((x,y) => x - y).map(frame => ({ frame, at_seconds: frameSeconds(frame) })),
    camera_track: [{ start_frame: a, end_frame: b, path: t.trajectory.type, space: t.trajectory.space,
      control_text: camera }],
    focus_plane: focus ? `${focus.from} -> ${focus.to}` : (t.motion_id === 'D6' ? 'sweeping_wedge' : 'subject'),
    depth: depth,
    prompt_tags: [...t.control.prompt_tags]
  }
  const risks = ['CHECK_ADVANCED_TRAJECTORY']
  if (s.talking) risks.push('CHECK_LIP_VISIBILITY')
  if (s.o.focus) risks.push('CHECK_FOCUS_TIMING')
  if (s.o.view && s.o.view !== 'open') risks.push('CHECK_VISIBLE_SPACE')
  if (s.dense) risks.push('CHECK_SPEECH_MARGIN')
  if (s.o.motion_id) risks.push('EXPLICIT_MOTION_ID')
  const source = { camera: s.o.motion_id ? 'specified' : 'planned', composition: s.framed ? 'authored' : 'planned',
    purpose: s.authoredPurpose ? 'authored' : 'planned', window: o.window ? 'specified' : o.cue && c.line?.includes(o.cue) ? 'line-estimate' : 'estimate' }
  const incomingOut = prevS ? { from: prevS.id, ...incoming, match: o.match ?? null } : null
  return {
    shotId: s.id, sources: source, risks, fallback: t.fallback, startFrame: s.start * fps, frames: n,
    mode: 'custom', direction: 'unknown', origin: s.o.motion_id ? 'specified' : 'planned',
    locked: o.locked ?? false, view: o.view ?? 'open', role: s.role, genre: s.topic,
    peak: Boolean(selected.cool && policy.intensity !== 'calm'),
    opening, landing, subjectDirection: s.subjectDirection, cue: o.cue ?? null, focus, beats,
    reason: selected.cool ? pickText(s, `自动最佳匹配：${selected.matched.join('、') || s.topic + '·' + s.role}；高能运镜层级，计入酷炫配额`, `Automatic best match: ${selected.matched.join(', ') || s.topic + ' ' + s.role}; cool tier counted toward quota`) :
      pickText(s, `自动最佳匹配：${selected.matched.join('、') || s.topic + '·' + s.role}`, `Automatic best match: ${selected.matched.join(', ') || s.topic + ' ' + s.role}`),
    candidates: s.options.map(k => ({ motion_id: k.motion_id, name: k.name, cost: k.cost, cool: k.cool,
      reason: k.matched.join(pickText(s, '、', ', ')) || pickText(s, '可行的通用候选', 'general compatible candidate') })),
    rejected: s.rejected,
    incoming: incomingOut, fields,
    advanced: true,
    motion_id: t.motion_id, name: t.name, category: t.category, cool: t.cool,
    trajectory: { ...t.trajectory, move_frames: [a,b] },
    speed_profile: { ...t.speed_profile, move_frames: [a,b] },
    lens_device: { ...t.lens_device },
    start_end: startEnd,
    continuity: {
      rule: t.continuity,
      action_phase: s.dense ? 'face_lock_only' : 'carry_forward',
      screen_direction: s.o.subjectDirection && s.o.subjectDirection !== 'none' ? s.o.subjectDirection : 'keep_cut_axis',
      focal_jump_max_pct: 20,
      occluder_owned: t.motion_id === 'A4' ? 'same physical object or space position in adjacent shot' : null
    },
    control,
    qc: { ...t.qc },
    tags: [...t.tags],
    fallback_condition: t.fallback === 'A8' ? pickText(s, '轨迹不可用或主体丢失时降速回退A8', 'Fallback to A8 if the path is unusable or the subject is lost') :
      pickText(s, `不达标时回退${t.fallback}`, `Fall back to ${t.fallback} if QC fails`),
    ...(s.o.focus ? {} : {})
  }
}

export function coolQuota(shots) {
  const total = shots.length
  const minimum = Math.max(1, Math.ceil(total * COOL_MIN_SHARE))
  const count = shots.filter(s => s.cool).length
  return { schema: 'edit-mini/cool-quota-v1', minimumShare: COOL_MIN_SHARE, total, minimum, count,
    share: count / total, satisfied: count >= minimum,
    countedMotionIds: shots.filter(s => s.cool).map(s => s.motion_id),
    excludedBasicIds: ['A1','A2','A3','A8'] }
}

export function planAdvancedMotion(brief, shots) {
  check(Array.isArray(shots) && shots.length > 0 && shots.length <= 90 && Array.isArray(brief?.beats) &&
    brief.beats.length === shots.length, 'motion', 'expected 1 to 90 timed shots')
  validateAdvancedMotion(brief.motion, shots.length)
  const { genre = 'auto', intensity = 'balanced' } = brief.motion
  const rows = []
  let cursor = 0
  for (const [i, shot] of shots.entries()) {
    check(shot?.id === 'S' + String(i + 1).padStart(2, '0') && shot.card && brief.beats[i] &&
      shot.start === cursor && Number.isSafeInteger(shot.seconds) && shot.seconds >= 2 && shot.seconds <= 45,
      shot?.id ?? i, 'expected normalized, consecutive timed shots')
    cursor += shot.seconds
    const s = profileShot(brief, shot, i)
    const { shortlist, rejected } = localOptions(s, intensity, shots.length)
    s.options = shortlist
    s.rejected = rejected
    rows.push({ row: s, options: shortlist, rejected })
  }
  check(cursor === brief.seconds && cursor <= 180, 'motion', 'total length differs from the brief')
  const result = choose(rows, intensity)
  const policyBase = { intensity }
  const projected = rows.map((r, i) => {
    const selected = result.chosen[i]
    const prevSelected = i ? result.chosen[i - 1] : null
    const incoming = i ? edgeCost(prevSelected, selected, rows[i - 1].row, r.row) : null
    return project(r.row, selected, i ? rows[i - 1].row : null, incoming, policyBase)
  })
  const quota = coolQuota(projected)
  check(quota.satisfied, 'motion', `cool quota not satisfied (${quota.count}/${quota.total})`, 'MOTION_COOL_QUOTA')
  const meta = { schema: 'edit-mini/motion-v2', library: MOTION_LIBRARY.schema, fps, frames: cursor * fps,
    intensity, genre, cost: result.cost, policy: quota, catalog: MOTION_LIBRARY.motions.length }
  return { ...meta, shots: projected }
}

export { fps as MOTION_FPS, COOL_MIN_SHARE }
