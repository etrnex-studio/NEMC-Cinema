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

  function shortestAngleDeltaDeg(fromDeg, toDeg) {
    let d = (((toDeg - fromDeg + 180) % 360) + 360) % 360 - 180
    if (d === -180 && toDeg > fromDeg) d = 180
    return d
  }

  function lerpAngleDeg(fromDeg, toDeg, t) {
    return normalizeAngleDeg(fromDeg + shortestAngleDeltaDeg(fromDeg, toDeg) * t)
  }

  const numOr = (v, fb) => { const n = Number(v); return Number.isFinite(n) ? n : fb }
  const VALID_THUMB_RE = /^data:image\/(bmp|png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/i

  function stripThumbForRpc(kf) {
    if (!kf || typeof kf !== 'object') return kf
    const copy = { ...kf }
    delete copy.thumbDataUrl
    return copy
  }

  function solveCubicBezier(u, x1, y1, x2, y2) {
    const cx1 = clamp(numOr(x1, 0), 0, 1)
    const cy1 = numOr(y1, 0)
    const cx2 = clamp(numOr(x2, 1), 0, 1)
    const cy2 = numOr(y2, 1)
    if (u <= 0) return 0
    if (u >= 1) return 1
    const sx = (t) => 3 * (1 - t) * (1 - t) * t * cx1 + 3 * (1 - t) * t * t * cx2 + t * t * t
    const sy = (t) => 3 * (1 - t) * (1 - t) * t * cy1 + 3 * (1 - t) * t * t * cy2 + t * t * t
    const sdx = (t) => 3 * (1 - t) * (1 - t) * cx1 + 6 * (1 - t) * t * (cx2 - cx1) + 3 * t * t * (1 - cx2)
    let t = u
    for (let i = 0; i < 8; i++) {
      const err = sx(t) - u
      if (Math.abs(err) < 1e-6) return sy(t)
      const dx = sdx(t)
      if (Math.abs(dx) < 1e-6) break
      t = clamp(t - err / dx, 0, 1)
    }
    let lo = 0
    let hi = 1
    t = u
    for (let i = 0; i < 14; i++) {
      const x = sx(t)
      if (Math.abs(x - u) < 1e-6) break
      if (x < u) lo = t
      else hi = t
      t = 0.5 * (lo + hi)
    }
    return sy(t)
  }

  const EASING_PRESET_BEZIER = {
    linear: [0.25, 0.25, 0.75, 0.75],
    smoothstep: [0.42, 0.0, 0.58, 1.0],
    smootherstep: [0.45, 0.0, 0.55, 1.0],
    easeInSine: [0.12, 0.0, 0.39, 0.0],
    easeOutSine: [0.61, 1.0, 0.88, 1.0],
    easeInOutSine: [0.37, 0.0, 0.63, 1.0],
    easeInQuad: [0.11, 0.0, 0.5, 0.0],
    easeOutQuad: [0.5, 1.0, 0.89, 1.0],
    easeInOutQuad: [0.45, 0.0, 0.55, 1.0],
    easeInCubic: [0.32, 0.0, 0.67, 0.0],
    easeOutCubic: [0.33, 1.0, 0.68, 1.0],
    easeInOutCubic: [0.65, 0.0, 0.35, 1.0],
    easeInQuart: [0.5, 0.0, 0.75, 0.0],
    easeOutQuart: [0.25, 1.0, 0.5, 1.0],
    easeInOutQuart: [0.76, 0.0, 0.24, 1.0],
    easeInQuint: [0.64, 0.0, 0.78, 0.0],
    easeOutQuint: [0.22, 1.0, 0.36, 1.0],
    easeInOutQuint: [0.83, 0.0, 0.17, 1.0],
    easeInExpo: [0.7, 0.0, 0.84, 0.0],
    easeOutExpo: [0.16, 1.0, 0.3, 1.0],
    easeInOutExpo: [0.87, 0.0, 0.13, 1.0],
    easeInCirc: [0.55, 0.0, 1.0, 0.45],
    easeOutCirc: [0.0, 0.55, 0.45, 1.0],
    easeInOutCirc: [0.85, 0.0, 0.15, 1.0],
    easeInBack: [0.36, 0.0, 0.66, -0.56],
    easeOutBack: [0.34, 1.56, 0.64, 1.0],
    easeInOutBack: [0.68, -0.6, 0.32, 1.6]
  }

  const EASING_ALIAS_MAP = {
    linear: 'linear',
    step: 'step',
    hold: 'step',
    smoothstep: 'smoothstep',
    smootherstep: 'smootherstep',
    ease: 'easeInOutCubic',
    'ease-in': 'easeInCubic',
    'ease-out': 'easeOutCubic',
    'ease-in-out': 'easeInOutCubic',
    easein: 'easeInCubic',
    easeout: 'easeOutCubic',
    easeinout: 'easeInOutCubic',
    easeinsine: 'easeInSine',
    easeoutsine: 'easeOutSine',
    easeinoutsine: 'easeInOutSine',
    easeinquad: 'easeInQuad',
    easeoutquad: 'easeOutQuad',
    easeinoutquad: 'easeInOutQuad',
    easeincubic: 'easeInCubic',
    easeoutcubic: 'easeOutCubic',
    easeinoutcubic: 'easeInOutCubic',
    easeinquart: 'easeInQuart',
    easeoutquart: 'easeOutQuart',
    easeinoutquart: 'easeInOutQuart',
    easeinquint: 'easeInQuint',
    easeoutquint: 'easeOutQuint',
    easeinoutquint: 'easeInOutQuint',
    easeinexpo: 'easeInExpo',
    easeoutexpo: 'easeOutExpo',
    easeinoutexpo: 'easeInOutExpo',
    easeincirc: 'easeInCirc',
    easeoutcirc: 'easeOutCirc',
    easeinoutcirc: 'easeInOutCirc',
    easeinback: 'easeInBack',
    easeoutback: 'easeOutBack',
    easeinoutback: 'easeInOutBack'
  }

  function normalizeEasingName(easing) {
    const raw = String(easing || 'smoothstep').trim()
    const m = /^cubic-?bezier\(\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^)]+)\s*\)$/i.exec(raw)
    if (m) {
      const n = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
      if (n.every(Number.isFinite)) {
        return `cubicBezier(${clamp(n[0], 0, 1).toFixed(2)},${clamp(n[1], -1.5, 2.5).toFixed(2)},${clamp(n[2], 0, 1).toFixed(2)},${clamp(n[3], -1.5, 2.5).toFixed(2)})`
      }
    }
    const key = raw.toLowerCase().replace(/[\s_]+/g, '')
    return EASING_ALIAS_MAP[key] || EASING_ALIAS_MAP[raw.toLowerCase()] || 'smoothstep'
  }

  function parseCubicBezierParams(easing) {
    const str = String(easing || 'smoothstep').trim()
    const m = /^cubic-?bezier\(\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^)]+)\s*\)$/i.exec(str)
    if (m) {
      const vals = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
      if (vals.every(Number.isFinite)) {
        return [clamp(vals[0], 0, 1), clamp(vals[1], -1.2, 2.2), clamp(vals[2], 0, 1), clamp(vals[3], -1.2, 2.2)]
      }
    }
    const canon = normalizeEasingName(str)
    return EASING_PRESET_BEZIER[canon] ? [...EASING_PRESET_BEZIER[canon]] : [0.42, 0.0, 0.58, 1.0]
  }

  function applyEasing(u, easing) {
    const t = clamp(u, 0, 1)
    const str = String(easing || 'smoothstep').trim()
    const m = /^cubic-?bezier\(\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^)]+)\s*\)$/i.exec(str)
    if (m) return solveCubicBezier(t, Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]))
    const canon = normalizeEasingName(str)
    const c1 = 1.70158
    const c2 = c1 * 1.525
    const c3 = c1 + 1
    switch (canon) {
      case 'linear': return t
      case 'step': return t < 1 ? 0 : 1
      case 'smootherstep': return t * t * t * (t * (t * 6 - 15) + 10)
      case 'easeInSine': return 1 - Math.cos((t * Math.PI) / 2)
      case 'easeOutSine': return Math.sin((t * Math.PI) / 2)
      case 'easeInOutSine': return -(Math.cos(Math.PI * t) - 1) / 2
      case 'easeInQuad': return t * t
      case 'easeOutQuad': return 1 - (1 - t) * (1 - t)
      case 'easeInOutQuad': return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
      case 'easeInCubic': return t * t * t
      case 'easeOutCubic': return 1 - Math.pow(1 - t, 3)
      case 'easeInOutCubic': return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
      case 'easeInQuart': return t * t * t * t
      case 'easeOutQuart': return 1 - Math.pow(1 - t, 4)
      case 'easeInOutQuart': return t < 0.5 ? 8 * t * t * t * t : 1 - Math.pow(-2 * t + 2, 4) / 2
      case 'easeInQuint': return t * t * t * t * t
      case 'easeOutQuint': return 1 - Math.pow(1 - t, 5)
      case 'easeInOutQuint': return t < 0.5 ? 16 * Math.pow(t, 5) : 1 - Math.pow(-2 * t + 2, 5) / 2
      case 'easeInExpo': return t === 0 ? 0 : Math.pow(2, 10 * t - 10)
      case 'easeOutExpo': return t === 1 ? 1 : 1 - Math.pow(2, -10 * t)
      case 'easeInOutExpo':
        if (t === 0 || t === 1) return t
        return t < 0.5 ? Math.pow(2, 20 * t - 10) / 2 : (2 - Math.pow(2, -20 * t + 10)) / 2
      case 'easeInCirc': return 1 - Math.sqrt(Math.max(0, 1 - t * t))
      case 'easeOutCirc': return Math.sqrt(Math.max(0, 1 - Math.pow(t - 1, 2)))
      case 'easeInOutCirc':
        return t < 0.5
          ? (1 - Math.sqrt(Math.max(0, 1 - Math.pow(2 * t, 2)))) / 2
          : (Math.sqrt(Math.max(0, 1 - Math.pow(-2 * t + 2, 2))) + 1) / 2
      case 'easeInBack': return c3 * t * t * t - c1 * t * t
      case 'easeOutBack': return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2)
      case 'easeInOutBack':
        return t < 0.5
          ? (Math.pow(2 * t, 2) * ((c2 + 1) * 2 * t - c2)) / 2
          : (Math.pow(2 * t - 2, 2) * ((c2 + 1) * (t * 2 - 2) + c2) + 2) / 2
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
    if (maxT <= 0 && Number.isFinite(shot.duration) && shot.duration > 0) maxT = shot.duration
    return maxT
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
    let u = applyEasing(rawU, k1.easing)
    const p1 = k1.pos
    const p2 = k2.pos
    const p0 = idx > 0 ? kfs[idx - 1].pos : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1], 2 * p1[2] - p2[2]]
    const p3 = idx + 2 <= last ? kfs[idx + 2].pos : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1], 2 * p2[2] - p1[2]]
    const sampleSegPos = (su) => {
      if (shot.interpolation === 'linear') return vecLerp(p1, p2, su)
      if (shot.interpolation === 'hermite') return hermite3(p0, p1, p2, p3, su)
      return catmullRom3(p0, p1, p2, p3, su)
    }
    if (shot.constantSpeed && shot.interpolation !== 'linear' && u > 0 && u < 1) {
      const N = 24
      const cum = [0]
      let prev = sampleSegPos(0)
      let total = 0
      for (let i = 1; i <= N; i++) {
        const cur = sampleSegPos(i / N)
        total += vecDist(prev, cur)
        cum.push(total)
        prev = cur
      }
      if (total > 1e-6) {
        const targetLen = clamp(u, 0, 1) * total
        let lo = 0
        let hi = N
        while (lo + 1 < hi) {
          const mid = (lo + hi) >> 1
          if (cum[mid] < targetLen) lo = mid
          else hi = mid
        }
        const segLen = Math.max(cum[hi] - cum[lo], 1e-9)
        const frac = (targetLen - cum[lo]) / segLen
        u = (lo + frac) / N
      }
    }
    const pos = sampleSegPos(u)
    const interpScalar = (s0, s1, s2, s3) => {
      if (shot.interpolation === 'linear') return lerp(s1, s2, u)
      const t2 = u * u
      const t3 = t2 * u
      const h00 = 2 * t3 - 3 * t2 + 1
      const h10 = t3 - 2 * t2 + u
      const h01 = -2 * t3 + 3 * t2
      const h11 = t3 - t2
      return h00 * s1 + h10 * 0.5 * (s2 - s0) + h01 * s2 + h11 * 0.5 * (s3 - s1)
    }
    const f0 = idx > 0 ? kfs[idx - 1].fov : 2 * k1.fov - k2.fov
    const f3 = idx + 2 <= last ? kfs[idx + 2].fov : 2 * k2.fov - k1.fov
    const fov = clamp(interpScalar(f0, k1.fov, k2.fov, f3), 30, 110)

    const r0 = idx > 0 ? kfs[idx - 1].rot[2] : 2 * k1.rot[2] - k2.rot[2]
    const r3 = idx + 2 <= last ? kfs[idx + 2].rot[2] : 2 * k2.rot[2] - k1.rot[2]
    const roll = interpScalar(r0, k1.rot[2], k2.rot[2], r3)

    let rot
    if (k1.lookAt && k2.lookAt) {
      const la1 = k1.lookAt
      const la2 = k2.lookAt
      const la0 = idx > 0 && kfs[idx - 1].lookAt ? kfs[idx - 1].lookAt : [2 * la1[0] - la2[0], 2 * la1[1] - la2[1], 2 * la1[2] - la2[2]]
      const la3 = idx + 2 <= last && kfs[idx + 2].lookAt ? kfs[idx + 2].lookAt : [2 * la2[0] - la1[0], 2 * la2[1] - la1[1], 2 * la2[2] - la1[2]]
      const target =
        shot.interpolation === 'linear'
          ? vecLerp(la1, la2, u)
          : shot.interpolation === 'hermite'
            ? hermite3(la0, la1, la2, la3, u)
            : catmullRom3(la0, la1, la2, la3, u)
      rot = computeLookAtRot(pos, target, roll)
    } else if (k1.lookAt) {
      const tr = computeLookAtRot(pos, k1.lookAt, roll)
      rot = [clamp(lerp(tr[0], k2.rot[0], u), -90, 90), lerpAngleDeg(tr[1], k2.rot[1], u), roll]
    } else if (k2.lookAt) {
      const tr = computeLookAtRot(pos, k2.lookAt, roll)
      rot = [clamp(lerp(k1.rot[0], tr[0], u), -90, 90), lerpAngleDeg(k1.rot[1], tr[1], u), roll]
    } else {
      const pit0 = idx > 0 ? kfs[idx - 1].rot[0] : 2 * k1.rot[0] - k2.rot[0]
      const pit3 = idx + 2 <= last ? kfs[idx + 2].rot[0] : 2 * k2.rot[0] - k1.rot[0]
      const pitch = clamp(interpScalar(pit0, k1.rot[0], k2.rot[0], pit3), -90, 90)
      const y1 = k1.rot[1]
      const y2 = y1 + shortestAngleDeltaDeg(y1, k2.rot[1])
      const y0 = idx > 0 ? y1 + shortestAngleDeltaDeg(y1, kfs[idx - 1].rot[1]) : 2 * y1 - y2
      const y3 = idx + 2 <= last ? y2 + shortestAngleDeltaDeg(y2, kfs[idx + 2].rot[1]) : 2 * y2 - y1
      const yaw = normalizeAngleDeg(interpScalar(y0, y1, y2, y3))
      rot = [pitch, yaw, roll]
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
        if (match) {
          labelEl.textContent = match.label
        } else if (inst.value) {
          labelEl.textContent = inst.value
        } else {
          labelEl.textContent = root.dataset.placeholder || '--'
        }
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
  const GROUP_COLORS = ['#5b9bff', '#6cc349', '#e3a93d', '#b892ff', '#f0716a', '#38bdf8', '#f472b6', '#fb923c']

  const state = {
    shots: [],
    groups: [],
    takes: [],
    projects: [],
    instances: [],
    takesDir: '',
    shotSearch: '',
    collapsedGroupIds: new Set(),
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
      followPlayer: true,
      zeroDrop: true,
      exactFrameStop: true,
      watchdogMs: 1500,
      autoAnchorPresets: true,
      resetSceneBetweenTakes: true,
      autoFocusOnPreview: true,
      previewLeadInSec: 0.15,
      show3dPath: false,
      showGuides: false,
      exportMetaSidecar: true,
      grabKeyframeThumbs: true,
      ffmpegPath: '',
      recordAudio: true,
      audioProcessOnly: true,
      audioExportMode: 'both',
      bgmPath: '',
      bgmGainDb: -6,
      exportCleanPlate: true
    },
    selectedProjectId: '',
    selectedInstanceId: '',
    selectedShotId: null,
    selectedKeyframeId: null,
    selectedCueId: null,
    selectedOverlayId: null,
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
    localRafId: null,
    previewSync: null,
    lastRafTs: 0,
    easingDirty: false,
    timelineZoom: 90,
    timelineScrollSec: 0,
    viewportMode: 'split',
    splineView: { plane: 'xz', panU: 0, panV: 0, zoom: 7.5, autoFit: true },
    spline3dView: { yaw: -38, pitch: 28, zoom: 1.0, target: [0, 68, 0], radius: 12, groundY: 67, autoFit: true },
    spline3dHitPoints: [],
    spline3dCamera: null,
    spline2dHover: null,
    spline3dHover: null,
    dragging2d: null,
    dragging3d: null,
    draggingBezierHandle: null,
    activeBezierPts: null,
    panningSpline: null,
    orbit3dDrag: null,
    pan3dDrag: null,
    draggingTimeline: null,
    panningTimeline: null,
    deferredShotsUpdate: null
  }

  let seekThrottleTimer = null
  let lastSeekSentAt = 0
  let rpcSeq = 0
  const pendingRpc = new Map()
  const LONG_RPC_ACTIONS = new Set(['recording:startTake', 'recording:startBatch', 'director:warmupShot', 'group:previewSequence'])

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
      followPlayer: getSwitch('set-follow-player'),
      cameraShakeEnabled: getSwitch('set-camera-shake'),
      autoAnchorPresets: getSwitch('set-auto-anchor'),
      zeroDrop: getSwitch('set-zero-drop'),
      exactFrameStop: getSwitch('set-exact-frame-stop'),
      watchdogMs: Number(selectRegistry.get('select-watchdog-ms')?.value || state.settings.watchdogMs || 1500),
      warmupChunks: getSwitch('set-warmup-chunks'),
      warmupDurationSec: Number(selectRegistry.get('select-warmup-duration')?.value || state.settings.warmupDurationSec || 2.5),
      resetSceneBetweenTakes: getSwitch('set-reset-scene'),
      autoFocusOnPreview: getSwitch('set-auto-focus'),
      previewLeadInSec: Number(selectRegistry.get('select-preview-lead-in')?.value ?? state.settings.previewLeadInSec ?? 0.15),
      exportMetaSidecar: getSwitch('set-export-meta'),
      grabKeyframeThumbs: getSwitch('set-grab-thumbs'),
      outputDir: (document.getElementById('set-output-dir')?.value ?? state.settings.outputDir ?? '').trim(),
      ffmpegPath: (document.getElementById('set-ffmpeg-path')?.value ?? state.settings.ffmpegPath ?? '').trim(),
      recordAudio: getSwitch('set-record-audio'),
      audioProcessOnly: getSwitch('set-audio-process-only'),
      audioExportMode: selectRegistry.get('select-audio-export-mode')?.value || state.settings.audioExportMode || 'both',
      bgmPath: (document.getElementById('set-bgm-path')?.value ?? state.settings.bgmPath ?? '').trim(),
      bgmGainDb: Number.isFinite(Number(document.getElementById('set-bgm-gain')?.value))
        ? Number(document.getElementById('set-bgm-gain').value)
        : (state.settings.bgmGainDb ?? -6),
      exportCleanPlate: getSwitch('set-export-clean-plate')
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

    document.getElementById('btn-toggle-3d-path')?.classList.toggle('active-toggle', Boolean(state.settings.show3dPath))
    document.getElementById('btn-toggle-guides')?.classList.toggle('active-toggle', Boolean(state.settings.showGuides))
  }

  let inputModalHandler = null
  let inputModalColor = GROUP_COLORS[0]

  function openInputModal({ title, label, value = '', showColors = false, color = GROUP_COLORS[0], onConfirm }) {
    const modal = document.getElementById('input-modal')
    const field = document.getElementById('input-modal-field')
    const colorsEl = document.getElementById('input-modal-colors')
    document.getElementById('input-modal-title').textContent = title || '输入'
    document.getElementById('input-modal-label').textContent = label || '名称'
    field.value = value
    inputModalColor = color || GROUP_COLORS[0]
    inputModalHandler = onConfirm

    colorsEl.textContent = ''
    colorsEl.classList.toggle('hidden', !showColors)
    if (showColors) {
      for (const hex of GROUP_COLORS) {
        const sw = document.createElement('button')
        sw.type = 'button'
        sw.className = `color-swatch${hex === inputModalColor ? ' selected' : ''}`
        sw.style.background = hex
        sw.title = hex
        sw.addEventListener('click', () => {
          inputModalColor = hex
          colorsEl.querySelectorAll('.color-swatch').forEach((b) => b.classList.toggle('selected', b === sw))
        })
        colorsEl.appendChild(sw)
      }
    }
    modal.classList.remove('hidden')
    setTimeout(() => {
      field.focus()
      field.select()
    }, 20)
  }

  function closeInputModal() {
    document.getElementById('input-modal')?.classList.add('hidden')
    inputModalHandler = null
  }

  function buildShotCard(shot) {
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
    const constBadge = shot.constantSpeed ? ' · 匀速' : ''
    leftMeta.textContent = `${shot.keyframes?.length || 0} 帧 · ${shot.cues?.length || 0} Cue${shot.anchoredTo ? ' · 已锚定' : ''}${constBadge}`
    const rightMeta = document.createElement('span')
    rightMeta.className = 'mono'
    rightMeta.textContent = `${dur.toFixed(1)}s`
    meta.append(leftMeta, rightMeta)

    card.append(top, meta)
    card.addEventListener('click', () => selectShot(shot.id, true, true))
    return card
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
    const q = state.shotSearch.trim().toLowerCase()
    const visibleShots = state.shots.filter((s) => {
      if (state.selectedProjectId && s.projectId && s.projectId !== state.selectedProjectId) return false
      if (!q) return true
      const hay = `${s.name || ''} ${s.description || ''} ${(s.tags || []).join(' ')}`.toLowerCase()
      return hay.includes(q)
    })

    if (visibleShots.length > 0 && (!state.selectedShotId || !visibleShots.some((s) => s.id === state.selectedShotId))) {
      selectShot(visibleShots[0].id, false, true)
    }

    const visibleGroups = state.groups.filter(
      (g) => !state.selectedProjectId || !g.projectId || g.projectId === state.selectedProjectId
    )
    const groupIds = new Set(visibleGroups.map((g) => g.id))

    if (visibleGroups.length === 0) {
      for (const shot of visibleShots) {
        listEl.appendChild(buildShotCard(shot))
      }
    } else {
      for (const grp of visibleGroups) {
        const grpShots = visibleShots
          .filter((s) => s.groupId === grp.id)
          .sort((a, b) => (a.order || 0) - (b.order || 0))
        if (q && grpShots.length === 0) continue

        const block = document.createElement('div')
        block.className = 'group-block'
        const isCollapsed = state.collapsedGroupIds.has(grp.id)

        const header = document.createElement('div')
        header.className = 'group-header'
        const caret = document.createElement('span')
        caret.className = 'group-caret'
        caret.textContent = isCollapsed ? '▸' : '▾'
        const dot = document.createElement('span')
        dot.className = 'group-dot'
        dot.style.background = grp.color || '#5b9bff'
        const gname = document.createElement('span')
        gname.className = 'group-name'
        gname.textContent = grp.name
        const gcnt = document.createElement('span')
        gcnt.className = 'group-count'
        gcnt.textContent = String(grpShots.length)

        const gActs = document.createElement('div')
        gActs.className = 'group-actions'

        const playSeqBtn = document.createElement('button')
        playSeqBtn.className = 'icon-btn'
        playSeqBtn.title = '顺序预览整组镜头'
        playSeqBtn.textContent = '▶'
        playSeqBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          sendAction('group:previewSequence', { instanceId: state.selectedInstanceId, groupId: grp.id })
        })

        const recGrpBtn = document.createElement('button')
        recGrpBtn.className = 'icon-btn'
        recGrpBtn.title = '批量渲染整组到独立子目录'
        recGrpBtn.textContent = '●'
        recGrpBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          const overrides = collectSettingsForm()
          state.settings = { ...state.settings, ...overrides }
          sendAction('recording:startBatch', { instanceId: state.selectedInstanceId, groupId: grp.id, overrides })
        })

        const editGrpBtn = document.createElement('button')
        editGrpBtn.className = 'icon-btn'
        editGrpBtn.title = '重命名/改色'
        editGrpBtn.textContent = '✎'
        editGrpBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          openInputModal({
            title: '编辑镜头分组',
            label: '分组名称',
            value: grp.name,
            showColors: true,
            color: grp.color || '#5b9bff',
            onConfirm: (nameVal, colorVal) => {
              if (!nameVal) return
              sendAction('group:update', { groupId: grp.id, patch: { name: nameVal, color: colorVal } })
            }
          })
        })

        const delGrpBtn = document.createElement('button')
        delGrpBtn.className = 'icon-btn danger'
        delGrpBtn.title = '删除分组（镜头保留在未分组）'
        delGrpBtn.textContent = '✕'
        delGrpBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          sendAction('group:delete', { groupId: grp.id })
        })

        gActs.append(playSeqBtn, recGrpBtn, editGrpBtn, delGrpBtn)
        header.append(caret, dot, gname, gcnt, gActs)
        header.addEventListener('click', () => {
          if (state.collapsedGroupIds.has(grp.id)) state.collapsedGroupIds.delete(grp.id)
          else state.collapsedGroupIds.add(grp.id)
          renderProjectsAndShots()
        })

        block.appendChild(header)
        if (!isCollapsed && grpShots.length > 0) {
          const shotsWrap = document.createElement('div')
          shotsWrap.className = 'group-shots'
          for (const shot of grpShots) shotsWrap.appendChild(buildShotCard(shot))
          block.appendChild(shotsWrap)
        }
        listEl.appendChild(block)
      }

      const ungrouped = visibleShots.filter((s) => !s.groupId || !groupIds.has(s.groupId))
      if (ungrouped.length > 0) {
        const block = document.createElement('div')
        block.className = 'group-block'
        const isCollapsed = state.collapsedGroupIds.has('__ungrouped__')
        const header = document.createElement('div')
        header.className = 'group-header'
        const caret = document.createElement('span')
        caret.className = 'group-caret'
        caret.textContent = isCollapsed ? '▸' : '▾'
        const gname = document.createElement('span')
        gname.className = 'group-name'
        gname.textContent = '未分组镜头'
        const gcnt = document.createElement('span')
        gcnt.className = 'group-count'
        gcnt.textContent = String(ungrouped.length)
        header.append(caret, gname, gcnt)
        header.addEventListener('click', () => {
          if (state.collapsedGroupIds.has('__ungrouped__')) state.collapsedGroupIds.delete('__ungrouped__')
          else state.collapsedGroupIds.add('__ungrouped__')
          renderProjectsAndShots()
        })
        block.appendChild(header)
        if (!isCollapsed) {
          const shotsWrap = document.createElement('div')
          shotsWrap.className = 'group-shots'
          for (const shot of ungrouped) shotsWrap.appendChild(buildShotCard(shot))
          block.appendChild(shotsWrap)
        }
        listEl.appendChild(block)
      }
    }

    const activeShot = getActiveShot()
    document.getElementById('active-shot-title').textContent = activeShot ? activeShot.name : '未选择镜头'
    document.getElementById('active-shot-stats').textContent = activeShot
      ? `${activeShot.keyframes.length} 帧 · ${activeShot.cues.length} Cue · ${getShotDuration(activeShot).toFixed(2)}s`
      : '0 帧 · 0.0s'
    const durMeta = document.getElementById('shot-meta-dur')
    if (durMeta) durMeta.textContent = activeShot ? `${getShotDuration(activeShot).toFixed(2)}s` : '0.0s'
    if (activeShot) {
      selectRegistry.get('select-shot-interp')?.setValue(activeShot.interpolation || 'catmull_rom')
      setSwitch('sw-constant-speed', Boolean(activeShot.constantSpeed))
    }
    const shotGrpSel = selectRegistry.get('select-shot-group')
    if (shotGrpSel) {
      shotGrpSel.setOptions([
        { value: '', label: '未分组' },
        ...state.groups.map((g) => ({ value: g.id, label: g.name }))
      ])
      shotGrpSel.setValue(activeShot?.groupId || '')
      shotGrpSel.setDisabled(!activeShot)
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
    setSwitch('set-follow-player', state.settings.followPlayer !== false)
    setSwitch('set-camera-shake', Boolean(state.settings.cameraShakeEnabled))
    setSwitch('set-auto-anchor', state.settings.autoAnchorPresets !== false)
    setSwitch('set-zero-drop', state.settings.zeroDrop !== false)
    setSwitch('set-exact-frame-stop', state.settings.exactFrameStop !== false)
    setSwitch('set-fast-stop', state.settings.fastStop !== false)
    setSwitch('set-warmup-chunks', state.settings.warmupChunks !== false)
    setSwitch('set-reset-scene', Boolean(state.settings.resetSceneBetweenTakes))
    setSwitch('set-auto-focus', state.settings.autoFocusOnPreview !== false)
    selectRegistry.get('select-preview-lead-in')?.setValue(String(state.settings.previewLeadInSec ?? 0.15))
    setSwitch('set-export-meta', state.settings.exportMetaSidecar !== false)
    setSwitch('set-grab-thumbs', state.settings.grabKeyframeThumbs !== false)
    setSwitch('set-record-audio', state.settings.recordAudio !== false)
    setSwitch('set-audio-process-only', state.settings.audioProcessOnly !== false)
    selectRegistry.get('select-audio-export-mode')?.setValue(state.settings.audioExportMode || 'both')
    setInputValueSafe('set-bgm-path', state.settings.bgmPath || '')
    setInputValueSafe('set-bgm-gain', String(state.settings.bgmGainDb ?? -6))
    setSwitch('set-export-clean-plate', state.settings.exportCleanPlate !== false)
    setSwitch('sw-ortho-mode', state.settings.projection === 'ortho_telephoto')
    setInputValueSafe('set-output-dir', state.settings.outputDir || state.takesDir || '')
    setInputValueSafe('set-ffmpeg-path', state.settings.ffmpegPath || '')
    document.getElementById('takes-dir-path').textContent = `交付结构：<输出目录>/[分组]/<镜头_时间>/（含主片、Clean Plate、stems 与 take.manifest.json）`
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
      const avTag = `${take.audioMode ? ' · 含音轨' : ''}${Number(take.overlaysApplied) > 0 ? ` · 叠层×${take.overlaysApplied}` : ''}`
      sub.textContent = `${take.resolution} · ${take.fps}fps · ${take.codec}${pipeTag}${gapTag}${avTag} · ${Number(take.durationSec || 0).toFixed(1)}s · ${mb}${wdSuffix}`
      info.append(title, sub)

      const actions = document.createElement('div')
      actions.className = 'take-actions'

      if (take.cleanPlatePath) {
        const cleanBtn = document.createElement('button')
        cleanBtn.className = 'chip-btn'
        cleanBtn.title = '在文件夹中定位无叠层 Clean Plate 纯净底片'
        cleanBtn.textContent = 'Clean'
        cleanBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          sendAction('files:revealTake', { takeId: take.id, target: 'clean' })
        })
        actions.appendChild(cleanBtn)
      }

      if (take.stemsDir) {
        const stemsBtn = document.createElement('button')
        stemsBtn.className = 'chip-btn'
        stemsBtn.title = '打开可分离音视频分轨目录 (stems/)'
        stemsBtn.textContent = 'Stems'
        stemsBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          sendAction('files:revealTake', { takeId: take.id, target: 'stems' })
        })
        actions.appendChild(stemsBtn)
      }

      const folderBtn = document.createElement('button')
      folderBtn.className = 'icon-btn'
      folderBtn.title = '打开该 Take 统一交付文件夹'
      folderBtn.textContent = '▤'
      folderBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        sendAction('files:revealTake', { takeId: take.id, target: 'folder' })
      })

      const revealBtn = document.createElement('button')
      revealBtn.className = 'icon-btn'
      revealBtn.title = '在资源管理器中定位主成片 MP4'
      revealBtn.textContent = '↗'
      revealBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        sendAction('files:revealTake', { takeId: take.id, target: 'master' })
      })

      const copyBtn = document.createElement('button')
      copyBtn.className = 'icon-btn'
      copyBtn.title = '复制主成片文件路径'
      copyBtn.textContent = '⧉'
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        const copyTarget = take.exportMasterPath || take.outputPath
        if (copyTarget && navigator.clipboard) {
          navigator.clipboard.writeText(copyTarget).catch(() => {})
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

      actions.append(folderBtn, revealBtn, copyBtn, delBtn)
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

    const thumbWrap = document.getElementById('kf-thumb-wrap')
    const thumbImg = document.getElementById('kf-thumb-img')
    if (kf) {
      if (thumbWrap && thumbImg) {
        if (typeof kf.thumbDataUrl === 'string' && VALID_THUMB_RE.test(kf.thumbDataUrl)) {
          thumbImg.src = kf.thumbDataUrl
          thumbWrap.classList.remove('hidden')
        } else {
          thumbImg.removeAttribute('src')
          thumbWrap.classList.add('hidden')
        }
      }
      setInputValueSafe('kf-t', Number(kf.t).toFixed(2))
      setInputValueSafe('kf-dwell', Number(kf.dwell || 0).toFixed(2))
      setInputValueSafe('kf-fov', String(Math.round(kf.fov ?? 70)))
      setInputValueSafe('kf-x', Number(kf.pos[0]).toFixed(2))
      setInputValueSafe('kf-y', Number(kf.pos[1]).toFixed(2))
      setInputValueSafe('kf-z', Number(kf.pos[2]).toFixed(2))
      setInputValueSafe('kf-pitch', Number(kf.rot[0]).toFixed(1))
      setInputValueSafe('kf-yaw', Number(kf.rot[1]).toFixed(1))
      setInputValueSafe('kf-roll', Number(kf.rot[2]).toFixed(1))
      const hasLook = Array.isArray(kf.lookAt) && kf.lookAt.length === 3
      setSwitch('kf-lookat-enabled', hasLook)
      setInputValueSafe('kf-lx', hasLook ? Number(kf.lookAt[0]).toFixed(2) : '0')
      setInputValueSafe('kf-ly', hasLook ? Number(kf.lookAt[1]).toFixed(2) : '68')
      setInputValueSafe('kf-lz', hasLook ? Number(kf.lookAt[2]).toFixed(2) : '0')
      document.getElementById('kf-lookat-fields').classList.toggle('hidden', !hasLook)
      if (!state.easingDirty && !state.draggingBezierHandle) {
        const easingVal = normalizeEasingName(kf.easing || 'smoothstep')
        selectRegistry.get('select-kf-easing')?.setValue(easingVal)
        state.activeBezierPts = parseCubicBezierParams(easingVal)
        drawEasingPreview(easingVal)
      }
    } else {
      if (thumbWrap) thumbWrap.classList.add('hidden')
      state.easingDirty = false
      state.activeBezierPts = [0.42, 0, 0.58, 1]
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

    // Overlay inspector & list
    const overlays = shot?.overlays || []
    const ov = overlays.find((o) => o.id === state.selectedOverlayId) || overlays[0] || null
    if (ov && state.selectedOverlayId !== ov.id) state.selectedOverlayId = ov.id
    const ovIdEl = document.getElementById('ov-id-label')
    if (ovIdEl) ovIdEl.textContent = ov ? ov.id : '--'
    const disableOv = !ov
    for (const id of ['ov-title', 'ov-subtitle', 'ov-in', 'ov-out', 'ov-badge', 'ov-accent', 'ov-jsonui-dir', 'ov-jsonui-screen', 'ov-jsonui-isolate', 'ov-image-path']) {
      const el = document.getElementById(id)
      if (el) el.disabled = disableOv
    }
    const ovType = ov?.type || 'html'
    selectRegistry.get('select-ov-type')?.setValue(ovType)
    selectRegistry.get('select-ov-template')?.setValue(ov?.source?.template || 'lower_third')
    selectRegistry.get('select-ov-template')?.setDisabled(disableOv || ovType !== 'html')
    setInputValueSafe('ov-title', ov ? (ov.source?.title || ov.name || '') : '')
    setInputValueSafe('ov-subtitle', ov ? (ov.source?.subtitle || '') : '')
    setInputValueSafe('ov-in', ov ? Number(ov.inT ?? 0).toFixed(2) : '0.00')
    setInputValueSafe('ov-out', ov ? Number(ov.outT ?? 3).toFixed(2) : '3.00')
    setInputValueSafe('ov-badge', ov ? (ov.source?.badge || '') : '')
    setInputValueSafe('ov-accent', ov ? (ov.source?.accentColor || '#5b9bff') : '#5b9bff')
    setInputValueSafe('ov-jsonui-dir', ov ? (ov.source?.jsonUiDir || '') : '')
    setInputValueSafe('ov-jsonui-screen', ov ? (ov.source?.screenName || '') : '')
    setInputValueSafe('ov-jsonui-isolate', ov ? (ov.source?.isolateNodePath || '') : '')
    setInputValueSafe('ov-image-path', ov ? (ov.source?.filePath || '') : '')
    document.getElementById('ov-jsonui-fields')?.classList.toggle('hidden', ovType !== 'jsonui')
    document.getElementById('ov-image-fields')?.classList.toggle('hidden', ovType !== 'image')

    const ovListEl = document.getElementById('overlay-list')
    if (ovListEl) {
      ovListEl.textContent = ''
      for (const o of overlays) {
        const item = document.createElement('div')
        item.className = `shot-item${o.id === state.selectedOverlayId ? ' selected' : ''}`
        const top = document.createElement('div')
        top.className = 'shot-item-top'
        const badge = document.createElement('span')
        badge.className = 'pill info plain'
        badge.textContent = o.type === 'jsonui' ? 'JSON-UI' : o.type === 'image' ? 'IMG' : (o.source?.template || 'HTML')
        const tSpan = document.createElement('span')
        tSpan.className = 'mono'
        tSpan.textContent = `${Number(o.inT).toFixed(1)}–${Number(o.outT).toFixed(1)}s`
        top.append(badge, tSpan)
        const pTxt = document.createElement('div')
        pTxt.className = 'take-sub'
        pTxt.textContent = o.source?.title || o.name || o.id
        item.append(top, pTxt)
        item.addEventListener('click', () => {
          state.selectedOverlayId = o.id
          renderInspectors()
          requestDrawAll()
        })
        ovListEl.appendChild(item)
      }
    }
  }

  function selectShot(shotId, resetFit = true, notifyWorker = false) {
    stopLocalPlaybackLoop()
    state.selectedShotId = shotId
    const shot = getActiveShot()
    state.selectedKeyframeId = shot?.keyframes?.[0]?.id || null
    state.selectedCueId = shot?.cues?.[0]?.id || null
    state.selectedOverlayId = shot?.overlays?.[0]?.id || null
    state.easingDirty = false
    state.playhead = 0
    if (resetFit) {
      state.splineView.autoFit = true
      state.spline3dView.autoFit = true
    }
    state.timelineScrollSec = 0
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

  // Map bezier Y [-0.6, 1.6] cleanly inside canvas so overshoot handles never clip off-canvas
  const BEZIER_Y_MIN = -0.6
  const BEZIER_Y_MAX = 1.6

  function bezierToCanvas(bx, by, w, h) {
    const padX = 12
    const padY = 8
    const innerW = Math.max(10, w - padX * 2)
    const innerH = Math.max(10, h - padY * 2)
    const normY = (by - BEZIER_Y_MIN) / (BEZIER_Y_MAX - BEZIER_Y_MIN)
    return [padX + bx * innerW, h - padY - normY * innerH]
  }

  function canvasToBezier(px, py, w, h) {
    const padX = 12
    const padY = 8
    const innerW = Math.max(10, w - padX * 2)
    const innerH = Math.max(10, h - padY * 2)
    const bx = clamp((px - padX) / innerW, 0, 1)
    const normY = (h - padY - py) / innerH
    const by = clamp(BEZIER_Y_MIN + normY * (BEZIER_Y_MAX - BEZIER_Y_MIN), BEZIER_Y_MIN, BEZIER_Y_MAX)
    return [bx, by]
  }

  function drawEasingPreview(easing) {
    const canvas = document.getElementById('easing-canvas')
    if (!canvas) return
    const { ctx, w, h } = fitCanvas(canvas)
    ctx.clearRect(0, 0, w, h)

    const toPx = (bx, by) => bezierToCanvas(bx, by, w, h)
    const [boxL, boxB] = toPx(0, 0)
    const [boxR, boxT] = toPx(1, 1)

    // Unit [0,1]x[0,1] box & center crosshair
    ctx.strokeStyle = cssVar('--nw-border', '#2e3238')
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(boxL, (boxT + boxB) * 0.5); ctx.lineTo(boxR, (boxT + boxB) * 0.5)
    ctx.moveTo((boxL + boxR) * 0.5, boxT); ctx.lineTo((boxL + boxR) * 0.5, boxB)
    ctx.stroke()

    ctx.strokeStyle = cssVar('--nw-border-strong', '#3a3f47')
    ctx.strokeRect(boxL, boxT, boxR - boxL, boxB - boxT)

    // Diagonal linear reference
    ctx.save()
    ctx.setLineDash([3, 3])
    ctx.strokeStyle = 'rgba(255,255,255,0.12)'
    ctx.beginPath()
    ctx.moveTo(...toPx(0, 0))
    ctx.lineTo(...toPx(1, 1))
    ctx.stroke()
    ctx.restore()

    const canon = normalizeEasingName(easing)
    const isStep = canon === 'step'
    const pts = state.activeBezierPts || parseCubicBezierParams(easing)
    const [x1, y1, x2, y2] = pts
    const [p0x, p0y] = toPx(0, 0)
    const [p3x, p3y] = toPx(1, 1)
    const [p1x, p1y] = toPx(x1, y1)
    const [p2x, p2y] = toPx(x2, y2)

    if (!isStep) {
      ctx.strokeStyle = 'rgba(108, 195, 73, 0.55)'
      ctx.lineWidth = 1.2
      ctx.beginPath(); ctx.moveTo(p0x, p0y); ctx.lineTo(p1x, p1y); ctx.stroke()
      ctx.strokeStyle = 'rgba(91, 155, 255, 0.55)'
      ctx.beginPath(); ctx.moveTo(p3x, p3y); ctx.lineTo(p2x, p2y); ctx.stroke()
    }

    // Actual easing curve
    ctx.beginPath()
    ctx.strokeStyle = cssVar('--nw-primary', '#52a535')
    ctx.lineWidth = 2.2
    const steps = 56
    for (let i = 0; i <= steps; i++) {
      const u = i / steps
      const yVal = applyEasing(u, easing)
      const [px, py] = toPx(u, yVal)
      if (i === 0) ctx.moveTo(px, py)
      else ctx.lineTo(px, py)
    }
    ctx.stroke()

    const lbl = document.getElementById('easing-bezier-label')
    if (!isStep) {
      const drawHandle = (hx, hy, fill, active) => {
        ctx.beginPath()
        ctx.arc(hx, hy, active ? 6 : 4.8, 0, Math.PI * 2)
        ctx.fillStyle = fill
        ctx.fill()
        ctx.lineWidth = 1.5
        ctx.strokeStyle = cssVar('--nw-bg-base', '#1b1d21')
        ctx.stroke()
      }
      drawHandle(p1x, p1y, cssVar('--nw-success', '#6cc349'), state.draggingBezierHandle === 1)
      drawHandle(p2x, p2y, cssVar('--nw-info', '#5b9bff'), state.draggingBezierHandle === 2)
      if (lbl) lbl.textContent = `P1(${x1.toFixed(2)},${y1.toFixed(2)}) P2(${x2.toFixed(2)},${y2.toFixed(2)})`
    } else if (lbl) {
      lbl.textContent = 'step (阶跃跳切)'
    }
  }

  function speedToColor(normSpeed) {
    const s = clamp(normSpeed, 0, 1)
    if (s < 0.5) {
      const k = s * 2
      const r = Math.round(lerp(82, 227, k))
      const g = Math.round(lerp(185, 169, k))
      const b = Math.round(lerp(75, 61, k))
      return `rgb(${r},${g},${b})`
    }
    const k = (s - 0.5) * 2
    const r = Math.round(lerp(227, 240, k))
    const g = Math.round(lerp(169, 113, k))
    const b = Math.round(lerp(61, 106, k))
    return `rgb(${r},${g},${b})`
  }

  function isAnyEditorDragActive() {
    return Boolean(
      state.dragging2d ||
      state.dragging3d ||
      state.draggingBezierHandle ||
      state.draggingTimeline ||
      state.panningSpline ||
      state.orbit3dDrag ||
      state.pan3dDrag ||
      state.panningTimeline
    )
  }

  function updateKeyframeNumericFields(kf) {
    if (!kf || kf.id !== state.selectedKeyframeId) return
    setInputValueSafe('kf-t', Number(kf.t).toFixed(2))
    setInputValueSafe('kf-x', Number(kf.pos[0]).toFixed(2))
    setInputValueSafe('kf-y', Number(kf.pos[1]).toFixed(2))
    setInputValueSafe('kf-z', Number(kf.pos[2]).toFixed(2))
    if (Array.isArray(kf.lookAt) && kf.lookAt.length === 3) {
      setInputValueSafe('kf-lx', Number(kf.lookAt[0]).toFixed(2))
      setInputValueSafe('kf-ly', Number(kf.lookAt[1]).toFixed(2))
      setInputValueSafe('kf-lz', Number(kf.lookAt[2]).toFixed(2))
    }
  }

  function snapCoord(val, ev) {
    if (ev && ev.altKey) return Math.round(val * 100) / 100
    if (ev && ev.shiftKey) return Math.round(val)
    return Math.round(val * 4) / 4
  }

  function get2dPlaneSpec(plane) {
    if (plane === 'xy') return { key: 'xy', uIdx: 0, vIdx: 1, vSign: -1, uName: 'X', vName: 'Y', label: '侧视 X/Y' }
    if (plane === 'zy') return { key: 'zy', uIdx: 2, vIdx: 1, vSign: -1, uName: 'Z', vName: 'Y', label: '侧视 Z/Y' }
    return { key: 'xz', uIdx: 0, vIdx: 2, vSign: 1, uName: 'X', vName: 'Z', label: '顶视 X/Z' }
  }

  function computeSpline3dCamera(shot, w, h) {
    if (shot && shot.keyframes && shot.keyframes.length > 0 && state.spline3dView.autoFit && w >= 20 && h >= 20) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, minZ = Infinity, maxZ = -Infinity
      for (const kf of shot.keyframes) {
        minX = Math.min(minX, kf.pos[0]); maxX = Math.max(maxX, kf.pos[0])
        minY = Math.min(minY, kf.pos[1]); maxY = Math.max(maxY, kf.pos[1])
        minZ = Math.min(minZ, kf.pos[2]); maxZ = Math.max(maxZ, kf.pos[2])
        if (kf.lookAt) {
          minX = Math.min(minX, kf.lookAt[0]); maxX = Math.max(maxX, kf.lookAt[0])
          minY = Math.min(minY, kf.lookAt[1]); maxY = Math.max(maxY, kf.lookAt[1])
          minZ = Math.min(minZ, kf.lookAt[2]); maxZ = Math.max(maxZ, kf.lookAt[2])
        }
      }
      state.spline3dView.target = [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5]
      state.spline3dView.radius = Math.max(Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.55, 6)
      state.spline3dView.groundY = Math.floor(minY) - 1
      state.spline3dView.autoFit = false
    }
    const target = state.spline3dView.target || [0, 68, 0]
    const radius = Math.max(4, Number(state.spline3dView.radius) || 12)
    const groundY = Number.isFinite(Number(state.spline3dView.groundY)) ? Number(state.spline3dView.groundY) : Math.floor(target[1]) - 1
    const yawRad = (state.spline3dView.yaw * Math.PI) / 180
    const pitchRad = (state.spline3dView.pitch * Math.PI) / 180
    const cosY = Math.cos(yawRad), sinY = Math.sin(yawRad)
    const cosP = Math.cos(pitchRad), sinP = Math.sin(pitchRad)
    const camDist = Math.max(2.0, (radius * 2.55) / clamp(state.spline3dView.zoom, 0.2, 8.0))
    const focal = Math.min(w, h) * 0.92
    const NEAR = 0.5

    // Orthonormal camera world basis: R (screen right), U (screen up), B (from target toward viewer)
    const R = [cosY, 0, -sinY]
    const U = [-sinY * sinP, cosP, -cosY * sinP]
    const B = [sinY * cosP, sinP, cosY * cosP]
    const camPos = [
      target[0] + B[0] * camDist,
      target[1] + B[1] * camDist,
      target[2] + B[2] * camDist
    ]

    const toCam = (wx, wy, wz) => {
      const dx = wx - target[0]
      const dy = wy - target[1]
      const dz = wz - target[2]
      const rx = dx * cosY - dz * sinY
      const rz1 = dx * sinY + dz * cosY
      const ry = dy * cosP - rz1 * sinP
      const rz = dy * sinP + rz1 * cosP
      return [rx, ry, camDist - rz]
    }

    const camToScreen = (rx, ry, depth) => {
      const sc = focal / depth
      return [w * 0.5 + rx * sc, h * 0.5 - ry * sc, depth, sc]
    }

    const project = (wx, wy, wz) => {
      const [rx, ry, depth] = toCam(wx, wy, wz)
      if (depth < NEAR) return null
      return camToScreen(rx, ry, depth)
    }

    const screenRay = (sx, sy) => {
      const ndcX = (sx - w * 0.5) / focal
      const ndcY = (h * 0.5 - sy) / focal
      return [
        R[0] * ndcX + U[0] * ndcY - B[0],
        R[1] * ndcX + U[1] * ndcY - B[1],
        R[2] * ndcX + U[2] * ndcY - B[2]
      ]
    }

    const intersectHorizPlane = (sx, sy, planeY) => {
      const D = screenRay(sx, sy)
      if (Math.abs(D[1]) > 0.06) {
        const t = (planeY - camPos[1]) / D[1]
        if (t > NEAR && t < camDist * 14) {
          return [camPos[0] + t * D[0], planeY, camPos[2] + t * D[2]]
        }
      }
      return null
    }

    const intersectVerticalLine = (sx, sy, lx, lz) => {
      const D = screenRay(sx, sy)
      const w0x = lx - camPos[0]
      const w0y = -camPos[1]
      const w0z = lz - camPos[2]
      const b = D[1]
      const c = D[0] * D[0] + D[1] * D[1] + D[2] * D[2]
      const denom = c - b * b
      if (denom > 1e-6) {
        const d = w0y
        const e = D[0] * w0x + D[1] * w0y + D[2] * w0z
        return (b * e - c * d) / denom
      }
      return null
    }

    return { target, radius, groundY, camDist, focal, NEAR, R, U, B, camPos, toCam, camToScreen, project, screenRay, intersectHorizPlane, intersectVerticalLine }
  }

  function drawSpline3dCanvas() {
    const pane = document.getElementById('pane-spline3d')
    const canvas = document.getElementById('spline3d-canvas')
    if (!canvas || !pane || pane.classList.contains('hidden')) return
    const { ctx, w, h } = fitCanvas(canvas)
    if (w < 20 || h < 20) return
    ctx.clearRect(0, 0, w, h)
    state.spline3dHitPoints = []

    const shot = getActiveShot()
    const hud3 = document.getElementById('spline3d-hud')
    if (!shot || !shot.keyframes || shot.keyframes.length === 0) {
      state.spline3dCamera = null
      ctx.fillStyle = cssVar('--nw-text-3', '#8a919c')
      ctx.font = '12px "Segoe UI Variable", sans-serif'
      ctx.fillText('暂无关键帧可预览 3D 轨道', w * 0.5 - 70, h * 0.5)
      if (hud3) hud3.textContent = '3D 轨道视图 | 暂无关键帧'
      return
    }

    const cam = computeSpline3dCamera(shot, w, h)
    state.spline3dCamera = cam
    const { target, radius, groundY, NEAR, toCam, camToScreen, project } = cam
    const [cx, , cz] = target

    // Camera-space near-plane clipped line segment drawer
    const drawClippedLine3d = (a, b) => {
      let c0 = toCam(a[0], a[1], a[2])
      let c1 = toCam(b[0], b[1], b[2])
      if (c0[2] < NEAR && c1[2] < NEAR) return
      if (c0[2] < NEAR) {
        const frac = (NEAR - c0[2]) / (c1[2] - c0[2])
        c0 = [lerp(c0[0], c1[0], frac), lerp(c0[1], c1[1], frac), NEAR]
      } else if (c1[2] < NEAR) {
        const frac = (NEAR - c1[2]) / (c0[2] - c1[2])
        c1 = [lerp(c1[0], c0[0], frac), lerp(c1[1], c0[1], frac), NEAR]
      }
      const s0 = camToScreen(c0[0], c0[1], c0[2])
      const s1 = camToScreen(c1[0], c1[1], c1[2])
      ctx.beginPath()
      ctx.moveTo(s0[0], s0[1])
      ctx.lineTo(s1[0], s1[1])
      ctx.stroke()
    }

    // Ground grid centered near world-snapped pivot
    const gridHalf = Math.max(Math.ceil(radius / 4) * 4, 12)
    const step = gridHalf > 36 ? 8 : 4
    const gx0 = Math.round(cx / step) * step
    const gz0 = Math.round(cz / step) * step
    ctx.strokeStyle = 'rgba(255,255,255,0.065)'
    ctx.lineWidth = 1
    for (let g = -gridHalf; g <= gridHalf; g += step) {
      drawClippedLine3d([gx0 + g, groundY, gz0 - gridHalf], [gx0 + g, groundY, gz0 + gridHalf])
      drawClippedLine3d([gx0 - gridHalf, groundY, gz0 + g], [gx0 + gridHalf, groundY, gz0 + g])
    }

    // Mini world axis triad at pivot ground
    const axLen = Math.max(radius * 0.24, 3)
    const triadOrigin = [gx0, groundY, gz0]
    const axes = [
      { end: [gx0 + axLen, groundY, gz0], col: '#f0716a', lbl: '+X' },
      { end: [gx0, groundY + axLen, gz0], col: '#6cc349', lbl: '+Y' },
      { end: [gx0, groundY, gz0 + axLen], col: '#5b9bff', lbl: '+Z' }
    ]
    ctx.font = '10px Consolas, monospace'
    for (const ax of axes) {
      ctx.strokeStyle = ax.col
      ctx.lineWidth = 1.6
      drawClippedLine3d(triadOrigin, ax.end)
      const pt = project(ax.end[0], ax.end[1], ax.end[2])
      if (pt) {
        ctx.fillStyle = ax.col
        ctx.fillText(ax.lbl, pt[0] + 3, pt[1] - 2)
      }
    }

    // Sample 3D spline with speed coloring + near-plane clipping
    const dur = Math.max(getShotDuration(shot), 0.1)
    const samples = 128
    const pts = []
    let maxSpeed = 0.01
    for (let i = 0; i <= samples; i++) {
      const t = (dur * i) / samples
      const pose = evaluateShot(shot, t)
      const prev = pts[i - 1]
      const spd = prev ? vecDist(prev.pos, pose.pos) / (dur / samples) : 0
      if (spd > maxSpeed) maxSpeed = spd
      pts.push({ t, pos: pose.pos, speed: spd })
    }
    ctx.lineWidth = 2.6
    for (let i = 1; i < pts.length; i++) {
      ctx.strokeStyle = speedToColor(pts[i].speed / maxSpeed)
      drawClippedLine3d(pts[i - 1].pos, pts[i].pos)
    }

    // Active drag axis guide (horizontal ring for X/Z, bright vertical beam for Y)
    if (state.dragging3d) {
      const dk = shot.keyframes.find((k) => k.id === state.dragging3d.id)
      const pVec = dk ? (state.dragging3d.kind === 'lookAt' ? dk.lookAt : dk.pos) : null
      if (pVec) {
        ctx.save()
        if (state.dragging3d.axis === 'y') {
          ctx.strokeStyle = 'rgba(108, 195, 73, 0.85)'
          ctx.lineWidth = 1.8
          ctx.setLineDash([5, 4])
          drawClippedLine3d([pVec[0], Math.min(groundY, pVec[1] - 6), pVec[2]], [pVec[0], pVec[1] + 8, pVec[2]])
        } else {
          ctx.strokeStyle = 'rgba(91, 155, 255, 0.7)'
          ctx.lineWidth = 1.4
          ctx.setLineDash([4, 4])
          const cross = Math.max(radius * 0.18, 2.5)
          drawClippedLine3d([pVec[0] - cross, pVec[1], pVec[2]], [pVec[0] + cross, pVec[1], pVec[2]])
          drawClippedLine3d([pVec[0], pVec[1], pVec[2] - cross], [pVec[0], pVec[1], pVec[2] + cross])
        }
        ctx.restore()
      }
    }

    // LookAt rays & vertical drop pillars (drawn before depth-sorted nodes)
    for (const kf of shot.keyframes) {
      ctx.strokeStyle = 'rgba(255,255,255,0.16)'
      ctx.lineWidth = 1
      drawClippedLine3d([kf.pos[0], groundY, kf.pos[2]], kf.pos)
      if (kf.lookAt) {
        ctx.save()
        ctx.setLineDash([4, 4])
        ctx.strokeStyle = kf.id === state.selectedKeyframeId ? 'rgba(227, 169, 61, 0.85)' : 'rgba(227, 169, 61, 0.45)'
        ctx.lineWidth = kf.id === state.selectedKeyframeId ? 1.5 : 1.1
        drawClippedLine3d(kf.pos, kf.lookAt)
        ctx.restore()
        ctx.strokeStyle = 'rgba(227, 169, 61, 0.2)'
        ctx.lineWidth = 1
        drawClippedLine3d([kf.lookAt[0], groundY, kf.lookAt[2]], kf.lookAt)
      }
    }

    // Gather all interactive 3D nodes & depth-sort back-to-front (painter's order)
    const infoCol = cssVar('--nw-info', '#5b9bff')
    const textCol = cssVar('--nw-text', '#d7dae0')
    const warnCol = cssVar('--nw-warning', '#e3a93d')
    const okCol = cssVar('--nw-success', '#6cc349')
    const bgBase = cssVar('--nw-bg-base', '#1b1d21')
    const drawItems = []

    shot.keyframes.forEach((kf, idx) => {
      const pK = project(kf.pos[0], kf.pos[1], kf.pos[2])
      if (pK) {
        drawItems.push({
          kind: 'kf',
          id: kf.id,
          idx,
          kf,
          x: pK[0],
          y: pK[1],
          depth: pK[2],
          scale: pK[3],
          selected: kf.id === state.selectedKeyframeId
        })
      }
      if (kf.lookAt) {
        const pT = project(kf.lookAt[0], kf.lookAt[1], kf.lookAt[2])
        if (pT) {
          drawItems.push({
            kind: 'lookAt',
            id: kf.id,
            idx,
            kf,
            x: pT[0],
            y: pT[1],
            depth: pT[2],
            scale: pT[3],
            selected: kf.id === state.selectedKeyframeId
          })
        }
      }
    })

    // Draw farthest first; selected nodes on top on depth tie
    drawItems.sort((a, b) => (b.depth - a.depth) || ((a.selected ? 1 : 0) - (b.selected ? 1 : 0)))

    const placedLabels = []
    const getLabelOffset = (lx, ly) => {
      let oy = 0
      for (let tries = 0; tries < 6; tries++) {
        const collides = placedLabels.some((p) => Math.abs(p.x - lx) < 58 && Math.abs(p.y - (ly + oy)) < 13)
        if (!collides) break
        oy += 13
      }
      placedLabels.push({ x: lx, y: ly + oy })
      return oy
    }

    for (const item of drawItems) {
      const isHov = state.spline3dHover && state.spline3dHover.kind === item.kind && state.spline3dHover.id === item.id
      const isDrag = state.dragging3d && state.dragging3d.kind === item.kind && state.dragging3d.id === item.id
      if (item.kind === 'lookAt') {
        const r = item.selected ? 6.5 : 5
        if (isHov || isDrag) {
          ctx.beginPath(); ctx.arc(item.x, item.y, r + 4, 0, Math.PI * 2)
          ctx.fillStyle = 'rgba(227, 169, 61, 0.25)'; ctx.fill()
        }
        ctx.strokeStyle = warnCol
        ctx.lineWidth = item.selected ? 2 : 1.5
        ctx.beginPath(); ctx.arc(item.x, item.y, r, 0, Math.PI * 2); ctx.stroke()
        ctx.beginPath()
        ctx.moveTo(item.x - r - 2, item.y); ctx.lineTo(item.x + r + 2, item.y)
        ctx.moveTo(item.x, item.y - r - 2); ctx.lineTo(item.x, item.y + r + 2)
        ctx.stroke()
        if (item.selected) {
          ctx.fillStyle = warnCol
          ctx.font = '10px Consolas, monospace'
          ctx.fillText(`🎯K${item.idx + 1}`, item.x + 9, item.y + 3)
        }
      } else {
        const r = item.selected ? 7.5 : 5.4
        if (isHov || isDrag) {
          ctx.beginPath(); ctx.arc(item.x, item.y, r + 4.5, 0, Math.PI * 2)
          ctx.fillStyle = item.selected ? 'rgba(91, 155, 255, 0.28)' : 'rgba(255, 255, 255, 0.16)'
          ctx.fill()
        }
        ctx.beginPath()
        ctx.arc(item.x, item.y, r, 0, Math.PI * 2)
        ctx.fillStyle = item.selected ? infoCol : textCol
        ctx.fill()
        ctx.lineWidth = 2
        ctx.strokeStyle = bgBase
        ctx.stroke()

        const oy = getLabelOffset(item.x + 9, item.y - 4)
        ctx.fillStyle = item.selected ? infoCol : cssVar('--nw-text-2', '#a9afb9')
        ctx.font = '11px Consolas, monospace'
        ctx.fillText(`K${item.idx + 1} (Y:${item.kf.pos[1].toFixed(1)})`, item.x + 9, item.y - 4 + oy)
      }
    }

    // Selected keyframe vertical Y-axis gizmo handle (green arrow above node for effortless Y editing)
    const selKf = shot.keyframes.find((k) => k.id === state.selectedKeyframeId)
    let yHandleHit = null
    if (selKf) {
      const pBase = project(selKf.pos[0], selKf.pos[1], selKf.pos[2])
      const yStemWorld = Math.max(1.2, Math.min(radius * 0.25, pBase ? (38 / Math.max(pBase[3], 1)) : 2.5))
      const pTop = project(selKf.pos[0], selKf.pos[1] + yStemWorld, selKf.pos[2])
      if (pBase && pTop) {
        const isYActive =
          (state.spline3dHover?.kind === 'kf-y' && state.spline3dHover.id === selKf.id) ||
          (state.dragging3d?.kind === 'kf' && state.dragging3d.axis === 'y' && state.dragging3d.id === selKf.id)
        ctx.strokeStyle = okCol
        ctx.lineWidth = isYActive ? 3 : 2.2
        ctx.beginPath(); ctx.moveTo(pBase[0], pBase[1]); ctx.lineTo(pTop[0], pTop[1]); ctx.stroke()
        const ang = Math.atan2(pTop[1] - pBase[1], pTop[0] - pBase[0])
        ctx.fillStyle = okCol
        ctx.beginPath()
        ctx.moveTo(pTop[0] + Math.cos(ang) * 4, pTop[1] + Math.sin(ang) * 4)
        ctx.lineTo(pTop[0] - Math.cos(ang - 0.55) * 9, pTop[1] - Math.sin(ang - 0.55) * 9)
        ctx.lineTo(pTop[0] - Math.cos(ang + 0.55) * 9, pTop[1] - Math.sin(ang + 0.55) * 9)
        ctx.closePath()
        ctx.fill()
        if (isYActive) {
          ctx.beginPath(); ctx.arc(pTop[0], pTop[1], 10, 0, Math.PI * 2)
          ctx.fillStyle = 'rgba(108, 195, 73, 0.24)'; ctx.fill()
        }
        ctx.font = '10px Consolas, monospace'
        ctx.fillText('Y', pTop[0] + 6, pTop[1] + 2)
        yHandleHit = { kind: 'kf-y', id: selKf.id, x: pTop[0], y: pTop[1], depth: pTop[2] - 0.01, selected: true }
      }
    }

    // Store hit points sorted front-to-back (nearest first; Y-handle & selected nodes win ties)
    const hitList = [...drawItems].sort((a, b) => ((b.selected ? 1 : 0) - (a.selected ? 1 : 0)) || (a.depth - b.depth))
    if (yHandleHit) hitList.unshift(yHandleHit)
    state.spline3dHitPoints = hitList

    // Playhead 3D camera frustum wireframe (with roll & near-plane clipping)
    const pose = evaluateShot(shot, state.playhead)
    const pCam = project(pose.pos[0], pose.pos[1], pose.pos[2])
    const pRad = (pose.rot[0] * Math.PI) / 180
    const yRad = (pose.rot[1] * Math.PI) / 180
    const rollRad = ((Number(pose.rot[2]) || 0) * Math.PI) / 180
    const fwd = [-Math.sin(yRad) * Math.cos(pRad), -Math.sin(pRad), Math.cos(yRad) * Math.cos(pRad)]
    const right0 = [-Math.cos(yRad), 0, -Math.sin(yRad)]
    const up0 = [
      right0[1] * fwd[2] - right0[2] * fwd[1],
      right0[2] * fwd[0] - right0[0] * fwd[2],
      right0[0] * fwd[1] - right0[1] * fwd[0]
    ]
    const cosR = Math.cos(rollRad), sinR = Math.sin(rollRad)
    const right = [0, 1, 2].map((i) => right0[i] * cosR + up0[i] * sinR)
    const up = [0, 1, 2].map((i) => -right0[i] * sinR + up0[i] * cosR)
    const frustDist = Math.max(radius * 0.22, 2.2)
    const halfH = Math.tan(((clamp(pose.fov, 30, 110) * 0.5) * Math.PI) / 180) * frustDist
    const halfW = halfH * (16 / 9)
    const worldCorners = [
      [-halfW, halfH], [halfW, halfH], [halfW, -halfH], [-halfW, -halfH]
    ].map(([rw, rh]) => [
      pose.pos[0] + fwd[0] * frustDist + right[0] * rw + up[0] * rh,
      pose.pos[1] + fwd[1] * frustDist + right[1] * rw + up[1] * rh,
      pose.pos[2] + fwd[2] * frustDist + right[2] * rw + up[2] * rh
    ])
    const errCol = cssVar('--nw-error', '#f0716a')
    ctx.strokeStyle = errCol
    ctx.lineWidth = 1.4
    for (let i = 0; i < 4; i++) {
      drawClippedLine3d(pose.pos, worldCorners[i])
      drawClippedLine3d(worldCorners[i], worldCorners[(i + 1) % 4])
    }
    const projCorners = worldCorners.map((c) => project(c[0], c[1], c[2]))
    if (projCorners.every(Boolean)) {
      ctx.beginPath()
      ctx.moveTo(projCorners[0][0], projCorners[0][1])
      for (let i = 1; i < 4; i++) ctx.lineTo(projCorners[i][0], projCorners[i][1])
      ctx.closePath()
      ctx.fillStyle = 'rgba(240, 113, 106, 0.14)'
      ctx.fill()
    }
    if (pCam) {
      ctx.beginPath(); ctx.arc(pCam[0], pCam[1], 5, 0, Math.PI * 2); ctx.fillStyle = errCol; ctx.fill()
    }

    if (hud3) {
      let dragLine = ''
      if (state.dragging3d) {
        const dk = shot.keyframes.find((k) => k.id === state.dragging3d.id)
        const pv = dk ? (state.dragging3d.kind === 'lookAt' ? dk.lookAt : dk.pos) : null
        if (pv) {
          const kindLbl = state.dragging3d.kind === 'lookAt' ? '注视点' : '关键帧'
          const axisLbl = state.dragging3d.axis === 'y' ? '高度 Y' : '水平 X/Z'
          dragLine = `\n编辑中 [${kindLbl} · ${axisLbl}]: ${pv.map((n) => n.toFixed(2)).join(', ')}`
        }
      }
      hud3.textContent =
        `3D 轨道 | T: ${pose.t.toFixed(2)}s | 峰值速度: ${maxSpeed.toFixed(1)} 格/s${shot.constantSpeed ? ' [匀速]' : ''}\n` +
        `POS: ${pose.pos.map((n) => n.toFixed(1)).join(', ')} | FOV: ${pose.fov.toFixed(0)}°${dragLine}`
    }
  }

  function computeSplineTransform(shot, w, h) {
    const spec = get2dPlaneSpec(state.splineView.plane)
    if (state.splineView.autoFit && shot && shot.keyframes.length > 0 && w >= 20 && h >= 20) {
      let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity
      for (const kf of shot.keyframes) {
        const u = kf.pos[spec.uIdx], v = kf.pos[spec.vIdx]
        minU = Math.min(minU, u); maxU = Math.max(maxU, u)
        minV = Math.min(minV, v); maxV = Math.max(maxV, v)
        if (kf.lookAt) {
          const lu = kf.lookAt[spec.uIdx], lv = kf.lookAt[spec.vIdx]
          minU = Math.min(minU, lu); maxU = Math.max(maxU, lu)
          minV = Math.min(minV, lv); maxV = Math.max(maxV, lv)
        }
      }
      const spanU = Math.max(maxU - minU, 10)
      const spanV = Math.max(maxV - minV, 10)
      state.splineView.panU = (minU + maxU) * 0.5
      state.splineView.panV = (minV + maxV) * 0.5
      state.splineView.zoom = clamp(Math.min((w - 96) / spanU, (h - 96) / spanV), 0.8, 50)
      state.splineView.autoFit = false
    }
    const { panU, panV, zoom } = state.splineView
    const vSign = spec.vSign
    return {
      spec,
      worldToScreen: (wu, wv) => [w * 0.5 + (wu - panU) * zoom, h * 0.5 + (wv - panV) * zoom * vSign],
      screenToWorld: (sx, sy) => [panU + (sx - w * 0.5) / zoom, panV + ((sy - h * 0.5) / zoom) * vSign]
    }
  }

  function drawSplineCanvas() {
    const pane = document.getElementById('pane-spline')
    const canvas = document.getElementById('spline-canvas')
    if (!canvas || !pane || pane.classList.contains('hidden')) return
    const { ctx, w, h } = fitCanvas(canvas)
    if (w < 20 || h < 20) return
    ctx.clearRect(0, 0, w, h)

    const shot = getActiveShot()
    const { spec, worldToScreen } = computeSplineTransform(shot, w, h)
    const zoom = state.splineView.zoom
    const gridStep = zoom < 2.5 ? 32 : zoom < 5 ? 16 : zoom < 12 ? 8 : zoom < 26 ? 4 : 2
    const borderCol = cssVar('--nw-border', '#2e3238')
    const text3Col = cssVar('--nw-text-3', '#8a919c')

    const leftU = state.splineView.panU - w / (2 * zoom)
    const rightU = state.splineView.panU + w / (2 * zoom)
    const minV = state.splineView.panV - h / (2 * zoom)
    const maxV = state.splineView.panV + h / (2 * zoom)

    ctx.strokeStyle = borderCol
    ctx.lineWidth = 1
    ctx.font = '9.5px Consolas, monospace'
    const startU = Math.floor(leftU / gridStep) * gridStep
    for (let gu = startU; gu <= rightU; gu += gridStep) {
      const [sx] = worldToScreen(gu, 0)
      ctx.beginPath(); ctx.moveTo(sx, 0); ctx.lineTo(sx, h); ctx.stroke()
      if (sx > 48 && sx < w - 48) {
        ctx.fillStyle = 'rgba(138,145,156,0.55)'
        ctx.fillText(String(gu), sx + 3, h - 18)
      }
    }
    const startV = Math.floor(minV / gridStep) * gridStep
    for (let gv = startV; gv <= maxV; gv += gridStep) {
      const [, sy] = worldToScreen(0, gv)
      ctx.beginPath(); ctx.moveTo(0, sy); ctx.lineTo(w, sy); ctx.stroke()
      if (sy > 52 && sy < h - 30) {
        ctx.fillStyle = 'rgba(138,145,156,0.55)'
        ctx.fillText(String(gv), 6, sy - 3)
      }
    }

    const [ox, oy] = worldToScreen(0, 0)
    ctx.strokeStyle = cssVar('--nw-border-control', '#4d545f')
    ctx.lineWidth = 1.2
    ctx.beginPath()
    ctx.moveTo(ox - 10, oy); ctx.lineTo(ox + 10, oy)
    ctx.moveTo(ox, oy - 10); ctx.lineTo(ox, oy + 10)
    ctx.stroke()

    ctx.fillStyle = text3Col
    ctx.font = '10.5px Consolas, monospace'
    if (spec.key === 'xz') {
      ctx.fillText('N (-Z)', w * 0.5 - 16, 14)
      ctx.fillText('S (+Z)', w * 0.5 - 16, h - 6)
      ctx.fillText('E (+X)', w - 44, h * 0.5 - 4)
      ctx.fillText('W (-X)', 8, h * 0.5 - 4)
    } else {
      ctx.fillText('上 (+Y)', w * 0.5 - 20, 14)
      ctx.fillText('下 (-Y)', w * 0.5 - 20, h - 6)
      ctx.fillText(`+${spec.uName}`, w - 26, h * 0.5 - 4)
      ctx.fillText(`-${spec.uName}`, 8, h * 0.5 - 4)
    }

    const hud = document.getElementById('spline-hud')
    if (!shot || shot.keyframes.length === 0) {
      ctx.fillStyle = text3Col
      ctx.font = '12px "Segoe UI Variable", sans-serif'
      ctx.fillText('暂无关键帧，点击右侧「捕获游戏机位」或「+ 关键帧」开始', Math.max(16, w * 0.5 - 150), h * 0.5)
      if (hud) hud.textContent = `${spec.label} | 暂无关键帧`
      return
    }

    // Velocity-colored spline + directional chevrons
    const dur = getShotDuration(shot)
    const samples = 140
    const sPts = []
    let maxSpeed = 0.01
    const dtStep = dur > 0 ? dur / samples : 0.1
    for (let i = 0; i <= samples; i++) {
      const t = dur > 0 ? (dur * i) / samples : 0
      const pose = evaluateShot(shot, t)
      const prev = sPts[i - 1]
      const spd = prev ? vecDist(prev.pos, pose.pos) / Math.max(dtStep, 1e-4) : 0
      if (spd > maxSpeed) maxSpeed = spd
      const [sx, sy] = worldToScreen(pose.pos[spec.uIdx], pose.pos[spec.vIdx])
      sPts.push({ pos: pose.pos, sx, sy, speed: spd })
    }
    ctx.lineWidth = 2.5
    let accDistPx = 0
    for (let i = 1; i < sPts.length; i++) {
      const a = sPts[i - 1], b = sPts[i]
      ctx.strokeStyle = speedToColor(b.speed / maxSpeed)
      ctx.beginPath(); ctx.moveTo(a.sx, a.sy); ctx.lineTo(b.sx, b.sy); ctx.stroke()
      const segPx = Math.hypot(b.sx - a.sx, b.sy - a.sy)
      accDistPx += segPx
      if (accDistPx >= 54 && segPx > 0.5) {
        accDistPx = 0
        const ang = Math.atan2(b.sy - a.sy, b.sx - a.sx)
        ctx.beginPath()
        ctx.moveTo(b.sx - Math.cos(ang - 0.5) * 6, b.sy - Math.sin(ang - 0.5) * 6)
        ctx.lineTo(b.sx, b.sy)
        ctx.lineTo(b.sx - Math.cos(ang + 0.5) * 6, b.sy - Math.sin(ang + 0.5) * 6)
        ctx.stroke()
      }
    }

    // LookAt rays & draggable targets
    const warnCol = cssVar('--nw-warning', '#e3a93d')
    shot.keyframes.forEach((kf, idx) => {
      if (!kf.lookAt) return
      const isSel = kf.id === state.selectedKeyframeId
      const isHov = state.spline2dHover?.kind === 'lookAt' && state.spline2dHover.id === kf.id
      const isDrag = state.dragging2d?.kind === 'lookAt' && state.dragging2d.id === kf.id
      const [kx, ky] = worldToScreen(kf.pos[spec.uIdx], kf.pos[spec.vIdx])
      const [tx, ty] = worldToScreen(kf.lookAt[spec.uIdx], kf.lookAt[spec.vIdx])
      ctx.save()
      ctx.setLineDash([4, 4])
      ctx.strokeStyle = isSel ? 'rgba(227, 169, 61, 0.8)' : 'rgba(227, 169, 61, 0.42)'
      ctx.lineWidth = isSel ? 1.5 : 1.1
      ctx.beginPath(); ctx.moveTo(kx, ky); ctx.lineTo(tx, ty); ctx.stroke()
      ctx.restore()
      const r = isSel ? 6.5 : 5
      if (isHov || isDrag) {
        ctx.beginPath(); ctx.arc(tx, ty, r + 4, 0, Math.PI * 2)
        ctx.fillStyle = 'rgba(227, 169, 61, 0.25)'; ctx.fill()
      }
      ctx.strokeStyle = warnCol
      ctx.lineWidth = isSel ? 2 : 1.5
      ctx.beginPath(); ctx.arc(tx, ty, r, 0, Math.PI * 2); ctx.stroke()
      ctx.beginPath()
      ctx.moveTo(tx - r - 2, ty); ctx.lineTo(tx + r + 2, ty)
      ctx.moveTo(tx, ty - r - 2); ctx.lineTo(tx, ty + r + 2)
      ctx.stroke()
      if (isSel) {
        ctx.fillStyle = warnCol
        ctx.font = '10px Consolas, monospace'
        ctx.fillText(`🎯K${idx + 1}`, tx + 9, ty + 3)
      }
    })

    // Keyframe nodes (selected drawn last so it stays on top of overlapping keyframes)
    const infoCol = cssVar('--nw-info', '#5b9bff')
    const textCol = cssVar('--nw-text', '#d7dae0')
    const bgBase = cssVar('--nw-bg-base', '#1b1d21')
    const orderedKfs = shot.keyframes.map((kf, idx) => ({ kf, idx }))
    orderedKfs.sort((a, b) => (a.kf.id === state.selectedKeyframeId ? 1 : 0) - (b.kf.id === state.selectedKeyframeId ? 1 : 0))

    const placed2dLabels = []
    for (const { kf, idx } of orderedKfs) {
      const [kx, ky] = worldToScreen(kf.pos[spec.uIdx], kf.pos[spec.vIdx])
      const isSel = kf.id === state.selectedKeyframeId
      const isHov = state.spline2dHover?.kind === 'kf' && state.spline2dHover.id === kf.id
      const isDrag = state.dragging2d?.kind === 'kf' && state.dragging2d.id === kf.id
      const r = isSel ? 7.5 : 5.5
      if (isHov || isDrag) {
        ctx.beginPath(); ctx.arc(kx, ky, r + 4.5, 0, Math.PI * 2)
        ctx.fillStyle = isSel ? 'rgba(91, 155, 255, 0.28)' : 'rgba(255, 255, 255, 0.16)'
        ctx.fill()
      }
      ctx.beginPath()
      ctx.arc(kx, ky, r, 0, Math.PI * 2)
      ctx.fillStyle = isSel ? infoCol : textCol
      ctx.fill()
      ctx.lineWidth = 2
      ctx.strokeStyle = bgBase
      ctx.stroke()

      let oy = 0
      for (let tries = 0; tries < 6; tries++) {
        if (!placed2dLabels.some((p) => Math.abs(p.x - (kx + 9)) < 68 && Math.abs(p.y - (ky - 5 + oy)) < 13)) break
        oy += 13
      }
      placed2dLabels.push({ x: kx + 9, y: ky - 5 + oy })
      ctx.fillStyle = isSel ? infoCol : cssVar('--nw-text-2', '#a9afb9')
      ctx.font = '11px Consolas, monospace'
      ctx.fillText(`K${idx + 1} (${kf.t.toFixed(1)}s)`, kx + 9, ky - 5 + oy)
    }

    // Playhead camera cone (accurate horizontal FOV + pitch foreshortening in XZ; pitch/vertical FOV in XY/ZY)
    const pose = evaluateShot(shot, state.playhead)
    const [px, py] = worldToScreen(pose.pos[spec.uIdx], pose.pos[spec.vIdx])
    const pitchRad = (pose.rot[0] * Math.PI) / 180
    const yawRad = (pose.rot[1] * Math.PI) / 180
    const fwd = [-Math.sin(yawRad) * Math.cos(pitchRad), -Math.sin(pitchRad), Math.cos(yawRad) * Math.cos(pitchRad)]
    const vHalfFov = ((clamp(pose.fov, 30, 110) * 0.5) * Math.PI) / 180
    const hHalfFov = Math.atan(Math.tan(vHalfFov) * (16 / 9))
    const coneHalf = spec.key === 'xz' ? hHalfFov : vHalfFov
    const du = fwd[spec.uIdx]
    const dv = fwd[spec.vIdx] * spec.vSign
    const projMag = Math.hypot(du, dv)
    const errCol = cssVar('--nw-error', '#f0716a')
    if (projMag > 0.05) {
      const baseAngle = Math.atan2(dv, du)
      const coneLen = 38 * Math.max(0.28, projMag)
      ctx.beginPath()
      ctx.moveTo(px, py)
      ctx.lineTo(px + Math.cos(baseAngle - coneHalf) * coneLen, py + Math.sin(baseAngle - coneHalf) * coneLen)
      ctx.lineTo(px + Math.cos(baseAngle + coneHalf) * coneLen, py + Math.sin(baseAngle + coneHalf) * coneLen)
      ctx.closePath()
      ctx.fillStyle = 'rgba(240, 113, 106, 0.22)'
      ctx.fill()
      ctx.strokeStyle = errCol
      ctx.lineWidth = 1.5
      ctx.stroke()
    }

    ctx.beginPath(); ctx.arc(px, py, 5, 0, Math.PI * 2); ctx.fillStyle = errCol; ctx.fill()

    if (hud) {
      let dragLine = ''
      if (state.dragging2d) {
        const dk = shot.keyframes.find((k) => k.id === state.dragging2d.id)
        const pv = dk ? (state.dragging2d.kind === 'lookAt' ? dk.lookAt : dk.pos) : null
        if (pv) {
          dragLine = `\n编辑中 [${state.dragging2d.kind === 'lookAt' ? '注视点' : '关键帧'} ${spec.uName}/${spec.vName}]: ${pv.map((n) => n.toFixed(2)).join(', ')}`
        }
      }
      hud.textContent =
        `${spec.label} | T: ${pose.t.toFixed(2)}s | POS: ${pose.pos.map((n) => n.toFixed(1)).join(', ')}\n` +
        `ROT: ${pose.rot.map((n) => n.toFixed(1) + '°').join(', ')} | FOV: ${pose.fov.toFixed(0)}°${dragLine}`
    }
  }

  const LABEL_W = 104
  const RULER_H = 22
  const TRACK_KF_Y = RULER_H
  const TRACK_KF_H = 38
  const TRACK_CURVE_Y = TRACK_KF_Y + TRACK_KF_H
  const TRACK_CURVE_H = 34
  const TRACK_CUE_Y = TRACK_CURVE_Y + TRACK_CURVE_H
  const TRACK_CUE_H = 32
  const TRACK_OV_Y = TRACK_CUE_Y + TRACK_CUE_H
  const TRACK_OV_H = 30

  function timeToX(t) { return LABEL_W + (t - state.timelineScrollSec) * state.timelineZoom }
  function xToTime(x) { return Math.max(0, state.timelineScrollSec + (x - LABEL_W) / state.timelineZoom) }

  function drawTimelineCanvas() {
    const canvas = document.getElementById('timeline-canvas')
    if (!canvas) return
    const { ctx, w, h } = fitCanvas(canvas)
    if (w < 20 || h < 20) return
    ctx.clearRect(0, 0, w, h)

    const shot = getActiveShot()
    const dur = Math.max(getShotDuration(shot), 5)
    const maxScroll = Math.max(0, dur + 4 - (w - LABEL_W) / state.timelineZoom)
    state.timelineScrollSec = clamp(state.timelineScrollSec, 0, maxScroll)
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
      { y: TRACK_CURVE_Y, h: TRACK_CURVE_H, label: 'FOV/Roll/速度' },
      { y: TRACK_CUE_Y, h: TRACK_CUE_H, label: 'Cue/特效' },
      { y: TRACK_OV_Y, h: TRACK_OV_H, label: '叠层 Overlay' }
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

    ctx.save()
    ctx.beginPath()
    ctx.rect(LABEL_W, 0, Math.max(0, w - LABEL_W), h)
    ctx.clip()

    const stepSec = state.timelineZoom >= 120 ? 0.5 : state.timelineZoom <= 45 ? 2.0 : 1.0
    const startSec = Math.max(0, Math.floor(state.timelineScrollSec / stepSec) * stepSec)
    const endSec = state.timelineScrollSec + (w - LABEL_W) / state.timelineZoom + stepSec
    ctx.font = '10.5px Consolas, monospace'
    for (let s = startSec; s <= endSec; s += stepSec) {
      const x = timeToX(s)
      if (x < LABEL_W - 2) continue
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

        const vSamples = []
        let prevPose = null
        let peakVel = 0.01
        const dtStep = shotDur / steps
        for (let i = 0; i <= steps; i++) {
          const t = (shotDur * i) / steps
          const pose = evaluateShot(shot, t)
          const vel = prevPose ? vecDist(prevPose.pos, pose.pos) / Math.max(dtStep, 1e-4) : 0
          if (vel > peakVel) peakVel = vel
          vSamples.push({ t, vel })
          prevPose = pose
        }
        ctx.beginPath()
        for (let i = 0; i < vSamples.length; i++) {
          const x = timeToX(vSamples[i].t)
          const normVel = clamp(vSamples[i].vel / peakVel, 0, 1)
          const y = TRACK_CURVE_Y + TRACK_CURVE_H - 6 - normVel * (TRACK_CURVE_H - 12)
          if (i === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.strokeStyle = cssVar('--nw-warning', '#e3a93d')
        ctx.lineWidth = 1.3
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
        fov: '#2dd4bf',
        camera_fx: '#f472b6',
        sound: '#fbbf24',
        vfx_box: '#38bdf8',
        vfx_beam: '#a78bfa',
        block_anim: '#4ade80',
        vfx_clear: '#94a3b8',
        event: cssVar('--nw-success', '#6cc349'),
        scene_snapshot: '#38bdf8',
        scene_restore: '#fb923c'
      }
      const cueCy = TRACK_CUE_Y + TRACK_CUE_H * 0.5
      for (const cue of shot.cues || []) {
        const x = timeToX(cue.t)
        const isSel = cue.id === state.selectedCueId
        ctx.fillStyle = cueColors[cue.type] || '#b892ff'
        ctx.fillRect(x - 4, cueCy - 8, 8, 16)
        if (isSel) {
          ctx.strokeStyle = cssVar('--nw-text', '#d7dae0')
          ctx.lineWidth = 1.5
          ctx.strokeRect(x - 5, cueCy - 9, 10, 18)
        }
        ctx.fillStyle = text2
        ctx.font = '10px Consolas, monospace'
        ctx.fillText(cue.type, x + 7, cueCy + 3)
      }

      const ovY0 = TRACK_OV_Y + 5
      const ovH = TRACK_OV_H - 10
      for (const ov of shot.overlays || []) {
        const x0 = timeToX(ov.inT ?? 0)
        const x1 = Math.max(x0 + 14, timeToX(ov.outT ?? (ov.inT + 2)))
        const barW = x1 - x0
        const isSel = ov.id === state.selectedOverlayId
        const isDisabled = ov.enabled === false
        ctx.save()
        if (isDisabled) ctx.globalAlpha = 0.42
        ctx.fillStyle = ov.type === 'jsonui' ? 'rgba(56, 189, 248, 0.35)' : ov.type === 'image' ? 'rgba(244, 114, 182, 0.35)' : 'rgba(91, 155, 255, 0.35)'
        ctx.fillRect(x0, ovY0, barW, ovH)
        ctx.strokeStyle = isSel ? cssVar('--nw-text', '#f0f4ff') : (ov.source?.accentColor || infoCol)
        ctx.lineWidth = isSel ? 1.8 : 1
        ctx.strokeRect(x0, ovY0, barW, ovH)
        ctx.beginPath()
        ctx.rect(x0 + 2, ovY0, Math.max(0, barW - 4), ovH)
        ctx.clip()
        ctx.fillStyle = cssVar('--nw-text', '#e6ebf5')
        ctx.font = '10px "Segoe UI Variable", "Microsoft YaHei UI", sans-serif'
        const lbl = ov.source?.title || ov.name || ov.type
        ctx.fillText(lbl, x0 + 5, ovY0 + ovH * 0.5 + 3.5)
        ctx.restore()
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
    ctx.restore()
  }

  let drawQueued = false
  function requestDrawAll() {
    if (drawQueued) return
    drawQueued = true
    requestAnimationFrame(() => {
      drawQueued = false
      drawSplineCanvas()
      drawSpline3dCanvas()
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

  function stopLocalPlaybackLoop() {
    state.isLocalPlaying = false
    state.previewSync = null
    if (state.localRafId !== null) {
      cancelAnimationFrame(state.localRafId)
      state.localRafId = null
    }
  }

  function startLocalPlaybackLoop() {
    if (state.localRafId !== null) {
      cancelAnimationFrame(state.localRafId)
      state.localRafId = null
    }
    state.isLocalPlaying = true
    state.lastRafTs = 0
    state.localRafId = requestAnimationFrame(stepLocalPlayback)
  }

  function stepLocalPlayback(ts) {
    state.localRafId = null
    if (!state.isLocalPlaying) return
    const shot = getActiveShot()
    if (!shot) {
      stopLocalPlaybackLoop()
      return
    }
    const dur = getShotDuration(shot)
    if (state.previewSync) {
      // Live game previews always execute at realtime 1.0x regardless of slowmo recording setting.
      const elapsedSec = Math.max(0, (ts - state.previewSync.ackPerfTs) / 1000 - (state.previewSync.leadInSec || 0))
      const targetDur = state.previewSync.duration > 0 ? state.previewSync.duration : dur
      state.playhead = Math.min(targetDur, state.previewSync.startT + elapsedSec)
      drawSplineCanvas()
      drawSpline3dCanvas()
      drawTimelineCanvas()
      if (state.playhead >= targetDur && targetDur > 0) {
        stopLocalPlaybackLoop()
        return
      }
      state.localRafId = requestAnimationFrame(stepLocalPlayback)
      return
    }
    if (state.lastRafTs > 0) {
      const dt = (ts - state.lastRafTs) / 1000
      const scale = state.settings.mode === 'slowmo' ? Number(state.settings.timeScale || 1) : 1
      state.playhead += dt * scale
      if (state.playhead >= dur) state.playhead = 0
    }
    state.lastRafTs = ts
    drawSplineCanvas()
    drawSpline3dCanvas()
    drawTimelineCanvas()
    state.localRafId = requestAnimationFrame(stepLocalPlayback)
  }

  // 6. Canvas Pointer Interactions
  function bindCanvasInteractions() {
    const splineCanvas = document.getElementById('spline-canvas')
    const hitTestSpline2d = (shot, mx, my, w, h) => {
      if (!shot || !shot.keyframes || shot.keyframes.length === 0) return null
      const { spec, worldToScreen } = computeSplineTransform(shot, w, h)
      // Prioritize currently selected keyframe & its lookAt handle so overlapping nodes are reliably draggable
      const kfsOrdered = [...shot.keyframes].sort(
        (a, b) => (b.id === state.selectedKeyframeId ? 1 : 0) - (a.id === state.selectedKeyframeId ? 1 : 0)
      )
      for (const kf of kfsOrdered) {
        const [kx, ky] = worldToScreen(kf.pos[spec.uIdx], kf.pos[spec.vIdx])
        if (Math.hypot(mx - kx, my - ky) <= 12) return { kind: 'kf', id: kf.id, kf }
      }
      for (const kf of kfsOrdered) {
        if (!kf.lookAt) continue
        const [tx, ty] = worldToScreen(kf.lookAt[spec.uIdx], kf.lookAt[spec.vIdx])
        if (Math.hypot(mx - tx, my - ty) <= 11) return { kind: 'lookAt', id: kf.id, kf }
      }
      return null
    }

    const updateSpline2dCursor = (hit) => {
      if (state.dragging2d) splineCanvas.style.cursor = 'grabbing'
      else if (state.panningSpline) splineCanvas.style.cursor = 'grabbing'
      else if (hit) splineCanvas.style.cursor = 'grab'
      else splineCanvas.style.cursor = 'default'
    }

    splineCanvas.addEventListener('contextmenu', (e) => e.preventDefault())
    splineCanvas.addEventListener('dblclick', () => {
      state.splineView.autoFit = true
      requestDrawAll()
    })
    splineCanvas.addEventListener('wheel', (e) => {
      e.preventDefault()
      const shot = getActiveShot()
      const rect = splineCanvas.getBoundingClientRect()
      const w = Math.max(1, Math.round(rect.width))
      const h = Math.max(1, Math.round(rect.height))
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      const { spec, screenToWorld } = computeSplineTransform(shot, w, h)
      const [wu, wv] = screenToWorld(mx, my)
      const factor = e.deltaY < 0 ? 1.14 : 0.88
      const nextZoom = clamp(state.splineView.zoom * factor, 0.8, 80)
      state.splineView.zoom = nextZoom
      state.splineView.panU = wu - (mx - w * 0.5) / nextZoom
      state.splineView.panV = wv - ((my - h * 0.5) / nextZoom) * spec.vSign
      requestDrawAll()
    }, { passive: false })

    splineCanvas.addEventListener('mousemove', (e) => {
      if (isAnyEditorDragActive()) return
      const rect = splineCanvas.getBoundingClientRect()
      const w = Math.max(1, Math.round(rect.width))
      const h = Math.max(1, Math.round(rect.height))
      const hit = hitTestSpline2d(getActiveShot(), e.clientX - rect.left, e.clientY - rect.top, w, h)
      const prev = state.spline2dHover
      const changed = (prev?.kind || null) !== (hit?.kind || null) || (prev?.id || null) !== (hit?.id || null)
      state.spline2dHover = hit ? { kind: hit.kind, id: hit.id } : null
      updateSpline2dCursor(hit)
      if (changed) requestDrawAll()
    })
    splineCanvas.addEventListener('mouseleave', () => {
      if (state.spline2dHover) {
        state.spline2dHover = null
        requestDrawAll()
      }
      if (!state.dragging2d && !state.panningSpline) splineCanvas.style.cursor = 'default'
    })

    splineCanvas.addEventListener('mousedown', (e) => {
      const rect = splineCanvas.getBoundingClientRect()
      const w = Math.max(1, Math.round(rect.width))
      const h = Math.max(1, Math.round(rect.height))
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      const shot = getActiveShot()
      if (!shot) return
      if (e.button === 2 || e.button === 1) {
        state.panningSpline = {
          startX: mx,
          startY: my,
          panU: state.splineView.panU,
          panV: state.splineView.panV
        }
        updateSpline2dCursor(null)
        return
      }
      if (e.button !== 0) return
      const hit = hitTestSpline2d(shot, mx, my, w, h)
      if (hit) {
        const { spec, screenToWorld } = computeSplineTransform(shot, w, h)
        const [wu, wv] = screenToWorld(mx, my)
        const vec = hit.kind === 'lookAt' ? hit.kf.lookAt : hit.kf.pos
        state.selectedKeyframeId = hit.id
        state.dragging2d = {
          kind: hit.kind,
          id: hit.id,
          offsetU: vec[spec.uIdx] - wu,
          offsetV: vec[spec.vIdx] - wv,
          moved: false
        }
        switchRightTab('keyframe')
        renderInspectors()
        updateSpline2dCursor(hit)
        requestDrawAll()
        return
      }
      // Left-drag empty space to pan smoothly
      state.panningSpline = {
        startX: mx,
        startY: my,
        panU: state.splineView.panU,
        panV: state.splineView.panV
      }
      updateSpline2dCursor(null)
    })

    // 2D plane switcher & fit buttons
    document.querySelectorAll('[data-plane2d]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const plane = btn.dataset.plane2d || 'xz'
        state.splineView.plane = plane
        state.splineView.autoFit = true
        document.querySelectorAll('[data-plane2d]').forEach((b) => b.classList.toggle('active', b.dataset.plane2d === plane))
        requestDrawAll()
      })
    })
    document.getElementById('btn-fit-2d')?.addEventListener('click', () => {
      state.splineView.autoFit = true
      requestDrawAll()
    })

    // Interactive 3D Orbit & Direct Path Editing Canvas controls
    const spline3dCanvas = document.getElementById('spline3d-canvas')
    const hitTestSpline3d = (mx, my) => {
      for (const hp of state.spline3dHitPoints) {
        const r = hp.kind === 'kf-y' ? 13 : 11
        if (Math.hypot(mx - hp.x, my - hp.y) <= r) return hp
      }
      return null
    }

    const updateSpline3dCursor = (hit) => {
      if (!spline3dCanvas) return
      if (state.dragging3d) {
        spline3dCanvas.style.cursor = state.dragging3d.axis === 'y' ? 'ns-resize' : 'grabbing'
      } else if (state.orbit3dDrag || state.pan3dDrag) {
        spline3dCanvas.style.cursor = 'grabbing'
      } else if (hit) {
        spline3dCanvas.style.cursor = hit.kind === 'kf-y' ? 'ns-resize' : 'grab'
      } else {
        spline3dCanvas.style.cursor = 'default'
      }
    }

    if (spline3dCanvas) {
      spline3dCanvas.addEventListener('contextmenu', (e) => e.preventDefault())
      spline3dCanvas.addEventListener('dblclick', () => {
        state.spline3dView = {
          ...state.spline3dView,
          yaw: -38,
          pitch: 28,
          zoom: 1.0,
          autoFit: true
        }
        requestDrawAll()
      })
      spline3dCanvas.addEventListener('wheel', (e) => {
        e.preventDefault()
        const factor = e.deltaY < 0 ? 1.12 : 0.89
        state.spline3dView.zoom = clamp(state.spline3dView.zoom * factor, 0.2, 8.0)
        requestDrawAll()
      }, { passive: false })

      spline3dCanvas.addEventListener('mousemove', (e) => {
        if (isAnyEditorDragActive()) return
        const rect = spline3dCanvas.getBoundingClientRect()
        const hit = hitTestSpline3d(e.clientX - rect.left, e.clientY - rect.top)
        const prev = state.spline3dHover
        const changed = (prev?.kind || null) !== (hit?.kind || null) || (prev?.id || null) !== (hit?.id || null)
        state.spline3dHover = hit ? { kind: hit.kind, id: hit.id } : null
        updateSpline3dCursor(hit)
        if (changed) requestDrawAll()
      })
      spline3dCanvas.addEventListener('mouseleave', () => {
        if (state.spline3dHover) {
          state.spline3dHover = null
          requestDrawAll()
        }
        if (!state.dragging3d && !state.orbit3dDrag && !state.pan3dDrag) spline3dCanvas.style.cursor = 'default'
      })

      spline3dCanvas.addEventListener('mousedown', (e) => {
        const rect = spline3dCanvas.getBoundingClientRect()
        const w = Math.max(1, Math.round(rect.width))
        const h = Math.max(1, Math.round(rect.height))
        const mx = e.clientX - rect.left
        const my = e.clientY - rect.top
        const shot = getActiveShot()
        const cam = state.spline3dCamera || computeSpline3dCamera(shot, w, h)
        if (e.button === 2 || e.button === 1) {
          state.pan3dDrag = {
            x: e.clientX,
            y: e.clientY,
            target: [...cam.target],
            R: [...cam.R],
            U: [...cam.U],
            scale: cam.camDist / Math.max(cam.focal, 1)
          }
          updateSpline3dCursor(null)
          return
        }
        if (e.button !== 0) return

        const hit = hitTestSpline3d(mx, my)
        if (hit && shot) {
          const kf = shot.keyframes.find((k) => k.id === hit.id)
          if (kf) {
            const isYHandle = hit.kind === 'kf-y'
            const kind = hit.kind === 'lookAt' ? 'lookAt' : 'kf'
            const vec = kind === 'lookAt' ? kf.lookAt : kf.pos
            if (vec) {
              const axis = (isYHandle || e.shiftKey) ? 'y' : 'xz'
              let grabOffset = [0, 0, 0]
              if (axis === 'y') {
                const y0 = cam.intersectVerticalLine(mx, my, vec[0], vec[2])
                grabOffset = [0, y0 !== null ? (vec[1] - y0) : 0, 0]
              } else {
                const h0 = cam.intersectHorizPlane(mx, my, vec[1])
                if (h0) grabOffset = [vec[0] - h0[0], 0, vec[2] - h0[2]]
              }
              state.selectedKeyframeId = kf.id
              state.dragging3d = {
                kind,
                id: kf.id,
                axis,
                cam,
                startVec: [...vec],
                startMx: mx,
                startMy: my,
                grabOffset,
                moved: false
              }
              switchRightTab('keyframe')
              renderInspectors()
              updateSpline3dCursor(hit)
              requestDrawAll()
              return
            }
          }
        }
        state.orbit3dDrag = {
          x: e.clientX,
          y: e.clientY,
          yaw: state.spline3dView.yaw,
          pitch: state.spline3dView.pitch
        }
        updateSpline3dCursor(null)
      })
    }

    // 3D quick camera presets
    document.querySelectorAll('[data-view3d]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.view3d
        if (preset === 'iso') { state.spline3dView.yaw = -38; state.spline3dView.pitch = 28 }
        else if (preset === 'top') { state.spline3dView.yaw = 0; state.spline3dView.pitch = 85 }
        else if (preset === 'front') { state.spline3dView.yaw = 0; state.spline3dView.pitch = 6 }
        else if (preset === 'side') { state.spline3dView.yaw = -90; state.spline3dView.pitch = 6 }
        requestDrawAll()
      })
    })
    document.getElementById('btn-fit-3d')?.addEventListener('click', () => {
      state.spline3dView = { ...state.spline3dView, yaw: -38, pitch: 28, zoom: 1.0, autoFit: true }
      requestDrawAll()
    })

    // Interactive Cubic-Bezier Canvas handle dragging
    const easingCanvas = document.getElementById('easing-canvas')
    if (easingCanvas) {
      easingCanvas.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return
        const shot = getActiveShot()
        const kf = shot?.keyframes?.find((k) => k.id === state.selectedKeyframeId)
        if (!kf) return
        if (normalizeEasingName(selectRegistry.get('select-kf-easing')?.value || kf.easing) === 'step') return
        const rect = easingCanvas.getBoundingClientRect()
        const mx = e.clientX - rect.left
        const my = e.clientY - rect.top
        const pts = state.activeBezierPts || parseCubicBezierParams(kf.easing)
        const [p1x, p1y] = bezierToCanvas(pts[0], pts[1], rect.width, rect.height)
        const [p2x, p2y] = bezierToCanvas(pts[2], pts[3], rect.width, rect.height)
        if (Math.hypot(mx - p1x, my - p1y) <= 12) {
          state.draggingBezierHandle = 1
          state.activeBezierPts = [...pts]
          state.easingDirty = true
        } else if (Math.hypot(mx - p2x, my - p2y) <= 12) {
          state.draggingBezierHandle = 2
          state.activeBezierPts = [...pts]
          state.easingDirty = true
        }
      })
    }

    const commitOrCancelActiveDrags = () => {
      let committedEdit = false
      if (state.draggingBezierHandle) {
        const shot = getActiveShot()
        const kf = shot?.keyframes?.find((k) => k.id === state.selectedKeyframeId)
        if (shot && kf && state.activeBezierPts) {
          const pts = state.activeBezierPts
          kf.easing = `cubicBezier(${pts[0].toFixed(2)},${pts[1].toFixed(2)},${pts[2].toFixed(2)},${pts[3].toFixed(2)})`
          state.easingDirty = false
          sendAction('keyframe:upsert', { shotId: shot.id, keyframe: stripThumbForRpc(kf) })
          committedEdit = true
        }
        state.draggingBezierHandle = null
      }
      state.orbit3dDrag = null
      state.pan3dDrag = null
      state.panningSpline = null
      state.panningTimeline = null
      if (state.dragging2d) {
        const drag = state.dragging2d
        state.dragging2d = null
        if (drag.moved) {
          const shot = getActiveShot()
          const kf = shot?.keyframes?.find((k) => k.id === drag.id)
          if (shot && kf) {
            sendAction('keyframe:upsert', { shotId: shot.id, keyframe: stripThumbForRpc(kf) })
            committedEdit = true
          }
          renderInspectors()
        }
      }
      if (state.dragging3d) {
        const drag = state.dragging3d
        state.dragging3d = null
        if (drag.moved) {
          const shot = getActiveShot()
          const kf = shot?.keyframes?.find((k) => k.id === drag.id)
          if (shot && kf) {
            sendAction('keyframe:upsert', { shotId: shot.id, keyframe: stripThumbForRpc(kf) })
            committedEdit = true
          }
          renderInspectors()
        }
      }
      if (state.draggingTimeline) {
        const shot = getActiveShot()
        if (shot && state.draggingTimeline.kind === 'kf') {
          const kf = shot.keyframes.find((k) => k.id === state.draggingTimeline.id)
          if (kf) {
            sendAction('keyframe:upsert', { shotId: shot.id, keyframe: stripThumbForRpc(kf) })
            committedEdit = true
          }
          renderInspectors()
        } else if (shot && state.draggingTimeline.kind === 'cue') {
          const cue = shot.cues.find((c) => c.id === state.draggingTimeline.id)
          if (cue) {
            sendAction('cue:upsert', { shotId: shot.id, cue })
            committedEdit = true
          }
          renderInspectors()
        }
        state.draggingTimeline = null
      }
      updateSpline2dCursor(state.spline2dHover)
      updateSpline3dCursor(state.spline3dHover)
      if (!committedEdit && state.deferredShotsUpdate) {
        state.shots = state.deferredShotsUpdate
        state.deferredShotsUpdate = null
        renderProjectsAndShots()
        renderInspectors()
      } else if (committedEdit) {
        state.deferredShotsUpdate = null
      }
      requestDrawAll()
    }

    window.addEventListener('blur', commitOrCancelActiveDrags)

    window.addEventListener('mousemove', (e) => {
      if (e.buttons === 0 && isAnyEditorDragActive()) {
        commitOrCancelActiveDrags()
        return
      }
      if (state.draggingBezierHandle && easingCanvas) {
        const rect = easingCanvas.getBoundingClientRect()
        const [bx, by] = canvasToBezier(e.clientX - rect.left, e.clientY - rect.top, rect.width, rect.height)
        const pts = state.activeBezierPts ? [...state.activeBezierPts] : [0.42, 0, 0.58, 1]
        if (state.draggingBezierHandle === 1) { pts[0] = Number(bx.toFixed(2)); pts[1] = Number(by.toFixed(2)) }
        else { pts[2] = Number(bx.toFixed(2)); pts[3] = Number(by.toFixed(2)) }
        state.activeBezierPts = pts
        const expr = `cubicBezier(${pts[0].toFixed(2)},${pts[1].toFixed(2)},${pts[2].toFixed(2)},${pts[3].toFixed(2)})`
        selectRegistry.get('select-kf-easing')?.setValue(expr)
        drawEasingPreview(expr)
        return
      }
      if (state.orbit3dDrag) {
        state.spline3dView.yaw = state.orbit3dDrag.yaw - (e.clientX - state.orbit3dDrag.x) * 0.45
        state.spline3dView.pitch = clamp(state.orbit3dDrag.pitch + (e.clientY - state.orbit3dDrag.y) * 0.35, -80, 88)
        requestDrawAll()
        return
      }
      if (state.pan3dDrag) {
        const dx = e.clientX - state.pan3dDrag.x
        const dy = e.clientY - state.pan3dDrag.y
        const { target, R, U, scale } = state.pan3dDrag
        state.spline3dView.target = [
          target[0] - dx * scale * R[0] + dy * scale * U[0],
          target[1] - dx * scale * R[1] + dy * scale * U[1],
          target[2] - dx * scale * R[2] + dy * scale * U[2]
        ]
        requestDrawAll()
        return
      }
      if (state.dragging3d && spline3dCanvas) {
        const drag = state.dragging3d
        const shot = getActiveShot()
        const kf = shot?.keyframes?.find((k) => k.id === drag.id)
        const vec = kf ? (drag.kind === 'lookAt' ? kf.lookAt : kf.pos) : null
        if (!kf || !vec) return
        const rect = spline3dCanvas.getBoundingClientRect()
        const mx = e.clientX - rect.left
        const my = e.clientY - rect.top
        if (!drag.moved && Math.hypot(mx - drag.startMx, my - drag.startMy) < 2) return
        drag.moved = true
        const cam = drag.cam
        const snap3d = (val) => (e.altKey ? Math.round(val * 100) / 100 : Math.round(val * 4) / 4)
        if (drag.axis === 'y') {
          const hitY = cam.intersectVerticalLine(mx, my, drag.startVec[0], drag.startVec[2])
          let nextY
          if (hitY !== null && Number.isFinite(hitY)) {
            nextY = hitY + drag.grabOffset[1]
          } else {
            const p0 = cam.project(drag.startVec[0], drag.startVec[1], drag.startVec[2])
            const sc = p0 ? Math.max(p0[3], 1) : (cam.focal / Math.max(cam.camDist, 1))
            nextY = drag.startVec[1] - (my - drag.startMy) / sc
          }
          vec[1] = clamp(snap3d(nextY), -64, 512)
        } else {
          const hit = cam.intersectHorizPlane(mx, my, drag.startVec[1])
          if (hit) {
            vec[0] = snap3d(hit[0] + drag.grabOffset[0])
            vec[2] = snap3d(hit[2] + drag.grabOffset[2])
          } else {
            // Near-horizontal viewing angle fallback: move along camera horizontal right/forward axes
            const p0 = cam.project(drag.startVec[0], drag.startVec[1], drag.startVec[2])
            const sc = p0 ? Math.max(p0[3], 1) : (cam.focal / Math.max(cam.camDist, 1))
            const dxW = (mx - drag.startMx) / sc
            const dyW = (my - drag.startMy) / sc
            const fLen = Math.max(0.01, Math.hypot(cam.B[0], cam.B[2]))
            const fx = cam.B[0] / fLen
            const fz = cam.B[2] / fLen
            vec[0] = snap3d(drag.startVec[0] + dxW * cam.R[0] + dyW * fx)
            vec[2] = snap3d(drag.startVec[2] + dxW * cam.R[2] + dyW * fz)
          }
        }
        updateKeyframeNumericFields(kf)
        requestDrawAll()
        return
      }
      if (state.panningSpline) {
        const rect = splineCanvas.getBoundingClientRect()
        const spec = get2dPlaneSpec(state.splineView.plane)
        const du = (e.clientX - rect.left - state.panningSpline.startX) / state.splineView.zoom
        const dv = ((e.clientY - rect.top - state.panningSpline.startY) / state.splineView.zoom) * spec.vSign
        state.splineView.panU = state.panningSpline.panU - du
        state.splineView.panV = state.panningSpline.panV - dv
        requestDrawAll()
      } else if (state.dragging2d) {
        const drag = state.dragging2d
        const shot = getActiveShot()
        const kf = shot?.keyframes?.find((k) => k.id === drag.id)
        const vec = kf ? (drag.kind === 'lookAt' ? kf.lookAt : kf.pos) : null
        if (!kf || !vec) return
        const rect = splineCanvas.getBoundingClientRect()
        const w = Math.max(1, Math.round(rect.width))
        const h = Math.max(1, Math.round(rect.height))
        const { spec, screenToWorld } = computeSplineTransform(shot, w, h)
        const [wu, wv] = screenToWorld(e.clientX - rect.left, e.clientY - rect.top)
        drag.moved = true
        vec[spec.uIdx] = snapCoord(wu + drag.offsetU, e)
        vec[spec.vIdx] = spec.vIdx === 1
          ? clamp(snapCoord(wv + drag.offsetV, e), -64, 512)
          : snapCoord(wv + drag.offsetV, e)
        updateKeyframeNumericFields(kf)
        requestDrawAll()
      } else if (state.panningTimeline) {
        const dSec = (e.clientX - state.panningTimeline.startX) / state.timelineZoom
        state.timelineScrollSec = Math.max(0, state.panningTimeline.startScroll - dSec)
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
          if (kf) { kf.t = t; updateKeyframeNumericFields(kf); requestDrawAll() }
        } else if (state.draggingTimeline.kind === 'cue' && shot) {
          const cue = shot.cues.find((c) => c.id === state.draggingTimeline.id)
          if (cue) { cue.t = t; setInputValueSafe('cue-t', Number(cue.t).toFixed(2)); requestDrawAll() }
        }
      }
    })

    window.addEventListener('mouseup', commitOrCancelActiveDrags)

    const tlCanvas = document.getElementById('timeline-canvas')
    tlCanvas.addEventListener('contextmenu', (e) => e.preventDefault())
    tlCanvas.addEventListener('wheel', (e) => {
      if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault()
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY
        state.timelineScrollSec = Math.max(0, state.timelineScrollSec + delta / Math.max(state.timelineZoom, 10))
        requestDrawAll()
      }
    }, { passive: false })
    tlCanvas.addEventListener('mousedown', (e) => {
      const rect = tlCanvas.getBoundingClientRect()
      const mx = e.clientX - rect.left
      const my = e.clientY - rect.top
      if (mx < LABEL_W) return
      if (e.button === 1 || e.button === 2) {
        state.panningTimeline = { startX: e.clientX, startScroll: state.timelineScrollSec }
        return
      }
      if (e.button !== 0) return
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
      if (shot && my >= TRACK_OV_Y && my <= TRACK_OV_Y + TRACK_OV_H) {
        const ovs = shot.overlays || []
        for (let oi = ovs.length - 1; oi >= 0; oi--) {
          const ov = ovs[oi]
          const x0 = timeToX(ov.inT ?? 0)
          const x1 = Math.max(x0 + 14, timeToX(ov.outT ?? (ov.inT + 2)))
          if (mx >= x0 && mx <= x1) {
            state.selectedOverlayId = ov.id
            switchRightTab('overlay')
            renderInspectors()
            requestDrawAll()
            return
          }
        }
      }
      state.isLocalPlaying = false
      state.previewSync = null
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
    document.getElementById('right-tab-overlay')?.classList.toggle('hidden', tab !== 'overlay')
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
        { value: 'smoothstep', label: 'smoothstep (平滑标准)' },
        { value: 'smootherstep', label: 'smootherstep (超柔滑)' },
        { value: 'linear', label: 'linear (匀速)' },
        { value: 'step', label: 'step (跳切/阶跃)' },
        { value: 'easeInSine', label: 'easeInSine (正弦缓入)' },
        { value: 'easeOutSine', label: 'easeOutSine (正弦缓出)' },
        { value: 'easeInOutSine', label: 'easeInOutSine (正弦进出)' },
        { value: 'easeInQuad', label: 'easeInQuad (二次缓入)' },
        { value: 'easeOutQuad', label: 'easeOutQuad (二次缓出)' },
        { value: 'easeInOutQuad', label: 'easeInOutQuad (二次进出)' },
        { value: 'easeInCubic', label: 'easeInCubic (三次缓入)' },
        { value: 'easeOutCubic', label: 'easeOutCubic (三次缓出)' },
        { value: 'easeInOutCubic', label: 'easeInOutCubic (电影级进出)' },
        { value: 'easeInQuart', label: 'easeInQuart (四次缓入)' },
        { value: 'easeOutQuart', label: 'easeOutQuart (四次缓出)' },
        { value: 'easeInOutQuart', label: 'easeInOutQuart (四次进出)' },
        { value: 'easeInQuint', label: 'easeInQuint (五次缓入)' },
        { value: 'easeOutQuint', label: 'easeOutQuint (五次缓出)' },
        { value: 'easeInOutQuint', label: 'easeInOutQuint (五次进出)' },
        { value: 'easeInExpo', label: 'easeInExpo (指数急加速)' },
        { value: 'easeOutExpo', label: 'easeOutExpo (指数急停)' },
        { value: 'easeInOutExpo', label: 'easeInOutExpo (指数冲刺)' },
        { value: 'easeInCirc', label: 'easeInCirc (圆形缓入)' },
        { value: 'easeOutCirc', label: 'easeOutCirc (圆形缓出)' },
        { value: 'easeInOutCirc', label: 'easeInOutCirc (圆形进出)' },
        { value: 'easeInBack', label: 'easeInBack (蓄力回拉)' },
        { value: 'easeOutBack', label: 'easeOutBack (弹性过冲)' },
        { value: 'easeInOutBack', label: 'easeInOutBack (双向过冲)' },
        { value: 'cubicBezier(0.25,0.10,0.25,1.00)', label: 'cubicBezier (标准贝塞尔)' },
        { value: 'cubicBezier(0.65,0.00,0.35,1.00)', label: 'cubicBezier (戏剧加速)' }
      ],
      (val) => {
        state.easingDirty = true
        state.activeBezierPts = parseCubicBezierParams(val)
        drawEasingPreview(val)
      }
    )

    createNwSelect(
      'select-preview-lead-in',
      [
        { value: '0', label: '0.00s (立即起动)' },
        { value: '0.15', label: '0.15s (推荐防丢首帧)' },
        { value: '0.3', label: '0.30s (重光影稳态)' },
        { value: '0.5', label: '0.50s (高延迟缓冲)' }
      ],
      (val) => persistSettingsPatch({ previewLeadInSec: Number(val) })
    )

    createNwSelect('select-shot-group', [{ value: '', label: '未分组' }], (val) => {
      if (!state.selectedShotId) return
      sendAction('group:moveShot', { shotId: state.selectedShotId, groupId: val || null })
    })

    const CUE_PAYLOAD_PRESETS = {
      time: '{"value":1000}',
      weather: '{"value":"clear","duration":600}',
      command: '{"command":"title @a actionbar §bNEMC Cinema"}',
      fov: '{"fov":45,"duration":1.2,"easing":"easeInOutCubic"}',
      camera_fx: '{"vignette":0.3}',
      sound: '{"sound":"random.levelup","volume":1.0,"pitch":1.0}',
      vfx_box: '{"minPos":[0,68,0],"maxPos":[4,72,4],"style":"scan_volume","color":[0.36,0.85,1.0],"duration":4.0,"label":"核心模块"}',
      vfx_beam: '{"points":[[0,70,0],[8,70,0],[8,70,6]],"speed":5.0,"pulseCount":3,"duration":4.0}',
      block_anim: '{"style":"drop_bounce","staggerSec":0.08,"blocks":[{"pos":[0,68,0],"name":"minecraft:iron_block"}],"sound":"dig.stone"}',
      vfx_clear: '{}',
      event: '{"name":"custom_trigger"}',
      scene_snapshot: '{}',
      scene_restore: '{}'
    }

    createNwSelect(
      'select-cue-type',
      [
        { value: 'time', label: 'time (时间)' },
        { value: 'weather', label: 'weather (天气)' },
        { value: 'command', label: 'command (指令)' },
        { value: 'fov', label: 'fov (镜头变焦)' },
        { value: 'camera_fx', label: 'camera_fx (镜头特效)' },
        { value: 'sound', label: 'sound (游戏音效)' },
        { value: 'vfx_box', label: 'vfx_box (3D 高亮框)' },
        { value: 'vfx_beam', label: 'vfx_beam (3D 能量流光)' },
        { value: 'block_anim', label: 'block_anim (方块落位动画)' },
        { value: 'vfx_clear', label: 'vfx_clear (清空特效)' },
        { value: 'event', label: 'event (事件)' },
        { value: 'scene_snapshot', label: 'scene_snapshot (快照)' },
        { value: 'scene_restore', label: 'scene_restore (恢复)' }
      ],
      (val) => {
        const inp = document.getElementById('cue-payload')
        if (inp && CUE_PAYLOAD_PRESETS[val]) {
          inp.value = CUE_PAYLOAD_PRESETS[val]
        }
      }
    )

    createNwSelect(
      'select-audio-export-mode',
      [
        { value: 'both', label: '成品 + 分轨双出 (推荐)' },
        { value: 'muxed', label: '仅混音直出 MP4' },
        { value: 'multi_track', label: 'MP4 多独立音轨' },
        { value: 'stems', label: '仅导出分离音轨目录' }
      ],
      (val) => persistSettingsPatch({ audioExportMode: val })
    )

    createNwSelect(
      'select-ov-type',
      [
        { value: 'html', label: 'HTML 商业模板' },
        { value: 'jsonui', label: 'JSON UI Engine' },
        { value: 'image', label: '透明 PNG 图片' }
      ],
      (val) => {
        document.getElementById('ov-jsonui-fields')?.classList.toggle('hidden', val !== 'jsonui')
        document.getElementById('ov-image-fields')?.classList.toggle('hidden', val !== 'image')
        selectRegistry.get('select-ov-template')?.setDisabled(val !== 'html')
      }
    )

    createNwSelect('select-ov-template', [
      { value: 'lower_third', label: '下三分之一标注' },
      { value: 'title_card', label: '居中章节标题卡' },
      { value: 'machine_callout', label: '3D 机器指示卡' },
      { value: 'cinematic_bar', label: '电影宽幅信息条' },
      { value: 'custom', label: '自定义 HTML 代码' }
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
      'set-follow-player': 'followPlayer',
      'set-camera-shake': 'cameraShakeEnabled',
      'set-auto-anchor': 'autoAnchorPresets',
      'set-zero-drop': 'zeroDrop',
      'set-exact-frame-stop': 'exactFrameStop',
      'set-fast-stop': 'fastStop',
      'set-warmup-chunks': 'warmupChunks',
      'set-reset-scene': 'resetSceneBetweenTakes',
      'set-auto-focus': 'autoFocusOnPreview',
      'set-export-meta': 'exportMetaSidecar',
      'set-grab-thumbs': 'grabKeyframeThumbs',
      'set-record-audio': 'recordAudio',
      'set-audio-process-only': 'audioProcessOnly',
      'set-export-clean-plate': 'exportCleanPlate'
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
      } else if (swId === 'sw-constant-speed') {
        if (state.selectedShotId) {
          sendAction('shot:update', { shotId: state.selectedShotId, patch: { constantSpeed: checked } })
        }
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
        document.getElementById('pane-spline').classList.toggle('hidden', state.viewportMode === 'media' || state.viewportMode === 'spline3d')
        document.getElementById('pane-spline3d').classList.toggle('hidden', state.viewportMode !== 'spline3d')
        document.getElementById('pane-media').classList.toggle('hidden', state.viewportMode === 'spline' || state.viewportMode === 'spline3d')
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
    bindSettingInput('set-output-dir', 'outputDir', (v) => String(v || '').trim())
    bindSettingInput('set-ffmpeg-path', 'ffmpegPath', (v) => String(v || '').trim())
    bindSettingInput('set-bgm-path', 'bgmPath', (v) => String(v || '').trim())
    bindSettingInput('set-bgm-gain', 'bgmGainDb', (v) => { const n = Number(v); return Number.isFinite(n) ? Math.max(-36, Math.min(12, n)) : undefined })

    document.getElementById('btn-preview-play').addEventListener('click', () => {
      if (!state.selectedShotId) return
      stopLocalPlaybackLoop()
      state.playhead = 0
      requestDrawAll()
      sendAction('director:preview', {
        instanceId: state.selectedInstanceId,
        shotId: state.selectedShotId,
        startAt: 0
      })
    })

    document.getElementById('btn-preview-here').addEventListener('click', () => {
      if (!state.selectedShotId) return
      stopLocalPlaybackLoop()
      sendAction('director:preview', {
        instanceId: state.selectedInstanceId,
        shotId: state.selectedShotId,
        startAt: state.playhead
      })
    })

    document.getElementById('btn-toggle-3d-path').addEventListener('click', () => {
      const next = !Boolean(state.settings.show3dPath)
      state.settings.show3dPath = next
      renderTopBar()
      const shot = getActiveShot()
      const kfIdx = shot ? Math.max(0, shot.keyframes.findIndex((k) => k.id === state.selectedKeyframeId)) : 0
      sendAction('director:toggle3dPath', {
        instanceId: state.selectedInstanceId,
        shotId: state.selectedShotId,
        enabled: next,
        selectedKfIndex: kfIdx
      })
    })

    document.getElementById('btn-toggle-guides').addEventListener('click', () => {
      const next = !Boolean(state.settings.showGuides)
      state.settings.showGuides = next
      renderTopBar()
      sendAction('director:toggleGuides', {
        instanceId: state.selectedInstanceId,
        enabled: next
      })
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
      stopLocalPlaybackLoop()
      sendAction('recording:stop', { instanceId: state.selectedInstanceId })
    })

    document.getElementById('btn-anchor-shot').addEventListener('click', () => {
      if (!state.selectedShotId) return
      state.splineView.autoFit = true
      state.spline3dView.autoFit = true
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
    document.getElementById('btn-reset-output-dir')?.addEventListener('click', () => {
      persistSettingsPatch({ outputDir: '' }, { silent: false })
    })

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

    document.getElementById('shot-search').addEventListener('input', (e) => {
      state.shotSearch = String(e.target.value || '')
      renderProjectsAndShots()
    })

    document.getElementById('btn-new-group').addEventListener('click', () => {
      openInputModal({
        title: '新建镜头分组',
        label: '分组名称（如：第一幕-开场空镜）',
        value: `分组 #${state.groups.length + 1}`,
        showColors: true,
        color: GROUP_COLORS[state.groups.length % GROUP_COLORS.length],
        onConfirm: (nameVal, colorVal) => {
          if (!nameVal) return
          sendAction('group:create', { name: nameVal, color: colorVal, projectId: state.selectedProjectId || null })
        }
      })
    })

    document.getElementById('btn-create-dolly-zoom').addEventListener('click', () => {
      state.splineView.autoFit = true
      state.spline3dView.autoFit = true
      sendAction('director:createDollyZoom', {
        instanceId: state.selectedInstanceId,
        startFov: 95,
        endFov: 35,
        startDist: 10,
        duration: 4.0
      })
    })

    document.getElementById('btn-create-orbit-helix').addEventListener('click', () => {
      state.splineView.autoFit = true
      state.spline3dView.autoFit = true
      sendAction('director:createOrbitHelix', {
        instanceId: state.selectedInstanceId,
        radius: 14,
        turns: 1.0,
        startYOffset: 2,
        endYOffset: 10,
        duration: 8.0,
        samples: 9
      })
    })

    document.getElementById('btn-jump-kf').addEventListener('click', () => {
      if (!state.selectedShotId || !state.selectedKeyframeId) return
      sendAction('director:jumpToKeyframe', {
        instanceId: state.selectedInstanceId,
        shotId: state.selectedShotId,
        keyframeId: state.selectedKeyframeId
      })
    })

    document.getElementById('btn-overwrite-kf').addEventListener('click', () => {
      if (!state.selectedShotId || !state.selectedKeyframeId) return
      sendAction('director:overwriteKeyframe', {
        instanceId: state.selectedInstanceId,
        shotId: state.selectedShotId,
        keyframeId: state.selectedKeyframeId
      })
    })

    document.getElementById('btn-pick-lookat').addEventListener('click', () => {
      if (!state.selectedShotId || !state.selectedKeyframeId) return
      sendAction('director:pickLookAt', {
        instanceId: state.selectedInstanceId,
        shotId: state.selectedShotId,
        keyframeId: state.selectedKeyframeId
      })
    })

    document.querySelectorAll('#kf-nudge-pad [data-nudge]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const shot = getActiveShot()
        const kf = shot?.keyframes?.find((k) => k.id === state.selectedKeyframeId)
        if (!shot || !kf) return
        const dir = btn.dataset.nudge
        const step = 0.5
        const effRot = Array.isArray(kf.lookAt) && kf.lookAt.length === 3
          ? computeLookAtRot(kf.pos, kf.lookAt, kf.rot[2])
          : kf.rot
        const pRad = (Number(effRot[0]) * Math.PI) / 180
        const yRad = (Number(effRot[1]) * Math.PI) / 180
        const fwd = [-Math.sin(yRad) * Math.cos(pRad), -Math.sin(pRad), Math.cos(yRad) * Math.cos(pRad)]
        const right = [-Math.cos(yRad), 0, -Math.sin(yRad)]
        const delta = [0, 0, 0]
        if (dir === 'fwd') { delta[0] = fwd[0] * step; delta[1] = fwd[1] * step; delta[2] = fwd[2] * step }
        else if (dir === 'back') { delta[0] = -fwd[0] * step; delta[1] = -fwd[1] * step; delta[2] = -fwd[2] * step }
        else if (dir === 'right') { delta[0] = right[0] * step; delta[2] = right[2] * step }
        else if (dir === 'left') { delta[0] = -right[0] * step; delta[2] = -right[2] * step }
        else if (dir === 'up') { delta[1] = step }
        else if (dir === 'down') { delta[1] = -step }
        const nextPos = [
          Number((kf.pos[0] + delta[0]).toFixed(2)),
          Number((kf.pos[1] + delta[1]).toFixed(2)),
          Number((kf.pos[2] + delta[2]).toFixed(2))
        ]
        const nextKf = stripThumbForRpc({ ...kf, pos: nextPos })
        const res = await sendAction('keyframe:upsert', { shotId: shot.id, keyframe: nextKf })
        if (res && res.ok !== false && state.selectedInstanceId) {
          await sendAction('director:jumpToKeyframe', {
            instanceId: state.selectedInstanceId,
            shotId: shot.id,
            keyframeId: kf.id
          })
        }
      })
    })

    document.getElementById('btn-retime-faster').addEventListener('click', () => {
      const shot = getActiveShot()
      if (!shot) return
      const curDur = getShotDuration(shot)
      if (curDur <= 0.1) return
      sendAction('shot:retime', { shotId: shot.id, op: 'scale', value: Math.max(0.5, curDur * 0.75) })
    })
    document.getElementById('btn-retime-slower').addEventListener('click', () => {
      const shot = getActiveShot()
      if (!shot) return
      const curDur = getShotDuration(shot)
      if (curDur <= 0.1) return
      sendAction('shot:retime', { shotId: shot.id, op: 'scale', value: Math.max(0.5, curDur * 1.35) })
    })
    document.getElementById('btn-retime-equalize').addEventListener('click', () => {
      if (!state.selectedShotId) return
      sendAction('shot:retime', { shotId: state.selectedShotId, op: 'equalize' })
    })
    document.getElementById('btn-retime-reverse').addEventListener('click', () => {
      if (!state.selectedShotId) return
      sendAction('shot:retime', { shotId: state.selectedShotId, op: 'reverse' })
    })
    document.getElementById('btn-retime-custom').addEventListener('click', () => {
      const shot = getActiveShot()
      if (!shot) return
      const curDur = getShotDuration(shot)
      openInputModal({
        title: '设置镜头精确总时长',
        label: '目标总时长（秒）',
        value: curDur.toFixed(2),
        showColors: false,
        onConfirm: (val) => {
          const targetSec = Number(val)
          if (!Number.isFinite(targetSec) || targetSec < 0.5) {
            showToast('请输入有效的目标时长（>= 0.5s）', 'error')
            return false
          }
          sendAction('shot:retime', { shotId: shot.id, op: 'scale', value: targetSec })
        }
      })
    })

    // Input modal wiring
    document.getElementById('btn-close-input-modal').addEventListener('click', closeInputModal)
    document.getElementById('btn-cancel-input-modal').addEventListener('click', closeInputModal)
    document.getElementById('btn-confirm-input-modal').addEventListener('click', () => {
      const val = document.getElementById('input-modal-field').value.trim()
      const cb = inputModalHandler
      if (typeof cb === 'function') {
        const keepOpen = cb(val, inputModalColor) === false
        if (keepOpen) return
      }
      closeInputModal()
    })
    document.getElementById('input-modal-field').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        document.getElementById('btn-confirm-input-modal').click()
      } else if (e.key === 'Escape') {
        closeInputModal()
      }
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

    document.getElementById('btn-apply-kf').addEventListener('click', async () => {
      const shot = getActiveShot()
      if (!shot || !state.selectedKeyframeId) return
      const useLook = getSwitch('kf-lookat-enabled')
      const tVal = Number(document.getElementById('kf-t').value)
      const dwellVal = Number(document.getElementById('kf-dwell').value)
      const fovVal = Number(document.getElementById('kf-fov').value)
      const posVals = [
        Number(document.getElementById('kf-x').value),
        Number(document.getElementById('kf-y').value),
        Number(document.getElementById('kf-z').value)
      ]
      const rotVals = [
        Number(document.getElementById('kf-pitch').value),
        Number(document.getElementById('kf-yaw').value),
        Number(document.getElementById('kf-roll').value)
      ]
      const lookVals = useLook
        ? [
            Number(document.getElementById('kf-lx').value),
            Number(document.getElementById('kf-ly').value),
            Number(document.getElementById('kf-lz').value)
          ]
        : null
      if (![tVal, dwellVal, fovVal, ...posVals, ...rotVals, ...(lookVals || [])].every(Number.isFinite)) {
        showToast('关键帧包含无效数字，请检查输入', 'error')
        return
      }
      state.easingDirty = false
      const res = await sendAction('keyframe:upsert', {
        shotId: shot.id,
        keyframe: {
          id: state.selectedKeyframeId,
          t: tVal,
          dwell: dwellVal,
          fov: fovVal,
          pos: posVals,
          rot: rotVals,
          easing: selectRegistry.get('select-kf-easing')?.value || 'smoothstep',
          lookAt: lookVals
        }
      })
      if (res && res.ok !== false) showToast('关键帧参数已更新', 'success')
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

    document.getElementById('btn-add-overlay')?.addEventListener('click', () => {
      if (!state.selectedShotId) return
      switchRightTab('overlay')
      const inT = Number(state.playhead.toFixed(2))
      sendAction('overlay:upsert', {
        shotId: state.selectedShotId,
        overlay: {
          name: '新字幕叠层',
          type: 'html',
          inT,
          outT: Number((inT + 3.0).toFixed(2)),
          source: {
            template: 'lower_third',
            title: '新章节标题',
            subtitle: '副标题描述',
            badge: '01 // SCENE',
            accentColor: '#5b9bff'
          }
        }
      })
    })

    document.getElementById('btn-apply-overlay')?.addEventListener('click', () => {
      if (!state.selectedShotId || !state.selectedOverlayId) return
      const shot = getActiveShot()
      const existing = shot?.overlays?.find((o) => o.id === state.selectedOverlayId) || null
      const type = selectRegistry.get('select-ov-type')?.value || 'html'
      const template = selectRegistry.get('select-ov-template')?.value || 'lower_third'
      const title = document.getElementById('ov-title')?.value?.trim() || existing?.name || '叠层元素'
      const inT = Number(document.getElementById('ov-in')?.value) || 0
      const outT = Number(document.getElementById('ov-out')?.value) || inT + 3
      sendAction('overlay:upsert', {
        shotId: state.selectedShotId,
        overlay: {
          ...(existing || {}),
          id: state.selectedOverlayId,
          name: title,
          type,
          inT,
          outT,
          source: {
            ...(existing?.source || {}),
            template,
            title,
            subtitle: document.getElementById('ov-subtitle')?.value || '',
            badge: document.getElementById('ov-badge')?.value || '',
            accentColor: document.getElementById('ov-accent')?.value?.trim() || '#5b9bff',
            jsonUiDir: document.getElementById('ov-jsonui-dir')?.value?.trim() || '',
            screenName: document.getElementById('ov-jsonui-screen')?.value?.trim() || '',
            isolateNodePath: document.getElementById('ov-jsonui-isolate')?.value?.trim() || '',
            filePath: document.getElementById('ov-image-path')?.value?.trim() || ''
          }
        }
      })
    })

    document.getElementById('btn-delete-overlay')?.addEventListener('click', () => {
      if (!state.selectedShotId || !state.selectedOverlayId) return
      sendAction('overlay:delete', { shotId: state.selectedShotId, overlayId: state.selectedOverlayId })
    })

    document.getElementById('btn-tl-start').addEventListener('click', () => {
      state.playhead = 0
      throttledSeekGame(0)
      requestDrawAll()
    })
    document.getElementById('btn-tl-play').addEventListener('click', () => {
      if (state.isLocalPlaying) {
        stopLocalPlaybackLoop()
      } else {
        state.previewSync = null
        startLocalPlaybackLoop()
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
    document.getElementById('btn-confirm-import').addEventListener('click', async () => {
      const raw = String(modalText.value || '').trim()
      if (!raw) {
        showToast('请先粘贴有效的镜头 JSON 内容', 'error')
        return
      }
      try {
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object') {
          showToast('JSON 根节点必须为镜头对象或镜头数组', 'error')
          return
        }
      } catch (err) {
        showToast(`JSON 格式无效：${err instanceof Error ? err.message : String(err)}`, 'error')
        return
      }
      const res = await sendAction('shot:import', { jsonText: raw, projectId: state.selectedProjectId || null })
      if (res && res.ok !== false) {
        closeModal()
      }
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

      const dragBusy = isAnyEditorDragActive()
      if (Array.isArray(p.shots)) {
        if (dragBusy) {
          state.deferredShotsUpdate = p.shots
        } else {
          state.shots = p.shots
          state.deferredShotsUpdate = null
        }
      }
      if (Array.isArray(p.groups)) state.groups = p.groups
      if (Array.isArray(p.takes)) state.takes = p.takes
      if (Array.isArray(p.projects)) state.projects = p.projects
      if (Array.isArray(p.instances)) state.instances = p.instances
      if (typeof p.takesDir === 'string') state.takesDir = p.takesDir
      if (p.settings) state.settings = { ...state.settings, ...p.settings }
      if (p.health) state.health = { ...state.health, ...p.health }
      if (p.job) state.job = { ...state.job, ...p.job }

      if (!dragBusy) {
        if (p.selectedShotId && state.shots.some((s) => s.id === p.selectedShotId)) {
          state.selectedShotId = p.selectedShotId
        } else if (!state.selectedShotId || !state.shots.some((s) => s.id === state.selectedShotId)) {
          state.selectedShotId = state.shots[0]?.id || null
        }
      }

      const activeShot = getActiveShot()
      const shotSwitched = !dragBusy && state.selectedShotId !== prevShotId
      const shotUpdated = Boolean(!dragBusy && activeShot && activeShot.updatedAt && activeShot.updatedAt !== prevUpdatedAt)
      if (shotSwitched) {
        stopLocalPlaybackLoop()
        if (activeShot && state.selectedProjectId && activeShot.projectId && activeShot.projectId !== state.selectedProjectId) {
          state.selectedProjectId = ''
        }
        state.selectedKeyframeId = activeShot?.keyframes?.[0]?.id || null
        state.selectedCueId = activeShot?.cues?.[0]?.id || null
        state.selectedOverlayId = activeShot?.overlays?.[0]?.id || null
        state.easingDirty = false
        state.playhead = 0
        state.timelineScrollSec = 0
        state.splineView.autoFit = true
        state.spline3dView.autoFit = true
      } else if (shotUpdated) {
        if (!activeShot.keyframes.some((k) => k.id === state.selectedKeyframeId)) {
          state.selectedKeyframeId = activeShot.keyframes[0]?.id || null
          state.easingDirty = false
        }
        if (!activeShot.cues.some((c) => c.id === state.selectedCueId)) {
          state.selectedCueId = activeShot.cues[0]?.id || null
        }
        if (!(activeShot.overlays || []).some((o) => o.id === state.selectedOverlayId)) {
          state.selectedOverlayId = activeShot.overlays?.[0]?.id || null
        }
        if (p.autoFitSpline) {
          state.splineView.autoFit = true
          state.spline3dView.autoFit = true
        }
      }
      if (state.job.active && state.previewSync) {
        stopLocalPlaybackLoop()
      }

      if (p.selectedTakeId) state.selectedTakeId = p.selectedTakeId
      if (p.previewStarted && typeof p.previewStarted === 'object') {
        const ps = p.previewStarted
        state.playhead = Number(ps.startT) || 0
        state.previewSync = {
          startT: Number(ps.startT) || 0,
          leadInSec: Number(ps.leadInSec) || 0,
          duration: Number(ps.duration) || 0,
          ackPerfTs: performance.now()
        }
        startLocalPlaybackLoop()
      }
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
    if (window.parent && event.source !== window.parent) return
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
