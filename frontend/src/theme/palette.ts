// 全站唯一允许写死颜色值的文件（noHardcodedColors.test.ts 白名单）。
// antd 组件内的颜色一律用 theme.useToken()；非 antd 绘制（关系图、伏笔时间线、评分走势、书封、阅读背景）从这里取，分浅 / 暗两套。

export type ResolvedTheme = 'light' | 'dark'

/** 品牌主色（ConfigProvider colorPrimary） */
export const BRAND_PRIMARY = '#285548'

/** 知页设计 token 的唯一颜色来源；CSS 与 Ant Design 使用同一套明暗值。 */
const STUDIO_LIGHT = {
  primary: BRAND_PRIMARY,
  'primary-foreground': '#fffef9',
  surface: '#f7f6f0',
  'surface-raised': '#fffefb',
  'surface-foreground': '#283b33',
  panel: '#eeeee5',
  active: '#e4e7dd',
  muted: '#647067',
  border: '#d9ddd3',
  success: '#346653',
  warning: '#90642b',
  danger: '#ac493e',
  paper: '#fffefa',
  ink: '#32433b',
  cover: '#dce3cf',
  accent: 'oklch(48% 0.075 75)',
  subtle: 'oklch(49% 0.015 145)',
  sidebar: 'oklch(94.5% 0.018 100)',
  hero: 'oklch(29% 0.048 160)',
  'hero-foreground': 'oklch(96% 0.018 90)',
  'hero-muted': 'oklch(83% 0.022 130)',
  'hero-accent': 'oklch(81% 0.085 85)',
  'hero-detail': 'oklch(40% 0.048 160)',
  'jacket-sage': 'oklch(80% 0.042 132)',
  'jacket-sage-ink': 'oklch(32% 0.05 154)',
  'jacket-night': 'oklch(38% 0.035 180)',
  'jacket-night-ink': 'oklch(92% 0.035 92)',
  'jacket-sand': 'oklch(81% 0.073 78)',
  'jacket-sand-ink': 'oklch(36% 0.04 70)',
}

const STUDIO_DARK: typeof STUDIO_LIGHT = {
  ...STUDIO_LIGHT,
  primary: '#a9c6af',
  'primary-foreground': '#1f3028',
  surface: '#202823',
  'surface-raised': '#29322c',
  'surface-foreground': '#e5eadf',
  panel: '#303b33',
  active: '#3e4c40',
  muted: '#b2bdb0',
  border: '#475346',
  success: '#b5d1b7',
  warning: '#dbbd88',
  danger: '#edb3a5',
  paper: '#28302a',
  ink: '#e5eadf',
  cover: '#3e4c40',
}

export function studioPalette(resolved: ResolvedTheme) {
  return resolved === 'dark' ? STUDIO_DARK : STUDIO_LIGHT
}

export interface CanvasGroupTone {
  border: string
  bg: string
  headerBg: string
  dot: string
}

export type CanvasGroupColorKey = 'default' | 'blue' | 'green' | 'amber' | 'purple' | 'rose'

export type CanvasNoteColorKey = CanvasGroupColorKey

export interface CanvasNoteTone {
  bg: string
  headerBg: string
  border: string
  text: string
  muted: string
  dot: string
}

export interface CanvasCommentPalette {
  pinBg: string
  pinText: string
  pinBorder: string
  pinResolvedBg: string
  pinResolvedText: string
  pinActiveHalo: string
  timelineMarker: string
  timelineMarkerResolved: string
}

export interface CanvasMiniMapNodeTone {
  fill: string
  header: string
  body: string
  stroke: string
}

export interface CanvasMiniMapPalette {
  mask: string
  maskStroke: string
  selectedStroke: string
  selectedHalo: string
  runningDot: string
  nodes: {
    text: CanvasMiniMapNodeTone
    image: CanvasMiniMapNodeTone
    ref: CanvasMiniMapNodeTone
    video: CanvasMiniMapNodeTone
    script: CanvasMiniMapNodeTone
    audio: CanvasMiniMapNodeTone
    note: CanvasMiniMapNodeTone
    stage3d: CanvasMiniMapNodeTone
  }
}

export type Stage3DActorColorKey =
  | 'cobalt'
  | 'vermilion'
  | 'emerald'
  | 'amber'
  | 'violet'
  | 'teal'
  | 'rose'
  | 'slate'

export interface CanvasStage3DPalette {
  viewportBg: string
  clayRenderBg: string
  depthRenderBg: string
  floorColor: string
  gridCenter: string
  gridLine: string
  keyLight: string
  fillLight: string
  rimLight: string
  hemisphereSky: string
  hemisphereGround: string
  actorColors: Record<Stage3DActorColorKey, string>
  actorJointNeutral: string
  actorVisor: string
  handPropColor: string
  handPropAccent: string
  propFill: string
  propFloor: string
  propWood: string
  propEdge: string
  selectionOutline: string
  skeletonJoint: string
  skeletonBone: string
  cameraBody: string
  cameraFrustum: string
  cameraActiveFrustum: string
  gizmoX: string
  gizmoY: string
  gizmoZ: string
  gizmoActive: string
  cropMask: string
  cropBorder: string
  ruleOfThirds: string
  badgeBg: string
  badgeText: string
  badgeBorder: string
  timelineBg: string
  timelineTrackBg: string
  timelineTrackAlt: string
  timelineBorder: string
  timelineRuler: string
  timelinePlayhead: string
  timelineKeyframe: string
  timelineKeyframeSelected: string
  dockBg: string
  dockBorder: string
  dockText: string
  dockMuted: string
  dockBubbleBg: string
  dockBubbleText: string
  dockShadow: string
  dockStatusOk: string
  dockStatusErr: string
}

export interface CanvasLightingPalette {
  stageBg: string
  stageBorder: string
  ringStroke: string
  axisStroke: string
  subjectFill: string
  subjectStroke: string
  keyColor: string
  fillColor: string
  rimColor: string
  disabledColor: string
  gelColors: Record<'none' | 'warm_amber' | 'cool_blue' | 'cyan' | 'magenta' | 'red' | 'emerald', string>
  kelvinGradient: string
  badgeBg: string
  badgeText: string
  badgeBorder: string
}

/** 图像工坊分屏对比（处理前 / 处理后）的舞台、透明棋盘格与分割线配色 */
export interface CanvasComparePalette {
  stageBg: string
  checkerLight: string
  checkerDark: string
  divider: string
  handleBg: string
  handleBorder: string
  handleText: string
  labelBg: string
  labelText: string
}

export interface CanvasEdgePalette {
  motionRef: string
  styleRef: string
  lipSyncSource: string
}

export interface CanvasMotionBrushPalette {
  stageBg: string
  stageBorder: string
  regions: readonly [string, string, string, string, string, string]
  staticFill: string
  staticStroke: string
  handleFill: string
  handleStroke: string
  curveOutline: string
  playheadDot: string
  playheadHalo: string
}

export interface CanvasCollabSeatTone {
  solid: string
  softBg: string
  border: string
  halo: string
  textOnSolid: string
  badgeText: string
}

export interface CanvasCollabPalette {
  seats: readonly [
    CanvasCollabSeatTone,
    CanvasCollabSeatTone,
    CanvasCollabSeatTone,
    CanvasCollabSeatTone,
    CanvasCollabSeatTone,
    CanvasCollabSeatTone,
    CanvasCollabSeatTone,
    CanvasCollabSeatTone,
  ]
  statusConnected: string
  statusReconnecting: string
  statusOffline: string
  readonlyBg: string
  readonlyText: string
  readonlyBorder: string
}

/** 画布图像工坊 SAM 智能选区（正/负点击点与框选矩形）叠加配色 */
export interface CanvasSegmentPalette {
  positiveFill: string
  positiveStroke: string
  negativeFill: string
  negativeStroke: string
  boxStroke: string
  boxFill: string
  markerText: string
  markerHalo: string
}

export interface PacingBoardPalette {
  /** 评分与冲突曲线（书墨矿物色，均校准至 WCAG AA ≥ 4.5:1） */
  series: {
    overall: string
    pacing: string
    engagement: string
    coherence: string
    conflict: string
  }
  /** 客观文风曲线 */
  metrics: {
    dialogue: string
    paragraph: string
    words: string
    wordsBarFill: string
  }
  /** 5 类章末钩子 + 无钩子占位 */
  hooks: {
    suspense: string
    conflict: string
    emotion: string
    twist: string
    other: string
    none: string
    textOnStrong: string
  }
  /** 3 类异常预警语义色（文字/竖条 + 低饱和底带） */
  alerts: {
    lowEngagement: string
    lowEngagementBg: string
    weakHook: string
    weakHookBg: string
    dialogueOutlier: string
    dialogueOutlierBg: string
    rangeHighlightBg: string
    rangeHighlightStroke: string
  }
  /** 5 类章节状态节点与基线 */
  states: {
    staleStroke: string
    analyzingRing: string
    noneStroke: string
    emptyFill: string
    emptyStroke: string
  }
  /** 网格、刻度、参考线与卷界 */
  chrome: {
    gridMajor: string
    gridMinor: string
    axisText: string
    thresholdLine: string
    crosshair: string
    tooltipBg: string
    tooltipBorder: string
    tooltipShadow: string
    minimapBand: string
  }
}

export interface ChartPalette {
  pacingBoard: PacingBoardPalette
  primary: string
  success: string
  danger: string
  warning: string
  /** 弱化 / 已废弃 */
  muted: string
  text: string
  textSecondary: string
  /** 网格线 */
  grid: string
  /** 图表底色 */
  surface: string
  /** 节点底色（存活 / 非存活） */
  nodeBg: string
  nodeBgMuted: string
  /** 关系图节点按定位着色 */
  roles: { protagonist: string; villain: string; important: string; supporting: string; other: string }
  /** 评分走势四条线 */
  series: { overall: string; pacing: string; engagement: string; coherence: string }
  /** 短剧画布导航小地图配色（贴合知页暖纸与黛青主题） */
  minimap: CanvasMiniMapPalette
  /** 短剧画布分组框 6 语义色 */
  canvasGroups: Record<CanvasGroupColorKey, CanvasGroupTone>
  canvasNotes: Record<CanvasNoteColorKey, CanvasNoteTone>
  canvasComments: CanvasCommentPalette
  /** 专业摄影电影布光舞台配色 */
  canvasLighting: CanvasLightingPalette
  /** 图像工坊分屏对比配色 */
  canvasCompare: CanvasComparePalette
  /** 轻量 WebGL 3D 导演台配色（视口、白模、骨骼偶与机位视锥唯一色彩源） */
  canvasStage3d: CanvasStage3DPalette
  /** V2V 与视频源连线语义色 */
  canvasEdges: CanvasEdgePalette
  /** 首帧运动轨迹笔刷配色（6 组主体色 + 静止锁区 + 控制柄与预览光点） */
  canvasMotionBrush: CanvasMotionBrushPalette
  /** 短剧画布多人实时协同配色（8 组高辨识席位色 + 在线连接态 + 只读查看者角标） */
  canvasCollab: CanvasCollabPalette
  /** 图像工坊 SAM 智能选区正/负样本点与框选框配色 */
  canvasSegment: CanvasSegmentPalette
}

const LIGHT: ChartPalette = {
  pacingBoard: {
    series: {
      overall: '#285548',
      engagement: '#a3560d',
      pacing: '#246b7d',
      coherence: '#6a4d8f',
      conflict: '#a43b32',
    },
    metrics: {
      dialogue: '#286b52',
      paragraph: '#735b29',
      words: '#4d6473',
      wordsBarFill: 'rgba(77, 100, 115, 0.22)',
    },
    hooks: {
      suspense: '#26607a',
      conflict: '#a43b32',
      emotion: '#964366',
      twist: '#9c5711',
      other: '#636e65',
      none: '#e8eae1',
      textOnStrong: '#fffef9',
    },
    alerts: {
      lowEngagement: '#a43b32',
      lowEngagementBg: 'rgba(164, 59, 50, 0.08)',
      weakHook: '#915c13',
      weakHookBg: 'rgba(145, 92, 19, 0.09)',
      dialogueOutlier: '#26607a',
      dialogueOutlierBg: 'rgba(38, 96, 122, 0.08)',
      rangeHighlightBg: 'rgba(40, 85, 72, 0.10)',
      rangeHighlightStroke: '#285548',
    },
    states: {
      staleStroke: '#915c13',
      analyzingRing: '#246b7d',
      noneStroke: '#68736a',
      emptyFill: '#eceee6',
      emptyStroke: '#869186',
    },
    chrome: {
      gridMajor: '#cfd4c7',
      gridMinor: '#e3e6dc',
      axisText: '#59655c',
      thresholdLine: '#8f6246',
      crosshair: 'rgba(40, 59, 51, 0.34)',
      tooltipBg: '#fffefb',
      tooltipBorder: '#c8cec2',
      tooltipShadow: 'rgba(40, 59, 51, 0.14)',
      minimapBand: 'rgba(40, 85, 72, 0.12)',
    },
  },
  primary: '#1677ff',
  success: '#389e0d',
  danger: '#cf1322',
  warning: '#faad14',
  muted: '#bfbfbf',
  text: '#262626',
  textSecondary: '#8c8c8c',
  grid: '#f0f0f0',
  surface: '#fafafa',
  nodeBg: '#ffffff',
  nodeBgMuted: '#f5f5f5',
  roles: { protagonist: '#faad14', villain: '#f5222d', important: '#1677ff', supporting: '#13c2c2', other: '#8c8c8c' },
  series: { overall: '#1677ff', pacing: '#13c2c2', engagement: '#fa8c16', coherence: '#722ed1' },
  minimap: {
    mask: 'rgba(40, 59, 51, 0.08)',
    maskStroke: 'rgba(40, 85, 72, 0.58)',
    selectedStroke: '#285548',
    selectedHalo: 'rgba(40, 85, 72, 0.16)',
    runningDot: '#c98b2c',
    nodes: {
      text: { fill: '#fbfbf7', header: '#768a80', body: '#e4eae6', stroke: '#c4cfc8' },
      image: { fill: '#f7fbf9', header: '#3b7865', body: '#daeae3', stroke: '#b1cdc1' },
      ref: { fill: '#f6f9fc', header: '#537da4', body: '#dce7f2', stroke: '#b7cce0' },
      video: { fill: '#fcf9f2', header: '#b5803d', body: '#efe3cf', stroke: '#d8c4a4' },
      script: { fill: '#f9f6fc', header: '#7c5ca8', body: '#e8dff3', stroke: '#c8b8df' },
      audio: { fill: '#f4fafb', header: '#357f8c', body: '#d8ecef', stroke: '#add0d6' },
      note: { fill: '#fff6dc', header: '#a16d14', body: '#f8e9bd', stroke: '#c9aa58' },
      stage3d: { fill: '#eef5f7', header: '#2e6f7a', body: '#d4e6ea', stroke: '#9abec6' },
    },
  },
  canvasNotes: {
    default: { bg: '#fffef9', headerBg: '#f4f2e7', border: '#b5b9ad', text: '#283b33', muted: '#59645a', dot: '#647067' },
    blue: { bg: '#eef5ff', headerBg: '#dfecfd', border: '#7d9fc9', text: '#203b5c', muted: '#46617e', dot: '#3567a5' },
    green: { bg: '#eff7ee', headerBg: '#e1eedc', border: '#80a577', text: '#274326', muted: '#486746', dot: '#3e7544' },
    amber: { bg: '#fff6dc', headerBg: '#f8e9bd', border: '#c9aa58', text: '#574313', muted: '#725c28', dot: '#a16d14' },
    purple: { bg: '#f7f0fc', headerBg: '#ecdff7', border: '#a78abd', text: '#493258', muted: '#695077', dot: '#795094' },
    rose: { bg: '#fff0f0', headerBg: '#f8dddd', border: '#c18b8d', text: '#5d3236', muted: '#7b5055', dot: '#a25259' },
  },
  canvasComments: {
    pinBg: '#285548', pinText: '#fffef9', pinBorder: '#f7f6f0',
    pinResolvedBg: '#e2e8df', pinResolvedText: '#3c5846', pinActiveHalo: 'rgba(40, 85, 72, 0.24)',
    timelineMarker: '#285548', timelineMarkerResolved: '#8a9e8d',
  },
  canvasGroups: {
    default: { border: '#aeb8ae', bg: 'rgba(238, 238, 229, 0.42)', headerBg: 'rgba(228, 231, 221, 0.85)', dot: '#647067' },
    blue: { border: '#4e89d8', bg: 'rgba(22, 119, 255, 0.06)', headerBg: 'rgba(22, 119, 255, 0.14)', dot: '#1677ff' },
    green: { border: '#3e8e67', bg: 'rgba(56, 158, 13, 0.06)', headerBg: 'rgba(56, 158, 13, 0.14)', dot: '#346653' },
    amber: { border: '#c98b2c', bg: 'rgba(250, 173, 20, 0.08)', headerBg: 'rgba(250, 173, 20, 0.18)', dot: '#b37417' },
    purple: { border: '#8757c7', bg: 'rgba(114, 46, 209, 0.06)', headerBg: 'rgba(114, 46, 209, 0.14)', dot: '#722ed1' },
    rose: { border: '#c95c63', bg: 'rgba(207, 19, 34, 0.06)', headerBg: 'rgba(207, 19, 34, 0.14)', dot: '#ac493e' },
  },
  canvasLighting: {
    stageBg: '#f4f3ec',
    stageBorder: '#cfd5c9',
    ringStroke: '#d5dbd0',
    axisStroke: '#c6cec2',
    subjectFill: '#fffefb',
    subjectStroke: '#283b33',
    keyColor: '#d97724',
    fillColor: '#3f76b5',
    rimColor: '#0e9aa7',
    disabledColor: '#9aa39b',
    gelColors: {
      none: '#8c968e',
      warm_amber: '#e07b24',
      cool_blue: '#2d74c4',
      cyan: '#0ea5b7',
      magenta: '#c43b8c',
      red: '#cf2f36',
      emerald: '#238a5e',
    },
    kelvinGradient: 'linear-gradient(90deg, #ff9638 0%, #ffd089 35%, #f4f6f8 58%, #9cc7ff 82%, #5ea0f5 100%)',
    badgeBg: 'rgba(217, 119, 36, 0.12)',
    badgeText: '#8c4c14',
    badgeBorder: 'rgba(217, 119, 36, 0.34)',
  },
  canvasCompare: {
    stageBg: '#eceee6',
    checkerLight: '#ffffff',
    checkerDark: '#d9ddd3',
    divider: '#fffefb',
    handleBg: '#285548',
    handleBorder: '#fffefb',
    handleText: '#fffef9',
    labelBg: 'rgba(40, 59, 51, 0.72)',
    labelText: '#fffef9',
  },
  canvasStage3d: {
    viewportBg: '#e9ede6',
    clayRenderBg: '#eef1ec',
    depthRenderBg: '#000000',
    floorColor: '#dfe4db',
    gridCenter: '#7d8f85',
    gridLine: '#c1cabf',
    keyLight: '#fff8ee',
    fillLight: '#d8e6f8',
    rimLight: '#eef6f3',
    hemisphereSky: '#f7faf5',
    hemisphereGround: '#8b9588',
    actorColors: {
      cobalt: '#2f6db5',
      vermilion: '#c94c38',
      emerald: '#2d8a64',
      amber: '#c88322',
      violet: '#7650b5',
      teal: '#1f8a94',
      rose: '#b84b76',
      slate: '#5e6f73',
    },
    actorJointNeutral: '#d7ddd4',
    actorVisor: '#23322c',
    handPropColor: '#48575c',
    handPropAccent: '#b08642',
    propFill: '#cbd2c8',
    propFloor: '#c5ccc2',
    propWood: '#b39574',
    propEdge: '#7d8a80',
    selectionOutline: '#285548',
    skeletonJoint: '#16b8c9',
    skeletonBone: '#2bc9d6',
    cameraBody: '#344740',
    cameraFrustum: '#56756b',
    cameraActiveFrustum: '#c96f24',
    gizmoX: '#cf433c',
    gizmoY: '#338a57',
    gizmoZ: '#2f6db5',
    gizmoActive: '#d99326',
    cropMask: 'rgba(22, 30, 26, 0.56)',
    cropBorder: 'rgba(255, 254, 249, 0.88)',
    ruleOfThirds: 'rgba(255, 254, 249, 0.32)',
    badgeBg: 'rgba(46, 111, 122, 0.12)',
    badgeText: '#1f545e',
    badgeBorder: 'rgba(46, 111, 122, 0.34)',
    timelineBg: '#f1f3ee',
    timelineTrackBg: '#fbfbf7',
    timelineTrackAlt: '#f4f6f1',
    timelineBorder: '#cfd7ce',
    timelineRuler: '#5b6b62',
    timelinePlayhead: '#cf433c',
    timelineKeyframe: '#2e6f7a',
    timelineKeyframeSelected: '#d97b22',
    dockBg: 'rgba(251, 251, 247, 0.94)',
    dockBorder: 'rgba(40, 85, 72, 0.24)',
    dockText: '#21312a',
    dockMuted: '#5b6b62',
    dockBubbleBg: '#e4eee9',
    dockBubbleText: '#1b3d32',
    dockShadow: 'rgba(22, 34, 28, 0.16)',
    dockStatusOk: '#2b7a52',
    dockStatusErr: '#c23b3b',
  },
  canvasEdges: {
    motionRef: '#0e9aa7',
    styleRef: '#8757c7',
    lipSyncSource: '#285548',
  },
  canvasMotionBrush: {
    stageBg: '#eceee6',
    stageBorder: '#cfd5c9',
    regions: ['#e05252', '#1d8cd8', '#2a9d62', '#d98a1f', '#8a56cc', '#0e9aa7'],
    staticFill: 'rgba(40, 59, 51, 0.42)',
    staticStroke: '#283b33',
    handleFill: '#fffefb',
    handleStroke: '#283b33',
    curveOutline: 'rgba(255, 254, 249, 0.92)',
    playheadDot: '#fffefb',
    playheadHalo: 'rgba(40, 59, 51, 0.55)',
  },
  canvasCollab: {
    seats: [
      { solid: '#285548', softBg: 'rgba(40, 85, 72, 0.12)', border: '#2f6e5b', halo: 'rgba(40, 85, 72, 0.24)', textOnSolid: '#fffef9', badgeText: '#1e463a' },
      { solid: '#2463a8', softBg: 'rgba(36, 99, 168, 0.12)', border: '#2f72bd', halo: 'rgba(36, 99, 168, 0.24)', textOnSolid: '#fffef9', badgeText: '#1c4d85' },
      { solid: '#b87018', softBg: 'rgba(184, 112, 24, 0.14)', border: '#c98022', halo: 'rgba(184, 112, 24, 0.24)', textOnSolid: '#fffef9', badgeText: '#7c480a' },
      { solid: '#7648b3', softBg: 'rgba(118, 72, 179, 0.12)', border: '#8757c7', halo: 'rgba(118, 72, 179, 0.24)', textOnSolid: '#fffef9', badgeText: '#553088' },
      { solid: '#bd4457', softBg: 'rgba(189, 68, 87, 0.12)', border: '#cf5367', halo: 'rgba(189, 68, 87, 0.24)', textOnSolid: '#fffef9', badgeText: '#8c2939' },
      { solid: '#13828f', softBg: 'rgba(19, 130, 143, 0.12)', border: '#1b96a4', halo: 'rgba(19, 130, 143, 0.24)', textOnSolid: '#fffef9', badgeText: '#0e6069' },
      { solid: '#c45828', softBg: 'rgba(196, 88, 40, 0.12)', border: '#d46838', halo: 'rgba(196, 88, 40, 0.24)', textOnSolid: '#fffef9', badgeText: '#8c3b16' },
      { solid: '#4654b0', softBg: 'rgba(70, 84, 176, 0.12)', border: '#5867c4', halo: 'rgba(70, 84, 176, 0.24)', textOnSolid: '#fffef9', badgeText: '#313d87' },
    ],
    statusConnected: '#2f8a57',
    statusReconnecting: '#c98b2c',
    statusOffline: '#8c968e',
    readonlyBg: '#eceee6',
    readonlyText: '#556159',
    readonlyBorder: '#c9d0c5',
  },
  canvasSegment: {
    positiveFill: '#237804',
    positiveStroke: '#ffffff',
    negativeFill: '#cf1322',
    negativeStroke: '#ffffff',
    boxStroke: '#1677ff',
    boxFill: 'rgba(22, 119, 255, 0.14)',
    markerText: '#ffffff',
    markerHalo: 'rgba(0, 0, 0, 0.28)',
  },
}

const DARK: ChartPalette = {
  pacingBoard: {
    series: {
      overall: '#a9c6af',
      engagement: '#f0a756',
      pacing: '#6cb8c4',
      coherence: '#bda2de',
      conflict: '#eb8c81',
    },
    metrics: {
      dialogue: '#7ec7a6',
      paragraph: '#d9bd80',
      words: '#9ab5c7',
      wordsBarFill: 'rgba(154, 181, 199, 0.20)',
    },
    hooks: {
      suspense: '#6cb0c7',
      conflict: '#e6867a',
      emotion: '#e08da9',
      twist: '#eba952',
      other: '#99a69b',
      none: '#354038',
      textOnStrong: '#1f2823',
    },
    alerts: {
      lowEngagement: '#edb3a5',
      lowEngagementBg: 'rgba(237, 179, 165, 0.12)',
      weakHook: '#e8be72',
      weakHookBg: 'rgba(232, 190, 114, 0.12)',
      dialogueOutlier: '#88c4d8',
      dialogueOutlierBg: 'rgba(136, 196, 216, 0.12)',
      rangeHighlightBg: 'rgba(169, 198, 175, 0.14)',
      rangeHighlightStroke: '#a9c6af',
    },
    states: {
      staleStroke: '#e8be72',
      analyzingRing: '#6cb8c4',
      noneStroke: '#9aa69c',
      emptyFill: '#2c352f',
      emptyStroke: '#748276',
    },
    chrome: {
      gridMajor: '#3e4a40',
      gridMinor: '#313b34',
      axisText: '#b2bdb0',
      thresholdLine: '#d4a27a',
      crosshair: 'rgba(229, 234, 223, 0.36)',
      tooltipBg: '#242c27',
      tooltipBorder: '#4d5a4e',
      tooltipShadow: 'rgba(0, 0, 0, 0.42)',
      minimapBand: 'rgba(169, 198, 175, 0.18)',
    },
  },
  primary: '#3c89e8',
  success: '#6abe39',
  danger: '#e84749',
  warning: '#d89614',
  muted: '#595959',
  text: '#e6e6e6',
  textSecondary: '#8c8c8c',
  grid: '#303030',
  surface: '#1f1f1f',
  nodeBg: '#1f1f1f',
  nodeBgMuted: '#141414',
  roles: { protagonist: '#d89614', villain: '#e84749', important: '#3c89e8', supporting: '#33bcb7', other: '#8c8c8c' },
  series: { overall: '#3c89e8', pacing: '#33bcb7', engagement: '#e89a3c', coherence: '#854eca' },
  minimap: {
    mask: 'rgba(11, 15, 13, 0.48)',
    maskStroke: 'rgba(169, 198, 175, 0.65)',
    selectedStroke: '#a9c6af',
    selectedHalo: 'rgba(169, 198, 175, 0.22)',
    runningDot: '#e6be73',
    nodes: {
      text: { fill: '#2c352f', header: '#8aa092', body: '#3a463e', stroke: '#526256' },
      image: { fill: '#263630', header: '#5da086', body: '#344c42', stroke: '#4c7263' },
      ref: { fill: '#26323d', header: '#6f9ac4', body: '#344656', stroke: '#4c6780' },
      video: { fill: '#363026', header: '#c99a5b', body: '#4a4132', stroke: '#6e5e44' },
      script: { fill: '#30293a', header: '#a282cf', body: '#413751', stroke: '#63537a' },
      audio: { fill: '#243538', header: '#5ea7b3', body: '#324a4f', stroke: '#4c7178' },
      note: { fill: '#433a22', header: '#e6be73', body: '#51452a', stroke: '#a38b54' },
      stage3d: { fill: '#213338', header: '#62b3c2', body: '#2e4850', stroke: '#4d7c88' },
    },
  },
  canvasNotes: {
    default: { bg: '#30382e', headerBg: '#3d4739', border: '#737f69', text: '#eff3e5', muted: '#c1cbb7', dot: '#b2bdb0' },
    blue: { bg: '#253549', headerBg: '#30445c', border: '#6588b2', text: '#e3efff', muted: '#b7cee9', dot: '#8db6e6' },
    green: { bg: '#283b2b', headerBg: '#344c35', border: '#709a71', text: '#e6f4df', muted: '#bed6b4', dot: '#a0c98c' },
    amber: { bg: '#433a22', headerBg: '#51452a', border: '#a38b54', text: '#fff1c8', muted: '#dfce9c', dot: '#e6be73' },
    purple: { bg: '#392d45', headerBg: '#473856', border: '#8c75a2', text: '#f3e7ff', muted: '#d3bde5', dot: '#c9a6e6' },
    rose: { bg: '#442d32', headerBg: '#53373d', border: '#a5747d', text: '#ffe7e9', muted: '#e4bac1', dot: '#e99ca8' },
  },
  canvasComments: {
    pinBg: '#a9c6af', pinText: '#1f3028', pinBorder: '#202823',
    pinResolvedBg: '#3d4a40', pinResolvedText: '#c7d6c5', pinActiveHalo: 'rgba(169, 198, 175, 0.28)',
    timelineMarker: '#a9c6af', timelineMarkerResolved: '#748a79',
  },
  canvasGroups: {
    default: { border: '#667567', bg: 'rgba(48, 59, 51, 0.42)', headerBg: 'rgba(62, 76, 64, 0.82)', dot: '#b2bdb0' },
    blue: { border: '#4f8ee0', bg: 'rgba(60, 137, 232, 0.10)', headerBg: 'rgba(60, 137, 232, 0.22)', dot: '#69a7f2' },
    green: { border: '#65a87a', bg: 'rgba(106, 190, 57, 0.10)', headerBg: 'rgba(106, 190, 57, 0.22)', dot: '#8cd499' },
    amber: { border: '#cfa04c', bg: 'rgba(216, 150, 20, 0.10)', headerBg: 'rgba(216, 150, 20, 0.22)', dot: '#e6be73' },
    purple: { border: '#9c73d6', bg: 'rgba(133, 78, 202, 0.12)', headerBg: 'rgba(133, 78, 202, 0.24)', dot: '#b996eb' },
    rose: { border: '#d9777d', bg: 'rgba(232, 71, 73, 0.10)', headerBg: 'rgba(232, 71, 73, 0.22)', dot: '#ed9da2' },
  },
  canvasLighting: {
    stageBg: '#1c231f',
    stageBorder: '#3b473d',
    ringStroke: '#38443b',
    axisStroke: '#465449',
    subjectFill: '#29322c',
    subjectStroke: '#e5eadf',
    keyColor: '#f3a447',
    fillColor: '#69a7f2',
    rimColor: '#36cfc9',
    disabledColor: '#6f7c71',
    gelColors: {
      none: '#8f9c91',
      warm_amber: '#f59f45',
      cool_blue: '#62a4f5',
      cyan: '#3ad4df',
      magenta: '#ec6eb8',
      red: '#f26b6e',
      emerald: '#4cc78d',
    },
    kelvinGradient: 'linear-gradient(90deg, #ff9638 0%, #ffd089 35%, #eef2f5 58%, #8fc0ff 82%, #5ea0f5 100%)',
    badgeBg: 'rgba(243, 164, 71, 0.16)',
    badgeText: '#f5be78',
    badgeBorder: 'rgba(243, 164, 71, 0.4)',
  },
  canvasCompare: {
    stageBg: '#161c19',
    checkerLight: '#3a4540',
    checkerDark: '#29322c',
    divider: '#e5eadf',
    handleBg: '#a9c6af',
    handleBorder: '#1f3028',
    handleText: '#1f3028',
    labelBg: 'rgba(15, 20, 17, 0.72)',
    labelText: '#e5eadf',
  },
  canvasStage3d: {
    viewportBg: '#18201d',
    clayRenderBg: '#232c28',
    depthRenderBg: '#000000',
    floorColor: '#222b26',
    gridCenter: '#6d8276',
    gridLine: '#344139',
    keyLight: '#fff4e3',
    fillLight: '#bdd8f7',
    rimLight: '#d8f0ea',
    hemisphereSky: '#dce6de',
    hemisphereGround: '#3d4a41',
    actorColors: {
      cobalt: '#5b9be6',
      vermilion: '#e8725d',
      emerald: '#52b88d',
      amber: '#e6a847',
      violet: '#a682e6',
      teal: '#4bc0cb',
      rose: '#e07ca3',
      slate: '#8fa3a8',
    },
    actorJointNeutral: '#5c6b62',
    actorVisor: '#e5eadf',
    handPropColor: '#90a3a8',
    handPropAccent: '#dbbd88',
    propFill: '#546159',
    propFloor: '#445049',
    propWood: '#8c7258',
    propEdge: '#8a9c90',
    selectionOutline: '#a9c6af',
    skeletonJoint: '#5ef0f8',
    skeletonBone: '#72ecf4',
    cameraBody: '#b6c9be',
    cameraFrustum: '#7d9e90',
    cameraActiveFrustum: '#f0a24b',
    gizmoX: '#eb6c65',
    gizmoY: '#65c48c',
    gizmoZ: '#65a2eb',
    gizmoActive: '#f0c45d',
    cropMask: 'rgba(10, 14, 12, 0.68)',
    cropBorder: 'rgba(229, 234, 223, 0.9)',
    ruleOfThirds: 'rgba(229, 234, 223, 0.34)',
    badgeBg: 'rgba(98, 179, 194, 0.16)',
    badgeText: '#8fd2de',
    badgeBorder: 'rgba(98, 179, 194, 0.42)',
    timelineBg: '#1b221f',
    timelineTrackBg: '#222b27',
    timelineTrackAlt: '#1e2622',
    timelineBorder: '#35433c',
    timelineRuler: '#9ab0a3',
    timelinePlayhead: '#f06c64',
    timelineKeyframe: '#62b3c2',
    timelineKeyframeSelected: '#f0a24b',
    dockBg: 'rgba(28, 33, 30, 0.92)',
    dockBorder: 'rgba(169, 198, 175, 0.24)',
    dockText: '#edf2eb',
    dockMuted: '#99ab9f',
    dockBubbleBg: '#323d37',
    dockBubbleText: '#eef4ec',
    dockShadow: 'rgba(0, 0, 0, 0.45)',
    dockStatusOk: '#68c28c',
    dockStatusErr: '#f07171',
  },
  canvasEdges: {
    motionRef: '#36cfc9',
    styleRef: '#b996eb',
    lipSyncSource: '#a9c6af',
  },
  canvasMotionBrush: {
    stageBg: '#161c19',
    stageBorder: '#3b473d',
    regions: ['#f26b6b', '#4fa8f5', '#4cc78d', '#f0ab42', '#b388f5', '#36cfc9'],
    staticFill: 'rgba(229, 234, 223, 0.30)',
    staticStroke: '#e5eadf',
    handleFill: '#1f2823',
    handleStroke: '#e5eadf',
    curveOutline: 'rgba(18, 24, 21, 0.88)',
    playheadDot: '#fffef9',
    playheadHalo: 'rgba(255, 254, 249, 0.48)',
  },
  canvasCollab: {
    seats: [
      { solid: '#52b88d', softBg: 'rgba(82, 184, 141, 0.18)', border: '#66cc9f', halo: 'rgba(82, 184, 141, 0.30)', textOnSolid: '#12241c', badgeText: '#a8e6ca' },
      { solid: '#5b9be6', softBg: 'rgba(91, 155, 230, 0.18)', border: '#75b0f0', halo: 'rgba(91, 155, 230, 0.30)', textOnSolid: '#112136', badgeText: '#b5d6fa' },
      { solid: '#e6a847', softBg: 'rgba(230, 168, 71, 0.18)', border: '#f0b85e', halo: 'rgba(230, 168, 71, 0.30)', textOnSolid: '#2b1e0a', badgeText: '#f7d69e' },
      { solid: '#a682e6', softBg: 'rgba(166, 130, 230, 0.18)', border: '#b897f0', halo: 'rgba(166, 130, 230, 0.30)', textOnSolid: '#1f1333', badgeText: '#d9c6fa' },
      { solid: '#e3788b', softBg: 'rgba(227, 120, 139, 0.18)', border: '#ed91a2', halo: 'rgba(227, 120, 139, 0.30)', textOnSolid: '#2e1017', badgeText: '#f7bcc7' },
      { solid: '#47c4cf', softBg: 'rgba(71, 196, 207, 0.18)', border: '#64d4de', halo: 'rgba(71, 196, 207, 0.30)', textOnSolid: '#0e282b', badgeText: '#a8edf2' },
      { solid: '#eb8859', softBg: 'rgba(235, 136, 89, 0.18)', border: '#f29e74', halo: 'rgba(235, 136, 89, 0.30)', textOnSolid: '#2e160a', badgeText: '#fac4aa' },
      { solid: '#8493eb', softBg: 'rgba(132, 147, 235, 0.18)', border: '#9aa7f2', halo: 'rgba(132, 147, 235, 0.30)', textOnSolid: '#141936', badgeText: '#c7cffc' },
    ],
    statusConnected: '#68c28c',
    statusReconnecting: '#e6be73',
    statusOffline: '#8c998e',
    readonlyBg: '#303b33',
    readonlyText: '#c1cbb7',
    readonlyBorder: '#4f5d51',
  },
  canvasSegment: {
    positiveFill: '#52c41a',
    positiveStroke: '#141a16',
    negativeFill: '#ff4d4f',
    negativeStroke: '#141a16',
    boxStroke: '#4fa8f5',
    boxFill: 'rgba(79, 168, 245, 0.18)',
    markerText: '#ffffff',
    markerHalo: 'rgba(0, 0, 0, 0.48)',
  },
}

export function chartPalette(resolved: ResolvedTheme): ChartPalette {
  return resolved === 'dark' ? DARK : LIGHT
}

/** 编辑器作者标记的透明叠色；文本颜色仍沿用正文，明暗主题分别校准对比度。 */
const RICH_MARKERS_LIGHT = {
  yellow: 'rgba(250, 200, 50, .24)', green: 'rgba(75, 180, 100, .24)', blue: 'rgba(80, 150, 235, .24)',
  purple: 'rgba(170, 115, 220, .24)', red: 'rgba(225, 100, 100, .24)',
}
const RICH_MARKERS_DARK: typeof RICH_MARKERS_LIGHT = {
  yellow: 'rgba(250, 200, 50, .30)', green: 'rgba(75, 180, 100, .30)', blue: 'rgba(80, 150, 235, .30)',
  purple: 'rgba(170, 115, 220, .30)', red: 'rgba(225, 100, 100, .30)',
}

export function richMarkerPalette(resolved: ResolvedTheme) {
  return resolved === 'dark' ? RICH_MARKERS_DARK : RICH_MARKERS_LIGHT
}

/** 阅读器背景：浅色 / 护眼 / 暗色（「跟随全局」时按全局主题取 light / dark） */
export type ReaderTone = 'light' | 'sepia' | 'dark'

export interface ReaderTonePalette {
  bg: string
  surface: string
  text: string
  /** 兼容既有调用方；与 muted 一致，均满足 WCAG AA 正文对比度 */
  secondary: string
  muted: string
  border: string
  borderStrong: string
  accent: string
  onAccent: string
  highlightBg: string
  ok: string
  okBg: string
  warn: string
  warnBg: string
  danger: string
  dangerBg: string
  dark: boolean
}

export const READER_TONES: Record<ReaderTone, ReaderTonePalette> = {
  light: {
    bg: '#ffffff',
    surface: '#f4f5f1',
    text: '#262626',
    secondary: '#5a625c',
    muted: '#5a625c',
    border: '#d8dcd6',
    borderStrong: '#757d76',
    accent: '#285548',
    onAccent: '#fffef9',
    highlightBg: '#e6eee9',
    ok: '#245240',
    okBg: '#ebf2ee',
    warn: '#7a4d11',
    warnBg: '#f6efe2',
    danger: '#99342b',
    dangerBg: '#f7ebe9',
    dark: false,
  },
  sepia: {
    bg: '#f5ecd7',
    surface: '#ece1c9',
    text: '#4a3b28',
    secondary: '#61523d',
    muted: '#61523d',
    border: '#d4c6aa',
    borderStrong: '#7d6e57',
    accent: '#234e41',
    onAccent: '#f9f3e4',
    highlightBg: '#e5dec6',
    ok: '#234c3b',
    okBg: '#e3e4cf',
    warn: '#72440f',
    warnBg: '#ece0c4',
    danger: '#8a3027',
    dangerBg: '#eedcd1',
    dark: false,
  },
  dark: {
    bg: '#1b1b1d',
    surface: '#252629',
    text: '#c8c8c8',
    secondary: '#a1a6a0',
    muted: '#a1a6a0',
    border: '#36383c',
    borderStrong: '#737973',
    accent: '#a9c6af',
    onAccent: '#1b2620',
    highlightBg: '#242e28',
    ok: '#b5d1b7',
    okBg: '#233029',
    warn: '#e3c083',
    warnBg: '#332b1e',
    danger: '#f2b2a4',
    dangerBg: '#352423',
    dark: true,
  },
}

/** 书封文字色（底色按它压暗到对比度 ≥ 4.5） */
export const COVER_TEXT = { onDark: '#ffffff' } as const


/** 成片字幕使用固定素材颜色，与界面的明暗主题无关。 */
export const SUBTITLE_STYLE_DEFAULTS = {
  font_size: 24,
  color: '#FFFFFF',
  outline_color: '#000000',
  position: 'bottom' as const,
  margin_v: 36,
  bg_opacity: 0,
}

export const SUBTITLE_COLOR_PRESETS = [
  { label: '白色', value: '#FFFFFF' },
  { label: '黑色', value: '#000000' },
  { label: '黄色', value: '#FFE066' },
  { label: '浅蓝', value: '#9ED8FF' },
  { label: '浅绿', value: '#AEEDB1' },
  { label: '粉色', value: '#FFC1DA' },
]

/** 二值擦除蒙版：白色擦除，黑色保留。 */
export const VIDEO_ERASE_MASK_COLORS = { erase: '#FFFFFF', keep: '#000000' } as const

const KELVIN_STOPS_LIGHT: ReadonlyArray<{ k: number; rgb: [number, number, number] }> = [
  { k: 2700, rgb: [230, 126, 34] },
  { k: 4000, rgb: [219, 164, 68] },
  { k: 5600, rgb: [110, 132, 128] },
  { k: 6800, rgb: [64, 130, 209] },
  { k: 8000, rgb: [42, 106, 204] },
]

const KELVIN_STOPS_DARK: ReadonlyArray<{ k: number; rgb: [number, number, number] }> = [
  { k: 2700, rgb: [255, 150, 56] },
  { k: 4000, rgb: [255, 206, 122] },
  { k: 5600, rgb: [230, 238, 240] },
  { k: 6800, rgb: [130, 186, 255] },
  { k: 8000, rgb: [92, 158, 255] },
]

/** 将 2700K–8000K 色温映射为符合明暗主题对比度的可视化颜色（全站唯一色温映射源）。 */
export function kelvinToColor(kelvin: number, resolved: ResolvedTheme): string {
  const clamped = Math.max(2700, Math.min(8000, Number.isFinite(kelvin) ? kelvin : 5600))
  const stops = resolved === 'dark' ? KELVIN_STOPS_DARK : KELVIN_STOPS_LIGHT
  for (let i = 0; i < stops.length - 1; i += 1) {
    const a = stops[i]
    const b = stops[i + 1]
    if (clamped >= a.k && clamped <= b.k) {
      const t = (clamped - a.k) / Math.max(1, b.k - a.k)
      const r = Math.round(a.rgb[0] + (b.rgb[0] - a.rgb[0]) * t)
      const g = Math.round(a.rgb[1] + (b.rgb[1] - a.rgb[1]) * t)
      const bl = Math.round(a.rgb[2] + (b.rgb[2] - a.rgb[2]) * t)
      return `rgb(${r}, ${g}, ${bl})`
    }
  }
  const last = stops[stops.length - 1].rgb
  return `rgb(${last[0]}, ${last[1]}, ${last[2]})`
}
