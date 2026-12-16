import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { getShotDuration } from './spline.mjs'
import { buildDollyZoomShot } from './store.mjs'

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function sanitizeFileSlug(name) {
  const slug = String(name || 'shot')
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40)
  return slug || 'shot'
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
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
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
    return {
      mode,
      targetFps: Number(overrides.fps ?? settings.fps ?? 60),
      timeScale,
      hideHud: Boolean(overrides.hideHud ?? settings.hideHud ?? true),
      hidePlayer: Boolean(overrides.hidePlayer ?? settings.hidePlayer ?? true),
      followPlayer: Boolean(overrides.followPlayer ?? false),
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

    const upsert = this.store.upsertKeyframe(shotId, {
      t: nextTime,
      pos: Array.isArray(pose.pos) ? pose.pos : [0, 68, 0],
      rot: Array.isArray(pose.rot) ? pose.rot : [0, 0, 0],
      fov: Number(pose.fov ?? 70),
      easing: 'smoothstep',
      dwell: 0
    })

    this.onLog(`已从游戏实例 ${inst.instanceId} 捕获机位并插入 t=${nextTime.toFixed(2)}s`)
    await this.loadShotToGame(inst.instanceId, shotId).catch(() => {})
    this.onStateChange({ statusMessage: `已捕获机位至 t=${nextTime.toFixed(2)}s` })
    return { ok: true, shot: upsert.shot, keyframe: upsert.keyframe }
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

  async previewShot(instanceId, shotId, startAt = 0) {
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '未发现运行中的测试实例' }
    const shot = this.store.getShot(shotId)
    if (shot) {
      await this._maybeAutoAnchorPreset(inst.instanceId, shot, this.store.getSettings())
    }
    const loadRes = await this.loadShotToGame(inst.instanceId, shotId, { mode: 'realtime', timeScale: 1.0 })
    if (!loadRes.ok) return loadRes

    const startT = Math.max(0, Number(startAt) || 0)
    await this.bridge.directorSetPreviewMode(inst.instanceId, true)
    if (startT > 0) {
      await this.bridge.directorSeek(inst.instanceId, startT, true)
    }
    const playRes = await this.bridge.directorPlay(inst.instanceId, {
      mode: 'realtime',
      startT
    })
    this.onLog(`开始游戏内实时预览镜头 (${shotId}, startT=${startT.toFixed(2)}s)`)
    this.onStateChange({ statusMessage: '游戏内实时预览中...' })
    return playRes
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
    if (this.activeJob) {
      this.activeJob.cancelled = true
      this.activeJob.detail = '正在停止录制与恢复游戏机位...'
      this.onStateChange({ statusMessage: this.activeJob.detail })
    }
    const inst = await this.bridge.resolveInstance(instanceId || this.activeJob?.instanceId)
    if (inst) {
      // CRITICAL teardown order: ALWAYS stop native GPU capture FIRST while camera is still locked,
      // then restore virtual clock, camera/HUD, and warmup areas.
      await this.bridge.stopNativeCapture(inst).catch(() => {})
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
        if (st?.ok && (d.state === 'warmup_done' || (sawWarming && d.state !== 'warming') || prog >= 1.0 || d.state === 'idle')) {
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
    if (this.activeJob) {
      return { ok: false, error: '当前已有录制或渲染任务正在进行中' }
    }
    const shot = this.store.getShot(shotId)
    if (!shot) return { ok: false, error: `找不到镜头 ${shotId}` }
    if (!shot.keyframes || shot.keyframes.length === 0) {
      return { ok: false, error: '镜头没有关键帧，无法录制' }
    }
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '请先启动游戏测试实例后再录制' }

    const settings = { ...this.store.getSettings(), ...stripUndefined(overrides) }
    const ffmpeg = await this.bridge.detectFfmpeg(settings.ffmpegPath)
    if (!ffmpeg.ok) {
      return { ok: false, error: '未检测到 FFmpeg，请安装至 PATH 或在设置中指定路径' }
    }

    const taskId = this.hostApi?.tasks?.start
      ? await this.hostApi.tasks.start({
          title: `NEMC Cinema 录制：${shot.name}`,
          detail: `模式=${settings.mode}, ${settings.fps}fps, ${settings.codec}`,
          viewId
        })
      : `local_task_${Date.now()}`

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
      const finishDetail =
        wdTriggers > 0
          ? `成片已就绪 (${outcome.take.framesWritten} 帧, ${pipeLabel}, 看门狗 ${wdTriggers} 次)`
          : `成片已就绪 (${outcome.take.framesWritten} 帧, ${pipeLabel})`
      await this._finishTask(taskId, 'completed', finishDetail)
      this.onStateChange({
        selectedTakeId: outcome.take.id,
        statusMessage:
          wdTriggers > 0
            ? `Take 录制完成：${basename(outcome.take.outputPath)} [${pipeLabel}${telText}]（触发看门狗 ${wdTriggers} 次）${fbText}`
            : `Take 录制完成：${basename(outcome.take.outputPath)} [${pipeLabel}${telText}]${fbText}`,
        toast:
          wdTriggers > 0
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

  async startBatch({ instanceId, shotIds, viewId = 'cinema-studio', overrides = {} }) {
    if (this.activeJob) {
      return { ok: false, error: '当前已有录制或渲染任务正在进行中' }
    }
    const shots = (Array.isArray(shotIds) ? shotIds : [])
      .map((id) => this.store.getShot(id))
      .filter((s) => s && s.keyframes.length > 0)
    if (shots.length === 0) {
      return { ok: false, error: '批量队列中没有有效镜头' }
    }
    const inst = await this.bridge.resolveInstance(instanceId)
    if (!inst) return { ok: false, error: '请先启动游戏测试实例后再批量渲染' }

    const settings = { ...this.store.getSettings(), ...stripUndefined(overrides) }
    const ffmpeg = await this.bridge.detectFfmpeg(settings.ffmpegPath)
    if (!ffmpeg.ok) {
      return { ok: false, error: '未检测到 FFmpeg，请安装至 PATH 或在设置中指定路径' }
    }

    const taskId = this.hostApi?.tasks?.start
      ? await this.hostApi.tasks.start({
          title: `NEMC Cinema 批量渲染 (${shots.length} 镜头)`,
          detail: `模式=${settings.mode}, ${settings.fps}fps`,
          viewId
        })
      : `local_batch_${Date.now()}`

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
          progressSpan: span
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

  async _executeSingleShotTake({ inst, shot, settings, ffmpegPath, job, viewId, progressBase, progressSpan }) {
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

    mkdirSync(this.store.takesDir, { recursive: true })
    const fileName = `${sanitizeFileSlug(shot.name)}_${timestampSlug()}.mp4`
    const dataTakePath = join(this.store.takesDir, fileName)

    const session = this.buildSessionConfig(settings, { mode, fps, timeScale })

    // 1. Load shot into director pack
    const loadRes = await this.bridge.directorLoadShot(inst.instanceId, shot, session)
    if (!loadRes.ok) {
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
          if (st?.ok && (d.state === 'warmup_done' || (sawWarming && d.state !== 'warming') || wProg >= 1.0 || d.state === 'idle')) {
            break
          }
        }
        if (job.cancelled) {
          await this.bridge.directorStop(inst.instanceId, true).catch(() => {})
          await this.bridge.directorClearWarmupAreas(inst.instanceId).catch(() => {})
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

    // 3. Start native GPU (RenderDragon DX12 / DX11 / OpenGL) -> Pipe or VRAM Zero-Copy NVENC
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
    let lastWatchdogTriggers = 0

    try {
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
      return { ok: false, cancelled: true }
    }

    const finalPath = stopRes?.outputPath && existsSync(stopRes.outputPath) ? stopRes.outputPath : dataTakePath
    if (!existsSync(finalPath)) {
      return { ok: false, error: stopRes?.error || `未找到生成的 MP4 文件：${finalPath}` }
    }

    // Ensure a copy inside settings.outputDir if user customized an external directory
    if (settings.outputDir && settings.outputDir !== this.store.takesDir) {
      try {
        mkdirSync(settings.outputDir, { recursive: true })
        copyFileSync(finalPath, join(settings.outputDir, fileName))
      } catch (err) {
        this.onLog(`复制成片至自定义输出目录失败：${err instanceof Error ? err.message : String(err)}`)
      }
    }

    // Register media artifact (must reside in dataDir -> dataTakePath is in dataDir/takes)
    let artifactUrl = null
    if (this.hostApi?.ui?.registerMediaArtifact) {
      try {
        artifactUrl = await this.hostApi.ui.registerMediaArtifact(finalPath, 'video/mp4', viewId)
      } catch (err) {
        this.onLog(`registerMediaArtifact 提示：${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const fileBytes = Number(stopRes?.bytes) || statSync(finalPath).size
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
      outputPath: finalPath,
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
