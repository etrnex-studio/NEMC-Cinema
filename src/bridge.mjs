import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

function toPyJsonArg(obj) {
  const b64 = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64')
  return `__import__('base64').b64decode('${b64}').decode('utf-8')`
}

export function parseMaybeJson(val) {
  if (val === null || val === undefined) return null
  if (typeof val === 'object') return val
  if (typeof val !== 'string') return val
  const trimmed = val.trim()
  if (!trimmed) return null
  try {
    const first = JSON.parse(trimmed)
    // MCDK may return a JSON-encoded string whose value is itself a JSON string
    if (typeof first === 'string' && (first.startsWith('{') || first.startsWith('['))) {
      try {
        return JSON.parse(first)
      } catch {
        return first
      }
    }
    return first
  } catch {
    return trimmed
  }
}

/** Parse Workbench `mcdkBridge.executeCode` text output (`Return value JSON: "..."`) into `{ ok, data, error }`. */
export function unwrapDirectorResult(execRes) {
  if (!execRes) return { ok: false, data: null, error: 'Empty executeCode response' }
  const rawOutput = execRes.output
  if (!execRes.ok) {
    return {
      ok: false,
      data: null,
      error: typeof rawOutput === 'string' && rawOutput ? rawOutput : 'executeCode failed'
    }
  }

  let parsed = null
  if (typeof rawOutput === 'string') {
    const normalized = rawOutput.replace(/\r\n/g, '\n')
    if (normalized.trimStart().startsWith('Code execution failed:')) {
      return { ok: false, data: null, error: normalized.trim() }
    }

    const marker = '\nReturn value JSON: '
    const lastIdx = normalized.lastIndexOf(marker)
    let jsonCandidate = null
    if (lastIdx >= 0) {
      jsonCandidate = normalized.slice(lastIdx + marker.length).trim()
    } else if (normalized.startsWith('Return value JSON: ')) {
      jsonCandidate = normalized.slice('Return value JSON: '.length).trim()
    }

    if (jsonCandidate !== null) {
      try {
        let val = JSON.parse(jsonCandidate)
        if (typeof val === 'string') {
          try {
            val = JSON.parse(val)
          } catch {
            // keep string if not double-encoded JSON
          }
        }
        parsed = val
      } catch (err) {
        return {
          ok: false,
          data: null,
          error: `Failed to parse executeCode Return value JSON: ${err instanceof Error ? err.message : String(err)}`
        }
      }
    } else {
      // Fallback for raw JSON string output (e.g. direct JSON mocks)
      const direct = parseMaybeJson(normalized)
      if (direct && typeof direct === 'object') {
        parsed = direct
      } else {
        return {
          ok: false,
          data: null,
          error: `Unexpected non-JSON executeCode output: ${normalized.slice(0, 160)}`
        }
      }
    }
  } else if (rawOutput && typeof rawOutput === 'object') {
    parsed = rawOutput
  } else {
    return { ok: false, data: null, error: 'Missing executeCode output' }
  }

  if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') {
    return {
      ok: parsed.ok,
      data: parsed.data ?? null,
      error: parsed.error ?? null
    }
  }
  return { ok: true, data: parsed, error: null }
}

/** Parse Workbench `mcdkBridge.callTool` output (supports MCDK object `content` and standard MCP text arrays). */
export function unwrapToolResult(res) {
  if (!res) return { ok: false, error: 'Empty tool response' }
  if (res.structured && typeof res.structured === 'object' && !Array.isArray(res.structured)) {
    const s = res.structured
    const ok = res.ok !== false && s.isError !== true && s.ok !== false
    return { ...s, ok }
  }

  const parsed = parseMaybeJson(res.output ?? res.text)
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const isError = parsed.isError === true

    // MCDK v1.6.5 object content form: { isError: bool, content: { ok, ... } }
    if (parsed.content && typeof parsed.content === 'object' && !Array.isArray(parsed.content)) {
      const inner = parsed.content
      const ok = res.ok !== false && !isError && inner.ok !== false
      const errMsg = inner.error || (isError ? 'Tool returned isError=true' : undefined)
      return errMsg ? { ...inner, ok, error: errMsg } : { ...inner, ok }
    }

    // Standard MCP content array form: { isError: bool, content: [{ type: 'text', text: '{...}' }] }
    if (Array.isArray(parsed.content)) {
      const textItem = parsed.content.find((item) => item && item.type === 'text' && typeof item.text === 'string')
      const inner = textItem ? parseMaybeJson(textItem.text) : null
      if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
        const ok = res.ok !== false && !isError && inner.ok !== false
        const errMsg = inner.error || (isError ? 'Tool returned isError=true' : undefined)
        return errMsg ? { ...inner, ok, error: errMsg } : { ...inner, ok }
      }
      return {
        ok: res.ok !== false && !isError,
        raw: textItem ? textItem.text : parsed.content,
        ...(isError ? { error: textItem?.text || 'Tool returned isError=true' } : {})
      }
    }

    // Direct JSON object response without content wrapper
    const ok = res.ok !== false && !isError && parsed.ok !== false
    return { ...parsed, ok }
  }

  return { ok: Boolean(res.ok), raw: parsed ?? res.text ?? null }
}

export class CinemaBridge {
  constructor(hostApi, { pipeTimeoutMs = 4000, pipeRequestBuilder = null } = {}) {
    this.hostApi = hostApi
    this.pipeTimeoutMs = pipeTimeoutMs
    this.pipeRequestBuilder =
      pipeRequestBuilder ||
      ((method, params) => ({
        method,
        params: params || {}
      }))
    this.cachedFfmpeg = null
    this.cachedFfmpegKey = null
    this.cachedFfmpegAt = 0
  }

  setHostApi(hostApi) {
    this.hostApi = hostApi
  }

  /** Detect FFmpeg from user override, system PATH, or Workbench sharedDir('ffmpeg', ...). */
  async detectFfmpeg(customPath = '', { force = false } = {}) {
    const normCustom = typeof customPath === 'string' ? customPath.trim() : ''
    if (!force && this.cachedFfmpeg && this.cachedFfmpegKey === normCustom) {
      if (this.cachedFfmpeg.ok || Date.now() - this.cachedFfmpegAt < 15000) {
        return this.cachedFfmpeg
      }
    }
    const candidates = []
    if (normCustom) {
      candidates.push(normCustom)
    }
    candidates.push('ffmpeg')

    if (this.hostApi?.context?.sharedDir) {
      for (const ver of ['latest', '9.0', '8.0', '7.1', '7.0', '6.1']) {
        try {
          const dir = await this.hostApi.context.sharedDir('ffmpeg', ver)
          if (dir) {
            const exe = join(dir, 'ffmpeg.exe')
            const binExe = join(dir, 'bin', 'ffmpeg.exe')
            if (existsSync(binExe)) candidates.push(binExe)
            else if (existsSync(exe)) candidates.push(exe)
          }
        } catch {
          // ignore missing sharedDir entries
        }
      }
    }

    for (const candidate of candidates) {
      try {
        const { stdout } = await execFileAsync(candidate, ['-version'], {
          timeout: 3000,
          windowsHide: true
        })
        const firstLine = String(stdout || '').split(/\r?\n/)[0] || 'ffmpeg'
        let resolvedPath = candidate
        if (candidate === 'ffmpeg' && process.platform === 'win32') {
          try {
            const { stdout: whereOut } = await execFileAsync('where.exe', ['ffmpeg'], {
              timeout: 2000,
              windowsHide: true
            })
            const found = String(whereOut || '').split(/\r?\n/).map((s) => s.trim()).find(Boolean)
            if (found) resolvedPath = found
          } catch {
            // keep 'ffmpeg'
          }
        }
        this.cachedFfmpeg = { ok: true, path: resolvedPath, version: firstLine }
        this.cachedFfmpegKey = normCustom
        this.cachedFfmpegAt = Date.now()
        return this.cachedFfmpeg
      } catch {
        // try next candidate
      }
    }

    this.cachedFfmpeg = { ok: false, path: '', version: '' }
    this.cachedFfmpegKey = normCustom
    this.cachedFfmpegAt = Date.now()
    return this.cachedFfmpeg
  }

  async listInstances() {
    if (!this.hostApi?.testing?.listInstances) return []
    try {
      const list = await this.hostApi.testing.listInstances()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  async resolveInstance(instanceId) {
    const instances = await this.listInstances()
    if (instanceId) {
      const exact = instances.find((i) => i.instanceId === instanceId)
      if (exact) return exact
    }
    return instances.find((i) => i.state === 'ready') || instances[0] || null
  }

  /**
   * Direct Windows Named Pipe NDJSON client (`\\.\pipe\nemc_cinema_<pid>`).
   */
  callNamedPipe(pid, method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!pid || !Number.isFinite(Number(pid))) {
        reject(new Error('Invalid game PID for named pipe'))
        return
      }
      const pipePath = `\\\\.\\pipe\\nemc_cinema_${pid}`
      const MAX_PIPE_BYTES = 4 * 1024 * 1024
      let settled = false
      const chunks = []
      let totalBytes = 0

      const socket = createConnection(pipePath)
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        socket.destroy()
        reject(new Error(`Named pipe timeout (${method})`))
      }, this.pipeTimeoutMs)

      const finish = (err, data) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) {
          socket.destroy()
          reject(err)
        } else {
          socket.end()
          resolve(data)
        }
      }

      socket.on('connect', () => {
        const reqObj = this.pipeRequestBuilder(method, params)
        socket.write(`${JSON.stringify(reqObj)}\n`, 'utf8')
      })

      socket.on('data', (chunk) => {
        if (settled) return
        const bufChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        totalBytes += bufChunk.length
        if (totalBytes > MAX_PIPE_BYTES) {
          socket.destroy()
          finish(new Error(`Named pipe response exceeded ${MAX_PIPE_BYTES} bytes (${method})`))
          return
        }
        const nlInChunk = bufChunk.indexOf(0x0a)
        if (nlInChunk >= 0) {
          chunks.push(bufChunk.subarray(0, nlInChunk))
          const line = Buffer.concat(chunks).toString('utf8').trim()
          const parsed = parseMaybeJson(line)
          if (parsed && typeof parsed === 'object') {
            if (parsed.result && typeof parsed.result === 'object') {
              finish(null, { ok: parsed.ok !== false && parsed.result.ok !== false, ...parsed.result })
            } else {
              finish(null, parsed)
            }
          } else {
            finish(null, { ok: false, error: 'Non-JSON named pipe response', raw: line })
          }
          return
        }
        chunks.push(bufChunk)
      })

      socket.on('error', (err) => finish(err))
      socket.on('end', () => {
        if (!settled) {
          finish(new Error(`Named pipe closed before complete NDJSON response (${method})`))
        }
      })
    })
  }

  /** Invoke a native MCDK/Hook tool via `mcdkBridge.callTool` with Named Pipe fallback when `gamePid` is known. */
  async callNativeTool(instance, toolName, args = {}, { preferPipe = false } = {}) {
    const pid = instance?.gamePid
    if (preferPipe && pid) {
      try {
        return await this.callNamedPipe(pid, toolName, args)
      } catch {
        // fallback to mcdkBridge
      }
    }

    if (instance?.instanceId && this.hostApi?.testing?.mcdkBridge?.callTool) {
      try {
        const res = await this.hostApi.testing.mcdkBridge.callTool(instance.instanceId, toolName, args)
        const unwrapped = unwrapToolResult(res)
        // Return structured logical responses directly — never retry non-idempotent tools over Named Pipe
        if (unwrapped && typeof unwrapped === 'object' && 'ok' in unwrapped) {
          return unwrapped
        }
        if (!pid) return unwrapped
      } catch (err) {
        if (!pid) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) }
        }
      }
    }

    if (pid) {
      try {
        return await this.callNamedPipe(pid, toolName, args)
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }

    return { ok: false, error: 'No active game instance or native bridge available' }
  }

  async getNativeStatus(instance) {
    return this.callNativeTool(instance, 'cinema_status', {}, { preferPipe: true })
  }

  async startNativeCapture(instance, opts) {
    return this.callNativeTool(instance, 'cinema_start_capture', opts)
  }

  async stopNativeCapture(instance) {
    return this.callNativeTool(instance, 'cinema_stop_capture', {})
  }

  async setNativeTimeScale(instance, scale) {
    const clamped = Math.max(0.05, Math.min(4.0, Number(scale) || 1.0))
    return this.callNativeTool(instance, 'cinema_set_time_scale', { scale: clamped })
  }

  async setNativeFrameStepMode(instance, enabled, fps = 60, watchdogMs = undefined) {
    const payload = {
      enabled: Boolean(enabled),
      fps: Math.max(15, Math.min(240, Number(fps) || 60))
    }
    if (watchdogMs !== undefined && Number.isFinite(Number(watchdogMs))) {
      payload.watchdogMs = Math.max(100, Math.min(15000, Math.round(Number(watchdogMs))))
    }
    return this.callNativeTool(instance, 'cinema_framestep_mode', payload)
  }

  async stepNativeFrame(instance, count = 1) {
    return this.callNativeTool(instance, 'cinema_step_frame', {
      count: Math.max(1, Math.round(Number(count) || 1))
    })
  }

  async setNativeCaptureBackend(instance, backend = 'auto') {
    const valid = ['auto', 'd3d12', 'd3d11', 'opengl'].includes(backend) ? backend : 'auto'
    return this.callNativeTool(instance, 'cinema_set_capture_backend', { backend: valid })
  }

  async focusNativeWindow(instance) {
    return this.callNativeTool(instance, 'cinema_focus_window', {}, { preferPipe: true })
  }

  async grabNativeThumbnail(instance, maxWidth = 240, maxHeight = 135) {
    return this.callNativeTool(
      instance,
      'cinema_grab_thumbnail',
      {
        maxWidth: Math.max(64, Math.min(640, Math.round(Number(maxWidth) || 240))),
        maxHeight: Math.max(36, Math.min(360, Math.round(Number(maxHeight) || 135)))
      },
      { preferPipe: true }
    )
  }

  async startNativeAudioCapture(
    instance,
    { outputPath, sampleRate = 48000, channels = 2, processOnly = true, audioSource = 'auto', nrtLockstep = false, stepFps = 60 } = {}
  ) {
    const validSource = ['auto', 'fmod', 'wasapi'].includes(audioSource) ? audioSource : 'auto'
    const payload = {
      outputPath: String(outputPath || ''),
      sampleRate: Math.max(16000, Math.min(96000, Math.round(Number(sampleRate) || 48000))),
      channels: Math.max(1, Math.min(2, Math.round(Number(channels) || 2))),
      processOnly: processOnly !== false,
      audioSource: validSource,
      nrtLockstep: Boolean(nrtLockstep)
    }
    if (nrtLockstep) {
      payload.stepFps = Math.max(15, Math.min(240, Number(stepFps) || 60))
    }
    return this.callNativeTool(instance, 'cinema_start_audio_capture', payload, { preferPipe: true })
  }

  async probeNativeFmod(instance) {
    return this.callNativeTool(instance, 'cinema_fmod_probe', {}, { preferPipe: true })
  }

  async stopNativeAudioCapture(instance) {
    return this.callNativeTool(instance, 'cinema_stop_audio_capture', {}, { preferPipe: true })
  }

  async getNativeAudioStatus(instance) {
    return this.callNativeTool(instance, 'cinema_audio_status', {}, { preferPipe: true })
  }

  /**
   * Execute a `cinema_director_scripts.bridge_api` call inside the game via `mcdkBridge.executeCode`.
   */
  async executeDirectorCode(instanceId, side, pythonCode) {
    if (!instanceId) return { ok: false, data: null, error: 'No active instanceId' }
    if (!this.hostApi?.testing?.mcdkBridge?.executeCode) {
      return { ok: false, data: null, error: 'hostApi.testing.mcdkBridge.executeCode unavailable' }
    }
    try {
      const res = await this.hostApi.testing.mcdkBridge.executeCode(instanceId, side, pythonCode)
      return unwrapDirectorResult(res)
    } catch (err) {
      return { ok: false, data: null, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async directorGetStatus(instanceId) {
    return this.executeDirectorCode(
      instanceId,
      'client',
      'import cinema_director_scripts.bridge_api as b; _result = b.get_status()'
    )
  }

  async directorCaptureKeyframe(instanceId) {
    return this.executeDirectorCode(
      instanceId,
      'client',
      'import cinema_director_scripts.bridge_api as b; _result = b.capture_keyframe()'
    )
  }

  async directorLoadShot(instanceId, shot, session = null) {
    const payload = session ? { ...shot, session } : shot
    const code = `import cinema_director_scripts.bridge_api as b; _result = b.load_shot(${toPyJsonArg(payload)})`
    return this.executeDirectorCode(instanceId, 'client', code)
  }

  async directorPlay(instanceId, opts = {}) {
    const code = `import cinema_director_scripts.bridge_api as b; _result = b.play(${toPyJsonArg(opts)})`
    return this.executeDirectorCode(instanceId, 'client', code)
  }

  async directorPause(instanceId) {
    return this.executeDirectorCode(
      instanceId,
      'client',
      'import cinema_director_scripts.bridge_api as b; _result = b.pause()'
    )
  }

  async directorStop(instanceId, restore = true) {
    const pyBool = restore ? 'True' : 'False'
    return this.executeDirectorCode(
      instanceId,
      'client',
      `import cinema_director_scripts.bridge_api as b; _result = b.stop(${pyBool})`
    )
  }

  async directorSeek(instanceId, t, applyCamera = true, applyVisuals = false) {
    const numT = Math.max(0, Number(t) || 0)
    const pyBool = applyCamera ? 'True' : 'False'
    const visArg = applyVisuals ? ', True' : ''
    return this.executeDirectorCode(
      instanceId,
      'client',
      `import cinema_director_scripts.bridge_api as b; _result = b.seek(${numT}, ${pyBool}${visArg})`
    )
  }

  async directorStepFrame(instanceId, frameIdx, targetFps = 60) {
    const idx = Math.max(0, Math.round(Number(frameIdx) || 0))
    const fps = Math.max(15, Math.min(240, Number(targetFps) || 60))
    return this.executeDirectorCode(
      instanceId,
      'client',
      `import cinema_director_scripts.bridge_api as b; _result = b.step_frame(${idx}, ${fps})`
    )
  }

  async directorSetPreviewMode(instanceId, enabled) {
    const pyBool = enabled ? 'True' : 'False'
    return this.executeDirectorCode(
      instanceId,
      'client',
      `import cinema_director_scripts.bridge_api as b; _result = b.set_preview_mode(${pyBool})`
    )
  }

  async directorRunCue(instanceId, cue) {
    const clientTypes = new Set(['camera_fx', 'fov', 'vfx_box', 'vfx_beam', 'block_anim', 'vfx_clear'])
    const side = clientTypes.has(cue?.type) ? 'client' : 'server'
    const code = `import cinema_director_scripts.bridge_api as b; _result = b.run_cue(${toPyJsonArg(cue)})`
    return this.executeDirectorCode(instanceId, side, code)
  }

  async directorSnapshotScene(instanceId) {
    return this.executeDirectorCode(
      instanceId,
      'server',
      'import cinema_director_scripts.bridge_api as b; _result = b.snapshot_scene()'
    )
  }

  async directorRestoreScene(instanceId) {
    return this.executeDirectorCode(
      instanceId,
      'server',
      'import cinema_director_scripts.bridge_api as b; _result = b.restore_scene()'
    )
  }

  async directorRecenterShot(instanceId, shot, centerPos = null, anchor = 'auto') {
    const centerArg = Array.isArray(centerPos) && centerPos.length === 3 ? toPyJsonArg(centerPos) : 'None'
    const anchorArg = JSON.stringify(String(anchor || 'auto'))
    const code = `import cinema_director_scripts.bridge_api as b; _result = b.recenter_shot(${toPyJsonArg(shot)}, ${centerArg}, ${anchorArg})`
    return this.executeDirectorCode(instanceId, 'client', code)
  }

  async directorGetFov(instanceId) {
    return this.executeDirectorCode(
      instanceId,
      'client',
      'import cinema_director_scripts.bridge_api as b; _result = b.get_fov()'
    )
  }

  async directorSetFov(instanceId, fov, duration = 0, easing = 'smoothstep') {
    const clamped = Math.max(30, Math.min(110, Number(fov) || 70))
    const dur = Math.max(0, Number(duration) || 0)
    const ease = JSON.stringify(String(easing || 'smoothstep'))
    return this.executeDirectorCode(
      instanceId,
      'client',
      `import cinema_director_scripts.bridge_api as b; _result = b.set_fov(${clamped}, ${dur}, ${ease})`
    )
  }

  async directorResetFov(instanceId) {
    return this.executeDirectorCode(
      instanceId,
      'client',
      'import cinema_director_scripts.bridge_api as b; _result = b.reset_fov()'
    )
  }

  async directorSetOrthographic(instanceId, {
    enabled = true,
    distance = 55,
    fov = 30,
    yaw = 45,
    pitch = 35.264,
    targetPos = null
  } = {}) {
    const pyBool = enabled ? 'True' : 'False'
    const dist = Math.max(20, Math.min(96, Number(distance) || 55))
    const f = Math.max(30, Math.min(110, Number(fov) || 30))
    const y = Number(yaw ?? 45)
    const p = Math.max(-89.9, Math.min(89.9, Number(pitch ?? 35.264)))
    const tgtArg = Array.isArray(targetPos) && targetPos.length === 3 ? toPyJsonArg(targetPos) : 'None'
    return this.executeDirectorCode(
      instanceId,
      'client',
      `import cinema_director_scripts.bridge_api as b; _result = b.set_orthographic(${pyBool}, ${dist}, ${f}, ${y}, ${p}, ${tgtArg})`
    )
  }

  async directorCreateDollyZoomShot(instanceId, {
    targetPos = null,
    startFov = 95,
    endFov = 35,
    startDist = 10,
    duration = 4.0,
    yaw = null,
    pitch = null,
    easing = 'easeInOutCubic',
    samples = 17
  } = {}) {
    const tgtArg = Array.isArray(targetPos) && targetPos.length === 3 ? toPyJsonArg(targetPos) : 'None'
    const sf = Math.max(30, Math.min(110, Number(startFov) || 95))
    const ef = Math.max(30, Math.min(110, Number(endFov) || 35))
    const sd = Math.max(2, Number(startDist) || 10)
    const dur = Math.max(0.5, Number(duration) || 4.0)
    const yArg = yaw === null || yaw === undefined ? 'None' : String(Number(yaw))
    const pArg = pitch === null || pitch === undefined ? 'None' : String(Number(pitch))
    const eArg = JSON.stringify(String(easing || 'easeInOutCubic'))
    const sCount = Math.max(3, Math.min(33, Math.round(Number(samples) || 17)))
    return this.executeDirectorCode(
      instanceId,
      'client',
      `import cinema_director_scripts.bridge_api as b; _result = b.create_dolly_zoom_shot(${tgtArg}, ${sf}, ${ef}, ${sd}, ${dur}, ${yArg}, ${pArg}, ${eArg}, ${sCount})`
    )
  }

  async directorWarmupShot(instanceId, shot = null, opts = {}) {
    const shotArg = shot ? toPyJsonArg(shot) : 'None'
    const optsArg = toPyJsonArg(opts || {})
    return this.executeDirectorCode(
      instanceId,
      'client',
      `import cinema_director_scripts.bridge_api as b; _result = b.warmup_shot(${shotArg}, ${optsArg})`
    )
  }

  async directorClearWarmupAreas(instanceId) {
    return this.executeDirectorCode(
      instanceId,
      'server',
      'import cinema_director_scripts.bridge_api as b; _result = b.clear_warmup_areas()'
    )
  }

  async directorPreviewShot(instanceId, shot, opts = {}) {
    const shotArg = shot ? toPyJsonArg(shot) : 'None'
    const optsArg = toPyJsonArg(opts || {})
    return this.executeDirectorCode(
      instanceId,
      'client',
      `import cinema_director_scripts.bridge_api as b; _result = b.preview_shot(${shotArg}, ${optsArg})`
    )
  }

  async directorShow3dPath(instanceId, shot = null, opts = {}) {
    const shotArg = shot ? toPyJsonArg(shot) : 'None'
    const optsArg = toPyJsonArg(opts || {})
    return this.executeDirectorCode(
      instanceId,
      'client',
      `import cinema_director_scripts.bridge_api as b; _result = b.show_3d_path(${shotArg}, ${optsArg})`
    )
  }

  async directorHide3dPath(instanceId) {
    return this.executeDirectorCode(
      instanceId,
      'client',
      'import cinema_director_scripts.bridge_api as b; _result = b.hide_3d_path()'
    )
  }

  async directorSetGuidesOverlay(instanceId, enabled = true) {
    const pyBool = enabled ? 'True' : 'False'
    return this.executeDirectorCode(
      instanceId,
      'client',
      `import cinema_director_scripts.bridge_api as b; _result = b.set_guides_overlay(${pyBool})`
    )
  }

  async directorTeleportToPose(instanceId, pos, rot, fov = null) {
    const posArg = toPyJsonArg(pos)
    const rotArg = toPyJsonArg(rot)
    const fovArg = fov === null || fov === undefined ? 'None' : String(Number(fov))
    return this.executeDirectorCode(
      instanceId,
      'client',
      `import cinema_director_scripts.bridge_api as b; _result = b.teleport_to_pose(${posArg}, ${rotArg}, ${fovArg})`
    )
  }

  async directorPickLookAtTarget(instanceId) {
    return this.executeDirectorCode(
      instanceId,
      'client',
      'import cinema_director_scripts.bridge_api as b; _result = b.pick_look_at_target()'
    )
  }
}
