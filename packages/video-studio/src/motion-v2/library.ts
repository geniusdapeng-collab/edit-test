// @ts-nocheck
// Ported unchanged from edit-mini main 8b5c5fa (motion-library.mjs): versioned 31-shot advanced camera library.
// The versioned advanced camera library. Data only: no file access, model, clock or network.
// `trajectory.space` is the visibility requirement used by the planner:
// single = same discovered view, open = a wider continuous space, multi = verified multiple views.
const QC = Object.freeze({
  trajectory_error_pct: 5,
  speed_curve_error_pct: 15,
  subject_lock_error_pct: 10,
  composition_match_error_pct: 10,
  focal_jump_max_pct: 20,
  motion_blur_peak_aligned_to_cut: true,
  occluder_full_frame_frames: [2, 4],
  focus_plane_error: 'readable',
  clipping: false,
  fps_shutter_consistent: true,
  identity_consistent: true
})

const motion = spec => Object.freeze({ ...spec, qc: Object.freeze({ ...QC, ...(spec.qc ?? {}) }) })
const raw = [
  {
    motion_id: 'A1', name: '同向横移匹配', category: '基础匹配', group: 'A', cool: false,
    trajectory: { type: 'match_horizontal', axis: 'horizontal', space: 'open', detail: '摄影机水平横移；前后镜头同方向、近似速度。' },
    speed_profile: { type: 'linear', speed_m_s: [0.5, 1], detail: '0.5–1 m/s，匀速。' },
    lens_device: { focal: '与前后镜接近', device: '轨道或稳定器', detail: '焦段差≤20%，沿运动方向稳定横移。' },
    start_end: { start: '与上一镜落幅构图相似，前景保留运动层。', end: '主体位置与景别对应，保持同向运动趋势。', detail: '起幅与落幅构图相似，前景保留运动层。' },
    continuity: '动作相位承接；速度方向不反转；速度差≤30%；焦段差≤20%；主体位置偏差≤10%；遮挡物须有空间归属。',
    control: { prompt: '摄影机沿水平方向匀速横移；前后镜头同向，起落幅构图相似，前景保留运动层。', prompt_en: 'Track horizontally at constant speed in the same direction as the incoming cut; keep similar framing and a moving foreground layer.', prompt_tags: ['horizontal_track', 'match_move'] },
    fallback: 'A8', tags: ['横移', '匹配', '前景运动层'], minSeconds: 3, needsPrevious: true, requiresMatch: true
  },
  {
    motion_id: 'A2', name: '同向升降匹配', category: '基础匹配', group: 'A', cool: false,
    trajectory: { type: 'match_vertical', axis: 'vertical', space: 'open', detail: '摄影机垂直上升或下降，前后镜头同向同速。' },
    speed_profile: { type: 'linear', speed_m_s: [0.3, 0.8], detail: '0.3–0.8 m/s，匀速。' },
    lens_device: { focal: '与前后镜接近', device: '升降臂或稳定器', detail: '焦段差≤20%，垂直运动平稳。' },
    start_end: { start: '与上一镜落幅的尺度及主体位置对应。', end: '景别接近，主体屏幕位置保持对应。', detail: '起止景别接近，主体位置对应。' },
    continuity: '动作相位承接；升降方向不反转；速度差≤30%；焦段差≤20%；景别跳变≤1级。',
    control: { prompt: '摄影机垂直匀速上升或下降，延续上一镜的同向运动，起止景别接近。', prompt_en: 'Crane vertically at constant speed in the same direction as the incoming cut; keep scale and subject position consistent.', prompt_tags: ['vertical_crane', 'match_move'] },
    fallback: 'A8', tags: ['升降', '匹配', '垂直'], minSeconds: 3, needsPrevious: true, requiresMatch: true
  },
  {
    motion_id: 'A3', name: '相似构图运动匹配', category: '基础匹配', group: 'A', cool: false,
    trajectory: { type: 'match_composition', axis: 'mixed', space: 'open', detail: '摄影机沿相似方向、相似速度运动；主体形状与屏幕位置对应。' },
    speed_profile: { type: 'linear', inertia: 'continuous', detail: '匀速，运动惯性连续。' },
    lens_device: { focal: '与前后镜匹配', device: '轨道或稳定器', detail: '焦段与运动方向匹配。' },
    start_end: { start: '上一镜落幅的构图参数是这一镜起幅的输入。', end: '主体形状、屏幕位置与运动方向继续对应。', detail: '前后镜头起幅构图相似，落幅可被后镜承接。' },
    continuity: '动作相位承接；方向趋势一致；前一镜落幅构图作为后一镜起幅条件；焦段差≤20%。',
    control: { prompt: '沿相似方向与惯性连续运动，让主体形状和屏幕位置完成构图匹配。', prompt_en: 'Carry a similar direction and motion inertia across the cut so subject shape and screen position match.', prompt_tags: ['match_cut', 'composition_match'] },
    fallback: 'A8', tags: ['构图匹配', '运动惯性', '接力'], minSeconds: 3, needsPrevious: true, requiresMatch: true
  },
  {
    motion_id: 'A4', name: '前景遮罩推进', category: '基础匹配', group: 'A', cool: true,
    trajectory: { type: 'occluder_push', axis: 'in', space: 'single', detail: '摄影机向遮挡物推进，遮挡物占满画面2–4帧后再揭示下一空间。' },
    speed_profile: { type: 'accelerating', detail: '推进加速；在遮罩峰值切换。' },
    lens_device: { focal: '中长焦', device: '手持或轨道', detail: '中长焦推进；遮挡物运动方向与下一镜入口同向。' },
    start_end: { start: '主体清晰，前景遮挡物在画内可见。', end: '遮挡物占满画面2–4帧，下一镜揭示同一遮挡物后的内容。', detail: '起幅主体清晰，落幅被前景遮满。' },
    continuity: 'E3：遮挡物在前后镜中属于同一物理对象或同一空间位置；下一镜必须揭示新信息；不可用纯剪辑遮罩。',
    control: { prompt: '摄影机向真实前景遮挡物加速推进，让遮挡物在画面中占满2至4帧，并在下一镜从同一遮挡物后揭示新的空间。', prompt_en: 'Push toward a real foreground occluder until it fills the frame for two to four frames; the next shot reveals new information from behind that same physical occluder.', prompt_tags: ['foreground_wipe', 'occluder_push'] },
    fallback: 'A1', tags: ['前景遮挡', '推进', '遮罩转场'], minSeconds: 2, needsPrevious: true, needsNext: true, requiresMatch: true,
    qc: { occluder_full_frame_frames: [2, 4] }
  },
  {
    motion_id: 'A5', name: '甩镜运动模糊', category: '基础匹配', group: 'A', cool: true,
    trajectory: { type: 'whip_pan', axis: 'horizontal', space: 'open', detail: '摄影机快速水平或垂直甩动，产生运动模糊并完成切换。' },
    speed_profile: { type: 'whip', detail: '高速甩动；在运动模糊峰值切换。' },
    lens_device: { focal: '广角或中焦', device: '手持', detail: '广角或中焦手持甩镜。' },
    start_end: { start: '起幅主体清晰可辨。', end: '落幅为与下一镜入口同向的运动模糊空镜。', detail: '起幅有主体，落幅为模糊空镜。' },
    continuity: '甩动方向与下一镜入口运动同向；运动模糊峰值与切点对齐；避免与长焦压缩匹配同为主运动。',
    control: { prompt: '摄影机高速甩动，在运动模糊峰值处切换，落幅保持空镜；下一镜从同向运动承接。', prompt_en: 'Whip the camera quickly in one direction and cut on the peak of motion blur; let the next shot continue in the same direction.', prompt_tags: ['whip_pan', 'motion_blur'] },
    fallback: 'A1', tags: ['甩镜', '运动模糊', '转场'], minSeconds: 2, needsNext: true,
    qc: { motion_blur_peak_aligned_to_cut: true }
  },
  {
    motion_id: 'A6', name: '推拉变焦', category: '基础匹配', group: 'A', cool: true,
    trajectory: { type: 'dolly_zoom', axis: 'in', space: 'single', detail: '机位推进2–3m同时反向变焦，或拉远同时推近变焦。', distance_m: [2, 3] },
    speed_profile: { type: 'matched', detail: '推进与变焦速度匹配，主体大小相近而透视改变。' },
    lens_device: { focal: '变焦镜头', device: '轨道或稳定器', detail: '机位移动与焦距变化反向匹配。' },
    start_end: { start: '主体居中，起始大小稳定。', end: '主体仍保持相近大小，空间压缩或拉伸形成透视冲击。', detail: '起止构图中心主体大小相近，透视改变。' },
    continuity: '推进与变焦同步反向；主体屏幕位置偏差≤10%；抓稳眼睛或主要轮廓，避免焦点来回找。',
    control: { prompt: '机位向前推进2至3米，同时反向变焦，让主体在画面中的大小近乎不变而背景透视明显伸展；或反向拉远并推近变焦。', prompt_en: 'Dolly in two to three metres while zooming out in the opposite direction, keeping the subject the same size while the background perspective stretches; or reverse the pair.', prompt_tags: ['dolly_zoom', 'perspective_shift'] },
    fallback: 'A1', tags: ['推拉变焦', '透视', '眩晕感'], minSeconds: 2,
    qc: { trajectory_error_pct: 5, composition_match_error_pct: 10 }
  },
  {
    motion_id: 'A7', name: '移动延时', category: '基础匹配', group: 'A', cool: true,
    trajectory: { type: 'moving_timelapse', axis: 'mixed', space: 'open', detail: '轨道、无人机或车载连续移动延时，沿明确轨迹到达新位置。' },
    speed_profile: { type: 'timelapse', detail: '低速连续，时间被压缩，空间连续展开。' },
    lens_device: { focal: '广角', device: '轨道、无人机或车载', detail: '延时摄影与连续移动配合。' },
    start_end: { start: '建立空间及第一处地标。', end: '沿轨迹抵达新位置，空间关系和节奏发生变化。', detail: '起幅建立空间，落幅沿轨迹到达新位置。' },
    continuity: '移动轨迹连续，光线随时间自然变化；起落幅地标不可瞬移；避免在两镜间反向跳回起点。',
    control: { prompt: '用连续移动延时沿一条清晰轨迹从第一处空间驶向第二处空间，让云影、人流或车流在延时中流动。', prompt_en: 'Move continuously in a timelapse along one clear track from the first location to a new one, with clouds, crowds or traffic flowing through time.', prompt_tags: ['moving_timelapse', 'time_compression'] },
    fallback: 'A1', tags: ['移动延时', '轨迹', '空间展开'], minSeconds: 3
  },
  {
    motion_id: 'A8', name: '手持有机晃动', category: '基础匹配', group: 'A', cool: false,
    trajectory: { type: 'handheld', axis: 'none', space: 'single', detail: '手持跟拍，保留呼吸感和轻微不规则晃动。' },
    speed_profile: { type: 'organic', detail: '中低速，随主体节奏。' },
    lens_device: { focal: '广角至中焦', device: '手持或轻稳定器', detail: '轻量手持，保留呼吸感。' },
    start_end: { start: '自然跟随主体，画面不过度规整。', end: '重新构图，保留轻微呼吸感。', detail: '起幅跟随主体，落幅重新构图。' },
    continuity: '晃动强度克制，主体始终可辨；口播时耳朵、眼睛和嘴部无遮挡；动势与主体节奏一致。',
    control: { prompt: '手持跟拍，保留轻微不规则的呼吸感与自然晃动，随主体节奏移动并在落幅重新构图。', prompt_en: 'Follow handheld with subtle breathing and organic sway, moving with the subject and recomposing in the final frame.', prompt_tags: ['handheld', 'organic_sway'] },
    fallback: 'A1', tags: ['手持', '呼吸感', '有机晃动'], minSeconds: 2
  },
  {
    motion_id: 'B1', name: '长焦压缩动态视差', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'telephoto_parallax', axis: 'horizontal', space: 'open', detail: '70–200mm低角度，摄影机缓慢横移或推进，前中后三层以不同速度掠过。' },
    speed_profile: { type: 'slow_linear', detail: '缓慢匀速；主体慢，背景高速掠过。' },
    lens_device: { focal_mm: [70, 200], device: '长焦、低机位', detail: '70–200mm长焦，低机位。' },
    start_end: { start: '前、中、后三层平面清晰，主体轮廓可辨。', end: '主体被长焦压缩突出，背景层次形成强烈视差。', detail: '起幅三层平面清晰，落幅主体被压缩突出。' },
    continuity: '保持同一主体焦点；运动方向在切点一致；避免长焦压缩与甩镜同为主运动；焦段跳变需缓冲。',
    control: { prompt: '使用70至200mm长焦、低机位，摄影机缓慢横移或推进；前景、中景、背景明显分层，三层以不同速度掠过，主体被压缩突出。', prompt_en: 'Use a 70–200mm telephoto from a low position, slowly truck or push; keep three depth layers moving at different speeds so the subject pops under compression.', prompt_tags: ['telephoto', 'parallax', 'low_angle'] },
    fallback: 'A1', tags: ['长焦压缩', '动态视差', '三层景深'], minSeconds: 3,
    qc: { focal_jump_max_pct: 20 }
  },
  {
    motion_id: 'B2', name: '螺旋环绕英雄', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'spiral_orbit', axis: 'orbit', space: 'multi', detail: '围绕主体180°–360°环绕，同时螺旋上升或下降。', orbit_deg: [180, 360] },
    speed_profile: { type: 'medium_orbit', detail: '中速环绕；慢动作单次≤1.5秒。' },
    lens_device: { focal: '长焦', device: '环绕轨道或稳定器', detail: '长焦环绕，保持主体居中。' },
    start_end: { start: '主体居中，背景环绕关系清楚。', end: '仰拍脸部或主体英雄轮廓定格，缓缓收稳。', detail: '起幅主体居中，落幅仰拍脸部定格。' },
    continuity: '环绕需多视角依据；一整圈保持旋转方向；动作相位承接；慢动作段≤1.5秒且与加速段对齐。',
    control: { prompt: '围绕主体以中速螺旋环绕180至360度并向上或向下升降，保持主体居中；高潮处可让慢动作不超过1.5秒，落幅仰拍英雄轮廓定格。', prompt_en: 'Spiral orbit 180–360 degrees around the hero while rising or descending, keeping the subject centred; allow at most 1.5 seconds of slow motion before an upward hero lock-off.', prompt_tags: ['spiral_orbit', 'hero_shot'] },
    fallback: 'B13', tags: ['螺旋环绕', '英雄', '仰拍'], minSeconds: 4, requiresCast: false,
    qc: { orbit_deg: [180, 360], slow_motion_max_seconds: 1.5 }
  },
  {
    motion_id: 'B3', name: '冲撞式贴地推进', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'low_crash_push', axis: 'in', space: 'single', detail: '低角度贴地，摄影机迎面冲向爆炸或碰撞点，保留可控晃动。' },
    speed_profile: { type: 'accelerating_impact', detail: '加速推进，撞击瞬间最快。' },
    lens_device: { focal: '广角', device: '重型稳定车或防滚架', detail: '低角度贴地广角，保留可控晃动。' },
    start_end: { start: '贴地前景占据画面下缘，冲向碰撞点。', end: '物体迎面占满画面，撞击点清晰。', detail: '起幅贴地前景，落幅物体迎面占满画面。' },
    continuity: '与D2身体锁定互斥；撞击方向与主体运动一致；冲击前不切不可读空镜；穿模或路径失败回退A1。',
    control: { prompt: '摄影机贴地低角度迎面加速冲向爆炸或碰撞点，保留可控晃动，在撞击瞬间达到最快；物体最后迎面占满画面。', prompt_en: 'Push low and fast toward an impact point with controlled shake, peaking at the collision as the object fills the frame.', prompt_tags: ['low_push', 'impact', 'controlled_shake'] },
    fallback: 'A1', tags: ['贴地推进', '冲撞', '广角'], minSeconds: 3, cues: ['碰撞', '爆炸', '撞击', '冲撞', '撞击点', '火花']
  },
  {
    motion_id: 'B4', name: '速度斜坡', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'speed_ramp', axis: 'mixed', space: 'single', detail: '高速运动→关键节点慢动作→恢复高速，速度曲线在镜内连续变化。' },
    speed_profile: { type: 'fast_slow_fast', detail: '快—慢—快；慢动作单次≤1.5秒。' },
    lens_device: { focal: '高帧率拍摄，稳定器', device: '高帧率与稳定器', detail: '高帧率捕捉关键节点，稳定器保持主体可读。' },
    start_end: { start: '起幅已经是高速运动，动作方向明确。', end: '关键动作完成后恢复同向高速，节奏继续。', detail: '起幅高速运动，落幅恢复同向运动。' },
    continuity: '速度慢下来后不反向；慢动作≤1.5秒；高帧率与速度斜坡匹配；动作相位承接，避免停住重来。',
    control: { prompt: '用速度斜坡完成一个动作：起幅已经高速运动，关键节点放慢到高帧率慢动作且不超过1.5秒，随后恢复同向高速并把动作收完。', prompt_en: 'Use a speed ramp: begin already moving fast, drop into high-frame-rate slow motion for no more than 1.5 seconds at the key beat, then resume the same direction at speed.', prompt_tags: ['speed_ramp', 'high_fps', 'slow_motion'] },
    fallback: 'A8', tags: ['速度斜坡', '慢动作', '高帧率'], minSeconds: 3,
    qc: { slow_motion_max_seconds: 1.5, fps_shutter_consistent: true }
  },
  {
    motion_id: 'B5', name: '旋转芭蕾', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'spin_ballet', axis: 'orbit', space: 'multi', detail: '摄影机与角色或碎片同向旋转，沿平滑弧线运动；失控时转为急促甩镜。' },
    speed_profile: { type: 'rotating_acceleration', detail: '中高速，旋转逐渐加速。' },
    lens_device: { focal: '中焦', device: '稳定器或手持', detail: '平滑弧线与急促甩镜可切换。' },
    start_end: { start: '以环绕主体开场，旋转轴线清楚。', end: '落幅为旋转定格或顺势甩镜，动作方向一致。', detail: '起幅环绕主体，落幅甩镜或旋转定格。' },
    continuity: '摄影机、主体与碎片同向旋转；动作相位与旋转方向连续；避免突然反转；转场可接A5但须对齐模糊峰值。',
    control: { prompt: '让摄影机与角色或碎片同向旋转，沿平滑弧线逐渐提速；在失控点切到短促甩镜或旋转定格，保持同向动势。', prompt_en: 'Rotate with the actor or flying pieces along a smooth arc and build speed; turn the escalation into a short whip or a spin freeze while keeping the rotation direction.', prompt_tags: ['spin_ballet', 'orbit', 'kinetic'] },
    fallback: 'B13', tags: ['旋转芭蕾', '弧线', '碎片'], minSeconds: 4
  },
  {
    motion_id: 'B6', name: '介质穿透旋转', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'pass_through_rotate', axis: 'in', space: 'multi', detail: '摄影机穿过头盔面罩、屏幕或玻璃，在介质内旋转，再旋出；视角在第三人称与第一人称间切换。' },
    speed_profile: { type: 'medium_pass', detail: '中速穿透，旋转连续。' },
    lens_device: { focal: '广角', device: '手持或机械臂', detail: '广角穿透，保持介质边缘的空间连续。' },
    start_end: { start: '第三人称，介质（面罩、屏幕或玻璃）位于主体前方。', end: '在介质内旋转后旋出，回到第三人称并保持主体可辨。', detail: '起幅第三人称，落幅第一人称再回第三人称。' },
    continuity: '介质前后连续、焦点平面连续；进出方向一致；身份与外观一致；需多视角依据。',
    control: { prompt: '摄影机穿过同一块头盔面罩、屏幕或玻璃，在介质内部连续旋转，再旋出回到第三人称；进入与退出方向连续，主体身份清晰。', prompt_en: 'Pass through a visor, screen or glass, spin continuously inside the medium, then exit back to third person; preserve direction, focus and identity.', prompt_tags: ['portal_pass', 'rotate', 'pov_shift'] },
    fallback: 'B8', tags: ['介质穿透', '旋转', '第一人称'], minSeconds: 4
  },
  {
    motion_id: 'B7', name: '深焦反向跟拍', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'reverse_deep_focus', axis: 'out', space: 'open', detail: '摄影机匀速向后移动，前、中、背景保持焦点和纵深关系。' },
    speed_profile: { type: 'constant_reverse', detail: '匀速后退。' },
    lens_device: { focal: '广角大景深', device: '轨道', detail: '广角大景深，三层保持清晰。' },
    start_end: { start: '前中后三层清晰，主体在纵深中有位置。', end: '反向移动后三层纵深关系保持，画面不丢失环境。', detail: '起幅三层次清晰，落幅纵深关系保持。' },
    continuity: '匀速后移；三层焦点都清晰；与D1 FPV同用需限制景深与路径；不改变主体屏幕方向。',
    control: { prompt: '摄影机以广角深焦匀速向后移动，前景、中景和背景始终清晰，三层纵深关系保持，像跟着主体后退但让环境不断展开。', prompt_en: 'Retreat at a steady pace with a wide deep-focus lens; keep foreground, middle ground and background all sharp as the depth relationship unfolds.', prompt_tags: ['reverse_track', 'deep_focus'] },
    fallback: 'A1', tags: ['反向跟拍', '深焦', '纵深'], minSeconds: 3
  },
  {
    motion_id: 'B8', name: '升降横移环境建立', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'rise_and_truck', axis: 'mixed', space: 'open', detail: '从特写低处升起并横移，纳入汽车、街道或城镇，然后过渡为跟拍。' },
    speed_profile: { type: 'slow_then_constant', detail: '慢起加速，横移匀速。' },
    lens_device: { focal: '广角', device: '升降臂或轨道', detail: '广角升降臂或轨道。' },
    start_end: { start: '低处特写只交代局部，主体轮廓清楚。', end: '升起横移后把完整环境纳入画面，再过渡为跟拍。', detail: '起幅特写，落幅全景跟拍。' },
    continuity: '升起与横移连续，不切回低处；环境地标空间位置稳定；跟随方向与主体动势一致；主体屏幕位置偏差≤10%。',
    control: { prompt: '摄影机从低处特写慢慢升起，同时向侧方横移，把周围街道或城市环境展开到全景，并顺势过渡为跟拍；先慢后稳，不切回低处。', prompt_en: 'Rise from a low close-up while trucking sideways to reveal the surrounding street or city in a wide view, then ease into a follow; start slow and never cut back low.', prompt_tags: ['rise_truck', 'environment_reveal'] },
    fallback: 'A1', tags: ['升降横移', '环境建立', '全景'], minSeconds: 3
  },
  {
    motion_id: 'B9', name: 'Steadicam穿越', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'steadicam_traverse', axis: 'mixed', space: 'multi', detail: '摄影机在主体前方或侧前方连续跟拍，先穿门进入下一空间，再回头接人物。' },
    speed_profile: { type: 'continuous_medium', detail: '中速连续，可在穿门时停顿换气。' },
    lens_device: { focal: '中焦', device: 'Steadicam', detail: 'Steadicam 连续跟拍。' },
    start_end: { start: '跟随主体走向入口，门或通道在画内清楚可见。', end: '摄影机先进入新空间，再回头接住主体，落幅仍在同一连续路线。', detail: '起幅跟随主体，落幅进入新空间。' },
    continuity: '穿门前后是同一物理空间；主体不被剪辑替代；下一镜入口与运动方向一致；动作相位连续。',
    control: { prompt: '用Steadicam在主体前方连续跟拍，摄影机先穿门进入下一空间，再回头接住人物；全程一条连续路线，不在门内硬切。', prompt_en: 'Follow on Steadicam in front of the subject, pass through a doorway into the next space and turn back to receive them; keep it one continuous route.', prompt_tags: ['steadicam', 'doorway_traverse', 'flow'] },
    fallback: 'A8', tags: ['Steadicam', '穿越', '跟拍'], minSeconds: 4
  },
  {
    motion_id: 'B10', name: '车内旋转', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'car_interior_rotate', axis: 'orbit', space: 'multi', detail: '摄影机在车内做180°旋转，并在前后左右间移动。' },
    speed_profile: { type: 'medium_rotate', detail: '中速旋转，手持跟拍。' },
    lens_device: { focal: '广角', device: '车载支架', detail: '广角车载支架，车内空间不变形。' },
    start_end: { start: '起幅在一侧拍到一位车内人物，窗线与座椅关系清楚。', end: '旋转180°后落到另一侧人物或同一人物的新角度。', detail: '起幅一侧人物，落幅另一侧人物。' },
    continuity: '车内空间和座椅位置不变；旋转方向连续；两人关系清楚；无穿模；多视角依据。',
    control: { prompt: '摄影机在车内绕纵向轴旋转180度，并在前后左右间平滑移动；保留车窗、座椅和人物的真实空间关系，起幅在一侧，落幅转到另一侧。', prompt_en: 'Rotate 180 degrees inside the car around its vertical axis while drifting between seats; keep window and seat geometry consistent and finish on the opposite side.', prompt_tags: ['car_interior', 'rotate', 'handheld'] },
    fallback: 'B11', tags: ['车内', '旋转', '车载'], minSeconds: 4, requiresCast: true, cues: ['车内', '车厢', '驾驶', '副驾', '汽车', '车窗']
  },
  {
    motion_id: 'B11', name: '弧形正反打', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'arc_reverse', axis: 'arc', space: 'multi', detail: '摄影机沿弧线移动到另一角色的过肩位置，模拟正反打但保持连续。' },
    speed_profile: { type: 'medium_arc', detail: '中速弧形，连续移动。' },
    lens_device: { focal: '中焦', device: '稳定器', detail: '中焦稳定器，保持过肩关系。' },
    start_end: { start: '从A的过肩位置起幅，前景肩线清楚。', end: '弧线移动到B的过肩位置，视线与轴线连续。', detail: '起幅A过肩，落幅B过肩。' },
    continuity: '两个角色视线轴线一致；从A过肩到B过肩不越轴；双人空间关系稳定；多视角依据。',
    control: { prompt: '摄影机沿平滑弧线从A的过肩位置移动到B的过肩位置，用连续的正反打替换硬切；轴线、视线和双人位置保持合理。', prompt_en: 'Arc smoothly from an over-the-shoulder view on A to one on B, implying a reverse shot without a hard cut; preserve eyelines and the axis.', prompt_tags: ['arc_shot', 'over_shoulder', 'dialogue'] },
    fallback: 'B12', tags: ['弧形', '正反打', '过肩'], minSeconds: 3, requiresCast: true, cues: ['对话', '两人', '双人', '相对', '过肩', '交谈']
  },
  {
    motion_id: 'B12', name: '注意力选择跟拍', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'attention_follow', axis: 'mixed', space: 'open', detail: '摄影机在两角色之间选择跟随，快速跟拍并用甩接完成注意力切换。' },
    speed_profile: { type: 'medium_fast_follow', detail: '中高速，跟随切换。' },
    lens_device: { focal: '中焦', device: '手持或稳定器', detail: '中焦跟拍，借甩动转换注意。' },
    start_end: { start: '双人同框，视线和动势让观众知道该关注谁。', end: '借助甩接落到其中一人的单人跟拍。', detail: '起幅双人，落幅单人跟拍。' },
    continuity: '注意力切换要在画内或甩接中完成；方向一致；甩接处模糊峰值对齐；两个人物身份不能互换。',
    control: { prompt: '摄影机先在双人之间观察，随后跟随被视线选中的一人快速移动，用短促甩接完成注意力切换，落幅保持单人跟拍。', prompt_en: 'Hold both people first, then choose one by their eyeline and follow them in a quick move with a whip-pan attention handoff, ending on a solo follow.', prompt_tags: ['attention_follow', 'whip_handoff', 'dual_subject'] },
    fallback: 'A8', tags: ['注意力', '选择跟拍', '甩接'], minSeconds: 4, requiresCast: true, cues: ['两人', '双人', '注意', '切换', '争夺']
  },
  {
    motion_id: 'B13', name: '平面360群像环绕', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'group_orbit', axis: 'orbit', space: 'multi', detail: '以角色或人群为中心，在同一水平面做360°环绕。', orbit_deg: [360, 360] },
    speed_profile: { type: 'medium_constant_orbit', detail: '中速匀速。' },
    lens_device: { focal: '中焦', device: '环绕轨道', detail: '中焦环绕轨道。' },
    start_end: { start: '以群像中心起幅，每个人的位置和方向清楚。', end: '完整360°后回到群像，前中后层次仍可辨。', detail: '起幅群像，落幅回到群像。' },
    continuity: '360°一整圈不反向；群像位置不变；多视角依据；每人身份和衣着一致。',
    control: { prompt: '摄影机以群像为中心在同一水平面做完整360度环绕，中速匀速，起幅是群像，落幅回到同一群像关系。', prompt_en: 'Orbit the group in a full 360 degrees on one level at a steady medium speed; start and finish on the same group arrangement.', prompt_tags: ['group_orbit', '360', 'ensemble'] },
    fallback: 'B2', tags: ['360环绕', '群像', '中焦'], minSeconds: 4, requiresCast: true, cues: ['群像', '多人', '人群', '团队', '大家', '广场舞', '合唱']
  },
  {
    motion_id: 'B14', name: '战斗涟漪旋转', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'battle_ripple_spin', axis: 'orbit', space: 'multi', detail: '围绕多个被冲击波吹飞的人物多次360°旋转，最后定格。' },
    speed_profile: { type: 'medium_fast_rotating', detail: '中高速，旋转连续，最后定格。' },
    lens_device: { focal: '广角', device: '稳定器或机械臂', detail: '广角旋转，冲击波有层次。' },
    start_end: { start: '战斗中心清楚，冲击波向外扩散。', end: '多次旋转后定格在冲击波和人物的关系上。', detail: '起幅战斗中心，落幅旋转后定格。' },
    continuity: '冲击波方向、人物被吹飞方向和摄影机旋转方向一致；多视角依据；人物数量位置不瞬移。',
    control: { prompt: '围绕被冲击波吹飞的多人连续旋转多次360度，中高速，广角，把冲击波涟漪和人物飞出的方向保持同一旋向，最后定格。', prompt_en: 'Spin multiple times around several people thrown by a shockwave, medium-fast and wide, matching the ripple direction to the spin before a final freeze.', prompt_tags: ['battle_ripple', 'multi_orbit', 'shockwave'] },
    fallback: 'B13', tags: ['战斗', '冲击波', '旋转定格'], minSeconds: 4, requiresCast: true, cues: ['战斗', '冲击波', '对决', '打斗', '爆炸', '冲击']
  },
  {
    motion_id: 'B15', name: '失重走廊翻转', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'zero_g_corridor_flip', axis: 'mixed', space: 'multi', detail: '摄影机跟随角色在旋转布景中翻滚，走廊空间连续翻转。' },
    speed_profile: { type: 'medium_tumble', detail: '中速翻滚，连续。' },
    lens_device: { focal: '广角', device: '机械臂或稳定器', detail: '广角连续翻滚，保持空间可读。' },
    start_end: { start: '走廊的上下左右可辨，角色开始失重。', end: '走廊翻转完成，观众明白重力的新方向。', detail: '起幅走廊，落幅空间翻转。' },
    continuity: '上下方向连续翻转，不跳变；与固定水平构图互斥；多视角依据；人物、道具不穿模。',
    control: { prompt: '摄影机跟随角色在旋转的走廊布景中连续翻滚，让上下左右缓慢翻转，中速，最后让新重力方向清楚；全程一个连续空间。', prompt_en: 'Tumble with the actor through a rotating corridor, turning up and down continuously at medium speed and making the new gravity direction clear.', prompt_tags: ['corridor_tumble', 'zero_g', 'rotating_set'] },
    fallback: 'A8', tags: ['失重', '走廊翻转', '翻滚'], minSeconds: 4, requiresCast: true, cues: ['失重', '漂浮', '翻滚', '走廊', '旋转布景', '太空舱']
  },
  {
    motion_id: 'B16', name: '头盔内视角旋转', category: '冲击复合', group: 'B', cool: true,
    trajectory: { type: 'helmet_pov_spin', axis: 'in', space: 'multi', detail: '摄影机穿透面罩，在头盔内旋转，再旋出；视角在特写与头盔内视角间切换。' },
    speed_profile: { type: 'medium_spin', detail: '中速旋转，视角切换清楚。' },
    lens_device: { focal: '广角', device: '机械臂或手持', detail: '广角，保持面罩与头盔边缘连续。' },
    start_end: { start: '头盔外特写，面罩轮廓清楚。', end: '从头盔内视角再旋出，回到面罩外特写。', detail: '起幅头盔外特写，落幅头盔内视角再回特写。' },
    continuity: '同一顶头盔在进出时连续；面罩边缘与内视角方向一致；身份一致；多视角依据。',
    control: { prompt: '摄影机从同一顶头盔外的特写穿过面罩，在头盔内旋转一圈，再旋出回到特写；面罩边缘始终连续，视角切换清楚。', prompt_en: 'Push through the visor of one helmet from an exterior close-up, spin inside the helmet, then exit back to the close-up with continuous visor edges.', prompt_tags: ['helmet_pov', 'visor_transition', 'spin'] },
    fallback: 'B6', tags: ['头盔', '内视角', '旋转'], minSeconds: 4, requiresCast: true, cues: ['头盔', '面罩', '宇航', '机甲', '太空']
  },
  {
    motion_id: 'D1', name: 'FPV穿越（倾角耦合）', category: '装置耦合', group: 'D', cool: true,
    trajectory: { type: 'fpv_3d_path', axis: 'mixed', space: 'open', detail: '沿不中断的三维路径飞行，俯冲、侧倾转弯、穿缝、爬升交替；飞行姿态与前进速度耦合，倾角越大前向越快。' },
    speed_profile: { type: 'coupled_fpv', tilt_deg: [30, 45], detail: '竞速可达约140km/h；电影感飞行中倾角与速度匹配，偏快画面以地面为主，偏慢以天空为主。' },
    lens_device: { focal: '超广角', fov_deg: [145, 160], fps: [60, 120], focal_mm: [14, 18], device: 'FPV穿越机，镜头前倾30°–45°', detail: '广角145°–160°，60–120fps，镜头前倾30°–45°。' },
    start_end: { start: '第一人称飞行入口，前进方向清楚。', end: '完成穿越后沿同一路径滑出，不拼接独立构图。', detail: '起幅为第一人称飞行入口，落幅完成穿越后沿路径滑出。' },
    continuity: '整镜一条连续三维路线；姿态与速度耦合；与B7深焦反向同用需限制景深与路径；穿模或路径失败回退B8。',
    control: { prompt: '沿一条不中断的三维路径做FPV竞速式穿越：俯冲、30至45度侧倾转弯、穿缝、爬升交替，倾斜越大前向越快；超广角，第一人称，整镜连续飞行。', prompt_en: 'Fly one unbroken first-person FPV path with diving, 30–45 degree banked turns, threading gaps and climbing; tilt couples to forward speed, in ultra-wide 60–120fps motion.', prompt_tags: ['fpv', '3d_path', 'banked_turn'],
      params: { tilt_deg: [30, 45], fov_deg: [145, 160], fps: [60, 120] } },
    fallback: 'B8', tags: ['FPV', '穿越', '倾角耦合', '三维路径'], minSeconds: 3, cues: ['飞行', '飞跃', '穿梭', '航拍', '穿越', '疾驰', '冲锋', '滑翔', '俯冲', '江面', '街道']
  },
  {
    motion_id: 'D2', name: 'Snorricam身体锁定', category: '装置耦合', group: 'D', cool: true,
    trajectory: { type: 'body_locked_camera', axis: 'none', space: 'single', detail: '摄影机刚性固定于演员躯干并面向演员；摄影机与主体空间关系恒定，脸部锁定，背景以主体速度反向流过。' },
    speed_profile: { type: 'follow_body', detail: '完全随主体运动；脸部无相对位移，背景流速等于主体行进速度。' },
    lens_device: { focal: '广角至中焦', device: '躯干绑带与前置短臂，轻量化机身', detail: '刚性固定于躯干，广角至中焦，脸部居中。' },
    start_end: { start: '脸部居中锁死，背景清楚可辨。', end: '脸部仍在同一画面位置，只有背景流速和方向变化。', detail: '起幅脸部居中固定，落幅脸部仍固定。' },
    continuity: '摄影机与主体距离恒定；与自由轨迹、环绕互斥；与B3冲撞推进互斥；脸部和眼睛始终可辨。',
    control: { prompt: '摄影机刚性固定在说话者躯干上并面向脸部，让脸部锁在画面中央不产生相对位移，背景随主体运动速度向反方向流过，像行走的固定机位。', prompt_en: 'Rig the camera to the speaker’s torso facing the face; lock the face in the same screen position while the background streams past at their walking speed.', prompt_tags: ['snorricam', 'body_lock', 'face_lock'] },
    fallback: 'A8', tags: ['Snorricam', '身体锁定', '脸部固定'], minSeconds: 3, requiresCast: true
  },
  {
    motion_id: 'D3', name: '子弹时间阵列环绕', category: '装置耦合', group: 'D', cool: true,
    trajectory: { type: 'bullet_time_array', axis: 'orbit', space: 'multi', detail: '多台相机环形排列同步或顺序曝光，后期按24–25fps串联成虚拟摄影机的圆周轨迹。' },
    speed_profile: { type: 'array_frozen_scan', detail: '时间冻结；画面运动由串联帧率决定，摄影机沿冻结空间扫描。' },
    lens_device: { focal: '阵列定焦', device: '环形或曲线相机阵列、同步快门', detail: '参考1/640s、F22、ISO200；24–25fps串联。' },
    start_end: { start: '阵列一端视角，主体在画面中的位置固定。', end: '阵列另一端视角，空间关系被展开而非穿过。', detail: '起幅阵列一端，落幅阵列另一端；主体位置固定。' },
    continuity: '阵列环绕与单机连续跟拍互斥；主体位置不变；时间冻结一致；多视角依据。',
    control: { prompt: '用环形相机阵列做子弹时间：主体几乎冻结在画面中心，虚拟摄影机沿圆周轨迹从一端扫到另一端，空间关系被展开，时间保持凝固。', prompt_en: 'Use a circular camera array for bullet time: the subject stays fixed while a virtual camera scans along the arc from one end to the other, time frozen.', prompt_tags: ['bullet_time', 'camera_array', 'frozen_time'] },
    fallback: 'B2', tags: ['子弹时间', '阵列', '冻结'], minSeconds: 4, cues: ['冻结', '凝固', '定住', '子弹时间', '瞬间', '慢动作', '震惊']
  },
  {
    motion_id: 'D4', name: '高速机械臂弧线', category: '装置耦合', group: 'D', cool: true,
    trajectory: { type: 'cinebot_arc', axis: 'arc', space: 'open', detail: '六轴机械臂带动摄影机沿预设三维弧线运动，可在极短距离完成加速、减速、反向，支持无限roll。' },
    speed_profile: { type: 'high_speed_arc', max_speed_m_s: 12, axis_speed_deg_s: 180, detail: '轨道耦合可达12m/s，单轴180°/s，秒级完成静止↔全速↔静止。' },
    lens_device: { focal: '定焦', device: '六轴Cinebot机械臂，负载≤20kg，轨道/地面/倒挂安装', detail: '六轴机械臂，负载≤20kg，可无限roll。' },
    start_end: { start: '静止起幅，主体轮廓完整。', end: '弧线加速掠过主体后回到静止或反向构图。', detail: '起幅静止，弧线加速掠过，落幅静止或反向构图。' },
    continuity: '弧线路径连续，允许roll但主体身份稳定；多轴协同，不突跳；装置动作优先于装饰特效。',
    control: { prompt: '六轴高速机械臂摄影机从静止起幅，沿预设三维弧线在极短距离内加速掠过主体并快速减速，可做连续roll，最后回到静止或反向构图。', prompt_en: 'A six-axis cinebot camera accelerates along a precise 3D arc past the subject, decelerates within a second, allows continuous roll, and lands still or in reverse framing.', prompt_tags: ['cinebot', 'high_speed_arc', 'robot_arm'] },
    fallback: 'B2', tags: ['机械臂', '高速弧线', '无限roll'], minSeconds: 3,
    control_availability: '装置耦合以画面可生成的“虚拟机械臂运动”控制信号执行，不表示调用实体设备。'
  },
  {
    motion_id: 'D5', name: '虚拟制片同步运镜', category: '装置耦合', group: 'D', cool: true,
    trajectory: { type: 'virtual_production_sync', axis: 'mixed', space: 'open', detail: '摄影机在LED墙前做物理运动，墙内渲染内容按摄影机实时位姿同步平移、缩放、透视变化；运动也是渲染输入。' },
    speed_profile: { type: 'medium_low', detail: '中低速为主；高帧率时同步精度需到1/48秒级。' },
    lens_device: { focal: '定焦优先', device: '270°–360°LED墙、实时渲染引擎、摄影机追踪', detail: '270°–360°LED墙，实时同步，定焦优先。' },
    start_end: { start: 'LED墙内空间与主体位置对齐。', end: '背景随摄影机位姿连续重绘，构图变化是物理运动与渲染视角的叠加。', detail: '起落幅背景随位姿同步重绘，构图变化叠加。' },
    continuity: '摄影机与背景渲染同步；背景透视连续、不漂移；可用任意物理运动叠加；高帧率时同步至1/48秒级。',
    control: { prompt: '让摄影机在虚拟LED墙前移动，墙内场景按机位实时同步平移、缩放和透视变化，背景不是贴片而是随运动连续重绘的三维空间。', prompt_en: 'Move the camera in front of a virtual LED volume whose world pans, scales and re-projects with the camera pose in real time; the background must stay a re-rendered space, not a flat plate.', prompt_tags: ['virtual_production', 'led_volume', 'camera_tracked'] },
    fallback: 'A8', tags: ['虚拟制片', 'LED墙', '实时同步'], minSeconds: 4
  },
  {
    motion_id: 'D6', name: '移轴焦点平面运动', category: '装置耦合', group: 'D', cool: true,
    trajectory: { type: 'tilt_shift_focus_plane', axis: 'none', space: 'single', detail: '摄影机物理移动的同时，移轴镜头的焦平面倾斜或偏移，合焦区域在画面中呈楔形或线状移动。' },
    speed_profile: { type: 'decoupled', detail: '物理运动可慢可快；焦平面速度独立于物理速度，形成焦点爬行。' },
    lens_device: { focal: '移轴镜头（Tilt/Shift）', device: '移轴镜头，可结合轨道或稳定器', detail: '物理机位运动与焦平面倾斜/偏移解耦控制。' },
    start_end: { start: '合焦区域集中在画面某一侧或某一层。', end: '清晰区域沿斜面扫过主体，物理构图与清晰区域变化可不同步。', detail: '起幅合焦在一侧或一层，落幅清晰区域沿斜面扫过主体。' },
    continuity: '焦点平面变化连续，不回跳；与常规锁焦不可并存；高光纹理处保持可辨；焦点失败回退常规焦点。',
    control: { prompt: '摄影机一边缓慢移动，一边让移轴镜头的焦平面倾斜或偏移；画面中一道清晰的楔形区域从一侧扫向主体，物理移动与焦点爬行速度解耦，焦点不回跳。', prompt_en: 'Move the camera slowly while tilting or shifting the focal plane; a wedge of clarity sweeps across the subject independently of the physical move and never jumps back.', prompt_tags: ['tilt_shift', 'focus_plane', 'clarity_wedge'] },
    fallback: 'A8', tags: ['移轴', '焦平面', '焦点爬行'], minSeconds: 2
  },
  {
    motion_id: 'D7', name: '变形宽银幕横向挤压运动', category: '装置耦合', group: 'D', cool: true,
    trajectory: { type: 'anamorphic_lateral', axis: 'horizontal', space: 'open', detail: '摄影机做横向或弧线运动；2.35:1画幅的横向视野与椭圆焦外把水平位移拉伸，光影呈现横向眩光。' },
    speed_profile: { type: 'linear_or_arc', detail: '横移或弧线速度可常规，但横向运动感因画幅和镜头挤压被放大。' },
    lens_device: { focal: '变形宽银幕镜头', aspect_ratio: '2.35:1', device: '变形宽银幕镜头', detail: '2.35:1画幅，横向拉丝眩光与椭圆焦外。' },
    start_end: { start: '横向空间被展宽，主体和光影带方向清楚。', end: '水平位移在最终画面中占比更大，纵向变化相对压缩。', detail: '起幅与落幅横向空间被展宽。' },
    continuity: '横向位移与光线方向一致；尊重竖屏裁切，关键主体留在安全区；避免与2.35:1冲突的固定构图。',
    control: { prompt: '用变形宽银幕镜头感做横向或弧线运动：横向空间被拉宽，横向光晕和椭圆焦外拉长水平位移感，但主体保持在竖屏安全区。', prompt_en: 'Use an anamorphic widescreen look for a lateral or arc move: stretch horizontal space with elongated highlights and oval bokeh while keeping the subject inside the vertical safe area.', prompt_tags: ['anamorphic', 'lateral_track', 'horizontal_flare'] },
    fallback: 'A1', tags: ['变形宽银幕', '横向运动', '椭圆焦外'], minSeconds: 3
  }
]

export const MOTION_LIBRARY = Object.freeze({
  schema: 'edit-mini/motion-library-v1',
  fps: 24,
  coolMinShare: 0.3,
  categories: Object.freeze(['基础匹配', '冲击复合', '装置耦合']),
  continuityRules: Object.freeze([
    Object.freeze({ id: 'E1', name: '动作接力条件', rule: '切前与切后的动作处于兼容阶段：方向趋势一致、速度趋势不反转、动作阶段不倒退；下一镜入镜时已处于承接状态。', planner: 'action_phase_forward' }),
    Object.freeze({ id: 'E2', name: '尺度/机位接力条件', rule: '前一镜落幅的位置与尺度是后一镜起幅的输入；匹配的是终点与起点的可衔接性。', planner: 'terminal_to_opening' }),
    Object.freeze({ id: 'E3', name: '遮挡揭示接力条件', rule: 'A4的遮挡物在前后镜中必须是同一物理对象或同一空间位置，下一镜要揭示新的信息。', planner: 'same_occluder_and_new_information' })
  ]),
  overlays: Object.freeze([
    Object.freeze({ rule: 'A1–A3可叠加B4速度斜坡；B2/B13可与螺旋升降组合；B6/D1/D4可加介质穿越；D5/D6/D7可与相应物理运动叠加。', mode: 'allow' }),
    Object.freeze({ rule: 'A6推拉变焦与固定焦段匹配互斥；B3与D2互斥；D1与B7同用须限制景深与路径；D3与单机连续轨迹互斥。', mode: 'restrict' }),
    Object.freeze({ rule: 'D2与自由轨迹/环绕互斥；D3与单机连续跟拍互斥；A5与长焦压缩匹配不可同为主运动；B15与固定水平构图互斥。', mode: 'exclude' }),
    Object.freeze({ rule: '优先级：安全/穿模 > 主体可读性 > 连续性 > 运镜风格 > 特效装饰。', mode: 'priority' })
  ]),
  qcDefaults: QC,
  motions: Object.freeze(raw.map(motion))
})

export const MOTION_BY_ID = Object.freeze(Object.fromEntries(MOTION_LIBRARY.motions.map(m => [m.motion_id, m])))
export const COOL_MOTION_IDS = Object.freeze(MOTION_LIBRARY.motions.filter(m => m.cool).map(m => m.motion_id))
export const COOL_MIN_SHARE = MOTION_LIBRARY.coolMinShare
export const motionSpec = id => MOTION_BY_ID[id]
