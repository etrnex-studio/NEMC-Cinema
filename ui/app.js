/* NEMC Cinema Studio — Workbench-Native Offline Visual Timeline & Spline UI */
(() => {
  'use strict'

  // 1. Pure-JS Spline Math (mirrors src/spline.mjs & spline.py)
  const DEG_PER_RAD = 180 / Math.PI
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v)
  const lerp = (a, b, t) => a + (b - a) * t

  function normalizeAngleDeg(deg) {
    let a = (((deg + 180) % 360) + 360) % 360 - 180
    if (a === -180) a = 180
    return a
  }

  function lerpAngleDeg(fromDeg, toDeg, t) {
    let d = (((toDeg - fromDeg + 180) % 360) + 360) % 360 - 180
    if (d === -180 && toDeg > fromDeg) d = 180
    return normalizeAngleDeg(fromDeg + d * t)
  }

  function solveCubicBezier(u, x1, y1, x2, y2) {
    const cx1 = clamp(Number(x1) || 0, 0, 1)
    const cy1 = Number(y1) || 0
    const cx2 = clamp(Number(x2) || 1, 0, 1)
    const cy2 = Number(y2) || 1
    const sx = (t) => 3 * (1 - t) * (1 - t) * t * cx1 + 3 * (1 - t) * t * t * cx2 + t * t * t
    const sy = (t) => 3 * (1 - t) * (1 - t) * t * cy1 + 3 * (1 - t) * t * t * cy2 + t * t * t
    const sdx = (t) => 3 * (1 - t) * (1 - t) * cx1 + 6 * (1 - t) * t * (cx2 - cx1) + 3 * t * t * (1 - cx2)
    let t = u
    for (let i = 0; i < 8; i++) {
      const err = sx(t) - u
      if (Math.abs(err) < 1e-5) break
      const dx = sdx(t)
      if (Math.abs(dx) < 1e-5) break
      t = clamp(t - err / dx, 0, 1)
    }
    return sy(t)
  }

  function applyEasing(u, easing) {
    const t = clamp(u, 0, 1)
    const str = String(easing || 'smoothstep').trim()
    const m = /^cubicBezier\(\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^)]+)\s*\)$/i.exec(str)
    if (m) return solveCubicBezier(t, Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]))
    switch (str) {
      case 'linear': return t
      case 'easeInQuad': return t * t
      case 'easeOutQuad': return 1 - (1 - t) * (1 - t)
      case 'easeInOutCubic': return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
      default: return t * t * (3 - 2 * t)
    }
  }

  function computeLookAtRot(pos, target, roll) {
    const dx = target[0] - pos[0]
    const dy = target[1] - pos[1]
    const dz = target[2] - pos[2]
    const horiz = Math.hypot(dx, dz)
    const pitch = clamp(-Math.atan2(dy, horiz) * DEG_PER_RAD, -90, 90)
    const yaw = normalizeAngleDeg(Math.atan2(-dx, dz) * DEG_PER_RAD)
    return [pitch, yaw, Number(roll) || 0]
  }

  function vecDist(a, b) {
    return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2])
  }

  function vecLerp(a, b, t) {
    return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)]
  }

  function catmullRom3(p0, p1, p2, p3, u) {
    const d01 = vecDist(p0, p1)
    const d12 = vecDist(p1, p2)
    const d23 = vecDist(p2, p3)
    if (d12 < 1e-6) return [...p1]
    const t0 = 0
    const t1 = t0 + Math.max(Math.sqrt(d01), 1e-4)
    const t2 = t1 + Math.max(Math.sqrt(d12), 1e-4)
    const t3 = t2 + Math.max(Math.sqrt(d23), 1e-4)
    const t = lerp(t1, t2, clamp(u, 0, 1))
    const lk = (pa, pb, ta, tb) => {
      const den = tb - ta
      return Math.abs(den) < 1e-9 ? [...pa] : vecLerp(pa, pb, (t - ta) / den)
    }
    const A1 = lk(p0, p1, t0, t1)
    const A2 = lk(p1, p2, t1, t2)
    const A3 = lk(p2, p3, t2, t3)
    const B1 = lk(A1, A2, t0, t2)
    const B2 = lk(A2, A3, t1, t3)
    return lk(B1, B2, t1, t2)
  }

  function hermite3(p0, p1, p2, p3, u) {
    const t = clamp(u, 0, 1)
    const t2 = t * t
    const t3 = t2 * t
    const h00 = 2 * t3 - 3 * t2 + 1
    const h10 = t3 - 2 * t2 + t
    const h01 = -2 * t3 + 3 * t2
    const h11 = t3 - t2
    return [0, 1, 2].map((i) => h00 * p1[i] + h10 * 0.5 * (p2[i] - p0[i]) + h01 * p2[i] + h11 * 0.5 * (p3[i] - p1[i]))
  }

  function getShotDuration(shot) {
    if (!shot) return 0
    let maxT = 0
    for (const kf of shot.keyframes || []) maxT = Math.max(maxT, (Number(kf.t) || 0) + (Number(kf.dwell) || 0))
    for (const cue of shot.cues || []) maxT = Math.max(maxT, Number(cue.t) || 0)
    return Math.max(maxT, Number(shot.duration) || 0)
  }

  function evaluateShot(shot, timeSec) {
    const kfs = [...(shot?.keyframes || [])].sort((a, b) => a.t - b.t)
    if (kfs.length === 0) return { t: 0, pos: [0, 68, 0], rot: [0, 0, 0], fov: 70 }
    const t = Math.max(0, Number(timeSec) || 0)
    if (kfs.length === 1 || t <= kfs[0].t) {
      const k = kfs[0]
      return { t, pos: [...k.pos], rot: k.lookAt ? computeLookAtRot(k.pos, k.lookAt, k.rot[2]) : [...k.rot], fov: k.fov }
    }
    const last = kfs.length - 1
    if (t >= kfs[last].t) {
      const k = kfs[last]
      return { t, pos: [...k.pos], rot: k.lookAt ? computeLookAtRot(k.pos, k.lookAt, k.rot[2]) : [...k.rot], fov: k.fov }
    }
    let idx = 0
    for (let i = 0; i < last; i++) {
      if (t >= kfs[i].t && t <= kfs[i + 1].t) { idx = i; break }
    }
    const k1 = kfs[idx]
    const k2 = kfs[idx + 1]
    const dwellEnd = Math.min(k1.t + (Number(k1.dwell) || 0), k2.t)
    if (t <= dwellEnd) {
      return { t, pos: [...k1.pos], rot: k1.lookAt ? computeLookAtRot(k1.pos, k1.lookAt, k1.rot[2]) : [...k1.rot], fov: k1.fov }
    }
    const rawU = clamp((t - dwellEnd) / Math.max(k2.t - dwellEnd, 1e-6), 0, 1)
    const u = applyEasing(rawU, k1.easing)
    const p1 = k1.pos
    const p2 = k2.pos
    const p0 = idx > 0 ? kfs[idx - 1].pos : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1], 2 * p1[2] - p2[2]]
    const p3 = idx + 2 <= last ? kfs[idx + 2].pos : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1], 2 * p2[2] - p1[2]]
    let pos
    if (shot.interpolation === 'linear') pos = vecLerp(p1, p2, u)
    else if (shot.interpolation === 'hermite') pos = hermite3(p0, p1, p2, p3, u)
    else pos = catmullRom3(p0, p1, p2, p3, u)
    const fov = clamp(lerp(k1.fov, k2.fov, u), 30, 110)
    const roll = lerp(k1.rot[2], k2.rot[2], u)
    let rot
    if (k1.lookAt && k2.lookAt) rot = computeLookAtRot(pos, vecLerp(k1.lookAt, k2.lookAt, u), roll)
    else if (k1.lookAt) {
      const tr = computeLookAtRot(pos, k1.lookAt, roll)
      rot = [lerp(tr[0], k2.rot[0], u), lerpAngleDeg(tr[1], k2.rot[1], u), roll]
    } else if (k2.lookAt) {
      const tr = computeLookAtRot(pos, k2.lookAt, roll)
      rot = [lerp(k1.rot[0], tr[0], u), lerpAngleDeg(k1.rot[1], tr[1], u), roll]
    } else {
      rot = [clamp(lerp(k1.rot[0], k2.rot[0], u), -90, 90), lerpAngleDeg(k1.rot[1], k2.rot[1], u), roll]
    }
    return { t, pos, rot, fov }
  }

  // 2. Reusable Workbench-Native UI Primitives (Zero Native Select/Checkbox)
  const SVG_NS = 'http://www.w3.org/2000/svg'

  function makeSvgIcon(pathD, className) {
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 16 16')
    svg.setAttribute('fill', 'none')
    if (className) svg.setAttribute('class', className)
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', pathD)
    path.setAttribute('stroke', 'currentColor')
    path.setAttribute('stroke-width', '1.8')
    path.setAttribute('stroke-linecap', 'round')
    path.setAttribute('stroke-linejoin', 'round')
    svg.appendChild(path)
    return svg
  }

  function showToast(text, tone = 'info') {
    if (!text) return
    const stack = document.getElementById('toast-stack')
    if (!stack) return
    const el = document.createElement('div')
    el.className = `toast ${tone}`
    el.textContent = text
    stack.appendChild(el)
    setTimeout(() => {
      el.classList.add('leaving')
      setTimeout(() => el.remove(), 180)
    }, 3000)
  }

  const selectRegistry = new Map()
  let activeSelect = null

  function closeAllSelects() {
    if (!activeSelect) return
    const inst = activeSelect
    activeSelect = null
    inst.root.classList.remove('open')
    if (inst.popover) {
      const pop = inst.popover
      inst.popover = null
      pop.classList.remove('visible')
      setTimeout(() => pop.remove(), 140)
    }
  }

  function createNwSelect(id, initialOptions, onChange) {
    const root = document.getElementById(id)
    if (!root) return null

    const trigger = document.createElement('button')
    trigger.type = 'button'
    trigger.className = 'nw-select-trigger'
    trigger.setAttribute('aria-haspopup', 'listbox')

    const labelEl = document.createElement('span')
    labelEl.className = 'nw-select-label'
    labelEl.textContent = root.dataset.placeholder || ''

    const chevron = makeSvgIcon('M4 6l4 4 4-4', 'nw-select-chevron')
    trigger.append(labelEl, chevron)
    root.textContent = ''
    root.appendChild(trigger)

    const inst = {
      id,
      root,
      trigger,
      labelEl,
      options: initialOptions || [],
      value: '',
      disabled: false,
      popover: null,
      focusedIdx: -1,
      onChange,
      setOptions(opts) {
        inst.options = Array.isArray(opts) ? opts : []
        inst.syncLabel()
      },
      setValue(val) {
        inst.value = val === null || val === undefined ? '' : String(val)
        inst.syncLabel()
      },
      setDisabled(flag) {
        inst.disabled = Boolean(flag)
        trigger.disabled = inst.disabled
        if (inst.disabled && activeSelect === inst) closeAllSelects()
      },
      syncLabel() {
        const match = inst.options.find((o) => String(o.value) === inst.value)
        labelEl.textContent = match ? match.label : (root.dataset.placeholder || inst.value || '--')
      },
      open() {
        if (inst.disabled) return
        if (activeSelect === inst) {
          closeAllSelects()
          return
        }
        closeAllSelects()
        activeSelect = inst
        root.classList.add('open')

        const portal = document.getElementById('nw-popover-root')
        const pop = document.createElement('div')
        pop.className = 'nw-select-popover'
        pop.setAttribute('role', 'listbox')

        inst.focusedIdx = Math.max(0, inst.options.findIndex((o) => String(o.value) === inst.value))

        inst.options.forEach((opt, idx) => {
          const btn = document.createElement('button')
          btn.type = 'button'
          btn.className = `nw-select-option${String(opt.value) === inst.value ? ' selected' : ''}`
          btn.setAttribute('role', 'option')
          const txt = document.createElement('span')
          txt.textContent = opt.label
          const chk = makeSvgIcon('M3.5 8.5L6.5 11.5L12.5 4.5', 'nw-select-check')
          btn.append(txt, chk)
          btn.addEventListener('click', (e) => {
            e.stopPropagation()
            const nextVal = String(opt.value)
            inst.setValue(nextVal)
            closeAllSelects()
            if (typeof inst.onChange === 'function') inst.onChange(nextVal)
          })
          btn.addEventListener('mouseenter', () => {
            inst.focusedIdx = idx
          })
          pop.appendChild(btn)
        })

        portal.appendChild(pop)
        inst.popover = pop

        const rect = trigger.getBoundingClientRect()
        const popW = Math.max(rect.width, 148)
        pop.style.width = `${popW}px`
        const popH = Math.min(260, pop.scrollHeight + 8)
        const spaceBelow = window.innerHeight - rect.bottom - 8
        const openUp = spaceBelow < popH && rect.top > popH
        const top = openUp ? Math.max(6, rect.top - popH - 4) : Math.min(window.innerHeight - popH - 6, rect.bottom + 4)
        const left = Math.min(window.innerWidth - popW - 6, Math.max(6, rect.left))
        pop.style.top = `${top}px`
        pop.style.left = `${left}px`

        requestAnimationFrame(() => pop.classList.add('visible'))
      }
    }

    trigger.addEventListener('click', (e) => {
      e.stopPropagation()
      inst.open()
    })

    trigger.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeAllSelects()
      } else if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
        if (activeSelect !== inst) {
          e.preventDefault()
          inst.open()
        }
      }
    })

    inst.syncLabel()
    selectRegistry.set(id, inst)
    return inst
  }

  window.addEventListener('click', () => closeAllSelects())
  window.addEventListener('resize', () => closeAllSelects())
  window.addEventListener('keydown', (e) => {
    if (!activeSelect) return
    if (e.key === 'Escape') {
      closeAllSelects()
      return
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const opts = activeSelect.popover?.querySelectorAll('.nw-select-option')
      if (!opts || opts.length === 0) return
      activeSelect.focusedIdx = (activeSelect.focusedIdx + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length
      opts.forEach((o, i) => o.classList.toggle('focused', i === activeSelect.focusedIdx))
    } else if (e.key === 'Enter' && activeSelect.focusedIdx >= 0) {
      e.preventDefault()
      const opts = activeSelect.popover?.querySelectorAll('.nw-select-option')
      opts?.[activeSelect.focusedIdx]?.click()
    }
  })

  function getSwitch(id) {
    return document.getElementById(id)?.getAttribute('aria-checked') === 'true'
  }

  function setSwitch(id, checked) {
    const el = document.getElementById(id)
    if (el) el.setAttribute('aria-checked', checked ? 'true' : 'false')
  }

  function bindSwitches(onToggle) {
    document.querySelectorAll('[data-switch-row]').forEach((row) => {
      const swId = row.dataset.switchRow
      const sw = document.getElementById(swId)
      if (!sw) return
      row.addEventListener('click', () => {
        if (sw.disabled) return
        const next = sw.getAttribute('aria-checked') !== 'true'
        sw.setAttribute('aria-checked', next ? 'true' : 'false')
        if (onToggle) onToggle(swId, next)
      })
    })
  }

  // 3. Application State & Host Transport Bridge
  const state = {
    shots: [],
    takes: [],
    projects: [],
    instances: [],
    takesDir: '',
    settings: {
      resolution: 'native',
      captureBackend: 'auto',
      capturePipeline: 'pipe',
      fastStop: true,
      fps: 60,
      codec: 'hevc_nvenc',
      bitrateKbps: 24000,
      crf: 16,
      mode: 'realtime',
      timeScale: 1.0,
      letterboxAspect: 0,
      projection: 'perspective',
      cameraShakeEnabled: false,
      warmupChunks: true,
      warmupDurationSec: 2.5,
      hideHud: true,
      hidePlayer: true,
      zeroDrop: true,
      exactFrameStop: true,
      watchdogMs: 1500,
      autoAnchorPresets: true,
      resetSceneBetweenTakes: true,
      ffmpegPath: ''
    },
    selectedProjectId: '',
    selectedInstanceId: '',
    selectedShotId: null,
    selectedKeyframeId: null,
    selectedCueId: null,
    selectedTakeId: null,
    batchSelectedShotIds: new Set(),
    health: {
      ffmpegOk: false,
      ffmpegVersion: '',
      nativeConnected: false,
      nativeBackend: 'unknown',
      preferredBackend: 'auto',
      d3d12Available: false,
      d3d11Available: false,
      openglAvailable: false,
      activePipeline: 'pipe',
      zeroCopyAvailable: false,
      fallbackReason: '',
      avgFrameGapMs: 0,
      avgPresentMs: 0,
      avgReadbackWaitMs: 0,
      avgEncodeWaitMs: 0,
      pixelFormat: '',
      nativeResolution: '',
      packReady: false
    },
    job: {
      active: false,
      kind: 'idle',
      percent: 0,
      detail: '待命'
    },
    playhead: 0,
    isLocalPlaying: false,
    lastRafTs: 0,
    timelineZoom: 90,
    viewportMode: 'split',
    splineView: { panX: 0, panZ: 0, zoom: 7.5, autoFit: true },
    draggingKfSplineId: null,
    panningSpline: null,
    draggingTimeline: null
  }

  let seekThrottleTimer = null
  let lastSeekSentAt = 0
  let rpcSeq = 0
  const pendingRpc = new Map()
  const LONG_RPC_ACTIONS = new Set(['recording:startTake', 'recording:startBatch', 'director:warmupShot'])

  function sendAction(action, payload = {}) {
    const id = `cinema_rpc_${++rpcSeq}`
    const isLong = LONG_RPC_ACTIONS.has(action)
    return new Promise((resolve) => {
      pendingRpc.set(id, { action, resolve })
      window.parent.postMessage({ type: 'nw:rpc', id, action, payload }, '*')
      if (!isLong) {
        setTimeout(() => {
          if (pendingRpc.has(id)) {
            pendingRpc.delete(id)
            resolve({ ok: false, error: 'RPC timeout' })
          }
        }, 30000)
      }
    })
  }

  function setInputValueSafe(elOrId, val) {
    const el = typeof elOrId === 'string' ? document.getElementById(elOrId) : elOrId
    if (!el || document.activeElement === el) return
    el.value = val
  }

  function collectSettingsForm() {
    const crfNum = Number(document.getElementById('set-crf')?.value)
    const bitrateNum = Number(document.getElementById('set-bitrate')?.value)
    return {
      mode: selectRegistry.get('select-mode')?.value || state.settings.mode || 'realtime',
      timeScale: Number(document.getElementById('timescale-slider')?.value ?? state.settings.timeScale ?? 1.0),
      captureBackend: selectRegistry.get('select-capture-backend')?.value || state.settings.captureBackend || 'auto',
      capturePipeline: selectRegistry.get('select-capture-pipeline')?.value || state.settings.capturePipeline || 'pipe',
      fastStop: getSwitch('set-fast-stop'),
      resolution: selectRegistry.get('select-resolution')?.value || state.settings.resolution || 'native',
      fps: Number(selectRegistry.get('select-fps')?.value || state.settings.fps || 60),
      codec: selectRegistry.get('select-codec')?.value || state.settings.codec || 'hevc_nvenc',
      letterboxAspect: Number(selectRegistry.get('select-letterbox')?.value ?? state.settings.letterboxAspect ?? 0),
      crf: Number.isFinite(crfNum) ? crfNum : (state.settings.crf ?? 16),
      bitrateKbps: Number.isFinite(bitrateNum) ? bitrateNum : (state.settings.bitrateKbps ?? 24000),
      hideHud: getSwitch('set-hide-hud'),
      hidePlayer: getSwitch('set-hide-player'),
      cameraShakeEnabled: getSwitch('set-camera-shake'),
      autoAnchorPresets: getSwitch('set-auto-anchor'),
      zeroDrop: getSwitch('set-zero-drop'),
      exactFrameStop: getSwitch('set-exact-frame-stop'),
      watchdogMs: Number(selectRegistry.get('select-watchdog-ms')?.value || state.settings.watchdogMs || 1500),
      warmupChunks: getSwitch('set-warmup-chunks'),
      warmupDurationSec: Number(selectRegistry.get('select-warmup-duration')?.value || state.settings.warmupDurationSec || 2.5),
      resetSceneBetweenTakes: getSwitch('set-reset-scene'),
      ffmpegPath: (document.getElementById('set-ffmpeg-path')?.value ?? state.settings.ffmpegPath ?? '').trim()
    }
  }

  function persistSettingsPatch(patch, { silent = true } = {}) {
    if (!patch || typeof patch !== 'object') return
    state.settings = { ...state.settings, ...patch }
    sendAction('settings:update', silent ? { ...patch, _silent: true } : patch)
  }

  function applyTheme(data) {
    if (data.scheme) {
      document.documentElement.style.colorScheme = data.scheme === 'light' ? 'light' : 'dark'
    }
    if (data.tokens && typeof data.tokens === 'object') {
      for (const [k, v] of Object.entries(data.tokens)) {
        if (k.startsWith('--nw-') && typeof v === 'string') {
          document.documentElement.style.setProperty(k, v)
        }
      }
    }
    requestDrawAll()
  }

  function getActiveShot() {
    return state.shots.find((s) => s.id === state.selectedShotId) || null
  }

  function setStatus(text) {
    const el = document.getElementById('status-message')
    if (el) el.textContent = text
  }

  function formatTime(sec) {
    const s = Math.max(0, Number(sec) || 0)
    const mins = Math.floor(s / 60)
    const rem = s - mins * 60
    return `${String(mins).padStart(2, '0')}:${rem.toFixed(2).padStart(5, '0')}`
  }

  function cssVar(name, fallback) {
    const val = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
    return val || fallback
  }

  // 4. DOM Rendering (XSS-safe textContent / DOM APIs)
  function renderTopBar() {
    const instSelect = selectRegistry.get('select-instance')
    if (instSelect) {
      if (state.instances.length === 0) {
        instSelect.setOptions([{ value: '', label: '无活跃游戏实例' }])
        instSelect.setValue('')
      } else {
        instSelect.setOptions(
          state.instances.map((inst) => ({
            value: inst.instanceId,
            label: `${inst.projectName || inst.instanceId} (${inst.gamePid ? `PID ${inst.gamePid}` : inst.state || 'running'})`
          }))
        )
        if (!state.instances.some((i) => i.instanceId === state.selectedInstanceId)) {
          state.selectedInstanceId = state.instances[0].instanceId
        }
        instSelect.setValue(state.selectedInstanceId)
      }
    }

    const bNative = document.getElementById('badge-native')
    if (state.health.nativeConnected) {
      bNative.className = 'pill ok'
      const rawBackend = String(state.health.nativeBackend || 'gpu').toLowerCase()
      const backendLabel =
        rawBackend === 'd3d12'
          ? 'DX12'
          : rawBackend === 'd3d11'
            ? 'DX11'
            : rawBackend === 'opengl'
              ? 'OpenGL'
              : rawBackend.toUpperCase()
      const res = state.health.nativeResolution && state.health.nativeResolution !== '0x0' ? ` ${state.health.nativeResolution}` : ''
      bNative.textContent = `Hook: ${backendLabel}${res}`
      const fmt = state.health.pixelFormat ? `, fmt=${state.health.pixelFormat}` : ''
      const avail = `DX12:${state.health.d3d12Available ? '✓' : '×'} DX11:${state.health.d3d11Available ? '✓' : '×'} GL:${state.health.openglAvailable ? '✓' : '×'}`
      const pipeLabel = state.health.activePipeline === 'nvenc_zerocopy' ? 'NVENC 零拷贝' : '标准管道'
      const zcFlag = `零拷贝:${state.health.zeroCopyAvailable ? '✓' : '×'}`
      const telTip =
        Number(state.health.avgFrameGapMs) > 0
          ? ` | gap=${Number(state.health.avgFrameGapMs).toFixed(1)}ms present=${Number(state.health.avgPresentMs || 0).toFixed(1)}ms rb=${Number(state.health.avgReadbackWaitMs || 0).toFixed(1)}ms enc=${Number(state.health.avgEncodeWaitMs || 0).toFixed(1)}ms`
          : ''
      const fbTip = state.health.fallbackReason ? ` | 回退:${state.health.fallbackReason}` : ''
      bNative.title = `偏好=${state.health.preferredBackend || 'auto'}, 活跃=${backendLabel}${fmt} (${avail}) | 管线=${pipeLabel} (${zcFlag})${telTip}${fbTip}`
    } else {
      bNative.className = 'pill'
      bNative.textContent = 'Hook: 未连接'
      bNative.title = '等待游戏测试实例启动并自动注入'
    }

    const bFfmpeg = document.getElementById('badge-ffmpeg')
    if (state.health.ffmpegOk) {
      bFfmpeg.className = 'pill ok'
      bFfmpeg.textContent = 'FFmpeg: 就绪'
    } else {
      bFfmpeg.className = 'pill err'
      bFfmpeg.textContent = 'FFmpeg: 未检测到'
    }

    const bPack = document.getElementById('badge-pack')
    if (state.health.packReady) {
      bPack.className = 'pill info'
      bPack.textContent = 'Pack: 在线'
    } else {
      bPack.className = 'pill'
      bPack.textContent = 'Pack: 待命'
    }

    document.getElementById('rec-dot').classList.toggle('recording', state.job.active)

    const modeSel = selectRegistry.get('select-mode')
    const mode = state.settings.mode || 'realtime'
    if (modeSel) modeSel.setValue(mode)

    const slider = document.getElementById('timescale-slider')
    slider.value = String(state.settings.timeScale ?? 1.0)
    document.getElementById('timescale-label').textContent = `${Number(state.settings.timeScale ?? 1.0).toFixed(2)}x`
    document.getElementById('timescale-box').classList.toggle('dimmed', mode !== 'slowmo')

    const progWrap = document.getElementById('status-progress-wrap')
    progWrap.classList.toggle('hidden', !state.job.active)
    if (state.job.active) {
      const pct = clamp(Math.round(state.job.percent || 0), 0, 100)
      document.getElementById('status-progress-text').textContent = `${pct}%`
      document.getElementById('status-progress-fill').style.width = `${pct}%`
      setStatus(state.job.detail || '任务执行中...')
    }
  }

  function renderProjectsAndShots() {
    const projSel = selectRegistry.get('select-project')
    if (projSel) {
      projSel.setOptions([
        { value: '', label: '全部项目（通用）' },
        ...state.projects.map((p) => ({ value: p.id, label: p.name || p.id }))
      ])
      projSel.setValue(state.selectedProjectId || '')
    }

    const listEl = document.getElementById('shot-list')
    listEl.textContent = ''
    const visibleShots = state.shots.filter(
      (s) => !state.selectedProjectId || !s.projectId || s.projectId === state.selectedProjectId
    )

    if (!state.selectedShotId && visibleShots.length > 0) {
      selectShot(visibleShots[0].id, false)
    }

    for (const shot of visibleShots) {
      const card = document.createElement('div')
      card.className = `shot-item${shot.id === state.selectedShotId ? ' selected' : ''}`

      const top = document.createElement('div')
      top.className = 'shot-item-top'

      const chk = document.createElement('button')
      chk.type = 'button'
      chk.className = 'nw-check'
      chk.setAttribute('role', 'checkbox')
      chk.setAttribute('aria-checked', state.batchSelectedShotIds.has(shot.id) ? 'true' : 'false')
      chk.title = '加入批量渲染队列'
      chk.appendChild(makeSvgIcon('M3.5 8.5L6.5 11.5L12.5 4.5'))
      chk.addEventListener('click', (e) => {
        e.stopPropagation()
        const next = !state.batchSelectedShotIds.has(shot.id)
        if (next) state.batchSelectedShotIds.add(shot.id)
        else state.batchSelectedShotIds.delete(shot.id)
        chk.setAttribute('aria-checked', next ? 'true' : 'false')
      })

      const name = document.createElement('span')
      name.className = 'shot-item-name'
      name.textContent = shot.name

      const actions = document.createElement('div')
      actions.className = 'shot-item-actions'

      const dupBtn = document.createElement('button')
      dupBtn.className = 'icon-btn'
      dupBtn.title = '复制镜头'
      dupBtn.textContent = '⧉'
      dupBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        sendAction('shot:duplicate', { shotId: shot.id })
      })

      const delBtn = document.createElement('button')
      delBtn.className = 'icon-btn danger'
      delBtn.title = '删除镜头'
      delBtn.textContent = '✕'
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        sendAction('shot:delete', { shotId: shot.id })
      })

      actions.append(dupBtn, delBtn)
      top.append(chk, name, actions)

      const meta = document.createElement('div')
      meta.className = 'shot-item-meta'
      const dur = getShotDuration(shot)
      const leftMeta = document.createElement('span')
      leftMeta.textContent = `${shot.keyframes?.length || 0} 帧 · ${shot.cues?.length || 0} Cue${shot.anchoredTo ? ' · 已锚定' : ''}`
      const rightMeta = document.createElement('span')
      rightMeta.className = 'mono'
      rightMeta.textContent = `${dur.toFixed(1)}s`
      meta.append(leftMeta, rightMeta)

      card.append(top, meta)
      card.addEventListener('click', () => selectShot(shot.id, true, true))
      listEl.appendChild(card)
    }

    const activeShot = getActiveShot()
    document.getElementById('active-shot-title').textContent = activeShot ? activeShot.name : '未选择镜头'
    document.getElementById('active-shot-stats').textContent = activeShot
      ? `${activeShot.keyframes.length} 帧 · ${activeShot.cues.length} Cue · ${getShotDuration(activeShot).toFixed(2)}s`
      : '0 帧 · 0.0s'
    if (activeShot) {
      selectRegistry.get('select-shot-interp')?.setValue(activeShot.interpolation || 'catmull_rom')
    }
  }

  function renderSettingsForm() {
    selectRegistry.get('select-capture-backend')?.setValue(state.settings.captureBackend || 'auto')
    selectRegistry.get('select-capture-pipeline')?.setValue(state.settings.capturePipeline || 'pipe')
    selectRegistry.get('select-resolution')?.setValue(state.settings.resolution || 'native')
    selectRegistry.get('select-fps')?.setValue(String(state.settings.fps || 60))
    selectRegistry.get('select-codec')?.setValue(state.settings.codec || 'hevc_nvenc')
    selectRegistry.get('select-letterbox')?.setValue(String(state.settings.letterboxAspect || 0))
    selectRegistry.get('select-warmup-duration')?.setValue(String(state.settings.warmupDurationSec ?? 2.5))
    selectRegistry.get('select-watchdog-ms')?.setValue(String(state.settings.watchdogMs ?? 1500))
    setInputValueSafe('set-crf', String(state.settings.crf ?? 16))
    setInputValueSafe('set-bitrate', String(state.settings.bitrateKbps ?? 24000))
    setSwitch('set-hide-hud', Boolean(state.settings.hideHud))
    setSwitch('set-hide-player', Boolean(state.settings.hidePlayer))
    setSwitch('set-camera-shake', Boolean(state.settings.cameraShakeEnabled))
    setSwitch('set-auto-anchor', state.settings.autoAnchorPresets !== false)
    setSwitch('set-zero-drop', state.settings.zeroDrop !== false)
    setSwitch('set-exact-frame-stop', state.settings.exactFrameStop !== false)
    setSwitch('set-fast-stop', state.settings.fastStop !== false)
    setSwitch('set-warmup-chunks', state.settings.warmupChunks !== false)
    setSwitch('set-reset-scene', Boolean(state.settings.resetSceneBetweenTakes))
    setSwitch('sw-ortho-mode', state.settings.projection === 'ortho_telephoto')
    setInputValueSafe('set-ffmpeg-path', state.settings.ffmpegPath || '')
    document.getElementById('takes-dir-path').textContent = state.settings.outputDir || state.takesDir || '默认插件数据目录'
  }

  function renderTakeGallery() {
    const gallery = document.getElementById('take-gallery')
    gallery.textContent = ''
    document.getElementById('take-count').textContent = `${state.takes.length} 条`
    if ((!state.selectedTakeId || !state.takes.some((t) => t.id === state.selectedTakeId)) && state.takes.length > 0) {
      state.selectedTakeId = state.takes[0].id
    }

    for (const take of state.takes) {
      const row = document.createElement('div')
      row.className = `take-row${take.id === state.selectedTakeId ? ' selected' : ''}`

      const info = document.createElement('div')
      info.className = 'take-info'
      const title = document.createElement('div')
      title.className = 'take-title'
      title.textContent = take.shotName || take.id
      const sub = document.createElement('div')
      sub.className = 'take-sub'
      const mb = take.bytes ? `${(take.bytes / (1024 * 1024)).toFixed(1)}MB` : '--'
      const pipeTag = take.activePipeline === 'nvenc_zerocopy' ? ' · 零拷贝' : ''
      const gapTag = take.telemetry && Number(take.telemetry.avgFrameGapMs) > 0 ? ` · ${Number(take.telemetry.avgFrameGapMs).toFixed(1)}ms/f` : ''
      const wdSuffix = Number(take.watchdogTriggers) > 0 ? ` · 看门狗×${take.watchdogTriggers}` : ''
      sub.textContent = `${take.resolution} · ${take.fps}fps · ${take.codec}${pipeTag}${gapTag} · ${Number(take.durationSec || 0).toFixed(1)}s · ${mb}${wdSuffix}`
      info.append(title, sub)

      const actions = document.createElement('div')
      actions.className = 'take-actions'

      const revealBtn = document.createElement('button')
      revealBtn.className = 'icon-btn'
      revealBtn.title = '在文件夹中定位此成片'
      revealBtn.textContent = '↗'
      revealBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        sendAction('files:revealTake', { takeId: take.id })
      })

      const copyBtn = document.createElement('button')
      copyBtn.className = 'icon-btn'
      copyBtn.title = '复制成片文件路径'
      copyBtn.textContent = '⧉'
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        if (take.outputPath && navigator.clipboard) {
          navigator.clipboard.writeText(take.outputPath).catch(() => {})
          showToast('已复制成片文件路径', 'info')
        }
      })

      const delBtn = document.createElement('button')
      delBtn.className = 'icon-btn danger'
      delBtn.title = '删除记录'
      delBtn.textContent = '✕'
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        sendAction('take:delete', { takeId: take.id })
      })

      actions.append(revealBtn, copyBtn, delBtn)
      row.append(info, actions)
      row.addEventListener('click', () => {
        state.selectedTakeId = take.id
        renderTakeGallery()
      })
      gallery.appendChild(row)
    }

    const activeTake = state.takes.find((t) => t.id === state.selectedTakeId) || null
    const videoEl = document.getElementById('take-video')
    const emptyEl = document.getElementById('take-video-empty')
    if (activeTake && typeof activeTake.artifactUrl === 'string' && activeTake.artifactUrl.startsWith('nw-media://')) {
      if (videoEl.getAttribute('src') !== activeTake.artifactUrl) {
        videoEl.setAttribute('src', activeTake.artifactUrl)
      }
      videoEl.classList.remove('hidden')
      emptyEl.classList.add('hidden')
    } else {
      videoEl.removeAttribute('src')
      videoEl.classList.add('hidden')
      emptyEl.classList.remove('hidden')
    }
  }

  function renderInspectors() {
    const shot = getActiveShot()
    const kf = shot?.keyframes?.find((k) => k.id === state.selectedKeyframeId) || shot?.keyframes?.[0] || null
    if (kf && state.selectedKeyframeId !== kf.id) state.selectedKeyframeId = kf.id

    document.getElementById('kf-id-label').textContent = kf ? kf.id : '--'
    const disableKf = !kf
    for (const id of ['kf-t', 'kf-dwell', 'kf-fov', 'kf-x', 'kf-y', 'kf-z', 'kf-pitch', 'kf-yaw', 'kf-roll', 'kf-lx', 'kf-ly', 'kf-lz']) {
      document.getElementById(id).disabled = disableKf
    }
    const lookSw = document.getElementById('kf-lookat-enabled')
    if (lookSw) lookSw.disabled = disableKf
    selectRegistry.get('select-kf-easing')?.setDisabled(disableKf)

    if (kf) {
      setInputValueSafe('kf-t', Number(kf.t).toFixed(2))
      setInputValueSafe('kf-dwell', Number(kf.dwell || 0).toFixed(2))
      setInputValueSafe('kf-fov', String(Math.round(kf.fov ?? 70)))
      setInputValueSafe('kf-x', Number(kf.pos[0]).toFixed(2))
      setInputValueSafe('kf-y', Number(kf.pos[1]).toFixed(2))
      setInputValueSafe('kf-z', Number(kf.pos[2]).toFixed(2))
      setInputValueSafe('kf-pitch', Number(kf.rot[0]).toFixed(1))
      setInputValueSafe('kf-yaw', Number(kf.rot[1]).toFixed(1))
      setInputValueSafe('kf-roll', Number(kf.rot[2]).toFixed(1))
      selectRegistry.get('select-kf-easing')?.setValue(kf.easing || 'smoothstep')
      const hasLook = Array.isArray(kf.lookAt) && kf.lookAt.length === 3
      setSwitch('kf-lookat-enabled', hasLook)
      setInputValueSafe('kf-lx', hasLook ? Number(kf.lookAt[0]).toFixed(2) : '0')
      setInputValueSafe('kf-ly', hasLook ? Number(kf.lookAt[1]).toFixed(2) : '68')
      setInputValueSafe('kf-lz', hasLook ? Number(kf.lookAt[2]).toFixed(2) : '0')
      document.getElementById('kf-lookat-fields').classList.toggle('hidden', !hasLook)
      drawEasingPreview(kf.easing || 'smoothstep')
    } else {
      drawEasingPreview('smoothstep')
    }

    // Cue inspector & list
    const cues = shot?.cues || []
    const cue = cues.find((c) => c.id === state.selectedCueId) || cues[0] || null
    if (cue && state.selectedCueId !== cue.id) state.selectedCueId = cue.id
    document.getElementById('cue-id-label').textContent = cue ? cue.id : '--'
    setInputValueSafe('cue-t', cue ? Number(cue.t).toFixed(2) : '0.00')
    selectRegistry.get('select-cue-type')?.setValue(cue ? cue.type : 'time')
    setInputValueSafe('cue-payload', cue ? JSON.stringify(cue.payload || {}) : '{}')

    const cueListEl = document.getElementById('cue-list')
    cueListEl.textContent = ''
    for (const c of cues) {
      const item = document.createElement('div')
      item.className = `shot-item${c.id === state.selectedCueId ? ' selected' : ''}`
      const top = document.createElement('div')
      top.className = 'shot-item-top'
      const badge = document.createElement('span')
      badge.className = 'pill info plain'
      badge.textContent = c.type
      const tSpan = document.createElement('span')
      tSpan.className = 'mono'
      tSpan.textContent = `${Number(c.t).toFixed(2)}s`
      top.append(badge, tSpan)
      const pTxt = document.createElement('div')
      pTxt.className = 'take-sub'
      pTxt.textContent = JSON.stringify(c.payload || {})
      item.append(top, pTxt)
      item.addEventListener('click', () => {
        state.selectedCueId = c.id
        renderInspectors()
        requestDrawAll()
      })
      cueListEl.appendChild(item)
    }
  }

  function selectShot(shotId, resetFit = true, notifyWorker = false) {
    state.selectedShotId = shotId
    const shot = getActiveShot()
    state.selectedKeyframeId = shot?.keyframes?.[0]?.id || null
    state.selectedCueId = shot?.cues?.[0]?.id || null
    state.playhead = 0
    if (resetFit) state.splineView.autoFit = true
    if (notifyWorker && shotId) {
      sendAction('shot:select', { shotId })
    }
    renderProjectsAndShots()
    renderInspectors()
    requestDrawAll()
  }

  // 5. Canvas Rendering: Easing, 2D Top-Down Spline, Timeline
  function fitCanvas(canvas) {
    const dpr = window.devicePixelRatio || 1
    const rect = canvas.getBoundingClientRect()
    const w = Math.max(1, Math.round(rect.width))
    const h = Math.max(1, Math.round(rect.height))
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
    }
    const ctx = canvas.getContext('2d')
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    return { ctx, w, h }
  }

  function drawEasingPreview(easing) {
    const canvas = document.getElementById('easing-canvas')
    if (!canvas) return
    const { ctx, w, h } = fitCanvas(canvas)
    ctx.clearRect(0, 0, w, h)
    const pad = 10
    ctx.strokeStyle = cssVar('--nw-border-strong', '#3a3f47')
    ctx.lineWidth = 1
    ctx.strokeRect(pad, pad, w - pad * 2, h - pad * 2)

    ctx.beginPath()
    ctx.strokeStyle = cssVar('--nw-primary', '#52a535')
    ctx.lineWidth = 2
    const steps = 48
    for (let i = 0; i <= steps; i++) {
      const u = i / steps
      const yVal = applyEasing(u, easing)
      const x = pad + u * (w - pad * 2)
      const y = h - pad - yVal * (h - pad * 2)
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.stroke()
  }

  function computeSplineTransform(shot, w, h) {
    if (state.splineView.autoFit && shot && shot.keyframes.length > 0) {
      let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity
      for (const kf of shot.keyframes) {
        minX = Math.min(minX, kf.pos[0])
        maxX = Math.max(maxX, kf.pos[0])
        minZ = Math.min(minZ, kf.pos[2])
        maxZ = Math.max(maxZ, kf.pos[2])
        if (kf.lookAt) {
          minX = Math.min(minX, kf.lookAt[0])
          maxX = Math.max(maxX, kf.lookAt[0])
          minZ = Math.min(minZ, kf.lookAt[2])
          maxZ = Math.max(maxZ, kf.lookAt[2])
        }
      }
      const spanX = Math.max(maxX - minX, 12)
      const spanZ = Math.max(maxZ - minZ, 12)
      state.splineView.panX = (minX + maxX) * 0.5
      state.splineView.panZ = (minZ + maxZ) * 0.5
      state.splineView.zoom = clamp(Math.min((w - 84) / spanX, (h - 84) / spanZ), 1.2, 40)
      state.splineView.autoFit = false
    }
    const { panX, panZ, zoom } = state.splineView
    return {
      worldToScreen: (wx, wz) => [w * 0.5 + (wx - panX) * zoom, h * 0.5 + (wz - panZ) * zoom],
      screenToWorld: (sx, sy) => [panX + (sx - w * 0.5) / zoom, panZ + (sy - h * 0.5) / zoom]
    }
  }

  function drawSplineCanvas() {
    const canvas = document.getElementById('spline-canvas')
    if (!canvas) return
    const { ctx, w, h } = fitCanvas(canvas)
    ctx.clearRect(0, 0, w, h)

    const shot = getActiveShot()
    const { worldToScreen } = computeSplineTransform(shot, w, h)
    const zoom = state.splineView.zoom

    const gridStep = zoom < 4 ? 16 : zoom < 12 ? 8 : 4
    ctx.strokeStyle = cssVar('--nw-border', '#2e3238')
    ctx.lineWidth = 1

    const leftW = state.splineView.panX - w / (2 * zoom)
    const rightW = state.splineView.panX + w / (2 * zoom)
    const topW = state.splineView.panZ - h / (2 * zoom)
    const botW = state.splineView.panZ + h / (2 * zoom)

    const startX = Math.floor(leftW / gridStep) * gridStep
    for (let gx = startX; gx <= rightW; gx += gridStep) {
      const [sx] = worldToScreen(gx, 0)
      ctx.beginPath(); ctx.moveTo(sx, 0); ctx.lineTo(sx, h); ctx.stroke()
    }
    const startZ = Math.floor(topW / gridStep) * gridStep
    for (let gz = startZ; gz <= botW; gz += gridStep) {
      const [, sy] = worldToScreen(0, gz)
      ctx.beginPath(); ctx.moveTo(0, sy); ctx.lineTo(w, sy); ctx.stroke()
    }

    const [ox, oy] = worldToScreen(0, 0)
    ctx.strokeStyle = cssVar('--nw-border-control', '#4d545f')
    ctx.beginPath()
    ctx.moveTo(ox - 10, oy); ctx.lineTo(ox + 10, oy)
    ctx.moveTo(ox, oy - 10); ctx.lineTo(ox, oy + 10)
    ctx.stroke()

    ctx.fillStyle = cssVar('--nw-text-3', '#8a919c')
    ctx.font = '10.5px Consolas, monospace'
    ctx.fillText('N (-Z)', w * 0.5 - 16, 14)
    ctx.fillText('S (+Z)', w * 0.5 - 16, h - 6)
    ctx.fillText('E (+X)', w - 44, h * 0.5 - 4)

    if (!shot || shot.keyframes.length === 0) return

    const dur = getShotDuration(shot)
    const samples = 140
    ctx.beginPath()
    for (let i = 0; i <= samples; i++) {
      const t = dur > 0 ? (dur * i) / samples : 0
      const pose = evaluateShot(shot, t)
      const [sx, sy] = worldToScreen(pose.pos[0], pose.pos[2])
      if (i === 0) ctx.moveTo(sx, sy)
      else ctx.lineTo(sx, sy)
    }
    ctx.strokeStyle = cssVar('--nw-primary', '#52a535')
    ctx.lineWidth = 2.4
    ctx.stroke()

    for (const kf of shot.keyframes) {
      if (!kf.lookAt) continue
      const [kx, ky] = worldToScreen(kf.pos[0], kf.pos[2])
      const [tx, ty] = worldToScreen(kf.lookAt[0], kf.lookAt[2])
      ctx.save()
      ctx.setLineDash([4, 4])
      ctx.strokeStyle = 'rgba(227, 169, 61, 0.45)'
      ctx.lineWidth = 1.2
      ctx.beginPath(); ctx.moveTo(kx, ky); ctx.lineTo(tx, ty); ctx.stroke()
      ctx.restore()
      ctx.strokeStyle = cssVar('--nw-warning', '#e3a93d')
      ctx.lineWidth = 1.5
      ctx.beginPath(); ctx.arc(tx, ty, 5, 0, Math.PI * 2); ctx.stroke()
    }

    const infoCol = cssVar('--nw-info', '#5b9bff')
    const textCol = cssVar('--nw-text', '#d7dae0')
    shot.keyframes.forEach((kf, idx) => {
      const [kx, ky] = worldToScreen(kf.pos[0], kf.pos[2])
      const isSel = kf.id === state.selectedKeyframeId
      ctx.beginPath()
      ctx.arc(kx, ky, isSel ? 7.5 : 5.5, 0, Math.PI * 2)
      ctx.fillStyle = isSel ? infoCol : textCol
      ctx.fill()
      ctx.lineWidth = 2
      ctx.strokeStyle = cssVar('--nw-bg-base', '#1b1d21')
      ctx.stroke()
      ctx.fillStyle = isSel ? infoCol : cssVar('--nw-text-2', '#a9afb9')
      ctx.font = '11px Consolas, monospace'
      ctx.fillText(`K${idx + 1} (${kf.t.toFixed(1)}s)`, kx + 9, ky - 5)
    })

    const pose = evaluateShot(shot, state.playhead)
    const [px, py] = worldToScreen(pose.pos[0], pose.pos[2])
    const yawRad = (pose.rot[1] * Math.PI) / 180
    const dirX = -Math.sin(yawRad)
    const dirZ = Math.cos(yawRad)
    const halfFov = ((pose.fov * 0.5) * Math.PI) / 180
    const baseAngle = Math.atan2(dirZ, dirX)
    const coneLen = 36
    const errCol = cssVar('--nw-error', '#f0716a')

    ctx.beginPath()
    ctx.moveTo(px, py)
    ctx.lineTo(px + Math.cos(baseAngle - halfFov) * coneLen, py + Math.sin(baseAngle - halfFov) * coneLen)
    ctx.lineTo(px + Math.cos(baseAngle + halfFov) * coneLen, py + Math.sin(baseAngle + halfFov) * coneLen)
    ctx.closePath()
    ctx.fillStyle = 'rgba(240, 113, 106, 0.22)'
    ctx.fill()
    ctx.strokeStyle = errCol
    ctx.lineWidth = 1.5
    ctx.stroke()

    ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2); ctx.fillStyle = errCol; ctx.fill()

    const hud = document.getElementById('spline-hud')
    if (hud) {
      hud.textContent =
        `T: ${pose.t.toFixed(2)}s | POS: ${pose.pos.map((n) => n.toFixed(1)).join(', ')}\n` +
        `ROT: ${pose.rot.map((n) => n.toFixed(1) + '°').join(', ')} | FOV: ${pose.fov.toFixed(0)}°`
    }
  }

  const LABEL_W = 104
  const RULER_H = 24
  const TRACK_KF_Y = RULER_H
  const TRACK_KF_H = 46
  const TRACK_CURVE_Y = TRACK_KF_Y + TRACK_KF_H
  const TRACK_CURVE_H = 44
  const TRACK_CUE_Y = TRACK_CURVE_Y + TRACK_CURVE_H
  const TRACK_CUE_H = 44

  function timeToX(t) { return LABEL_W + t * state.timelineZoom }
  function xToTime(x) { return Math.max(0, (x - LABEL_W) / state.timelineZoom) }

  function drawTimelineCanvas() {
    const canvas = document.getElementById('timeline-canvas')
    if (!canvas) return
    const { ctx, w, h } = fitCanvas(canvas)
    ctx.clearRect(0, 0, w, h)

    const shot = getActiveShot()
    const dur = Math.max(getShotDuration(shot), 5)
    document.getElementById('timeline-timecode').textContent = `${formatTime(state.playhead)} / ${formatTime(getShotDuration(shot))}`

    const bgBase = cssVar('--nw-bg-base', '#1b1d21')
    const bgPanel = cssVar('--nw-bg-panel', '#22252a')
    const border = cssVar('--nw-border', '#2e3238')
    const text2 = cssVar('--nw-text-2', '#a9afb9')
    const text3 = cssVar('--nw-text-3', '#8a919c')
    const primary = cssVar('--nw-primary', '#52a535')
    const infoCol = cssVar('--nw-info', '#5b9bff')
    const errCol = cssVar('--nw-error', '#f0716a')

    ctx.fillStyle = bgBase
    ctx.fillRect(LABEL_W, RULER_H, w - LABEL_W, h - RULER_H)
    ctx.fillStyle = bgPanel
    ctx.fillRect(0, 0, LABEL_W, h)
    ctx.fillRect(LABEL_W, 0, w - LABEL_W, RULER_H)

    const lanes = [
      { y: TRACK_KF_Y, h: TRACK_KF_H, label: '相机关键帧' },
      { y: TRACK_CURVE_Y, h: TRACK_CURVE_H, label: 'FOV / Roll' },
      { y: TRACK_CUE_Y, h: TRACK_CUE_H, label: 'Cue 事件' }
    ]
    ctx.strokeStyle = border
    ctx.lineWidth = 1
    ctx.font = '11.5px "Segoe UI Variable", "Microsoft YaHei UI", sans-serif'
    for (const lane of lanes) {
      ctx.beginPath(); ctx.moveTo(0, lane.y); ctx.lineTo(w, lane.y); ctx.stroke()
      ctx.fillStyle = text2
      ctx.fillText(lane.label, 10, lane.y + lane.h * 0.5 + 4)
    }
    ctx.beginPath(); ctx.moveTo(LABEL_W, 0); ctx.lineTo(LABEL_W, h); ctx.stroke()

    const maxSec = Math.max(dur + 2, (w - LABEL_W) / state.timelineZoom)
    const stepSec = state.timelineZoom >= 120 ? 0.5 : 1.0
    ctx.font = '10.5px Consolas, monospace'
    for (let s = 0; s <= maxSec; s += stepSec) {
      const x = timeToX(s)
      if (x > w) break
      const isMajor = Math.abs(s - Math.round(s)) < 1e-4
      ctx.strokeStyle = isMajor ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.05)'
      ctx.beginPath(); ctx.moveTo(x, isMajor ? 8 : 16); ctx.lineTo(x, h); ctx.stroke()
      if (isMajor) {
        ctx.fillStyle = text3
        ctx.fillText(`${s.toFixed(0)}s`, x + 3, 14)
      }
    }

    if (shot) {
      if (shot.keyframes.length >= 2) {
        const steps = 120
        const shotDur = Math.max(getShotDuration(shot), 0.1)
        ctx.beginPath()
        for (let i = 0; i <= steps; i++) {
          const t = (shotDur * i) / steps
          const pose = evaluateShot(shot, t)
          const x = timeToX(t)
          const normFov = clamp((pose.fov - 20) / 100, 0, 1)
          const y = TRACK_CURVE_Y + TRACK_CURVE_H - 6 - normFov * (TRACK_CURVE_H - 12)
          if (i === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.strokeStyle = primary
        ctx.lineWidth = 1.8
        ctx.stroke()

        ctx.beginPath()
        for (let i = 0; i <= steps; i++) {
          const t = (shotDur * i) / steps
          const pose = evaluateShot(shot, t)
          const x = timeToX(t)
          const normRoll = clamp((pose.rot[2] + 45) / 90, 0, 1)
          const y = TRACK_CURVE_Y + TRACK_CURVE_H - 6 - normRoll * (TRACK_CURVE_H - 12)
          if (i === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.strokeStyle = infoCol
        ctx.lineWidth = 1.4
        ctx.stroke()
      }

      const kfCy = TRACK_KF_Y + TRACK_KF_H * 0.5
      shot.keyframes.forEach((kf, i) => {
        const x = timeToX(kf.t)
        if (kf.dwell > 0) {
          ctx.fillStyle = 'rgba(82, 165, 53, 0.28)'
          ctx.fillRect(x, kfCy - 5, kf.dwell * state.timelineZoom, 10)
        }
        const isSel = kf.id === state.selectedKeyframeId
        ctx.save()
        ctx.translate(x, kfCy)
        ctx.rotate(Math.PI / 4)
        ctx.fillStyle = isSel ? infoCol : cssVar('--nw-text', '#d7dae0')
        ctx.fillRect(-5.5, -5.5, 11, 11)
        ctx.strokeStyle = bgBase
        ctx.lineWidth = 1.5
        ctx.strokeRect(-5.5, -5.5, 11, 11)
        ctx.restore()

        ctx.fillStyle = isSel ? infoCol : text2
        ctx.font = '10px Consolas, monospace'
        ctx.fillText(`K${i + 1}`, x - 7, kfCy - 11)
      })

      const cueColors = {
        time: cssVar('--nw-warning', '#e3a93d'),
        weather: infoCol,
        command: cssVar('--nw-purple', '#b892ff'),
        camera_fx: '#f472b6',
        event: cssVar('--nw-success', '#6cc349'),
        scene_snapshot: '#38bdf8',
        scene_restore: '#fb923c'
      }
      const cueCy = TRACK_CUE_Y + TRACK_CUE_H * 0.5
      for (const cue of shot.cues || []) {
        const x = timeToX(cue.t)
        const isSel = cue.id === state.selectedCueId
        ctx.fillStyle = cueColors[cue.type] || '#b892ff'
        ctx.fillRect(x - 4, cueCy - 9, 8, 18)
        if (isSel) {
          ctx.strokeStyle = cssVar('--nw-text', '#d7dae0')
          ctx.lineWidth = 1.5
          ctx.strokeRect(x - 5, cueCy - 10, 10, 20)
        }
        ctx.fillStyle = text2
        ctx.font = '10px Consolas, monospace'
        ctx.fillText(cue.type, x + 7, cueCy + 3)
      }
    }

    const phX = timeToX(state.playhead)
    ctx.strokeStyle = errCol
    ctx.lineWidth = 2
    ctx.beginPath(); ctx.moveTo(phX, 0); ctx.lineTo(phX, h); ctx.stroke()
    ctx.fillStyle = errCol
    ctx.beginPath()
    ctx.moveTo(phX - 7, 0); ctx.lineTo(phX + 7, 0); ctx.lineTo(phX, 11)
    ctx.closePath(); ctx.fill()
  }

  let drawQueued = false
  function requestDrawAll() {
    if (drawQueued) return
    drawQueued = true
    requestAnimationFrame(() => {
      drawQueued = false
      drawSplineCanvas()
      drawTimelineCanvas()
    })
  }

  function throttledSeekGame(t) {
    if (!state.selectedInstanceId) return
    const now = Date.now()
    if (now - lastSeekSentAt >= 65) {
      lastSeekSentAt = now
      sendAction('director:seek', { instanceId: state.selectedInstanceId, shotId: state.selectedShotId, t })
    } else if (!seekThrottleTimer) {
      seekThrottleTimer = setTimeout(() => {
        seekThrottleTimer = null
        lastSeekSentAt = Date.now()
        sendAction('director:seek', { instanceId: state.selectedInstanceId, shotId: state.selectedShotId, t: state.playhead })
      }, 70)
    }
  }

  function stepLocalPlayback(ts) {
    if (!state.isLocalPlaying) return
    const shot = getActiveShot()
    if (!shot) { state.isLocalPlaying = false; return }
    const dur = getShotDuration(shot)
    if (state.lastRafTs > 0) {
      const dt = (ts - state.lastRafTs) / 1000
      const scale = state.settings.mode === 'slowmo' ? Number(state.settings.timeScale || 1) : 1
      state.playhead += dt * scale
      if (state.playhead >= dur) state.playhead = 0
    }
    state.lastRafTs = ts
    drawSplineCanvas()
    drawTimelineCanvas()
    requestAnimationFrame(stepLocalPlayback)
  }

  // 6. Canvas Pointer Interactions
  function bindCanvasInteractions() {
    const splineCanvas = document.getElementById('spline-canvas')
    splineCanvas.addEventListener('contextmenu', (e) => e.preventDefault())
    splineCanvas.addEventListener('wheel', (e) => {
      e.preventDefault()
      const factor = e.deltaY < 0 ? 1.14 : 0.88
      state.splineView.zoom = clamp(state.splineView.zoom * factor, 1.0, 60)
      requestDrawAll()
    }, { passive: false })

    splineCanvas.addEventListener('mousedown', (e) => {
      const rect = splineCanvas.getBoundingClientRect()
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      const shot = getActiveShot()
      if (!shot) return
      if (e.button === 2 || e.button === 1) {
        state.panningSpline = { startX: mx, startY: my, panX: state.splineView.panX, panZ: state.splineView.panZ }
        return
      }
      const { worldToScreen } = computeSplineTransform(shot, rect.width, rect.height)
      for (const kf of shot.keyframes) {
        const [kx, ky] = worldToScreen(kf.pos[0], kf.pos[2])
        if (Math.hypot(mx - kx, my - ky) <= 11) {
          state.selectedKeyframeId = kf.id
          state.draggingKfSplineId = kf.id
          renderInspectors()
          requestDrawAll()
          return
        }
      }
    })

    window.addEventListener('mousemove', (e) => {
      if (state.panningSpline) {
        const rect = splineCanvas.getBoundingClientRect()
        const dx = (e.clientX - rect.left - state.panningSpline.startX) / state.splineView.zoom
        const dz = (e.clientY - rect.top - state.panningSpline.startY) / state.splineView.zoom
        state.splineView.panX = state.panningSpline.panX - dx
        state.splineView.panZ = state.panningSpline.panZ - dz
        requestDrawAll()
      } else if (state.draggingKfSplineId) {
        const shot = getActiveShot()
        const kf = shot?.keyframes?.find((k) => k.id === state.draggingKfSplineId)
        if (!kf) return
        const rect = splineCanvas.getBoundingClientRect()
        const { screenToWorld } = computeSplineTransform(shot, rect.width, rect.height)
        const [wx, wz] = screenToWorld(e.clientX - rect.left, e.clientY - rect.top)
        kf.pos[0] = Math.round(wx * 4) / 4
        kf.pos[2] = Math.round(wz * 4) / 4
        renderInspectors()
        requestDrawAll()
      } else if (state.draggingTimeline) {
        const tlCanvas = document.getElementById('timeline-canvas')
        const rect = tlCanvas.getBoundingClientRect()
        const t = Math.round(xToTime(e.clientX - rect.left) * 20) / 20
        const shot = getActiveShot()
        if (state.draggingTimeline.kind === 'playhead') {
          state.playhead = clamp(t, 0, Math.max(getShotDuration(shot), 60))
          throttledSeekGame(state.playhead)
          requestDrawAll()
        } else if (state.draggingTimeline.kind === 'kf' && shot) {
          const kf = shot.keyframes.find((k) => k.id === state.draggingTimeline.id)
          if (kf) { kf.t = t; renderInspectors(); requestDrawAll() }
        } else if (state.draggingTimeline.kind === 'cue' && shot) {
          const cue = shot.cues.find((c) => c.id === state.draggingTimeline.id)
          if (cue) { cue.t = t; renderInspectors(); requestDrawAll() }
        }
      }
    })

    window.addEventListener('mouseup', () => {
      if (state.draggingKfSplineId) {
        const shot = getActiveShot()
        const kf = shot?.keyframes?.find((k) => k.id === state.draggingKfSplineId)
        if (shot && kf) sendAction('keyframe:upsert', { shotId: shot.id, keyframe: kf })
        state.draggingKfSplineId = null
      }
      if (state.draggingTimeline) {
        const shot = getActiveShot()
        if (shot && state.draggingTimeline.kind === 'kf') {
          const kf = shot.keyframes.find((k) => k.id === state.draggingTimeline.id)
          if (kf) sendAction('keyframe:upsert', { shotId: shot.id, keyframe: kf })
        } else if (shot && state.draggingTimeline.kind === 'cue') {
          const cue = shot.cues.find((c) => c.id === state.draggingTimeline.id)
          if (cue) sendAction('cue:upsert', { shotId: shot.id, cue })
        }
        state.draggingTimeline = null
      }
      state.panningSpline = null
    })

    const tlCanvas = document.getElementById('timeline-canvas')
    tlCanvas.addEventListener('mousedown', (e) => {
      const rect = tlCanvas.getBoundingClientRect()
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      if (mx < LABEL_W) return
      const shot = getActiveShot()

      if (shot && my >= TRACK_KF_Y && my <= TRACK_KF_Y + TRACK_KF_H) {
        for (const kf of shot.keyframes) {
          if (Math.abs(mx - timeToX(kf.t)) <= 10) {
            state.selectedKeyframeId = kf.id
            state.draggingTimeline = { kind: 'kf', id: kf.id }
            switchRightTab('keyframe')
            renderInspectors()
            requestDrawAll()
            return
          }
        }
      }
      if (shot && my >= TRACK_CUE_Y && my <= TRACK_CUE_Y + TRACK_CUE_H) {
        for (const cue of shot.cues || []) {
          if (Math.abs(mx - timeToX(cue.t)) <= 10) {
            state.selectedCueId = cue.id
            state.draggingTimeline = { kind: 'cue', id: cue.id }
            switchRightTab('cue')
            renderInspectors()
            requestDrawAll()
            return
          }
        }
      }
      state.playhead = Math.round(xToTime(mx) * 20) / 20
      state.draggingTimeline = { kind: 'playhead' }
      throttledSeekGame(state.playhead)
      requestDrawAll()
    })
  }

  function switchRightTab(tab) {
    document.querySelectorAll('[data-right-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.rightTab === tab)
    })
    document.getElementById('right-tab-keyframe').classList.toggle('hidden', tab !== 'keyframe')
    document.getElementById('right-tab-cue').classList.toggle('hidden', tab !== 'cue')
  }

  // 7. Initialize Custom Selects, Switches & Controls
  function initCustomControls() {
    createNwSelect('select-instance', [{ value: '', label: '无活跃游戏实例' }], (val) => {
      state.selectedInstanceId = val
      sendAction('instance:select', { instanceId: val })
    })

    createNwSelect(
      'select-mode',
      [
        { value: 'realtime', label: 'Realtime 实时' },
        { value: 'slowmo', label: 'Slow-Mo 慢动作' },
        { value: 'framestep', label: 'Frame-Step 逐帧' }
      ],
      (val) => {
        document.getElementById('timescale-box').classList.toggle('dimmed', val !== 'slowmo')
        persistSettingsPatch({ mode: val })
      }
    )

    createNwSelect('select-project', [{ value: '', label: '全部项目（通用）' }], (val) => {
      state.selectedProjectId = val
      persistSettingsPatch({ selectedProjectId: val || null })
      renderProjectsAndShots()
    })

    createNwSelect(
      'select-capture-backend',
      [
        { value: 'auto', label: '自动检测 (推荐)' },
        { value: 'd3d12', label: 'RenderDragon (DX12)' },
        { value: 'd3d11', label: 'RenderDragon (DX11)' },
        { value: 'opengl', label: 'OpenGL (网易旧版)' }
      ],
      (val) => persistSettingsPatch({ captureBackend: val })
    )

    createNwSelect(
      'select-capture-pipeline',
      [
        { value: 'pipe', label: '标准管道（全显卡兼容）' },
        { value: 'nvenc_zerocopy', label: '显存零拷贝直编（NVENC 极速）' }
      ],
      (val) => persistSettingsPatch({ capturePipeline: val })
    )

    createNwSelect(
      'select-warmup-duration',
      [
        { value: '1.5', label: '快速 1.5s' },
        { value: '2.5', label: '标准 2.5s' },
        { value: '4.5', label: '深度 4.5s' },
        { value: '8', label: '超大地图 8.0s' }
      ],
      (val) => persistSettingsPatch({ warmupDurationSec: Number(val) })
    )

    createNwSelect(
      'select-watchdog-ms',
      [
        { value: '1500', label: '1500ms (推荐)' },
        { value: '3000', label: '3000ms (重光影)' },
        { value: '5000', label: '5000ms (极限光影)' }
      ],
      (val) => persistSettingsPatch({ watchdogMs: Number(val) })
    )

    createNwSelect(
      'select-resolution',
      [
        { value: 'native', label: '匹配游戏窗口 (Native)' },
        { value: '1920x1080', label: '1920×1080 (1080p)' },
        { value: '2560x1440', label: '2560×1440 (2K)' },
        { value: '3840x2160', label: '3840×2160 (4K)' },
        { value: '1280x720', label: '1280×720 (720p)' }
      ],
      (val) => persistSettingsPatch({ resolution: val })
    )

    createNwSelect(
      'select-fps',
      [
        { value: '30', label: '30 FPS' },
        { value: '60', label: '60 FPS' },
        { value: '120', label: '120 FPS' }
      ],
      (val) => persistSettingsPatch({ fps: Number(val) })
    )

    createNwSelect(
      'select-codec',
      [
        { value: 'hevc_nvenc', label: 'HEVC NVENC (H.265)' },
        { value: 'h264_nvenc', label: 'H.264 NVENC' },
        { value: 'libx264', label: 'libx264 (CPU)' }
      ],
      (val) => persistSettingsPatch({ codec: val })
    )

    createNwSelect(
      'select-letterbox',
      [
        { value: '0', label: '无遮幅 (全画面)' },
        { value: '2.39', label: '2.39:1 电影宽银幕' },
        { value: '1.85', label: '1.85:1 院线遮幅' }
      ],
      (val) => persistSettingsPatch({ letterboxAspect: Number(val) })
    )

    createNwSelect(
      'select-kf-easing',
      [
        { value: 'smoothstep', label: 'smoothstep (平滑)' },
        { value: 'linear', label: 'linear (匀速)' },
        { value: 'easeInQuad', label: 'easeInQuad (缓入)' },
        { value: 'easeOutQuad', label: 'easeOutQuad (缓出)' },
        { value: 'easeInOutCubic', label: 'easeInOutCubic (电影级)' },
        { value: 'cubicBezier(0.25,0.1,0.25,1)', label: 'cubicBezier (标准贝塞尔)' },
        { value: 'cubicBezier(0.65,0,0.35,1)', label: 'cubicBezier (戏剧加速)' }
      ],
      (val) => drawEasingPreview(val)
    )

    createNwSelect('select-cue-type', [
      { value: 'time', label: 'time (时间)' },
      { value: 'weather', label: 'weather (天气)' },
      { value: 'command', label: 'command (指令)' },
      { value: 'fov', label: 'fov (镜头变焦)' },
      { value: 'camera_fx', label: 'camera_fx (特效)' },
      { value: 'event', label: 'event (事件)' },
      { value: 'scene_snapshot', label: 'scene_snapshot (快照)' },
      { value: 'scene_restore', label: 'scene_restore (恢复)' }
    ])

    createNwSelect(
      'select-shot-interp',
      [
        { value: 'catmull_rom', label: 'Catmull-Rom 样条' },
        { value: 'hermite', label: 'Cubic Hermite' },
        { value: 'linear', label: 'Linear 线性' }
      ],
      (val) => {
        if (!state.selectedShotId) return
        sendAction('shot:update', { shotId: state.selectedShotId, patch: { interpolation: val } })
      }
    )

    const switchSettingMap = {
      'set-hide-hud': 'hideHud',
      'set-hide-player': 'hidePlayer',
      'set-camera-shake': 'cameraShakeEnabled',
      'set-auto-anchor': 'autoAnchorPresets',
      'set-zero-drop': 'zeroDrop',
      'set-exact-frame-stop': 'exactFrameStop',
      'set-fast-stop': 'fastStop',
      'set-warmup-chunks': 'warmupChunks',
      'set-reset-scene': 'resetSceneBetweenTakes'
    }
    bindSwitches((swId, checked) => {
      if (swId === 'kf-lookat-enabled') {
        document.getElementById('kf-lookat-fields').classList.toggle('hidden', !checked)
      } else if (swId === 'sw-ortho-mode') {
        sendAction('director:setOrthographic', {
          instanceId: state.selectedInstanceId,
          enabled: checked,
          preset: 'isometric',
          fov: 30
        })
      } else if (switchSettingMap[swId]) {
        persistSettingsPatch({ [switchSettingMap[swId]]: checked })
      }
    })
  }

  function bindControls() {
    document.querySelectorAll('[data-left-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.leftTab
        document.querySelectorAll('[data-left-tab]').forEach((b) => b.classList.toggle('active', b.dataset.leftTab === tab))
        document.getElementById('left-tab-shots').classList.toggle('hidden', tab !== 'shots')
        document.getElementById('left-tab-settings').classList.toggle('hidden', tab !== 'settings')
      })
    })

    document.querySelectorAll('[data-right-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchRightTab(btn.dataset.rightTab))
    })

    document.querySelectorAll('[data-vp-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.viewportMode = btn.dataset.vpMode
        document.querySelectorAll('[data-vp-mode]').forEach((b) => b.classList.toggle('active', b.dataset.vpMode === state.viewportMode))
        const split = document.getElementById('viewport-split')
        split.className = `viewport-split mode-${state.viewportMode}`
        document.getElementById('pane-spline').classList.toggle('hidden', state.viewportMode === 'media')
        document.getElementById('pane-media').classList.toggle('hidden', state.viewportMode === 'spline')
        requestDrawAll()
      })
    })

    document.getElementById('btn-refresh-instances').addEventListener('click', () => {
      sendAction('studio:refresh', {})
      showToast('正在刷新实例与硬件状态...', 'info')
    })

    document.getElementById('timescale-slider').addEventListener('input', (e) => {
      const val = Number(e.target.value)
      state.settings.timeScale = val
      document.getElementById('timescale-label').textContent = `${val.toFixed(2)}x`
    })
    document.getElementById('timescale-slider').addEventListener('change', (e) => {
      const val = Number(e.target.value)
      persistSettingsPatch({ timeScale: val })
      if (state.selectedInstanceId) {
        sendAction('native:setTimeScale', { instanceId: state.selectedInstanceId, scale: val })
      }
    })

    // Auto-persist numeric & text inputs in Recording Settings with 300ms debounce so edits never reset
    const bindSettingInput = (elId, key, parseFn) => {
      const el = document.getElementById(elId)
      if (!el) return
      let timer = null
      const commit = () => {
        if (timer) { clearTimeout(timer); timer = null }
        const parsed = parseFn(el.value)
        if (parsed !== undefined) persistSettingsPatch({ [key]: parsed })
      }
      el.addEventListener('input', () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(commit, 300)
      })
      el.addEventListener('change', commit)
    }
    bindSettingInput('set-crf', 'crf', (v) => { const n = Number(v); return Number.isFinite(n) ? n : undefined })
    bindSettingInput('set-bitrate', 'bitrateKbps', (v) => { const n = Number(v); return Number.isFinite(n) ? n : undefined })
    bindSettingInput('set-ffmpeg-path', 'ffmpegPath', (v) => String(v || '').trim())

    document.getElementById('btn-preview-play').addEventListener('click', () => {
      if (!state.selectedShotId) return
      sendAction('director:preview', {
        instanceId: state.selectedInstanceId,
        shotId: state.selectedShotId,
        startAt: state.playhead
      })
      state.isLocalPlaying = true
      state.lastRafTs = 0
      requestAnimationFrame(stepLocalPlayback)
    })

    document.getElementById('btn-start-take').addEventListener('click', () => {
      if (!state.selectedShotId) return
      const overrides = collectSettingsForm()
      state.settings = { ...state.settings, ...overrides }
      sendAction('recording:startTake', {
        instanceId: state.selectedInstanceId,
        shotId: state.selectedShotId,
        overrides
      })
    })

    document.getElementById('btn-batch-render').addEventListener('click', () => {
      const shotIds = [...state.batchSelectedShotIds]
      if (shotIds.length === 0 && state.selectedShotId) shotIds.push(state.selectedShotId)
      if (shotIds.length === 0) { showToast('请先勾选至少一个镜头', 'error'); return }
      const overrides = collectSettingsForm()
      state.settings = { ...state.settings, ...overrides }
      sendAction('recording:startBatch', { instanceId: state.selectedInstanceId, shotIds, overrides })
    })

    document.getElementById('btn-stop').addEventListener('click', () => {
      state.isLocalPlaying = false
      sendAction('recording:stop', { instanceId: state.selectedInstanceId })
    })

    document.getElementById('btn-anchor-shot').addEventListener('click', () => {
      if (!state.selectedShotId) return
      state.splineView.autoFit = true
      sendAction('director:anchorShot', {
        instanceId: state.selectedInstanceId,
        shotId: state.selectedShotId
      })
    })

    document.getElementById('btn-warmup-shot').addEventListener('click', () => {
      if (!state.selectedShotId) return
      showToast('正在预热沿途区块与视锥...', 'info')
      sendAction('director:warmupShot', {
        instanceId: state.selectedInstanceId,
        shotId: state.selectedShotId,
        duration: Number(selectRegistry.get('select-warmup-duration')?.value || state.settings.warmupDurationSec || 2.5)
      })
    })

    const openDirHandler = () => sendAction('files:openTakesDir', {})
    document.getElementById('btn-open-takes-dir').addEventListener('click', openDirHandler)
    document.getElementById('btn-open-takes-dir-settings').addEventListener('click', openDirHandler)

    document.getElementById('btn-new-shot').addEventListener('click', () => {
      sendAction('shot:create', {
        name: `新镜头 #${state.shots.length + 1}`,
        projectId: state.selectedProjectId || null,
        keyframes: [
          { t: 0, pos: [0, 70, 12], rot: [8, 180, 0], fov: 70, easing: 'smoothstep', dwell: 0 },
          { t: 4, pos: [10, 73, 0], rot: [10, 90, 0], fov: 65, easing: 'smoothstep', dwell: 0 }
        ]
      })
    })

    document.getElementById('btn-create-dolly-zoom').addEventListener('click', () => {
      state.splineView.autoFit = true
      sendAction('director:createDollyZoom', {
        instanceId: state.selectedInstanceId,
        startFov: 95,
        endFov: 35,
        startDist: 10,
        duration: 4.0
      })
    })

    const updateLiveFovUi = (fov) => {
      const val = Math.round(clamp(Number(fov) || 70, 30, 110))
      document.getElementById('live-fov-slider').value = String(val)
      document.getElementById('live-fov-label').textContent = `${val}°`
      document.querySelectorAll('#fov-preset-chips .chip-btn').forEach((btn) => {
        btn.classList.toggle('active', Number(btn.dataset.fovPreset) === val)
      })
    }

    document.querySelectorAll('#fov-preset-chips .chip-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const fov = Number(btn.dataset.fovPreset) || 70
        updateLiveFovUi(fov)
        sendAction('director:setFov', { instanceId: state.selectedInstanceId, fov, duration: 0.35 })
      })
    })

    document.getElementById('live-fov-slider').addEventListener('input', (e) => {
      updateLiveFovUi(Number(e.target.value))
    })
    document.getElementById('live-fov-slider').addEventListener('change', (e) => {
      const fov = Number(e.target.value)
      sendAction('director:setFov', { instanceId: state.selectedInstanceId, fov, duration: 0 })
    })

    document.getElementById('btn-reset-fov').addEventListener('click', () => {
      updateLiveFovUi(70)
      sendAction('director:resetFov', { instanceId: state.selectedInstanceId })
    })

    document.getElementById('btn-ortho-iso').addEventListener('click', () => {
      setSwitch('sw-ortho-mode', true)
      updateLiveFovUi(30)
      sendAction('director:setOrthographic', {
        instanceId: state.selectedInstanceId,
        enabled: true,
        preset: 'isometric',
        fov: 30
      })
    })

    document.getElementById('btn-ortho-top').addEventListener('click', () => {
      setSwitch('sw-ortho-mode', true)
      updateLiveFovUi(30)
      sendAction('director:setOrthographic', {
        instanceId: state.selectedInstanceId,
        enabled: true,
        preset: 'topdown',
        fov: 30
      })
    })

    document.getElementById('btn-save-settings').addEventListener('click', () => {
      persistSettingsPatch(collectSettingsForm(), { silent: false })
    })

    document.getElementById('btn-capture-pose').addEventListener('click', () => {
      if (!state.selectedShotId) return
      sendAction('director:captureKeyframe', {
        instanceId: state.selectedInstanceId,
        shotId: state.selectedShotId,
        t: Number(state.playhead.toFixed(2))
      })
    })

    const addKfHandler = () => {
      const shot = getActiveShot()
      if (!shot) return
      const pose = evaluateShot(shot, state.playhead)
      const nextT = shot.keyframes.some((k) => Math.abs(k.t - state.playhead) < 0.05)
        ? Number((getShotDuration(shot) + 2).toFixed(2))
        : Number(state.playhead.toFixed(2))
      sendAction('keyframe:upsert', {
        shotId: shot.id,
        keyframe: {
          t: nextT,
          pos: pose.pos.map((n) => Number(n.toFixed(2))),
          rot: pose.rot.map((n) => Number(n.toFixed(1))),
          fov: Math.round(pose.fov),
          easing: 'smoothstep',
          dwell: 0
        }
      })
    }
    document.getElementById('btn-add-kf').addEventListener('click', addKfHandler)
    document.getElementById('btn-tl-add-kf').addEventListener('click', addKfHandler)

    document.getElementById('btn-apply-kf').addEventListener('click', () => {
      const shot = getActiveShot()
      if (!shot || !state.selectedKeyframeId) return
      const useLook = getSwitch('kf-lookat-enabled')
      sendAction('keyframe:upsert', {
        shotId: shot.id,
        keyframe: {
          id: state.selectedKeyframeId,
          t: Number(document.getElementById('kf-t').value),
          dwell: Number(document.getElementById('kf-dwell').value),
          fov: Number(document.getElementById('kf-fov').value),
          pos: [
            Number(document.getElementById('kf-x').value),
            Number(document.getElementById('kf-y').value),
            Number(document.getElementById('kf-z').value)
          ],
          rot: [
            Number(document.getElementById('kf-pitch').value),
            Number(document.getElementById('kf-yaw').value),
            Number(document.getElementById('kf-roll').value)
          ],
          easing: selectRegistry.get('select-kf-easing')?.value || 'smoothstep',
          lookAt: useLook
            ? [
                Number(document.getElementById('kf-lx').value),
                Number(document.getElementById('kf-ly').value),
                Number(document.getElementById('kf-lz').value)
              ]
            : null
        }
      })
      showToast('关键帧参数已更新', 'success')
    })

    document.getElementById('btn-seek-kf').addEventListener('click', () => {
      const t = Number(document.getElementById('kf-t').value) || 0
      state.playhead = t
      throttledSeekGame(t)
      requestDrawAll()
    })

    document.getElementById('btn-delete-kf').addEventListener('click', () => {
      if (!state.selectedShotId || !state.selectedKeyframeId) return
      sendAction('keyframe:delete', { shotId: state.selectedShotId, keyframeId: state.selectedKeyframeId })
    })

    const addCueHandler = () => {
      if (!state.selectedShotId) return
      switchRightTab('cue')
      sendAction('cue:upsert', {
        shotId: state.selectedShotId,
        cue: { t: Number(state.playhead.toFixed(2)), type: 'time', payload: { value: 1000 } }
      })
    }
    document.getElementById('btn-add-cue').addEventListener('click', addCueHandler)
    document.getElementById('btn-tl-add-cue').addEventListener('click', addCueHandler)

    document.getElementById('btn-apply-cue').addEventListener('click', () => {
      if (!state.selectedShotId || !state.selectedCueId) return
      let payload = {}
      try { payload = JSON.parse(document.getElementById('cue-payload').value || '{}') } catch {
        showToast('Cue Payload JSON 格式无效', 'error')
        return
      }
      sendAction('cue:upsert', {
        shotId: state.selectedShotId,
        cue: {
          id: state.selectedCueId,
          t: Number(document.getElementById('cue-t').value),
          type: selectRegistry.get('select-cue-type')?.value || 'time',
          payload
        }
      })
      showToast('Cue 事件已保存', 'success')
    })

    document.getElementById('btn-run-cue').addEventListener('click', () => {
      let payload = {}
      try { payload = JSON.parse(document.getElementById('cue-payload').value || '{}') } catch { return }
      sendAction('director:runCue', {
        instanceId: state.selectedInstanceId,
        cue: {
          t: Number(document.getElementById('cue-t').value),
          type: selectRegistry.get('select-cue-type')?.value || 'time',
          payload
        }
      })
    })

    document.getElementById('btn-delete-cue').addEventListener('click', () => {
      if (!state.selectedShotId || !state.selectedCueId) return
      sendAction('cue:delete', { shotId: state.selectedShotId, cueId: state.selectedCueId })
    })

    document.getElementById('btn-tl-start').addEventListener('click', () => {
      state.playhead = 0
      throttledSeekGame(0)
      requestDrawAll()
    })
    document.getElementById('btn-tl-play').addEventListener('click', () => {
      state.isLocalPlaying = !state.isLocalPlaying
      if (state.isLocalPlaying) {
        state.lastRafTs = 0
        requestAnimationFrame(stepLocalPlayback)
      }
    })
    document.getElementById('btn-tl-push').addEventListener('click', () => {
      if (!state.selectedShotId) return
      sendAction('director:loadShot', { instanceId: state.selectedInstanceId, shotId: state.selectedShotId })
    })
    document.getElementById('timeline-zoom').addEventListener('input', (e) => {
      state.timelineZoom = Number(e.target.value)
      requestDrawAll()
    })

    // JSON Import/Export modal
    const modal = document.getElementById('json-modal')
    const modalText = document.getElementById('json-modal-text')
    const closeModal = () => modal.classList.add('hidden')
    document.getElementById('btn-close-modal').addEventListener('click', closeModal)
    document.getElementById('btn-cancel-modal').addEventListener('click', closeModal)
    document.getElementById('btn-export-json').addEventListener('click', () => {
      const shot = getActiveShot()
      if (!shot) return
      document.getElementById('json-modal-title').textContent = `导出镜头 JSON · ${shot.name}`
      document.getElementById('btn-confirm-import').classList.add('hidden')
      modalText.value = JSON.stringify(shot, null, 2)
      modal.classList.remove('hidden')
    })
    document.getElementById('btn-import-json').addEventListener('click', () => {
      document.getElementById('json-modal-title').textContent = '导入镜头 JSON（支持单个对象或数组）'
      document.getElementById('btn-confirm-import').classList.remove('hidden')
      modalText.value = ''
      modal.classList.remove('hidden')
    })
    document.getElementById('btn-copy-json').addEventListener('click', () => {
      if (navigator.clipboard) navigator.clipboard.writeText(modalText.value).catch(() => {})
      showToast('已复制 JSON 到剪贴板', 'info')
    })
    document.getElementById('btn-confirm-import').addEventListener('click', () => {
      sendAction('shot:import', { jsonText: modalText.value, projectId: state.selectedProjectId || null })
      closeModal()
    })

    window.addEventListener('resize', requestDrawAll)
  }

  // 8. Receive Messages from Workbench Host & Plugin Worker
  function handleWorkerMessage(msg) {
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'cinema:state') {
      const p = msg.payload || {}
      const prevShotId = state.selectedShotId
      const prevShot = prevShotId ? state.shots.find((s) => s.id === prevShotId) : null
      const prevUpdatedAt = prevShot?.updatedAt || ''

      if (Array.isArray(p.shots)) state.shots = p.shots
      if (Array.isArray(p.takes)) state.takes = p.takes
      if (Array.isArray(p.projects)) state.projects = p.projects
      if (Array.isArray(p.instances)) state.instances = p.instances
      if (typeof p.takesDir === 'string') state.takesDir = p.takesDir
      if (p.settings) state.settings = { ...state.settings, ...p.settings }
      if (p.health) state.health = { ...state.health, ...p.health }
      if (p.job) state.job = { ...state.job, ...p.job }

      if (p.selectedShotId && state.shots.some((s) => s.id === p.selectedShotId)) {
        state.selectedShotId = p.selectedShotId
      } else if (!state.selectedShotId || !state.shots.some((s) => s.id === state.selectedShotId)) {
        state.selectedShotId = state.shots[0]?.id || null
      }

      const activeShot = getActiveShot()
      const shotSwitched = state.selectedShotId !== prevShotId
      const shotUpdated = Boolean(activeShot && activeShot.updatedAt && activeShot.updatedAt !== prevUpdatedAt)
      if (shotSwitched) {
        if (activeShot && state.selectedProjectId && activeShot.projectId && activeShot.projectId !== state.selectedProjectId) {
          state.selectedProjectId = ''
        }
        state.selectedKeyframeId = activeShot?.keyframes?.[0]?.id || null
        state.selectedCueId = activeShot?.cues?.[0]?.id || null
        state.playhead = 0
        state.splineView.autoFit = true
      } else if (shotUpdated && !state.draggingKfSplineId && !state.draggingTimeline) {
        if (!activeShot.keyframes.some((k) => k.id === state.selectedKeyframeId)) {
          state.selectedKeyframeId = activeShot.keyframes[0]?.id || null
        }
        if (!activeShot.cues.some((c) => c.id === state.selectedCueId)) {
          state.selectedCueId = activeShot.cues[0]?.id || null
        }
        if (p.autoFitSpline) state.splineView.autoFit = true
      }

      if (p.selectedTakeId) state.selectedTakeId = p.selectedTakeId
      if (typeof p.statusMessage === 'string' && p.statusMessage) setStatus(p.statusMessage)
      if (p.toast && p.toast.text) showToast(p.toast.text, p.toast.tone || 'info')
      renderTopBar()
      renderProjectsAndShots()
      renderSettingsForm()
      renderTakeGallery()
      renderInspectors()
      requestDrawAll()
      return
    }
    if (msg.type === 'cinema:status') {
      if (msg.payload?.message) setStatus(msg.payload.message)
      if (msg.payload?.job) {
        state.job = { ...state.job, ...msg.payload.job }
        renderTopBar()
      }
    }
  }

  window.addEventListener('message', (event) => {
    const data = event.data
    if (!data || typeof data !== 'object') return
    if (data.type === 'nw:theme') {
      applyTheme(data)
      return
    }
    if (data.type === 'nw:rpc-result' && typeof data.id === 'string') {
      const pending = pendingRpc.get(data.id)
      if (pending) {
        pendingRpc.delete(data.id)
        if (!data.ok && data.error) {
          setStatus(`操作失败 (${pending.action}): ${data.error}`)
          showToast(data.error, 'error')
        }
        pending.resolve(data)
      }
      if (data.ok && data.value && data.value.type === 'cinema:state') {
        handleWorkerMessage(data.value)
      }
      return
    }
    if (data.type === 'nw:event' && data.payload) {
      handleWorkerMessage(data.payload)
      return
    }
    if (data.type === 'nw:message' && data.payload) {
      handleWorkerMessage(data.payload)
      return
    }
    handleWorkerMessage(data)
  })

  initCustomControls()
  bindCanvasInteractions()
  bindControls()
  window.parent.postMessage({ type: 'nw:ready' }, '*')
  sendAction('studio:init', {})
  requestDrawAll()
})()
