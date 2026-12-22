import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { compositeTake } from './compositor.mjs'
import {
  equalizeShotTiming,
  evaluateShot,
  getShotDuration,
  reverseShotKeyframes,
  scaleShotDuration
} from './spline.mjs'
import { buildDollyZoomShot, buildOrbitHelixShot } from './store.mjs'

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

const WIN_RESERVED_SLUG_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

function sanitizeFileSlug(name) {
  let slug = String(name || 'shot')
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
  if (!slug) slug = 'shot'
  if (WIN_RESERVED_SLUG_RE.test(slug)) slug = `g_${slug}`
  return slug
}

function parseOutputResolution(resStr) {
  if (!resStr || resStr === 'native') return { outputWidth: 0, outputHeight: 0 }
  const m = /^(\d{2,5})x(\d{2,5})$/i.exec(String(resStr).trim())
  if (!m) return { outputWidth: 0, outputHeight: 0 }
  return { outputWidth: Number(m[1]) || 0, outputHeight: Number(m[2]) || 0 }
}

function stripUndefined(obj) {
  if (!obj || typeof obj !== 'object') return {}
  const out = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v
  }
  return out
}

function timestampSlug() {
  const d = new Date()
  const p = (n, w = 2) => String(n).padStart(w, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}_${p(d.getMilliseconds(), 3)}`
}

/** Compute wall-clock timeout & hard cap scaled by `duration * fps` so low-FPS lockstep renders never abort early. */
export function computeTakeTimeouts({ duration, fps = 60, mode = 'realtime', timeScale = 1.0 } = {}) {
  const dur = Math.max(0.5, Number(duration) || 0.5)
  const targetFps = Math.max(15, Math.min(240, Number(fps) || 60))
  const scale = mode === 'slowmo' ? Math.max(0.05, Math.min(1.0, Number(timeScale) || 0.5)) : 1.0
  const totalFrames = Math.max(1, Math.round(dur * targetFps))
  if (mode === 'framestep') {
    const expectedWallSec = Math.max(300, totalFrames / 4 + 60)
    const hardMaxWallSec = Math.max(1800, totalFrames * 2)
    return { totalFrames, expectedWallSec, hardMaxWallSec, stallTimeoutMs: 30000, directorStallMs: 5000 }
  }
  const expectedWallSec = Math.max(dur / scale + 15, 20)
  const hardMaxWallSec = Math.max(expectedWallSec + 60, 120)
  return { totalFrames, expectedWallSec, hardMaxWallSec, stallTimeoutMs: 30000, directorStallMs: 5000 }
}

export class CinemaOrchestrator {
  constructor({ hostApi, store, bridge, onLog, onStateChange }) {
    this.hostApi = hostApi
    this.store = store
    this.bridge = bridge
    this.onLog = onLog || (() => {})
    this.onStateChange = onStateChange || (() => {})

    this.activeJob = null
    this.loadedShotByInstance = new Map()
    this._startingJob = false
    this._previewSeqToken = 0
  }

  setHostApi(hostApi) {
    this.hostApi = hostApi
  }

  getJobSnapshot() {
    if (!this.activeJob) {
      return { active: false, kind: 'idle', percent: 0, detail: '待命' }
    }
    return {
      active: true,
      kind: this.activeJob.kind,
      taskId: this.activeJob.taskId,
      shotId: this.activeJob.shotId,
      percent: this.activeJob.percent,
      detail: this.activeJob.detail
    }
  }

  buildSessionConfig(settings, overrides = {}) {
    const mode = overrides.mode || settings.mode || 'realtime'
    const timeScale =
      mode === 'slowmo'
        ? Math.max(0.05, Math.min(1.0, Number(overrides.timeScale ?? settings.timeScale ?? 0.5)))
        : 1.0
    const vignetteVal = Number(overrides.vignette ?? settings.vignette ?? 0)
    const shakeEnabled = Boolean(overrides.cameraShakeEnabled ?? settings.cameraShakeEnabled ?? false)
    const projection = overrides.projection || settings.projection || 'perspective'
    const hidePlayer = Boolean(overrides.hidePlayer ?? settings.hidePlayer ?? true)
    const wantFollow = overrides.followPlayer !== undefined ? Boolean(overrides.followPlayer) : settings.followPlayer !== false
    const followPlayer = overrides.followPlayer !== undefined ? wantFollow : wantFollow && hidePlayer
    return {
      mode,
      targetFps: Number(overrides.fps ?? settings.fps ?? 60),
      timeScale,
      hideHud: Boolean(overrides.hideHud ?? settings.hideHud ?? true),
      hidePlayer,
      followPlayer,
      projection: projection === 'ortho_telephoto' ? 'ortho_telephoto' : 'perspective',
      orthoDistance: Number(overrides.orthoDistance ?? settings.orthoDistance ?? 55),
      orthoFov: 30,
      cameraShake: {
        enabled: shakeEnabled,
        amplitude: Number(overrides.cameraShakeAmplitude ?? settings.cameraShakeAmplitude ?? 0.35),
        frequency: Number(overrides.cameraShakeFrequency ?? settings.cameraShakeFrequency ?? 1.2)
      },
      vignette: vignetteVal > 0 ? { enabled: true, radius: 0.65, smoothness: vignetteVal, rgb: [0, 0, 0] } : false,
      autoRestore: true
    }
  }

  // Live Keyframe Capture, Load Shot, Preview, Scrub
  async captureKeyframe(instanceId, shotId, insertTime = null) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const shot = this.store.getShot(shotId)
    if (!shot) return { ok: false, error: `找不到镜头 ${shotId}` }

    const res = await this.bridge.directorCaptureKeyframe(inst.instanceId)
    if (!res.ok || !res.data) {
      return { ok: false, error: res.error || '捕获游戏内机位失败' }
    }

    const pose = res.data
    const nextTime =
      insertTime !== null && Number.isFinite(Number(insertTime))
        ? Math.max(0, Number(insertTime))
        : Number((getShotDuration(shot) + (shot.keyframes.length ? 2.0 : 0)).toFixed(2))

    let thumbDataUrl = null
    if (this.store.getSettings().grabKeyframeThumbs !== false) {
      const th = await this.bridge.grabNativeThumbnail(inst, 240, 135).catch(() => ({ ok: false }))
      if (th?.ok && typeof th.dataUrl === 'string') thumbDataUrl = th.dataUrl
    }

    const upsert = this.store.upsertKeyframe(shotId, {
      t: nextTime,
      pos: Array.isArray(pose.pos) ? pose.pos : [0, 68, 0],
      rot: Array.isArray(pose.rot) ? pose.rot : [0, 0, 0],
      fov: Number(pose.fov ?? 70),
      easing: 'smoothstep',
      dwell: 0,
      ...(thumbDataUrl ? { thumbDataUrl } : {})
    })

    this.onLog(`已从游戏实例 ${inst.instanceId} 捕获机位并插入 t=${nextTime.toFixed(2)}s`)
    if (this.store.getSettings().show3dPath) {
      await this.sync3dPath(inst.instanceId, shotId, upsert.shot.keyframes.findIndex((k) => k.id === upsert.keyframe.id)).catch(() => {})
    } else {
      await this.loadShotToGame(inst.instanceId, shotId).catch(() => {})
    }
    this.onStateChange({ statusMessage: `已捕获机位至 t=${nextTime.toFixed(2)}s` })
    return { ok: true, shot: upsert.shot, keyframe: upsert.keyframe }
  }

  async overwriteKeyframeFromGame(instanceId, shotId, keyframeId) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const shot = this.store.getShot(shotId)
    if (!shot) return { ok: false, error: `找不到镜头 ${shotId}` }
    const existing = shot.keyframes.find((k) => k.id === keyframeId)
    if (!existing) return { ok: false, error: `找不到关键帧 ${keyframeId}` }

    const res = await this.bridge.directorCaptureKeyframe(inst.instanceId)
    if (!res.ok || !res.data) return { ok: false, error: res.error || '捕获游戏内机位失败' }

    let thumbDataUrl = existing.thumbDataUrl || null
    if (this.store.getSettings().grabKeyframeThumbs !== false) {
      const th = await this.bridge.grabNativeThumbnail(inst, 240, 135).catch(() => ({ ok: false }))
      if (th?.ok && typeof th.dataUrl === 'string') thumbDataUrl = th.dataUrl
    }

    const upsert = this.store.upsertKeyframe(shotId, {
      ...existing,
      pos: Array.isArray(res.data.pos) ? res.data.pos : existing.pos,
      rot: Array.isArray(res.data.rot) ? res.data.rot : existing.rot,
      fov: Number(res.data.fov ?? existing.fov),
      ...(thumbDataUrl ? { thumbDataUrl } : {})
    })
    this.onLog(`已用当前游戏机位覆写关键帧 t=${existing.t.toFixed(2)}s`)
    if (this.store.getSettings().show3dPath) {
      await this.sync3dPath(inst.instanceId, shotId, upsert.shot.keyframes.findIndex((k) => k.id === keyframeId)).catch(() => {})
    }
    return { ok: true, shot: upsert.shot, keyframe: upsert.keyframe }
  }

  async jumpToKeyframe(instanceId, shotId, keyframeId) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const shot = this.store.getShot(shotId)
    if (!shot) return { ok: false, error: `找不到镜头 ${shotId}` }
    const kfIdx = shot.keyframes.findIndex((k) => k.id === keyframeId)
    if (kfIdx < 0) return { ok: false, error: `找不到关键帧 ${keyframeId}` }
    const kf = shot.keyframes[kfIdx]
    const pose = evaluateShot(shot, kf.t)
    const res = await this.bridge.directorTeleportToPose(inst.instanceId, pose.pos, pose.rot, pose.fov)
    if (res.ok) {
      if (this.store.getSettings().show3dPath) {
        await this.sync3dPath(inst.instanceId, shotId, kfIdx).catch(() => {})
      }
      this.onLog(`已将游戏机位对齐至关键帧 K${kfIdx + 1} (t=${kf.t.toFixed(2)}s)`)
    }
    return res
  }

  async pickLookAtForKeyframe(instanceId, shotId, keyframeId) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const shot = this.store.getShot(shotId)
    if (!shot) return { ok: false, error: `找不到镜头 ${shotId}` }
    const existing = shot.keyframes.find((k) => k.id === keyframeId)
    if (!existing) return { ok: false, error: `找不到关键帧 ${keyframeId}` }
    const res = await this.bridge.directorPickLookAtTarget(inst.instanceId)
    if (!res.ok || !Array.isArray(res.data?.pos)) {
      return { ok: false, error: res.error || '未能拾取准星目标' }
    }
    const upsert = this.store.upsertKeyframe(shotId, {
      ...existing,
      lookAt: res.data.pos
    })
    this.onLog(`已拾取 Look-At 目标 (${res.data.pos.map((n) => Number(n).toFixed(1)).join(', ')})`)
    if (this.store.getSettings().show3dPath) {
      await this.sync3dPath(inst.instanceId, shotId, upsert.shot.keyframes.findIndex((k) => k.id === keyframeId)).catch(() => {})
    }
    return { ok: true, shot: upsert.shot, keyframe: upsert.keyframe, source: res.data.source }
  }

  async sync3dPath(instanceId, shotId, selectedKfIndex = 0) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const shot = this.store.getShot(shotId)
    if (!shot) return { ok: false, error: `找不到镜头 ${shotId}` }
    const settings = this.store.getSettings()
    const shotWithSession = { ...shot, session: this.buildSessionConfig(settings) }
    return this.bridge.directorShow3dPath(inst.instanceId, shotWithSession, {
      selectedKfIndex: Math.max(0, Number(selectedKfIndex) || 0),
      showFrustum: true,
      showLabels: true
    })
  }

  async set3dPathEnabled(instanceId, shotId, enabled, selectedKfIndex = 0) {
    this.store.updateSettings({ show3dPath: Boolean(enabled) })
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: true, appliedLive: false, enabled: Boolean(enabled) }
    if (enabled && shotId) {
      const res = await this.sync3dPath(inst.instanceId, shotId, selectedKfIndex)
      this.onLog(res.ok ? `已开启游戏内 3D 轨道可视化 (${res.data?.shape_count ?? 0} 个图元)` : `3D 轨道显示提示：${res.error}`)
      return res
    }
    const res = await this.bridge.directorHide3dPath(inst.instanceId)
    this.onLog('已隐藏游戏内 3D 轨道可视化')
    return res
  }

  async setGuidesEnabled(instanceId, enabled) {
    this.store.updateSettings({ showGuides: Boolean(enabled) })
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: true, appliedLive: false, enabled: Boolean(enabled) }
    const res = await this.bridge.directorSetGuidesOverlay(inst.instanceId, Boolean(enabled))
    this.onLog(enabled ? '已开启游戏内构图参考线（三分法/安全框）' : '已关闭构图参考线')
    return res
  }

  async createOrbitHelixShot(instanceId, opts = {}) {
    const inst = await this.bridge.resolveInstance(instanceId).catch(() => null)
    let centerPos = Array.isArray(opts.centerPos) && opts.centerPos.length === 3 ? opts.centerPos : null
    if (!centerPos && inst) {
      const pick = await this.bridge.directorPickLookAtTarget(inst.instanceId).catch(() => ({ ok: false }))
      if (pick.ok && Array.isArray(pick.data?.pos)) centerPos = pick.data.pos
    }
    const raw = buildOrbitHelixShot({
      ...opts,
      centerPos: centerPos || [0, 68, 0],
      projectId: opts.projectId ?? this.store.getSettings().selectedProjectId ?? null,
      groupId: opts.groupId ?? null
    })
    const created = this.store.createShot(raw)
    this.onLog(`已生成螺旋环绕镜头：${created.name} (${created.keyframes.length} 帧)`)
    if (inst) {
      await this.loadShotToGame(inst.instanceId, created.id).catch(() => {})
    }
    return { ok: true, shot: created }
  }

  retimeShot(shotId, action, value = null) {
    const shot = this.store.getShot(shotId)
    if (!shot) return { ok: false, error: `找不到镜头 ${shotId}` }
    let patch = null
    if (action === 'scale') {
      patch = scaleShotDuration(shot, Number(value) || getShotDuration(shot))
    } else if (action === 'equalize') {
      patch = equalizeShotTiming(shot)
    } else if (action === 'reverse') {
      patch = reverseShotKeyframes(shot)
    } else {
      return { ok: false, error: `不支持的重定时操作：${action}` }
    }
    const updated = this.store.updateShot(shotId, patch)
    this.onLog(`已完成镜头重定时 (${action})：${updated.name} (时长 ${updated.duration.toFixed(2)}s)`)
    return { ok: true, shot: updated }
  }

  async anchorShotToPlayer(instanceId, shotId) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const shot = this.store.getShot(shotId)
    if (!shot) return { ok: false, error: `找不到镜头 ${shotId}` }

    // Prefer in-game recenter_shot (uses exact eye-height pose; returns { shot, target_center })
    const recRes = await this.bridge.directorRecenterShot(inst.instanceId, shot, null, 'auto').catch(() => ({ ok: false }))
    let updated = null
    const recShot = recRes.data?.shot || recRes.data
    if (recRes.ok && recShot && Array.isArray(recShot.keyframes) && recShot.keyframes.length > 0) {
      const center = Array.isArray(recRes.data?.target_center)
        ? recRes.data.target_center
        : Array.isArray(recRes.data?.center)
          ? recRes.data.center
          : null
      updated = this.store.updateShot(shotId, {
        keyframes: recShot.keyframes,
        anchoredTo: center
      })
    } else {
      const poseRes = await this.bridge.directorCaptureKeyframe(inst.instanceId)
      if (!poseRes.ok || !Array.isArray(poseRes.data?.pos)) {
        return { ok: false, error: poseRes.error || '无法读取游戏内玩家机位以锚定镜头' }
      }
      updated = this.store.anchorShotToCenter(shotId, poseRes.data.pos)
    }

    if (!updated) return { ok: false, error: '锚定更新镜头失败' }
    const anchorLabel = Array.isArray(updated.anchoredTo)
      ? updated.anchoredTo.map((n) => Number(n).toFixed(1)).join(', ')
      : '当前玩家位置'
    this.onLog(`镜头「${updated.name}」已锚定至 (${anchorLabel})`)
    await this.loadShotToGame(inst.instanceId, shotId).catch(() => {})
    this.onStateChange({ statusMessage: `已将镜头锚定到当前玩家位置 (${anchorLabel})` })
    return { ok: true, shot: updated }
  }

  async setFov(instanceId, { fov = 70, duration = 0, easing = 'smoothstep' } = {}) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const clamped = Math.max(30, Math.min(110, Number(fov) || 70))
    const res = await this.bridge.directorSetFov(inst.instanceId, clamped, duration, easing)
    if (res.ok) this.onLog(`已设置游戏内 FOV=${clamped.toFixed(1)}°`)
    return res
  }

  async resetFov(instanceId) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const res = await this.bridge.directorResetFov(inst.instanceId)
    if (res.ok) this.onLog('已重置游戏内 FOV 至默认视角')
    return res
  }

  async setOrthographic(instanceId, opts = {}) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const enabled = opts.enabled !== false
    let yaw = opts.yaw ?? 45
    let pitch = opts.pitch ?? 35.264
    if (opts.preset === 'topdown') {
      yaw = 0
      pitch = 89.0
    } else if (opts.preset === 'isometric') {
      yaw = 45.0
      pitch = 35.264
    }
    const distance = Number(opts.distance ?? this.store.getSettings().orthoDistance ?? 55)
    const fov = Math.max(30, Math.min(110, Number(opts.fov ?? 30)))
    const res = await this.bridge.directorSetOrthographic(inst.instanceId, {
      enabled,
      distance,
      fov,
      yaw,
      pitch,
      targetPos: opts.targetPos || null
    })
    if (res.ok) {
      this.store.updateSettings({ projection: enabled ? 'ortho_telephoto' : 'perspective', orthoDistance: distance })
      this.onLog(enabled ? `已切换为长焦伪正交视图 (FOV=${fov}°, dist=${distance}, yaw=${yaw}°, pitch=${pitch}°)` : '已恢复常规透视视图')
    }
    return res
  }

  async createDollyZoomShot(instanceId, opts = {}) {
    const inst = await this.bridge.resolveInstance(instanceId).catch(() => null)
    let rawShot = null
    if (inst) {
      const res = await this.bridge.directorCreateDollyZoomShot(inst.instanceId, opts).catch(() => ({ ok: false }))
      if (res.ok && res.data?.shot && Array.isArray(res.data.shot.keyframes)) {
        rawShot = {
          ...res.data.shot,
          name: opts.name || `滑动变焦 · Dolly Zoom (${Math.round(opts.startFov ?? 95)}°→${Math.round(opts.endFov ?? 35)}°)`,
          projectId: opts.projectId ?? this.store.getSettings().selectedProjectId ?? null
        }
      }
    }
    if (!rawShot) {
      rawShot = buildDollyZoomShot({
        ...opts,
        projectId: opts.projectId ?? this.store.getSettings().selectedProjectId ?? null
      })
    }
    const created = this.store.createShot(rawShot)
    this.onLog(`已生成滑动变焦镜头：${created.name} (${created.keyframes.length} 帧)`)
    if (inst) {
      await this.loadShotToGame(inst.instanceId, created.id).catch(() => {})
    }
    return { ok: true, shot: created }
  }

  async _maybeAutoAnchorPreset(instanceId, shot, settings) {
    if (!shot || !shot.isPreset || shot.anchoredTo || settings.autoAnchorPresets === false) {
      return shot
    }
    const res = await this.anchorShotToPlayer(instanceId, shot.id).catch(() => ({ ok: false }))
    if (res.ok && res.shot) return res.shot
    return shot
  }

  async loadShotToGame(instanceId, shotId, sessionOverrides = {}) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const shot = this.store.getShot(shotId)
    if (!shot) return { ok: false, error: `找不到镜头 ${shotId}` }

    const settings = this.store.getSettings()
    const session = this.buildSessionConfig(settings, sessionOverrides)
    const res = await this.bridge.directorLoadShot(inst.instanceId, shot, session)
    if (res.ok) {
      this.loadedShotByInstance.set(inst.instanceId, `${shot.id}:${shot.updatedAt}`)
      this.onLog(`镜头「${shot.name}」已推送至游戏实例 ${inst.instanceId}`)
    }
    return res
  }

  async previewShot(instanceId, shotId, startAt = 0, opts = {}) {
    if (this.activeJob || this._startingJob) {
      return { ok: false, error: '当前正在录制/渲染，无法启动预览' }
    }
    this._previewSeqToken += 1
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    let shot = this.store.getShot(shotId)
    if (!shot) return { ok: false, error: `找不到镜头 ${shotId}` }
    const settings = this.store.getSettings()
    shot = (await this._maybeAutoAnchorPreset(inst.instanceId, shot, settings)) || shot

    const startT = Math.max(0, Number(startAt) || 0)
    const leadInSec = Math.max(0, Math.min(3.0, Number(opts.leadInSec ?? settings.previewLeadInSec ?? 0.35)))
    const autoFocus = opts.autoFocus !== undefined ? Boolean(opts.autoFocus) : settings.autoFocusOnPreview !== false

    if (autoFocus) {
      await this.bridge.focusNativeWindow(inst).catch(() => {})
    }

    const session = this.buildSessionConfig(settings, { mode: 'realtime', timeScale: 1.0, leadInSec })
    const shotWithSession = { ...shot, session }
    const previewOpts = {
      startT,
      leadInSec,
      deferAnchor: true,
      pendingFrames: 2
    }

    // Atomic single-RPC preview (eliminates 4-step HUD churn & first-half frame loss)
    let playRes = await this.bridge.directorPreviewShot(inst.instanceId, shotWithSession, previewOpts)
    if (!playRes.ok && /preview_shot|AttributeError/i.test(String(playRes.error || ''))) {
      // Graceful fallback for older director pack builds
      const loadRes = await this.loadShotToGame(inst.instanceId, shotId, { mode: 'realtime', timeScale: 1.0 })
      if (!loadRes.ok) return loadRes
      await this.bridge.directorSetPreviewMode(inst.instanceId, true)
      if (startT > 0) await this.bridge.directorSeek(inst.instanceId, startT, true)
      playRes = await this.bridge.directorPlay(inst.instanceId, { mode: 'realtime', startT })
    }
    if (!playRes.ok) {
      this.onLog(`游戏内实时预览启动失败 (${shot.name}): ${playRes.error || '未知错误'}`)
      this.onStateChange({ statusMessage: `预览启动失败：${playRes.error || '未知错误'}` })
      return playRes
    }
    this.loadedShotByInstance.set(inst.instanceId, `${shot.id}:${shot.updatedAt}`)
    this.onLog(`开始游戏内实时预览镜头 (${shot.name}, startT=${startT.toFixed(2)}s, leadIn=${leadInSec.toFixed(2)}s)`)
    this.onStateChange({ statusMessage: `游戏内实时预览中：${shot.name}` })
    return {
      ...playRes,
      startT,
      leadInSec,
      duration: getShotDuration(shot)
    }
  }

  async previewGroupSequence(instanceId, groupId) {
    if (this.activeJob || this._startingJob) {
      return { ok: false, error: '当前正在录制/渲染，无法启动整组预览' }
    }
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const group = this.store.getGroup(groupId)
    if (!group) return { ok: false, error: `找不到分组 ${groupId}` }
    const shots = this.store.listShotsInGroup(groupId).filter((s) => s.keyframes && s.keyframes.length > 0)
    if (shots.length === 0) return { ok: false, error: `分组「${group.name}」内没有可预览的镜头` }

    const settings = this.store.getSettings()
    const leadInSec = Math.max(0, Math.min(3.0, Number(settings.previewLeadInSec ?? 0.15)))
    const seqToken = ++this._previewSeqToken
    if (settings.autoFocusOnPreview !== false) {
      await this.bridge.focusNativeWindow(inst).catch(() => {})
    }

    const totalDur = shots.reduce((acc, s) => acc + Math.max(0.2, getShotDuration(s)), 0)
    this.onLog(`开始整组序列连播预览「${group.name}」(${shots.length} 镜头, 共 ${totalDur.toFixed(1)}s)`)

    // Play each shot sequentially with its own interpolation/constantSpeed (avoids Catmull-Rom whip-pan across cuts)
    for (let i = 0; i < shots.length; i++) {
      if (this._previewSeqToken !== seqToken || this.activeJob) break
      const s = shots[i]
      const sDur = Math.max(0.2, getShotDuration(s))
      const curLeadIn = i === 0 ? leadInSec : 0
      const session = this.buildSessionConfig(settings, { mode: 'realtime', timeScale: 1.0, leadInSec: curLeadIn })
      const shotWithSession = { ...s, session }
      const res = await this.bridge.directorPreviewShot(inst.instanceId, shotWithSession, {
        startT: 0,
        leadInSec: curLeadIn,
        deferAnchor: i === 0,
        pendingFrames: i === 0 ? 2 : 1
      })
      if (!res.ok) {
        return { ok: false, error: res.error || `预览镜头「${s.name}」失败`, groupId, shotCount: shots.length }
      }
      this.onStateChange({
        selectedShotId: s.id,
        statusMessage: `整组序列预览 (${i + 1}/${shots.length})：${s.name}`,
        previewStarted: {
          shotId: s.id,
          startT: 0,
          leadInSec: curLeadIn,
          duration: sDur,
          ts: Date.now()
        }
      })
      // Wait for current shot to complete or sequence to be cancelled
      const deadline = Date.now() + (sDur + curLeadIn + 2.5) * 1000
      while (this._previewSeqToken === seqToken && !this.activeJob && Date.now() < deadline) {
        await sleep(160)
        const st = await this.bridge.directorGetStatus(inst.instanceId).catch(() => ({ ok: false }))
        if (st.ok && st.data && (st.data.state === 'completed' || st.data.state === 'idle')) {
          break
        }
      }
    }

    return { ok: true, groupId, shotCount: shots.length, duration: totalDur, leadInSec }
  }

  async seekShot(instanceId, shotId, t) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const shot = this.store.getShot(shotId)
    if (shot) {
      const sig = `${shot.id}:${shot.updatedAt}`
      if (this.loadedShotByInstance.get(inst.instanceId) !== sig) {
        await this.loadShotToGame(inst.instanceId, shotId)
      }
    }
    return this.bridge.directorSeek(inst.instanceId, t, true)
  }

  async runCueNow(instanceId, cue) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const res = await this.bridge.directorRunCue(inst.instanceId, cue)
    this.onLog(`手动触发 Cue (${cue?.type}): ${res.ok ? '成功' : res.error}`)
    return res
  }

  // Synchronized Single Take & Batch Render Recording
  async stopActive(instanceId = null) {
    this._previewSeqToken += 1
    if (this.activeJob) {
      this.activeJob.cancelled = true
      this.activeJob.detail = '正在停止录制与恢复游戏机位...'
      this.onStateChange({ statusMessage: this.activeJob.detail })
    }
    const inst = await this.bridge.resolveInstance(instanceId || this.activeJob?.instanceId)
    if (inst) {
      // CRITICAL teardown order: ALWAYS stop native GPU capture FIRST while camera is still locked,
      // then stop audio capture, restore virtual clock, camera/HUD, and warmup areas.
      await this.bridge.stopNativeCapture(inst).catch(() => {})
      await this.bridge.stopNativeAudioCapture(inst).catch(() => {})
      await this.bridge.setNativeFrameStepMode(inst, false, 60).catch(() => {})
      await this.bridge.setNativeTimeScale(inst, 1.0).catch(() => {})
      await this.bridge.directorStop(inst.instanceId, true).catch(() => {})
      await this.bridge.directorClearWarmupAreas(inst.instanceId).catch(() => {})
    }
    return { ok: true, stopped: true }
  }

  async warmupShot(instanceId, shotId, opts = {}) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    let shot = this.store.getShot(shotId)
    if (!shot) return { ok: false, error: `找不到镜头 ${shotId}` }
    const settings = this.store.getSettings()
    shot = await this._maybeAutoAnchorPreset(inst.instanceId, shot, settings)
    const duration = Math.max(0.5, Math.min(15, Number(opts.duration ?? settings.warmupDurationSec ?? 2.5)))
    const warmupOpts = {
      duration,
      durationSec: duration,
      samples: Math.max(4, Math.min(24, Number(opts.samples ?? (duration >= 4 ? 12 : 8)))),
      sweepFov: Number(opts.sweepFov ?? 105.0),
      settleSec: Number(opts.settleSec ?? 0.35),
      keepLocked: Boolean(opts.keepLocked ?? false)
    }
    const shotWithSession = { ...shot, session: this.buildSessionConfig(settings) }
    const res = await this.bridge.directorWarmupShot(inst.instanceId, shotWithSession, warmupOpts)
    if (!res.ok) return res
    this.onLog(`开始区块与视锥预热「${shot.name}」(${duration.toFixed(1)}s, sweepFov=${warmupOpts.sweepFov}°)`)

    if (opts.wait !== false) {
      const started = Date.now()
      const deadline = started + (duration + 6.0) * 1000
      let sawWarming = false
      while (Date.now() < deadline) {
        await sleep(220)
        const st = await this.bridge.directorGetStatus(inst.instanceId).catch(() => ({ ok: false }))
        const d = st?.data || {}
        if (d.state === 'warming') sawWarming = true
        const prog = Number(d.warmup_progress ?? 0)
        const idleSettled = d.state === 'idle' && (sawWarming || Date.now() - started > 1200)
        if (st?.ok && (d.state === 'warmup_done' || (sawWarming && d.state !== 'warming') || prog >= 1.0 || idleSettled)) {
          break
        }
      }
      if (!warmupOpts.keepLocked) {
        await this.bridge.directorClearWarmupAreas(inst.instanceId).catch(() => {})
      }
    }
    this.onStateChange({ statusMessage: `区块与视锥预热完成：${shot.name}` })
    return { ok: true, shotId: shot.id, duration }
  }

  async startTake({ instanceId, shotId, viewId = 'cinema-studio', overrides = {} }) {
    if (this.activeJob || this._startingJob) {
      return { ok: false, error: '当前已有录制或渲染任务正在进行中' }
    }
    const shot = this.store.getShot(shotId)
    if (!shot) return { ok: false, error: `找不到镜头 ${shotId}` }
    if (!shot.keyframes || shot.keyframes.length === 0) {
      return { ok: false, error: '镜头没有关键帧，无法录制' }
    }
    this._startingJob = true
    this._previewSeqToken += 1
    let inst, settings, ffmpeg, taskId
    try {
      inst = await this.bridge.resolveInstance(instanceId)
      if (!inst) return { ok: false, error: '请先启动游戏测试实例后再录制' }

      settings = { ...this.store.getSettings(), ...stripUndefined(overrides) }
      ffmpeg = await this.bridge.detectFfmpeg(settings.ffmpegPath)
      if (!ffmpeg.ok) {
        return { ok: false, error: '未检测到 FFmpeg，请安装至 PATH 或在设置中指定路径' }
      }

      taskId = this.hostApi?.tasks?.start
        ? await this.hostApi.tasks.start({
            title: `NEMC Cinema 录制：${shot.name}`,
            detail: `模式=${settings.mode}, ${settings.fps}fps, ${settings.codec}`,
            viewId
          })
        : `local_task_${Date.now()}`
    } catch (err) {
      this._startingJob = false
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      if (!taskId) this._startingJob = false
    }

    const job = {
      kind: 'take',
      taskId,
      instanceId: inst.instanceId,
      shotId: shot.id,
      cancelled: false,
      percent: 0,
      detail: '初始化录制管线...'
    }
    this.activeJob = job
    this._startingJob = false

    const unsubCancel = this.hostApi?.tasks?.onCancel
      ? this.hostApi.tasks.onCancel(taskId, async () => {
          job.cancelled = true
          this.onLog(`收到宿主任务取消指令 (${taskId})`)
          await this.stopActive(inst.instanceId)
        })
      : () => {}

    try {
      const outcome = await this._executeSingleShotTake({
        inst,
        shot,
        settings,
        ffmpegPath: ffmpeg.path,
        job,
        viewId,
        progressBase: 0,
        progressSpan: 100
      })

      if (job.cancelled) {
        await this._finishTask(taskId, 'cancelled', '用户已取消录制')
        this.onStateChange({ statusMessage: '录制已取消' })
        return { ok: false, cancelled: true, taskId }
      }

      if (!outcome.ok) {
        this.onLog(`录制失败详情：${outcome.error || '录制失败'}`)
        await this._finishTask(taskId, 'failed', outcome.error || '录制失败')
        this.onStateChange({ statusMessage: `录制失败：${outcome.error}` })
        return { ok: false, error: outcome.error, taskId }
      }

      const wdTriggers = Number(outcome.take.watchdogTriggers || 0)
      const pipeLabel = outcome.take.activePipeline === 'nvenc_zerocopy' ? 'NVENC 零拷贝' : '标准管道'
      const tel = outcome.take.telemetry
      const telText =
        tel && Number(tel.avgFrameGapMs) > 0
          ? ` · gap=${tel.avgFrameGapMs}ms/present=${tel.avgPresentMs}ms/rb=${tel.avgReadbackWaitMs}ms/enc=${tel.avgEncodeWaitMs}ms`
          : ''
      const fbText = outcome.take.fallbackReason ? `（已自动回退：${outcome.take.fallbackReason}）` : ''
      const fpsCapConflict =
        outcome.take.mode === 'framestep' &&
        wdTriggers >= 3 &&
        Number(tel?.avgPresentMs || 0) < 5 &&
        Number(tel?.avgFrameGapMs || 0) >= Math.max(250, Number(settings.watchdogMs ?? 1500) * 0.45)
      const finishDetail =
        fpsCapConflict
          ? `成片已就绪（检测到游戏内限帧/VSync 冲突，看门狗 ${wdTriggers} 次）`
          : wdTriggers > 0
            ? `成片已就绪 (${outcome.take.framesWritten} 帧, ${pipeLabel}, 看门狗 ${wdTriggers} 次)`
            : `成片已就绪 (${outcome.take.framesWritten} 帧, ${pipeLabel})`
      await this._finishTask(taskId, 'completed', finishDetail)
      this.onStateChange({
        selectedTakeId: outcome.take.id,
        statusMessage:
          fpsCapConflict
            ? `Take 录制完成，但检测到游戏内最大帧率限制/VSync 与逐帧锁步冲突（看门狗 ${wdTriggers} 次，均帧 ${tel.avgFrameGapMs}ms），请在游戏「设置 → 视频」中将最大帧率调为无限制`
            : wdTriggers > 0
              ? `Take 录制完成：${basename(outcome.take.outputPath)} [${pipeLabel}${telText}]（触发看门狗 ${wdTriggers} 次）${fbText}`
              : `Take 录制完成：${basename(outcome.take.outputPath)} [${pipeLabel}${telText}]${fbText}`,
        toast:
          fpsCapConflict
            ? {
                tone: 'warning',
                text: `检测到游戏内最大帧率/VSync 限制与逐帧锁步冲突（看门狗 ${wdTriggers} 次，${tel.avgFrameGapMs}ms/帧），请将游戏最大帧率调为无限制`
              }
            : wdTriggers > 0
              ? {
                  tone: 'warning',
                  text: `录制完成 (${pipeLabel})，触发 ${wdTriggers} 次低帧率看门狗`
                }
              : outcome.take.fallbackReason
                ? {
                    tone: 'info',
                    text: `录制完成（零拷贝已自动回退标准管道：${outcome.take.fallbackReason}）`
                  }
                : {
                    tone: 'success',
                    text: `录制完成：${outcome.take.framesWritten} 帧 (${pipeLabel}${tel && tel.avgFrameGapMs > 0 ? ` · ${tel.avgFrameGapMs}ms/帧` : ''})`
                  }
      })
      return { ok: true, taskId, take: outcome.take }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.onLog(`录制异常详情：${msg}`)
      await this._finishTask(taskId, 'failed', msg)
      this.onStateChange({ statusMessage: `录制异常：${msg}` })
      return { ok: false, error: msg, taskId }
    } finally {
      unsubCancel()
      this.activeJob = null
      this.onStateChange({})
    }
  }

  async startBatch({ instanceId, shotIds, groupId = null, viewId = 'cinema-studio', overrides = {} }) {
    if (this.activeJob || this._startingJob) {
      return { ok: false, error: '当前已有录制或渲染任务正在进行中' }
    }
    let resolvedIds = Array.isArray(shotIds) ? shotIds : []
    let groupSubdir = ''
    if (groupId) {
      const grp = this.store.getGroup(groupId)
      if (!grp) return { ok: false, error: `找不到分组 ${groupId}` }
      groupSubdir = sanitizeFileSlug(grp.name)
      if (resolvedIds.length === 0) {
        resolvedIds = this.store.listShotsInGroup(groupId).map((s) => s.id)
      }
    }
    const shots = resolvedIds
      .map((id) => this.store.getShot(id))
      .filter((s) => s && s.keyframes.length > 0)
    if (shots.length === 0) {
      return { ok: false, error: '批量队列中没有有效镜头' }
    }
    this._startingJob = true
    this._previewSeqToken += 1
    let inst, settings, ffmpeg, taskId
    try {
      inst = await this.bridge.resolveInstance(instanceId)
      if (!inst) return { ok: false, error: '请先启动游戏测试实例后再批量渲染' }

      settings = { ...this.store.getSettings(), ...stripUndefined(overrides) }
      ffmpeg = await this.bridge.detectFfmpeg(settings.ffmpegPath)
      if (!ffmpeg.ok) {
        return { ok: false, error: '未检测到 FFmpeg，请安装至 PATH 或在设置中指定路径' }
      }

      taskId = this.hostApi?.tasks?.start
        ? await this.hostApi.tasks.start({
            title: `NEMC Cinema 批量渲染 (${shots.length} 镜头)`,
            detail: `模式=${settings.mode}, ${settings.fps}fps`,
            viewId
          })
        : `local_batch_${Date.now()}`
    } catch (err) {
      this._startingJob = false
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      if (!taskId) this._startingJob = false
    }

    const job = {
      kind: 'batch',
      taskId,
      instanceId: inst.instanceId,
      shotId: shots[0].id,
      cancelled: false,
      percent: 0,
      detail: `准备批量渲染 ${shots.length} 个镜头...`
    }
    this.activeJob = job
    this._startingJob = false

    const unsubCancel = this.hostApi?.tasks?.onCancel
      ? this.hostApi.tasks.onCancel(taskId, async () => {
          job.cancelled = true
          this.onLog(`收到宿主批量渲染取消指令 (${taskId})`)
          await this.stopActive(inst.instanceId)
        })
      : () => {}

    const completedTakes = []
    const failures = []

    try {
      if (settings.resetSceneBetweenTakes) {
        await this.bridge.directorSnapshotScene(inst.instanceId).catch(() => {})
        await this._logTask(taskId, '[batch] 已记录初始场景快照')
      }

      const span = 100 / shots.length
      for (let i = 0; i < shots.length; i++) {
        if (job.cancelled) break
        const shot = shots[i]
        job.shotId = shot.id
        if (i > 0 && settings.resetSceneBetweenTakes) {
          await this.bridge.directorRestoreScene(inst.instanceId).catch(() => {})
          await this._logTask(taskId, `[batch] 已在镜头 ${i + 1}/${shots.length} 前恢复场景快照`)
          await sleep(250)
        }

        await this._logTask(taskId, `[batch] 开始渲染 (${i + 1}/${shots.length}): ${shot.name}`)
        const res = await this._executeSingleShotTake({
          inst,
          shot,
          settings,
          ffmpegPath: ffmpeg.path,
          job,
          viewId,
          progressBase: i * span,
          progressSpan: span,
          groupSubdir
        })
        if (res.ok && res.take) {
          completedTakes.push(res.take)
        } else if (!job.cancelled) {
          failures.push({ shotId: shot.id, shotName: shot.name, error: res.error || '未知错误' })
        }
      }

      if (settings.resetSceneBetweenTakes) {
        await this.bridge.directorRestoreScene(inst.instanceId).catch(() => {})
      }

      if (job.cancelled) {
        await this._finishTask(taskId, 'cancelled', `批量渲染已取消（已完成 ${completedTakes.length}/${shots.length}）`)
        return { ok: false, cancelled: true, completedTakes, failures, taskId }
      }

      const status = failures.length === 0 ? 'completed' : completedTakes.length > 0 ? 'completed' : 'failed'
      const detail = `批量渲染结束：成功 ${completedTakes.length}/${shots.length}，失败 ${failures.length}`
      await this._finishTask(taskId, status, detail)
      const latestTake = completedTakes[completedTakes.length - 1]
      this.onStateChange({
        selectedTakeId: latestTake?.id,
        statusMessage: detail
      })
      return { ok: failures.length === 0, taskId, completedTakes, failures }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await this._finishTask(taskId, 'failed', msg)
      return { ok: false, error: msg, completedTakes, failures, taskId }
    } finally {
      unsubCancel()
      this.activeJob = null
      this.onStateChange({})
    }
  }

  async _executeSingleShotTake({ inst, shot, settings, ffmpegPath, job, viewId, progressBase, progressSpan, groupSubdir = '' }) {
    const anchoredShot = await this._maybeAutoAnchorPreset(inst.instanceId, shot, settings)
    shot = anchoredShot || shot

    const duration = Math.max(0.5, getShotDuration(shot))
    const fps = Math.max(15, Math.min(240, Number(settings.fps) || 60))
    const mode = settings.mode || 'realtime'
    const timeScale = mode === 'slowmo' ? Math.max(0.05, Math.min(1.0, Number(settings.timeScale) || 0.5)) : 1.0
    const isFrameStep = mode === 'framestep'
    const { outputWidth, outputHeight } = parseOutputResolution(settings.resolution)
    const captureBackend = ['auto', 'd3d12', 'd3d11', 'opengl'].includes(settings.captureBackend) ? settings.captureBackend : 'auto'
    const capturePipeline = ['pipe', 'nvenc_zerocopy', 'auto'].includes(settings.capturePipeline) ? settings.capturePipeline : 'pipe'
    const fastStop = settings.fastStop !== false
    const exactFrameStop = settings.exactFrameStop !== false
    const maxFrames = exactFrameStop ? Math.max(1, Math.round(duration * fps)) : 0
    const watchdogMs = Math.max(100, Math.min(15000, Math.round(Number(settings.watchdogMs ?? 1500) || 1500)))
    const doWarmup = settings.warmupChunks !== false
    const warmupDurationSec = Math.max(0.5, Math.min(15.0, Number(settings.warmupSec ?? settings.warmupDurationSec ?? 2.5)))
    const warmupShare = doWarmup ? 0.18 : 0
    const recordBase = progressBase + progressSpan * warmupShare
    const recordSpan = progressSpan * (1 - warmupShare)

    const targetTakesRoot = groupSubdir ? join(this.store.takesDir, groupSubdir) : this.store.takesDir
    const fileStem = `${sanitizeFileSlug(shot.name)}_${timestampSlug()}`
    const takeDir = join(targetTakesRoot, fileStem)
    mkdirSync(takeDir, { recursive: true })
    const fileName = `${fileStem}.mp4`
    const dataTakePath = join(takeDir, fileName)
    const rawAudioWavPath = join(takeDir, `.${fileStem}_raw_audio.wav`)

    const recordAudio = settings.recordAudio !== false
    const audioProcessOnly = settings.audioProcessOnly !== false
    const audioExportMode = ['muxed', 'multi_track', 'stems', 'both'].includes(settings.audioExportMode)
      ? settings.audioExportMode
      : 'both'
    const exportCleanPlate = settings.exportCleanPlate !== false

    const session = this.buildSessionConfig(settings, { mode, fps, timeScale })

    const cleanupEmptyTakeDir = () => {
      try { rmSync(rawAudioWavPath, { force: true }) } catch { /* ignore */ }
      try {
        if (existsSync(takeDir)) {
          const hasValidVideo = existsSync(dataTakePath) && statSync(dataTakePath).size > 0
          if (!hasValidVideo) {
            rmSync(takeDir, { recursive: true, force: true })
          }
        }
      } catch { /* ignore */ }
    }

    // 1. Load shot into director pack
    const loadRes = await this.bridge.directorLoadShot(inst.instanceId, shot, session)
    if (!loadRes.ok) {
      cleanupEmptyTakeDir()
      return { ok: false, error: `加载镜头至游戏失败：${loadRes.error}` }
    }

    // 1b. Chunk & Frustum Pre-Roll Warmup (prevents chunk pop-in during recording)
    let warmupActive = false
    if (doWarmup && !job.cancelled) {
      const warmupOpts = {
        duration: warmupDurationSec,
        durationSec: warmupDurationSec,
        samples: warmupDurationSec >= 4 ? 12 : 8,
        sweepFov: 105.0,
        settleSec: 0.35,
        keepLocked: true
      }
      const wRes = await this.bridge.directorWarmupShot(inst.instanceId, null, warmupOpts).catch(() => ({ ok: false }))
      if (wRes.ok) {
        warmupActive = true
        await this._logTask(job.taskId, `[warmup] 预热区块与视锥「${shot.name}」(${warmupDurationSec.toFixed(1)}s)...`)
        const wStart = Date.now()
        const wDeadline = wStart + (warmupDurationSec + 6.0) * 1000
        let sawWarming = false
        while (!job.cancelled && Date.now() < wDeadline) {
          await sleep(220)
          const st = await this.bridge.directorGetStatus(inst.instanceId).catch(() => ({ ok: false }))
          const d = st?.data || {}
          if (d.state === 'warming') sawWarming = true
          const wProg = Math.min(1, Math.max(0, Number(d.warmup_progress ?? (Date.now() - wStart) / (warmupDurationSec * 1000))))
          const pct = Math.min(99, Math.round(progressBase + wProg * progressSpan * warmupShare))
          job.percent = pct
          job.detail = `预热区块与视锥「${shot.name}」${Math.round(wProg * 100)}%`
          await this._progressTask(job.taskId, pct, job.detail, '预热中')
          const idleSettled = d.state === 'idle' && (sawWarming || Date.now() - wStart > 1200)
          if (st?.ok && (d.state === 'warmup_done' || (sawWarming && d.state !== 'warming') || wProg >= 1.0 || idleSettled)) {
            break
          }
        }
        if (job.cancelled) {
          await this.bridge.directorStop(inst.instanceId, true).catch(() => {})
          await this.bridge.directorClearWarmupAreas(inst.instanceId).catch(() => {})
          cleanupEmptyTakeDir()
          return { ok: false, cancelled: true }
        }
        await this._logTask(job.taskId, `[warmup] 预热完成，已锁定 t=0 机位准备无缝开录`)
      } else {
        await this._logTask(job.taskId, `[warmup] 预热跳过（${wRes.error || '导演包不支持'}），直接开始录制`)
      }
    }

    // 1c. If warmup was disabled or skipped, lock camera on t=0 and hide HUD/player before capture starts.
    if (!warmupActive && !job.cancelled) {
      await this.bridge.directorSeek(inst.instanceId, 0, true, true).catch(() => {})
      await sleep(60)
    }

    // 2. Configure capture backend & Win32 virtual clock mode on native hook
    if (captureBackend !== 'auto') {
      await this.bridge.setNativeCaptureBackend(inst, captureBackend).catch(() => {})
    }
    if (isFrameStep) {
      const fsRes = await this.bridge.setNativeFrameStepMode(inst, true, fps, watchdogMs)
      if (!fsRes.ok) {
        await this.bridge.directorStop(inst.instanceId, true).catch(() => {})
        if (warmupActive) await this.bridge.directorClearWarmupAreas(inst.instanceId).catch(() => {})
        return { ok: false, error: `启用逐帧时钟失败：${fsRes.error}` }
      }
    } else if (mode === 'slowmo') {
      await this.bridge.setNativeTimeScale(inst, timeScale)
    } else {
      await this.bridge.setNativeTimeScale(inst, 1.0)
    }

    // 3. Start single-pass FMOD NOSOUND_NRT lockstep audio BEFORE framestep video capture so Frame 1 locks 1:1.
    let audioCapturing = false
    if (!job.cancelled && recordAudio && isFrameStep) {
      const aRes = await this.bridge
        .startNativeAudioCapture(inst, {
          outputPath: rawAudioWavPath,
          sampleRate: 48000,
          channels: 2,
          processOnly: audioProcessOnly,
          audioSource: 'fmod',
          nrtLockstep: true,
          stepFps: fps
        })
        .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
      if (aRes?.ok) {
        audioCapturing = true
        await this._logTask(
          job.taskId,
          `[audio] 已启动单遍逐帧 FMOD NRT 锁步音频采集 (${aRes.captureMode || 'fmod_nrt'}, ${aRes.sampleRate || 48000}Hz)`
        )
      } else {
        await this._logTask(
          job.taskId,
          `[audio] FMOD NRT 锁步音频未启动（${aRes?.error || 'FMOD 不可用'}），逐帧模式继续仅录制视频`
        )
      }
    }

    // 4. Start native GPU (RenderDragon DX12 / DX11 / OpenGL) -> Pipe or VRAM Zero-Copy NVENC
    const capRes = await this.bridge.startNativeCapture(inst, {
      outputPath: dataTakePath,
      fps,
      codec: settings.codec || 'hevc_nvenc',
      bitrateKbps: Number(settings.bitrateKbps) || 24000,
      crf: Number(settings.crf ?? 16),
      ffmpegPath,
      timeScale,
      frameStep: isFrameStep,
      zeroDrop: settings.zeroDrop !== false,
      captureBackend,
      backend: captureBackend,
      capturePipeline,
      fastStop,
      outputWidth,
      outputHeight,
      letterboxAspect: Number(settings.letterboxAspect) || 0,
      maxFrames,
      watchdogMs
    })

    if (!capRes.ok) {
      if (audioCapturing) {
        await this.bridge.stopNativeAudioCapture(inst).catch(() => {})
        try { rmSync(rawAudioWavPath, { force: true }) } catch { /* ignore */ }
      }
      await this.bridge.setNativeFrameStepMode(inst, false, fps).catch(() => {})
      await this.bridge.setNativeTimeScale(inst, 1.0).catch(() => {})
      await this.bridge.directorStop(inst.instanceId, true).catch(() => {})
      if (warmupActive) await this.bridge.directorClearWarmupAreas(inst.instanceId).catch(() => {})
      return { ok: false, error: `启动原生 GPU 录制失败：${capRes.error}` }
    }

    let lastActivePipeline = capRes?.activePipeline || capturePipeline
    let lastFallbackReason = capRes?.fallbackReason || ''
    const lastTelemetry = {
      avgFrameGapMs: 0,
      avgPresentMs: 0,
      avgReadbackWaitMs: 0,
      avgEncodeWaitMs: 0
    }

    await this._logTask(
      job.taskId,
      `[take] 开始录制「${shot.name}」(${mode}, ${fps}fps, backend=${captureBackend}, pipeline=${lastActivePipeline}, fastStop=${fastStop}, scale=${timeScale}x, maxFrames=${maxFrames || 'auto'}, watchdog=${watchdogMs}ms) -> ${fileName}`
    )

    let stopRes = null
    let audioStopRes = null
    let lastWatchdogTriggers = 0

    try {
      // For realtime 1.0x capture, prefer FMOD Master DSP tap (immune to Volume Mixer mute) with WASAPI fallback!
      if (!job.cancelled && recordAudio && !isFrameStep && mode === 'realtime') {
        const aRes = await this.bridge
          .startNativeAudioCapture(inst, {
            outputPath: rawAudioWavPath,
            sampleRate: 48000,
            channels: 2,
            processOnly: audioProcessOnly,
            audioSource: 'auto',
            nrtLockstep: false
          })
          .catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))
        if (aRes?.ok) {
          audioCapturing = true
          await this._logTask(
            job.taskId,
            `[audio] 已启动同步游戏音频采集 (${aRes.captureMode || (audioProcessOnly ? 'process_loopback' : 'system_loopback')})`
          )
        } else {
          await this._logTask(job.taskId, `[audio] 同步音频采集未启动（${aRes?.error || '无音频设备'}），继续仅录制视频`)
        }
      }

      if (job.cancelled) {
        return { ok: false, cancelled: true }
      }

      // Synchronized playback & polling for realtime, slowmo, and lockstep fixed-timestep framestep.
      const playRes = await this.bridge.directorPlay(inst.instanceId, {
        mode,
        targetFps: fps,
        timeScale,
        startT: 0,
        holdOnComplete: true
      })
      if (!playRes.ok) {
        return { ok: false, error: `启动游戏内运镜失败：${playRes.error}` }
      }

      const { expectedWallSec, hardMaxWallSec, stallTimeoutMs, directorStallMs } = computeTakeTimeouts({
        duration,
        fps,
        mode,
        timeScale
      })
      const startedWall = Date.now()
      let lastProgressWall = startedWall
      let lastFramesCap = 0
      let lastCurT = 0
      let sawPlaying = false
      let warnedFramerateCap = false
      // In framestep + exact maxFrames mode, skip executeCode polling and read Named Pipe (<0.2ms) only
      // so the client Python main thread is never interrupted during lockstep capture.
      const zeroInterruptLockstep = isFrameStep && maxFrames > 0
      let pollIntervalMs = duration <= 1.5 ? 120 : 220

      while (!job.cancelled) {
        await sleep(pollIntervalMs)
        const nowWall = Date.now()
        const elapsedWallSec = (nowWall - startedWall) / 1000
        let dirSt = { ok: false, data: null }
        let natSt = { ok: false }
        if (zeroInterruptLockstep) {
          natSt = await this.bridge.getNativeStatus(inst).catch(() => ({ ok: false }))
        } else {
          ;[dirSt, natSt] = await Promise.all([
            this.bridge.directorGetStatus(inst.instanceId).catch(() => ({ ok: false })),
            this.bridge.getNativeStatus(inst).catch(() => ({ ok: false }))
          ])
        }

        const dData = dirSt?.data || {}
        const dState = typeof dData.state === 'string' ? dData.state : ''
        if (dState === 'playing' || dState === 'preview') sawPlaying = true

        const framesCap = Number(natSt?.framesCaptured ?? natSt?.framesWritten ?? 0)
        const framesDrop = Number(natSt?.framesDropped ?? 0)
        const wd = Number(natSt?.watchdogTriggers ?? 0)
        if (wd > lastWatchdogTriggers) lastWatchdogTriggers = wd
        if (natSt?.activePipeline) lastActivePipeline = natSt.activePipeline
        if (natSt?.fallbackReason) lastFallbackReason = natSt.fallbackReason
        for (const k of ['avgFrameGapMs', 'avgPresentMs', 'avgReadbackWaitMs', 'avgEncodeWaitMs']) {
          const v = Number(natSt?.[k])
          if (Number.isFinite(v) && v > 0) lastTelemetry[k] = Number(v.toFixed(2))
        }
        if (
          isFrameStep &&
          !warnedFramerateCap &&
          lastWatchdogTriggers >= 3 &&
          lastTelemetry.avgPresentMs < 5 &&
          lastTelemetry.avgFrameGapMs >= Math.max(250, watchdogMs * 0.45)
        ) {
          warnedFramerateCap = true
          const warnMsg = `检测到连续触发看门狗（${lastWatchdogTriggers} 次，均帧 ${lastTelemetry.avgFrameGapMs}ms）：游戏内「最大帧率」或垂直同步可能与逐帧锁步冲突，请在游戏「设置 → 视频」中将最大帧率调为无限制`
          await this._logTask(job.taskId, `[take] ⚠️ ${warnMsg}`)
          this.onStateChange({
            statusMessage: warnMsg,
            toast: { tone: 'warning', text: warnMsg }
          })
        }

        const curT = zeroInterruptLockstep
          ? Math.min(duration, framesCap / fps)
          : Number(dData.t ?? dData.currentTime ?? (isFrameStep ? framesCap / fps : elapsedWallSec * timeScale))
        if (framesCap > lastFramesCap || curT > lastCurT + 1e-3) {
          lastFramesCap = Math.max(lastFramesCap, framesCap)
          lastCurT = Math.max(lastCurT, curT)
          lastProgressWall = nowWall
        }

        const frac = maxFrames > 0 ? Math.min(1, Math.max(curT / duration, framesCap / maxFrames)) : Math.min(1, curT / duration)
        const pct = Math.min(99, Math.round(recordBase + frac * recordSpan))
        const rate = elapsedWallSec > 0.2 ? `${(framesCap / elapsedWallSec).toFixed(1)} fps` : `${fps} fps`
        const pipeBadge = lastActivePipeline === 'nvenc_zerocopy' ? 'ZC' : 'pipe'

        // Tighten poll cadence near completion for minimal stop latency
        if (frac >= 0.8 || duration - curT <= 1.2) {
          pollIntervalMs = 120
        }

        job.percent = pct
        job.detail = isFrameStep
          ? `逐帧锁步[${pipeBadge}]「${shot.name}」${curT.toFixed(2)}/${duration.toFixed(2)}s (已捕 ${framesCap}${maxFrames ? `/${maxFrames}` : ''} 帧${wd > 0 ? `, 看门狗 ${wd}` : ''})`
          : `录制[${pipeBadge}]「${shot.name}」${curT.toFixed(1)}/${duration.toFixed(1)}s (已捕获 ${framesCap}${maxFrames ? `/${maxFrames}` : ''} 帧${framesDrop > 0 ? `, 丢帧 ${framesDrop}` : ''})`
        await this._progressTask(job.taskId, pct, job.detail, isFrameStep ? `${rate} (lockstep)` : rate)

        const nativeMaxFramesReached = Boolean(natSt?.maxFramesReached || (maxFrames > 0 && framesCap >= maxFrames))
        const directorCompleted =
          !zeroInterruptLockstep &&
          dirSt?.ok &&
          (dState === 'completed' || (sawPlaying && dState === 'idle'))

        // In framestep + exact maxFrames mode, nativeMaxFramesReached is authoritative (zero-interrupt).
        if (nativeMaxFramesReached) {
          break
        }
        if (directorCompleted) {
          if (!isFrameStep || maxFrames <= 0) {
            break
          }
          if (nowWall - lastProgressWall >= directorStallMs) {
            await this._logTask(
              job.taskId,
              `[take] 导演已完成且捕获停滞 >= ${(directorStallMs / 1000).toFixed(0)}s (${framesCap}/${maxFrames} 帧)，安全结束录制`
            )
            break
          }
        }

        // Active-progress stall protection — never abort at expectedWallSec while frames advance
        const stalledMs = nowWall - lastProgressWall
        if (elapsedWallSec >= hardMaxWallSec) {
          await this._logTask(job.taskId, `[take] 到达硬超时上限 (${hardMaxWallSec.toFixed(0)}s)，结束录制`)
          break
        }
        if (elapsedWallSec >= expectedWallSec && stalledMs >= stallTimeoutMs) {
          await this._logTask(
            job.taskId,
            `[take] 超过预期时长 (${expectedWallSec.toFixed(0)}s) 且停滞 ${(stalledMs / 1000).toFixed(1)}s，结束录制`
          )
          break
        }
      }
    } finally {
      // CRITICAL teardown order: ALWAYS stop & flush native GPU capture FIRST while camera stays locked
      // (holdOnComplete: true), then restore virtual clock, camera/HUD & warmup areas.
      stopRes = await this.bridge.stopNativeCapture(inst).catch((err) => ({
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      }))
      if (audioCapturing) {
        audioStopRes = await this.bridge.stopNativeAudioCapture(inst).catch((err) => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        }))
      }
      if (isFrameStep) {
        await this.bridge.setNativeFrameStepMode(inst, false, fps).catch(() => {})
      }
      if (mode === 'slowmo') {
        await this.bridge.setNativeTimeScale(inst, 1.0).catch(() => {})
      }
      await this.bridge.directorStop(inst.instanceId, true).catch(() => {})
      if (warmupActive) {
        await this.bridge.directorClearWarmupAreas(inst.instanceId).catch(() => {})
      }
    }

    if (job.cancelled) {
      cleanupEmptyTakeDir()
      return { ok: false, cancelled: true }
    }

    const rawFinalPath = stopRes?.outputPath && existsSync(stopRes.outputPath) ? stopRes.outputPath : dataTakePath
    const rawSize = existsSync(rawFinalPath) ? statSync(rawFinalPath).size : 0
    if (stopRes?.ok === false || !existsSync(rawFinalPath) || rawSize === 0) {
      try { if (existsSync(rawFinalPath) && rawSize === 0) rmSync(rawFinalPath, { force: true }) } catch { /* ignore */ }
      cleanupEmptyTakeDir()
      return {
        ok: false,
        error: stopRes?.error || (rawSize === 0 ? `录制输出文件为空 (0B)：${rawFinalPath}` : `未找到生成的 MP4 文件：${rawFinalPath}`)
      }
    }

    // 4. Post-capture M4 Overlay Compositor + Clean Plate + Audio Muxing / Separable Stems
    let finalPath = rawFinalPath
    let cleanPlatePath = null
    let stemsDir = null
    let overlaysApplied = 0
    const capturedWavValid = existsSync(rawAudioWavPath) && statSync(rawAudioWavPath).size > 44
    if (!capturedWavValid && existsSync(rawAudioWavPath)) {
      try { rmSync(rawAudioWavPath, { force: true }) } catch { /* ignore */ }
    }
    const activeOverlays = (shot.overlays || []).filter((o) => o && o.enabled !== false)
    const hasBgm = Boolean(settings.bgmPath && existsSync(settings.bgmPath))

    if (activeOverlays.length > 0 || capturedWavValid || hasBgm) {
      job.detail = `后期合成与封装「${shot.name}」...`
      await this._progressTask(job.taskId, 97, job.detail, '合成封装')
      const compRes = await compositeTake({
        ffmpegPath,
        rawVideoPath: rawFinalPath,
        outputVideoPath: rawFinalPath,
        stemsDirPath: join(takeDir, 'stems'),
        exportCleanPlate,
        gameAudioWavPath: capturedWavValid ? rawAudioWavPath : null,
        bgmPath: settings.bgmPath || '',
        bgmGainDb: Number(settings.bgmGainDb ?? -6),
        audioExportMode,
        overlays: activeOverlays,
        shot,
        fps,
        fallbackDurationSec: duration,
        codec: settings.codec || 'libx264',
        crf: Number(settings.crf ?? 16),
        bitrateKbps: Number(settings.bitrateKbps) || 24000,
        hostApi: this.hostApi,
        isCancelled: () => Boolean(job.cancelled),
        onLog: (line) => {
          void this._logTask(job.taskId, line)
        }
      }).catch((err) => ({ ok: false, error: err instanceof Error ? err.message : String(err) }))

      if (compRes?.cancelled || job.cancelled) {
        try { rmSync(rawAudioWavPath, { force: true }) } catch { /* ignore */ }
        return { ok: false, cancelled: true }
      }
      if (compRes?.ok) {
        finalPath = compRes.outputPath || rawFinalPath
        cleanPlatePath = compRes.cleanPlatePath || null
        stemsDir = compRes.stemsDir || null
        overlaysApplied = Number(compRes.overlaysApplied || 0)
      } else {
        await this._logTask(job.taskId, `[compositor] ⚠️ 后期合成降级跳过（保留原始成片）：${compRes?.error || '未知错误'}`)
      }
    }

    // Clean up temporary hidden raw WAV once muxed or copied into stems/
    let persistedAudioWavPath = null
    if (capturedWavValid) {
      if (stemsDir && existsSync(join(stemsDir, 'track_game.wav'))) {
        persistedAudioWavPath = join(stemsDir, 'track_game.wav')
      }
      try {
        rmSync(rawAudioWavPath, { force: true })
      } catch {
        // ignore temp wav cleanup error
      }
    }

    // Register media artifact (must reside in dataDir -> dataTakePath is in dataDir/takes/<takeDir>)
    let artifactUrl = null
    if (this.hostApi?.ui?.registerMediaArtifact) {
      try {
        artifactUrl = await this.hostApi.ui.registerMediaArtifact(finalPath, 'video/mp4', viewId)
      } catch (err) {
        this.onLog(`registerMediaArtifact 提示：${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const fileBytes = statSync(finalPath).size
    const watchdogTriggers = Math.max(lastWatchdogTriggers, Number(stopRes?.watchdogTriggers ?? 0) || 0)
    const framesDropped = Number(stopRes?.framesDropped ?? 0) || 0
    const activePipeline = stopRes?.activePipeline || lastActivePipeline || capturePipeline
    const fallbackReason = stopRes?.fallbackReason || lastFallbackReason || ''
    const pickMs = (primary, fallback) => {
      const a = Number(primary)
      if (Number.isFinite(a) && a > 0) return Number(a.toFixed(2))
      const b = Number(fallback)
      return Number.isFinite(b) ? Number(b.toFixed(2)) : 0
    }
    const telemetry = {
      avgFrameGapMs: pickMs(stopRes?.avgFrameGapMs, lastTelemetry.avgFrameGapMs),
      avgPresentMs: pickMs(stopRes?.avgPresentMs, lastTelemetry.avgPresentMs),
      avgReadbackWaitMs: pickMs(stopRes?.avgReadbackWaitMs, lastTelemetry.avgReadbackWaitMs),
      avgEncodeWaitMs: pickMs(stopRes?.avgEncodeWaitMs, lastTelemetry.avgEncodeWaitMs)
    }
    // Write per-frame camera metadata sidecar (<stem>.meta.json) inside unified takeDir
    let metaPath = null
    if (settings.exportMetaSidecar !== false) {
      try {
        const frameTotal = Math.max(1, Number(stopRes?.framesWritten) || Math.round(duration * fps))
        const frames = []
        for (let fi = 0; fi < frameTotal; fi++) {
          const ft = Math.min(duration, fi / fps)
          const p = evaluateShot(shot, ft)
          frames.push({
            f: fi,
            t: Number(ft.toFixed(6)),
            pos: p.pos.map((v) => Number(v.toFixed(4))),
            rot: p.rot.map((v) => Number(v.toFixed(4))),
            fov: Number(p.fov.toFixed(4))
          })
        }
        metaPath = join(takeDir, `${fileStem}.meta.json`)
        writeFileSync(
          metaPath,
          JSON.stringify({
            schema: 'nemc-cinema-meta/1',
            shotId: shot.id,
            shotName: shot.name,
            fps,
            durationSec: Number(stopRes?.durationSec) || duration,
            resolution: stopRes?.resolution || settings.resolution || 'native',
            mode,
            constantSpeed: Boolean(shot.constantSpeed),
            frames
          }),
          'utf8'
        )
      } catch (err) {
        this.onLog(`导出相机元数据 sidecar 失败：${err instanceof Error ? err.message : String(err)}`)
        metaPath = null
      }
    }

    // Write unified Take delivery manifest inside takeDir
    const manifestPath = join(takeDir, 'take.manifest.json')
    try {
      writeFileSync(
        manifestPath,
        JSON.stringify(
          {
            schema: 'nemc-cinema-take/1',
            createdAt: new Date().toISOString(),
            shotId: shot.id,
            shotName: shot.name,
            groupSubdir: groupSubdir || null,
            mode,
            fps,
            resolution: stopRes?.resolution || settings.resolution || '1920x1080',
            codec: stopRes?.codec || settings.codec || 'hevc_nvenc',
            durationSec: Number(stopRes?.durationSec) || duration,
            files: {
              master: basename(finalPath),
              cleanPlate: cleanPlatePath ? basename(cleanPlatePath) : null,
              stemsDir: stemsDir ? basename(stemsDir) : null,
              cameraMeta: metaPath ? basename(metaPath) : null
            }
          },
          null,
          2
        ),
        'utf8'
      )
    } catch {
      // ignore manifest write failure
    }

    // Mirror the ENTIRE unified take bundle to settings.outputDir when customized outside dataDir/takes
    let exportDir = null
    let exportMasterPath = null
    const hasCustomOutputDir =
      Boolean(settings.outputDir) &&
      resolve(settings.outputDir).toLowerCase() !== resolve(this.store.takesDir).toLowerCase()
    if (hasCustomOutputDir) {
      try {
        const customRoot = groupSubdir ? join(settings.outputDir, groupSubdir) : settings.outputDir
        const destTakeDir = join(customRoot, fileStem)
        mkdirSync(customRoot, { recursive: true })
        cpSync(takeDir, destTakeDir, { recursive: true })
        exportDir = destTakeDir
        exportMasterPath = join(destTakeDir, basename(finalPath))
        this.onLog(`已将完整 Take 交付目录同步至自定义输出路径：${destTakeDir}`)
      } catch (err) {
        this.onLog(`复制成片目录至自定义输出路径失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const take = this.store.addTake({
      shotId: shot.id,
      shotName: shot.name,
      projectId: shot.projectId || settings.selectedProjectId || null,
      mode,
      fps,
      timeScale,
      resolution: stopRes?.resolution || settings.resolution || '1920x1080',
      codec: stopRes?.codec || settings.codec || 'hevc_nvenc',
      capturePipeline,
      activePipeline,
      fallbackReason,
      fastStop,
      telemetry,
      takeDir,
      exportDir,
      exportMasterPath,
      manifestPath,
      outputPath: finalPath,
      cleanPlatePath,
      audioWavPath: persistedAudioWavPath,
      stemsDir,
      audioMode: audioStopRes?.captureMode || (capturedWavValid ? 'wasapi' : null),
      audioPeakDb: Number.isFinite(Number(audioStopRes?.peakDb)) ? Number(audioStopRes.peakDb) : null,
      overlaysApplied,
      metaPath,
      artifactUrl,
      framesWritten: Number(stopRes?.framesWritten) || Math.round(duration * fps),
      framesDropped,
      maxFrames,
      watchdogTriggers,
      durationSec: Number(stopRes?.durationSec) || duration,
      bytes: fileBytes,
      status: 'completed'
    })

    if (fallbackReason) {
      await this._logTask(job.taskId, `[take] ℹ️ 编码管线已自动回退至标准管道：${fallbackReason}`)
    }
    if (watchdogTriggers > 0) {
      await this._logTask(
        job.taskId,
        `[take] ⚠️ 锁步录制期间触发低帧率看门狗 ${watchdogTriggers} 次（建议将「锁步低帧率看门狗」调高至 3000ms 或 5000ms）`
      )
    }

    const pipeName = activePipeline === 'nvenc_zerocopy' ? 'NVENC零拷贝' : '标准管道'
    const telLog =
      telemetry.avgFrameGapMs > 0
        ? `, gap=${telemetry.avgFrameGapMs}ms, present=${telemetry.avgPresentMs}ms, rb=${telemetry.avgReadbackWaitMs}ms, enc=${telemetry.avgEncodeWaitMs}ms`
        : ''
    await this._logTask(
      job.taskId,
      `[take] 完成：${fileName} (${take.framesWritten} 帧, ${pipeName}, ${(fileBytes / (1024 * 1024)).toFixed(2)} MB${telLog}${watchdogTriggers > 0 ? `, 看门狗=${watchdogTriggers}` : ''})`
    )
    return { ok: true, take }
  }

  async _progressTask(taskId, progress, detail, rateText) {
    this.onStateChange({})
    if (this.hostApi?.tasks?.progress) {
      await this.hostApi.tasks.progress(taskId, { progress, detail, rateText }).catch(() => {})
    }
  }

  async _logTask(taskId, line) {
    this.onLog(line)
    if (this.hostApi?.tasks?.log) {
      await this.hostApi.tasks.log(taskId, line).catch(() => {})
    }
  }

  async _finishTask(taskId, status, detail) {
    if (this.hostApi?.tasks?.finish) {
      let compact = String(detail || '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
      if (compact.length > 100) {
        compact = `${compact.slice(0, 99)}…`
      }
      await this.hostApi.tasks.finish(taskId, { status, detail: compact }).catch(() => {})
    }
  }
}
