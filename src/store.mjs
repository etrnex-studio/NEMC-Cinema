import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { getShotDuration, sortKeyframes } from './spline.mjs'

export const DEFAULT_SETTINGS = Object.freeze({
  resolution: 'native', // 'native' | '1280x720' | '1920x1080' | '2560x1440' | '3840x2160'
  captureBackend: 'auto', // 'auto' | 'd3d12' | 'd3d11' | 'opengl'
  capturePipeline: 'pipe', // 'pipe' | 'nvenc_zerocopy' | 'auto'
  fastStop: true,
  fps: 60,
  codec: 'hevc_nvenc',
  bitrateKbps: 24000,
  crf: 16,
  mode: 'realtime', // 'realtime' | 'slowmo' | 'framestep'
  timeScale: 1.0,
  letterboxAspect: 0, // 0 | 2.39 | 1.85
  projection: 'perspective', // 'perspective' | 'ortho_telephoto'
  orthoDistance: 55,
  cameraShakeEnabled: false,
  cameraShakeAmplitude: 0.35,
  cameraShakeFrequency: 1.2,
  warmupChunks: true,
  warmupDurationSec: 2.5,
  hideHud: true,
  hidePlayer: true,
  zeroDrop: true,
  exactFrameStop: true,
  watchdogMs: 1500,
  autoAnchorPresets: true,
  vignette: 0,
  ffmpegPath: '',
  outputDir: '',
  resetSceneBetweenTakes: true,
  selectedProjectId: null
})

function makeId(prefix) {
  return `${prefix}_${randomUUID().slice(0, 8)}`
}

export function createPresetShots() {
  const now = new Date().toISOString()
  return [
    {
      id: 'preset_orbit_showcase',
      name: '环绕特写 · Orbit Showcase',
      description: '以建筑中心为焦点的 360° 电影级平滑环绕运镜，附带晨光时间与晴朗天气 Cue。',
      projectId: null,
      interpolation: 'catmull_rom',
      isPreset: true,
      createdAt: now,
      updatedAt: now,
      keyframes: [
        { id: 'kf_orb_1', t: 0.0, pos: [0, 74, 18], rot: [12, 180, 0], fov: 65, easing: 'easeInOutCubic', dwell: 0.5, lookAt: [0, 68, 0] },
        { id: 'kf_orb_2', t: 2.5, pos: [18, 76, 0], rot: [15, 90, 2], fov: 62, easing: 'smoothstep', dwell: 0, lookAt: [0, 68, 0] },
        { id: 'kf_orb_3', t: 5.0, pos: [0, 79, -18], rot: [20, 0, 0], fov: 60, easing: 'smoothstep', dwell: 0, lookAt: [0, 68, 0] },
        { id: 'kf_orb_4', t: 7.5, pos: [-18, 76, 0], rot: [15, -90, -2], fov: 64, easing: 'smoothstep', dwell: 0, lookAt: [0, 68, 0] },
        { id: 'kf_orb_5', t: 10.0, pos: [0, 74, 18], rot: [12, -180, 0], fov: 65, easing: 'easeOutQuad', dwell: 0.5, lookAt: [0, 68, 0] }
      ],
      cues: [
        { id: 'cue_orb_1', t: 0.0, type: 'time', payload: { value: 1000, label: '清晨日出' } },
        { id: 'cue_orb_2', t: 0.1, type: 'weather', payload: { value: 'clear', duration: 600 } },
        { id: 'cue_orb_3', t: 5.0, type: 'time', payload: { value: 6000, label: '正午高光' } }
      ]
    },
    {
      id: 'preset_dolly_in',
      name: '推镜头 · Dramatic Dolly-In',
      description: '低机位慢速向前推进并收窄 FOV（希区柯克式压缩感），适合主角/入口登场。',
      projectId: null,
      interpolation: 'catmull_rom',
      isPreset: true,
      createdAt: now,
      updatedAt: now,
      keyframes: [
        { id: 'kf_dol_1', t: 0.0, pos: [0, 66.5, 28], rot: [2, 180, 0], fov: 76, easing: 'easeInOutCubic', dwell: 0.4, lookAt: [0, 67, 0] },
        { id: 'kf_dol_2', t: 3.0, pos: [0.5, 67.2, 14], rot: [0, 180, 0], fov: 58, easing: 'smoothstep', dwell: 0, lookAt: [0, 67.5, 0] },
        { id: 'kf_dol_3', t: 6.0, pos: [0, 68.0, 4.5], rot: [-4, 180, 0], fov: 46, easing: 'easeOutQuad', dwell: 0.8, lookAt: [0, 68.5, 0] }
      ],
      cues: [
        { id: 'cue_dol_1', t: 0.0, type: 'time', payload: { value: 12500, label: '黄昏落日' } },
        { id: 'cue_dol_2', t: 2.8, type: 'camera_fx', payload: { vignette: 0.25 } }
      ]
    },
    {
      id: 'preset_crane_up',
      name: '摇臂拉升 · Epic Crane-Up',
      description: '从地面近景急速拉升至高空俯瞰全貌，适合展示大型地图或模组场景。',
      projectId: null,
      interpolation: 'catmull_rom',
      isPreset: true,
      createdAt: now,
      updatedAt: now,
      keyframes: [
        { id: 'kf_crn_1', t: 0.0, pos: [-8, 65.8, 10], rot: [-6, -140, 0], fov: 70, easing: 'easeInQuad', dwell: 0.5, lookAt: [0, 67, 0] },
        { id: 'kf_crn_2', t: 2.8, pos: [-14, 74.0, 16], rot: [18, -138, 1.5], fov: 74, easing: 'smoothstep', dwell: 0, lookAt: [0, 66, 0] },
        { id: 'kf_crn_3', t: 6.5, pos: [-24, 96.0, 26], rot: [42, -135, 0], fov: 80, easing: 'easeOutQuad', dwell: 1.0, lookAt: [0, 64, 0] }
      ],
      cues: [
        { id: 'cue_crn_1', t: 0.0, type: 'weather', payload: { value: 'clear', duration: 600 } },
        { id: 'cue_crn_2', t: 0.2, type: 'command', payload: { command: 'title @a actionbar §eNEMC Cinema · Crane Shot' } }
      ]
    },
    {
      id: 'preset_isometric_blueprint',
      name: '等轴测工业俯瞰 · Isometric Blueprint',
      description: '30° 长焦伪正交等轴测视角缓慢平移扫描，弱化透视畸变，呈现工业产线与建筑蓝图美感。',
      projectId: null,
      interpolation: 'catmull_rom',
      isPreset: true,
      createdAt: now,
      updatedAt: now,
      keyframes: [
        { id: 'kf_iso_1', t: 0.0, pos: [-38, 100, -32], rot: [35.3, -45, 0], fov: 30, easing: 'easeInOutCubic', dwell: 0.4, lookAt: [-6, 68, 0] },
        { id: 'kf_iso_2', t: 3.5, pos: [-32, 100, -32], rot: [35.3, -45, 0], fov: 30, easing: 'smoothstep', dwell: 0, lookAt: [0, 68, 0] },
        { id: 'kf_iso_3', t: 7.0, pos: [-26, 100, -26], rot: [35.3, -45, 0], fov: 30, easing: 'easeOutQuad', dwell: 0.6, lookAt: [6, 68, 6] }
      ],
      cues: [
        { id: 'cue_iso_1', t: 0.0, type: 'time', payload: { value: 4500, label: '上午高光' } },
        { id: 'cue_iso_2', t: 0.1, type: 'weather', payload: { value: 'clear', duration: 600 } }
      ]
    }
  ]
}

/** Dolly Zoom generator preserving apparent target size (`dist * tan(fov/2) = const`), clamped to [30, 110] deg. */
export function buildDollyZoomShot({
  targetPos = [0, 68, 0],
  startFov = 95,
  endFov = 35,
  startDist = 10,
  duration = 4.0,
  yaw = 180,
  pitch = 6,
  easing = 'easeInOutCubic',
  samples = 9,
  projectId = null
} = {}) {
  const sf = Math.max(30, Math.min(110, Number(startFov) || 95))
  const ef = Math.max(30, Math.min(110, Number(endFov) || 35))
  const sd = Math.max(2, Number(startDist) || 10)
  const dur = Math.max(0.5, Number(duration) || 4.0)
  const n = Math.max(3, Math.min(33, Math.round(Number(samples) || 9)))
  const tanStart = Math.tan(((sf * 0.5) * Math.PI) / 180)
  const yawRad = (Number(yaw) * Math.PI) / 180
  const pitchRad = (Number(pitch) * Math.PI) / 180
  // Camera offset ray back from target
  const dirX = Math.sin(yawRad) * Math.cos(pitchRad)
  const dirY = Math.sin(pitchRad)
  const dirZ = -Math.cos(yawRad) * Math.cos(pitchRad)
  const round3 = (v) => Math.round(v * 1000) / 1000

  const keyframes = []
  for (let i = 0; i < n; i++) {
    const u = i / (n - 1)
    const fov = sf + (ef - sf) * u
    const dist = Math.min(80, sd * (tanStart / Math.tan(((fov * 0.5) * Math.PI) / 180)))
    keyframes.push({
      id: makeId('kf'),
      t: round3(u * dur),
      pos: [
        round3(targetPos[0] + dirX * dist),
        round3(targetPos[1] + dirY * dist),
        round3(targetPos[2] + dirZ * dist)
      ],
      rot: [Number(pitch), Number(yaw), 0],
      fov: round3(fov),
      easing: i === 0 ? easing : 'linear',
      dwell: 0,
      lookAt: [round3(targetPos[0]), round3(targetPos[1]), round3(targetPos[2])]
    })
  }
  return {
    name: `滑动变焦 · Dolly Zoom (${Math.round(sf)}°→${Math.round(ef)}°)`,
    description: '希区柯克式滑动变焦：主体在画面中的尺寸保持恒定，背景空间产生强烈透视拉伸。',
    projectId,
    interpolation: 'catmull_rom',
    keyframes,
    cues: []
  }
}

function safeReadJson(filePath, fallback) {
  if (!existsSync(filePath)) return fallback
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return fallback
  }
}

function safeWriteJson(filePath, value) {
  writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8')
}

function sanitizeKeyframe(raw, fallbackTime = 0) {
  const pos = Array.isArray(raw?.pos) ? raw.pos : [0, 68, 0]
  const rot = Array.isArray(raw?.rot) ? raw.rot : [0, 0, 0]
  const lookAt =
    Array.isArray(raw?.lookAt) && raw.lookAt.length === 3
      ? [Number(raw.lookAt[0]) || 0, Number(raw.lookAt[1]) || 0, Number(raw.lookAt[2]) || 0]
      : null
  return {
    id: typeof raw?.id === 'string' && raw.id ? raw.id : makeId('kf'),
    t: Math.max(0, Number(raw?.t ?? fallbackTime) || 0),
    pos: [Number(pos[0]) || 0, Number(pos[1]) || 0, Number(pos[2]) || 0],
    rot: [Number(rot[0]) || 0, Number(rot[1]) || 0, Number(rot[2]) || 0],
    fov: Math.min(110, Math.max(30, Number(raw?.fov ?? 70) || 70)),
    easing: typeof raw?.easing === 'string' && raw.easing ? raw.easing : 'smoothstep',
    dwell: Math.max(0, Number(raw?.dwell ?? 0) || 0),
    lookAt
  }
}

function sanitizeCue(raw) {
  const validTypes = new Set([
    'command',
    'time',
    'weather',
    'camera_fx',
    'fov',
    'event',
    'scene_snapshot',
    'scene_restore'
  ])
  const type = validTypes.has(raw?.type) ? raw.type : 'command'
  return {
    id: typeof raw?.id === 'string' && raw.id ? raw.id : makeId('cue'),
    t: Math.max(0, Number(raw?.t ?? 0) || 0),
    type,
    payload: raw?.payload && typeof raw.payload === 'object' ? { ...raw.payload } : {}
  }
}

export function normalizeShot(raw) {
  const now = new Date().toISOString()
  const keyframes = sortKeyframes((Array.isArray(raw?.keyframes) ? raw.keyframes : []).map((k, i) => sanitizeKeyframe(k, i * 2)))
  const cues = (Array.isArray(raw?.cues) ? raw.cues : []).map(sanitizeCue).sort((a, b) => a.t - b.t)
  const validInterp = new Set(['catmull_rom', 'linear', 'hermite'])
  const shot = {
    id: typeof raw?.id === 'string' && raw.id ? raw.id : makeId('shot'),
    name: typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : '未命名镜头',
    description: typeof raw?.description === 'string' ? raw.description : '',
    projectId: typeof raw?.projectId === 'string' && raw.projectId ? raw.projectId : null,
    interpolation: validInterp.has(raw?.interpolation) ? raw.interpolation : 'catmull_rom',
    isPreset: Boolean(raw?.isPreset),
    anchoredTo:
      Array.isArray(raw?.anchoredTo) && raw.anchoredTo.length === 3
        ? [Number(raw.anchoredTo[0]) || 0, Number(raw.anchoredTo[1]) || 0, Number(raw.anchoredTo[2]) || 0]
        : null,
    createdAt: raw?.createdAt || now,
    updatedAt: now,
    keyframes,
    cues
  }
  shot.duration = getShotDuration(shot)
  return shot
}

export class CinemaStore {
  constructor(dataDir) {
    this.dataDir = dataDir
    this.shotsPath = join(dataDir, 'shots.json')
    this.takesPath = join(dataDir, 'takes.json')
    this.settingsPath = join(dataDir, 'settings.json')
    this.takesDir = join(dataDir, 'takes')
    this.shots = []
    this.takes = []
    this.settings = { ...DEFAULT_SETTINGS }
    this.shotsMtimeMs = 0
    this.load()
  }

  _getShotsMtimeMs() {
    try {
      return existsSync(this.shotsPath) ? statSync(this.shotsPath).mtimeMs : 0
    } catch {
      return 0
    }
  }

  ensureDirs() {
    mkdirSync(this.dataDir, { recursive: true })
    mkdirSync(this.takesDir, { recursive: true })
  }

  load() {
    this.ensureDirs()
    const rawShots = safeReadJson(this.shotsPath, null)
    if (Array.isArray(rawShots) && rawShots.length > 0) {
      this.shots = rawShots.map(normalizeShot)
      this.shotsMtimeMs = this._getShotsMtimeMs()
    } else {
      this.shots = createPresetShots().map(normalizeShot)
      this.saveShots()
    }

    const rawTakes = safeReadJson(this.takesPath, [])
    this.takes = Array.isArray(rawTakes) ? rawTakes : []

    const rawSettings = safeReadJson(this.settingsPath, {})
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(rawSettings && typeof rawSettings === 'object' ? rawSettings : {})
    }
    if (!this.settings.outputDir) {
      this.settings.outputDir = this.takesDir
    }
    this.saveSettings()
  }

  saveShots() {
    this.ensureDirs()
    safeWriteJson(this.shotsPath, this.shots)
    this.shotsMtimeMs = this._getShotsMtimeMs()
  }

  reloadShotsIfChanged() {
    const mtimeMs = this._getShotsMtimeMs()
    if (!mtimeMs || mtimeMs === this.shotsMtimeMs) return false
    const rawShots = safeReadJson(this.shotsPath, null)
    if (!Array.isArray(rawShots)) return false
    this.shots = rawShots.map(normalizeShot)
    this.shotsMtimeMs = mtimeMs
    return true
  }

  saveTakes() {
    this.ensureDirs()
    safeWriteJson(this.takesPath, this.takes)
  }

  saveSettings() {
    this.ensureDirs()
    safeWriteJson(this.settingsPath, this.settings)
  }

  getSettings() {
    return { ...this.settings }
  }

  updateSettings(patch) {
    if (!patch || typeof patch !== 'object') return this.getSettings()
    const next = { ...this.settings, ...patch }
    next.fps = Math.max(15, Math.min(240, Number(next.fps) || 60))
    next.bitrateKbps = Math.max(1000, Math.min(200000, Number(next.bitrateKbps) || 24000))
    next.crf = Math.max(0, Math.min(51, Number(next.crf ?? 16)))
    next.timeScale = Math.max(0.05, Math.min(4.0, Number(next.timeScale) || 1.0))
    if (!['realtime', 'slowmo', 'framestep'].includes(next.mode)) next.mode = 'realtime'
    if (!['hevc_nvenc', 'h264_nvenc', 'libx264'].includes(next.codec)) next.codec = 'hevc_nvenc'
    if (!['auto', 'd3d12', 'd3d11', 'opengl'].includes(next.captureBackend)) next.captureBackend = 'auto'
    if (!['pipe', 'nvenc_zerocopy', 'auto'].includes(next.capturePipeline)) next.capturePipeline = 'pipe'
    next.fastStop = next.fastStop !== false
    if (!['perspective', 'ortho_telephoto'].includes(next.projection)) next.projection = 'perspective'
    next.warmupChunks = next.warmupChunks !== false
    next.warmupDurationSec = Math.max(0.5, Math.min(15.0, Number(next.warmupDurationSec ?? 2.5) || 2.5))
    next.exactFrameStop = next.exactFrameStop !== false
    next.watchdogMs = Math.max(100, Math.min(15000, Math.round(Number(next.watchdogMs ?? 1500) || 1500)))
    next.letterboxAspect = Math.max(0, Math.min(4.0, Number(next.letterboxAspect) || 0))
    next.orthoDistance = Math.max(20, Math.min(96, Number(next.orthoDistance) || 55))
    next.cameraShakeAmplitude = Math.max(0, Math.min(3.0, Number(next.cameraShakeAmplitude ?? 0.35)))
    next.cameraShakeFrequency = Math.max(0.1, Math.min(10.0, Number(next.cameraShakeFrequency ?? 1.2)))
    if (!next.outputDir) next.outputDir = this.takesDir
    this.settings = next
    this.saveSettings()
    return this.getSettings()
  }

  listShots(projectId = null) {
    if (!projectId) return this.shots.map((s) => ({ ...s }))
    return this.shots
      .filter((s) => !s.projectId || s.projectId === projectId)
      .map((s) => ({ ...s }))
  }

  getShot(shotId) {
    return this.shots.find((s) => s.id === shotId) || null
  }

  createShot(input = {}) {
    const shot = normalizeShot({
      ...input,
      id: input.id || makeId('shot'),
      isPreset: false
    })
    this.shots.push(shot)
    this.saveShots()
    return shot
  }

  duplicateShot(shotId, newName) {
    const src = this.getShot(shotId)
    if (!src) return null
    const copy = normalizeShot({
      ...src,
      id: makeId('shot'),
      name: newName || `${src.name} (副本)`,
      isPreset: false,
      keyframes: src.keyframes.map((k) => ({ ...k, id: makeId('kf') })),
      cues: src.cues.map((c) => ({ ...c, id: makeId('cue') }))
    })
    this.shots.push(copy)
    this.saveShots()
    return copy
  }

  updateShot(shotId, patch) {
    const idx = this.shots.findIndex((s) => s.id === shotId)
    if (idx < 0) return null
    const merged = normalizeShot({
      ...this.shots[idx],
      ...patch,
      id: shotId,
      createdAt: this.shots[idx].createdAt
    })
    this.shots[idx] = merged
    this.saveShots()
    return merged
  }

  saveShot(input = {}) {
    const clean = {}
    for (const [k, v] of Object.entries(input || {})) {
      if (v !== undefined) clean[k] = v
    }
    const requestedId = typeof clean.id === 'string' && clean.id.trim() ? clean.id.trim() : null
    if (requestedId) {
      const idx = this.shots.findIndex((s) => s.id === requestedId)
      if (idx >= 0) {
        const existing = this.shots[idx]
        const merged = normalizeShot({
          ...existing,
          ...clean,
          id: requestedId,
          isPreset: clean.isPreset !== undefined ? Boolean(clean.isPreset) : existing.isPreset,
          createdAt: existing.createdAt
        })
        this.shots[idx] = merged
        this.saveShots()
        return merged
      }
    }
    const created = normalizeShot({
      ...clean,
      id: requestedId || makeId('shot'),
      isPreset: false
    })
    this.shots.push(created)
    this.saveShots()
    return created
  }

  deleteShot(shotId) {
    const before = this.shots.length
    this.shots = this.shots.filter((s) => s.id !== shotId)
    if (this.shots.length !== before) {
      this.saveShots()
      return true
    }
    return false
  }

  /** Shift all keyframes & lookAt targets so the shot's anchor center aligns with `targetCenter`. */
  anchorShotToCenter(shotId, targetCenter) {
    const shot = this.getShot(shotId)
    if (!shot || !Array.isArray(targetCenter) || targetCenter.length !== 3) return null
    const kfs = shot.keyframes || []
    if (kfs.length === 0) return shot

    const lookAts = kfs.filter((k) => Array.isArray(k.lookAt) && k.lookAt.length === 3).map((k) => k.lookAt)
    const refPts = lookAts.length > 0 ? lookAts : kfs.map((k) => k.pos)
    const refCenter = [0, 0, 0]
    for (const p of refPts) {
      refCenter[0] += Number(p[0]) || 0
      refCenter[1] += Number(p[1]) || 0
      refCenter[2] += Number(p[2]) || 0
    }
    refCenter[0] /= refPts.length
    refCenter[1] /= refPts.length
    refCenter[2] /= refPts.length

    const dx = Number(targetCenter[0]) - refCenter[0]
    const dy = Number(targetCenter[1]) - refCenter[1]
    const dz = Number(targetCenter[2]) - refCenter[2]
    const round3 = (n) => Math.round(n * 1000) / 1000

    const shiftedKfs = kfs.map((k) => ({
      ...k,
      pos: [round3(k.pos[0] + dx), round3(k.pos[1] + dy), round3(k.pos[2] + dz)],
      lookAt: k.lookAt
        ? [round3(k.lookAt[0] + dx), round3(k.lookAt[1] + dy), round3(k.lookAt[2] + dz)]
        : null
    }))
    return this.updateShot(shotId, {
      keyframes: shiftedKfs,
      anchoredTo: [round3(targetCenter[0]), round3(targetCenter[1]), round3(targetCenter[2])]
    })
  }

  upsertKeyframe(shotId, kfInput) {
    const shot = this.getShot(shotId)
    if (!shot) return null
    const kf = sanitizeKeyframe(kfInput)
    const idx = shot.keyframes.findIndex((item) => item.id === kf.id)
    const nextKfs = [...shot.keyframes]
    if (idx >= 0) nextKfs[idx] = kf
    else nextKfs.push(kf)
    return { shot: this.updateShot(shotId, { keyframes: nextKfs }), keyframe: kf }
  }

  deleteKeyframe(shotId, keyframeId) {
    const shot = this.getShot(shotId)
    if (!shot) return null
    const nextKfs = shot.keyframes.filter((item) => item.id !== keyframeId)
    return this.updateShot(shotId, { keyframes: nextKfs })
  }

  upsertCue(shotId, cueInput) {
    const shot = this.getShot(shotId)
    if (!shot) return null
    const cue = sanitizeCue(cueInput)
    const idx = shot.cues.findIndex((item) => item.id === cue.id)
    const nextCues = [...shot.cues]
    if (idx >= 0) nextCues[idx] = cue
    else nextCues.push(cue)
    return { shot: this.updateShot(shotId, { cues: nextCues }), cue }
  }

  deleteCue(shotId, cueId) {
    const shot = this.getShot(shotId)
    if (!shot) return null
    const nextCues = shot.cues.filter((item) => item.id !== cueId)
    return this.updateShot(shotId, { cues: nextCues })
  }

  exportShotJson(shotId) {
    const shot = this.getShot(shotId)
    if (!shot) return null
    return JSON.stringify(shot, null, 2)
  }

  importShotJson(jsonText, projectId = null) {
    const parsed = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText
    const items = Array.isArray(parsed) ? parsed : [parsed]
    const imported = []
    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      const shot = this.createShot({
        ...item,
        id: makeId('shot'),
        projectId: projectId ?? item.projectId ?? null,
        isPreset: false
      })
      imported.push(shot)
    }
    return imported
  }

  listTakes(limit = 50) {
    return this.takes.slice(0, limit).map((t) => ({ ...t }))
  }

  addTake(record) {
    const entry = {
      id: record.id || makeId('take'),
      shotId: record.shotId || null,
      shotName: record.shotName || '未命名镜头',
      projectId: record.projectId || null,
      mode: record.mode || 'realtime',
      fps: Number(record.fps) || 60,
      timeScale: Number(record.timeScale) || 1.0,
      resolution: record.resolution || '1920x1080',
      codec: record.codec || 'hevc_nvenc',
      capturePipeline: record.capturePipeline || 'pipe',
      activePipeline: record.activePipeline || record.capturePipeline || 'pipe',
      fallbackReason: typeof record.fallbackReason === 'string' ? record.fallbackReason : '',
      fastStop: record.fastStop !== false,
      telemetry: record.telemetry && typeof record.telemetry === 'object' ? { ...record.telemetry } : null,
      outputPath: record.outputPath || '',
      artifactUrl: record.artifactUrl || null,
      framesWritten: Number(record.framesWritten) || 0,
      framesDropped: Number(record.framesDropped) || 0,
      maxFrames: Number(record.maxFrames) || 0,
      watchdogTriggers: Number(record.watchdogTriggers) || 0,
      durationSec: Number(record.durationSec) || 0,
      bytes: Number(record.bytes) || 0,
      status: record.status || 'completed',
      createdAt: record.createdAt || new Date().toISOString()
    }
    this.takes.unshift(entry)
    if (this.takes.length > 200) this.takes = this.takes.slice(0, 200)
    this.saveTakes()
    return entry
  }

  updateTakeArtifactUrl(takeId, artifactUrl) {
    const take = this.takes.find((t) => t.id === takeId)
    if (!take) return null
    take.artifactUrl = artifactUrl
    this.saveTakes()
    return { ...take }
  }

  deleteTake(takeId) {
    const before = this.takes.length
    this.takes = this.takes.filter((t) => t.id !== takeId)
    if (this.takes.length !== before) {
      this.saveTakes()
      return true
    }
    return false
  }
}
