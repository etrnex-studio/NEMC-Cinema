// Pure-JS camera spline, easing, dwell, shortest-arc rotation, and look-at math
// matching cinema_director_bp's common/spline.py (centripetal Catmull-Rom alpha=0.5).

const DEG_PER_RAD = 180 / Math.PI

export function clamp(val, min, max) {
  return val < min ? min : val > max ? max : val
}

export function lerp(a, b, t) {
  return a + (b - a) * t
}

export function normalizeAngleDeg(deg) {
  let a = ((deg + 180) % 360 + 360) % 360 - 180
  if (a === -180) a = 180
  return a
}

export function shortestAngleDeltaDeg(fromDeg, toDeg) {
  let d = ((toDeg - fromDeg + 180) % 360 + 360) % 360 - 180
  if (d === -180 && toDeg > fromDeg) d = 180
  return d
}

export function lerpAngleDeg(fromDeg, toDeg, t) {
  return normalizeAngleDeg(fromDeg + shortestAngleDeltaDeg(fromDeg, toDeg) * t)
}

function numOr(v, fallback) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function solveCubicBezier(u, x1, y1, x2, y2) {
  const cx1 = clamp(numOr(x1, 0), 0, 1)
  const cy1 = numOr(y1, 0)
  const cx2 = clamp(numOr(x2, 1), 0, 1)
  const cy2 = numOr(y2, 1)

  const sampleX = (t) => 3 * (1 - t) * (1 - t) * t * cx1 + 3 * (1 - t) * t * t * cx2 + t * t * t
  const sampleY = (t) => 3 * (1 - t) * (1 - t) * t * cy1 + 3 * (1 - t) * t * t * cy2 + t * t * t
  const sampleDX = (t) =>
    3 * (1 - t) * (1 - t) * cx1 + 6 * (1 - t) * t * (cx2 - cx1) + 3 * t * t * (1 - cx2)

  let t = u
  for (let i = 0; i < 8; i++) {
    const xErr = sampleX(t) - u
    if (Math.abs(xErr) < 1e-6) break
    const dx = sampleDX(t)
    if (Math.abs(dx) < 1e-6) break
    t = clamp(t - xErr / dx, 0, 1)
  }
  // Fallback bisection if Newton didn't converge cleanly
  let lo = 0
  let hi = 1
  if (Math.abs(sampleX(t) - u) > 1e-4) {
    t = u
    for (let i = 0; i < 16; i++) {
      const x = sampleX(t)
      if (Math.abs(x - u) < 1e-6) break
      if (x < u) lo = t
      else hi = t
      t = 0.5 * (lo + hi)
    }
  }
  return sampleY(t)
}

export const CANONICAL_EASINGS = Object.freeze([
  'linear',
  'step',
  'smoothstep',
  'smootherstep',
  'easeInSine',
  'easeOutSine',
  'easeInOutSine',
  'easeInQuad',
  'easeOutQuad',
  'easeInOutQuad',
  'easeInCubic',
  'easeOutCubic',
  'easeInOutCubic',
  'easeInQuart',
  'easeOutQuart',
  'easeInOutQuart',
  'easeInQuint',
  'easeOutQuint',
  'easeInOutQuint',
  'easeInExpo',
  'easeOutExpo',
  'easeInOutExpo',
  'easeInCirc',
  'easeOutCirc',
  'easeInOutCirc',
  'easeInBack',
  'easeOutBack',
  'easeInOutBack'
])

const EASING_ALIASES = Object.freeze({
  linear: 'linear',
  none: 'linear',
  step: 'step',
  hold: 'step',
  constant: 'step',
  smoothstep: 'smoothstep',
  smooth_step: 'smoothstep',
  smootherstep: 'smootherstep',
  smoother_step: 'smootherstep',
  ease: 'easeInOutCubic',
  easein: 'easeInCubic',
  ease_in: 'easeInCubic',
  easeout: 'easeOutCubic',
  ease_out: 'easeOutCubic',
  easeinout: 'easeInOutCubic',
  ease_in_out: 'easeInOutCubic',
  easeinsine: 'easeInSine',
  ease_in_sine: 'easeInSine',
  easeoutsine: 'easeOutSine',
  ease_out_sine: 'easeOutSine',
  easeinoutsine: 'easeInOutSine',
  ease_in_out_sine: 'easeInOutSine',
  easeinquad: 'easeInQuad',
  ease_in_quad: 'easeInQuad',
  easeoutquad: 'easeOutQuad',
  ease_out_quad: 'easeOutQuad',
  easeinoutquad: 'easeInOutQuad',
  ease_in_out_quad: 'easeInOutQuad',
  easeincubic: 'easeInCubic',
  ease_in_cubic: 'easeInCubic',
  easeoutcubic: 'easeOutCubic',
  ease_out_cubic: 'easeOutCubic',
  easeinoutcubic: 'easeInOutCubic',
  ease_in_out_cubic: 'easeInOutCubic',
  easeinquart: 'easeInQuart',
  ease_in_quart: 'easeInQuart',
  easeoutquart: 'easeOutQuart',
  ease_out_quart: 'easeOutQuart',
  easeinoutquart: 'easeInOutQuart',
  ease_in_out_quart: 'easeInOutQuart',
  easeinquint: 'easeInQuint',
  ease_in_quint: 'easeInQuint',
  easeoutquint: 'easeOutQuint',
  ease_out_quint: 'easeOutQuint',
  easeinoutquint: 'easeInOutQuint',
  ease_in_out_quint: 'easeInOutQuint',
  easeinexpo: 'easeInExpo',
  ease_in_expo: 'easeInExpo',
  easeoutexpo: 'easeOutExpo',
  ease_out_expo: 'easeOutExpo',
  easeinoutexpo: 'easeInOutExpo',
  ease_in_out_expo: 'easeInOutExpo',
  easeincirc: 'easeInCirc',
  ease_in_circ: 'easeInCirc',
  easeoutcirc: 'easeOutCirc',
  ease_out_circ: 'easeOutCirc',
  easeinoutcirc: 'easeInOutCirc',
  ease_in_out_circ: 'easeInOutCirc',
  easeinback: 'easeInBack',
  ease_in_back: 'easeInBack',
  easeoutback: 'easeOutBack',
  ease_out_back: 'easeOutBack',
  easeinoutback: 'easeInOutBack',
  ease_in_out_back: 'easeInOutBack'
})

const CUBIC_BEZIER_RE = /^\s*cubic[-_]?bezier\s*\(\s*([^,]+)\s*,\s*([^,]+)\s*,\s*([^,]+)\s*,\s*([^)]+)\s*\)\s*$/i

export function normalizeEasingName(easing) {
  if (!easing) return 'smoothstep'
  if (typeof easing === 'object') {
    const etype = String(easing.type || '').toLowerCase().replace(/[-_]/g, '')
    if (etype === 'cubicbezier') {
      const pts = Array.isArray(easing.points) && easing.points.length === 4
        ? easing.points
        : [easing.x1 ?? 0.42, easing.y1 ?? 0, easing.x2 ?? 0.58, easing.y2 ?? 1]
      const x1 = clamp(numOr(pts[0], 0), 0, 1)
      const y1 = numOr(pts[1], 0)
      const x2 = clamp(numOr(pts[2], 1), 0, 1)
      const y2 = numOr(pts[3], 1)
      return `cubicBezier(${x1},${y1},${x2},${y2})`
    }
    if (easing.type) return normalizeEasingName(easing.type)
    return 'smoothstep'
  }
  const str = String(easing).trim()
  if (!str) return 'smoothstep'
  const m = CUBIC_BEZIER_RE.exec(str)
  if (m) {
    const x1 = clamp(Number(m[1]), 0, 1)
    const y1 = Number(m[2])
    const x2 = clamp(Number(m[3]), 0, 1)
    const y2 = Number(m[4])
    if ([x1, y1, x2, y2].every(Number.isFinite)) {
      return `cubicBezier(${x1},${y1},${x2},${y2})`
    }
    return 'smoothstep'
  }
  const key = str.toLowerCase().replace(/[-\s]+/g, '_')
  return EASING_ALIASES[key] || EASING_ALIASES[key.replace(/_/g, '')] || 'smoothstep'
}

export function parseEasingSpec(easing) {
  if (!easing) return { kind: 'smoothstep' }
  if (typeof easing === 'object' && String(easing.type || '').toLowerCase().replace(/[-_]/g, '') === 'cubicbezier') {
    const pts = Array.isArray(easing.points) && easing.points.length === 4 ? easing.points : null
    const x1 = Number(pts ? pts[0] : (easing.x1 ?? 0.42))
    const y1 = Number(pts ? pts[1] : (easing.y1 ?? 0))
    const x2 = Number(pts ? pts[2] : (easing.x2 ?? 0.58))
    const y2 = Number(pts ? pts[3] : (easing.y2 ?? 1))
    if ([x1, y1, x2, y2].every(Number.isFinite)) {
      return { kind: 'cubicBezier', x1: clamp(x1, 0, 1), y1, x2: clamp(x2, 0, 1), y2 }
    }
    return { kind: 'smoothstep' }
  }
  const str = String(easing).trim()
  const m = CUBIC_BEZIER_RE.exec(str)
  if (m) {
    const x1 = Number(m[1]), y1 = Number(m[2]), x2 = Number(m[3]), y2 = Number(m[4])
    if ([x1, y1, x2, y2].every(Number.isFinite)) {
      return { kind: 'cubicBezier', x1: clamp(x1, 0, 1), y1, x2: clamp(x2, 0, 1), y2 }
    }
    return { kind: 'smoothstep' }
  }
  const key = str.toLowerCase().replace(/[-\s]+/g, '_')
  return { kind: EASING_ALIASES[key] || EASING_ALIASES[key.replace(/_/g, '')] || 'smoothstep' }
}

export function applyEasing(u, easing = 'smoothstep') {
  const t = clamp(u, 0, 1)
  const spec = parseEasingSpec(easing)
  switch (spec.kind) {
    case 'linear':
      return t
    case 'step':
      return t >= 1 ? 1 : 0
    case 'smoothstep':
      return t * t * (3 - 2 * t)
    case 'smootherstep':
      return t * t * t * (t * (t * 6 - 15) + 10)
    case 'easeInSine':
      return 1 - Math.cos((t * Math.PI) * 0.5)
    case 'easeOutSine':
      return Math.sin((t * Math.PI) * 0.5)
    case 'easeInOutSine':
      return -0.5 * (Math.cos(Math.PI * t) - 1)
    case 'easeInQuad':
      return t * t
    case 'easeOutQuad': {
      const inv = 1 - t
      return 1 - inv * inv
    }
    case 'easeInOutQuad': {
      if (t < 0.5) return 2 * t * t
      const inv = -2 * t + 2
      return 1 - (inv * inv) * 0.5
    }
    case 'easeInCubic':
      return t * t * t
    case 'easeOutCubic': {
      const inv = 1 - t
      return 1 - inv * inv * inv
    }
    case 'easeInOutCubic': {
      if (t < 0.5) return 4 * t * t * t
      const inv = -2 * t + 2
      return 1 - (inv * inv * inv) * 0.5
    }
    case 'easeInQuart':
      return t * t * t * t
    case 'easeOutQuart': {
      const inv = 1 - t
      return 1 - inv * inv * inv * inv
    }
    case 'easeInOutQuart': {
      if (t < 0.5) return 8 * t * t * t * t
      const inv = -2 * t + 2
      return 1 - (inv * inv * inv * inv) * 0.5
    }
    case 'easeInQuint':
      return t * t * t * t * t
    case 'easeOutQuint': {
      const inv = 1 - t
      return 1 - inv * inv * inv * inv * inv
    }
    case 'easeInOutQuint': {
      if (t < 0.5) return 16 * t * t * t * t * t
      const inv = -2 * t + 2
      return 1 - (inv * inv * inv * inv * inv) * 0.5
    }
    case 'easeInExpo':
      return t <= 0 ? 0 : Math.pow(2, 10 * t - 10)
    case 'easeOutExpo':
      return t >= 1 ? 1 : 1 - Math.pow(2, -10 * t)
    case 'easeInOutExpo':
      if (t <= 0) return 0
      if (t >= 1) return 1
      return t < 0.5 ? Math.pow(2, 20 * t - 10) * 0.5 : (2 - Math.pow(2, -20 * t + 10)) * 0.5
    case 'easeInCirc':
      return 1 - Math.sqrt(Math.max(0, 1 - t * t))
    case 'easeOutCirc': {
      const inv = t - 1
      return Math.sqrt(Math.max(0, 1 - inv * inv))
    }
    case 'easeInOutCirc': {
      if (t < 0.5) return (1 - Math.sqrt(Math.max(0, 1 - (2 * t) * (2 * t)))) * 0.5
      const inv = -2 * t + 2
      return (Math.sqrt(Math.max(0, 1 - inv * inv)) + 1) * 0.5
    }
    case 'easeInBack': {
      const c1 = 1.70158
      const c3 = c1 + 1
      return c3 * t * t * t - c1 * t * t
    }
    case 'easeOutBack': {
      const c1 = 1.70158
      const c3 = c1 + 1
      const inv = t - 1
      return 1 + c3 * inv * inv * inv + c1 * inv * inv
    }
    case 'easeInOutBack': {
      const c1 = 1.70158
      const c2 = c1 * 1.525
      if (t < 0.5) {
        const twoT = 2 * t
        return (twoT * twoT * ((c2 + 1) * twoT - c2)) * 0.5
      }
      const twoT = 2 * t - 2
      return (twoT * twoT * ((c2 + 1) * twoT + c2) + 2) * 0.5
    }
    case 'cubicBezier':
      return solveCubicBezier(t, spec.x1, spec.y1, spec.x2, spec.y2)
    default:
      return t * t * (3 - 2 * t)
  }
}

export function computeLookAtRot(pos, target, roll = 0) {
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

/** Centripetal Catmull-Rom interpolation (alpha = 0.5) between p1 and p2; prevents cusps and self-intersections. */
export function catmullRomCentripetal3(p0, p1, p2, p3, u, alpha = 0.5) {
  const d01 = vecDist(p0, p1)
  const d12 = vecDist(p1, p2)
  const d23 = vecDist(p2, p3)
  if (d12 < 1e-6) return [...p1]

  const t0 = 0
  const t1 = t0 + Math.max(Math.pow(d01, alpha), 1e-4)
  const t2 = t1 + Math.max(Math.pow(d12, alpha), 1e-4)
  const t3 = t2 + Math.max(Math.pow(d23, alpha), 1e-4)

  const t = lerp(t1, t2, clamp(u, 0, 1))

  const lerpKnot = (pa, pb, ta, tb) => {
    const denom = tb - ta
    if (Math.abs(denom) < 1e-9) return [...pa]
    const w = (t - ta) / denom
    return vecLerp(pa, pb, w)
  }

  const A1 = lerpKnot(p0, p1, t0, t1)
  const A2 = lerpKnot(p1, p2, t1, t2)
  const A3 = lerpKnot(p2, p3, t2, t3)
  const B1 = lerpKnot(A1, A2, t0, t2)
  const B2 = lerpKnot(A2, A3, t1, t3)
  return lerpKnot(B1, B2, t1, t2)
}

function cubicHermite3(p0, p1, p2, p3, u) {
  const t = clamp(u, 0, 1)
  const t2 = t * t
  const t3 = t2 * t
  const h00 = 2 * t3 - 3 * t2 + 1
  const h10 = t3 - 2 * t2 + t
  const h01 = -2 * t3 + 3 * t2
  const h11 = t3 - t2
  const out = [0, 0, 0]
  for (let i = 0; i < 3; i++) {
    const m1 = 0.5 * (p2[i] - p0[i])
    const m2 = 0.5 * (p3[i] - p1[i])
    out[i] = h00 * p1[i] + h10 * m1 + h01 * p2[i] + h11 * m2
  }
  return out
}

function remapArcLengthParam(mode, p0, p1, p2, p3, targetFrac, samples = 32) {
  if (mode === 'linear' || vecDist(p1, p2) < 1e-6) return targetFrac
  const f = clamp(targetFrac, 0, 1)
  if (f <= 0) return 0
  if (f >= 1) return 1
  const cum = [0]
  let prev = p1
  for (let i = 1; i <= samples; i++) {
    const uu = i / samples
    const pt = mode === 'hermite' ? cubicHermite3(p0, p1, p2, p3, uu) : catmullRomCentripetal3(p0, p1, p2, p3, uu, 0.5)
    cum.push(cum[cum.length - 1] + vecDist(prev, pt))
    prev = pt
  }
  const total = cum[cum.length - 1]
  if (total < 1e-6) return targetFrac
  const targetDist = f * total
  let lo = 0
  let hi = samples
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (cum[mid] < targetDist) lo = mid + 1
    else hi = mid
  }
  const idx = Math.max(1, lo)
  const d0 = cum[idx - 1]
  const d1 = cum[idx]
  const span = d1 - d0
  const local = span > 1e-9 ? (targetDist - d0) / span : 0
  return (idx - 1 + local) / samples
}

export function sortKeyframes(keyframes) {
  if (!Array.isArray(keyframes)) return []
  return [...keyframes]
    .map((kf) => ({
      ...kf,
      t: Math.max(0, Number(kf.t) || 0),
      dwell: Math.max(0, Number(kf.dwell) || 0),
      pos: [Number(kf.pos?.[0]) || 0, Number(kf.pos?.[1]) || 0, Number(kf.pos?.[2]) || 0],
      rot: [Number(kf.rot?.[0]) || 0, Number(kf.rot?.[1]) || 0, Number(kf.rot?.[2]) || 0],
      fov: clamp(Number(kf.fov ?? 70) || 70, 30, 110),
      easing: normalizeEasingName(kf.easing || 'smoothstep'),
      lookAt: Array.isArray(kf.lookAt) && kf.lookAt.length === 3
        ? [Number(kf.lookAt[0]) || 0, Number(kf.lookAt[1]) || 0, Number(kf.lookAt[2]) || 0]
        : null
    }))
    .sort((a, b) => a.t - b.t)
}

export function getShotDuration(shot) {
  const kfs = sortKeyframes(shot?.keyframes)
  let maxT = 0
  if (kfs.length > 0) {
    const last = kfs[kfs.length - 1]
    maxT = Math.max(maxT, last.t + (last.dwell || 0))
  }
  if (Array.isArray(shot?.cues)) {
    for (const cue of shot.cues) {
      maxT = Math.max(maxT, Number(cue?.t) || 0)
    }
  }
  if (maxT <= 0 && Number.isFinite(shot?.duration) && shot.duration > 0) {
    maxT = shot.duration
  }
  return maxT
}

/** Evaluate camera pose at `timeSec`: returns `{ t, pos, rot, fov, segmentIndex, inDwell }`. */
export function evaluateShot(shot, timeSec) {
  const kfs = sortKeyframes(shot?.keyframes)
  if (kfs.length === 0) {
    return { t: 0, pos: [0, 64, 0], rot: [0, 0, 0], fov: 70, segmentIndex: -1, inDwell: false }
  }
  const t = Math.max(0, Number(timeSec) || 0)
  const mode = shot?.interpolation || 'catmull_rom'

  if (kfs.length === 1 || t <= kfs[0].t) {
    const kf = kfs[0]
    const rot = kf.lookAt ? computeLookAtRot(kf.pos, kf.lookAt, kf.rot[2]) : [...kf.rot]
    return { t, pos: [...kf.pos], rot, fov: kf.fov, segmentIndex: 0, inDwell: true }
  }

  const lastIdx = kfs.length - 1
  if (t >= kfs[lastIdx].t) {
    const kf = kfs[lastIdx]
    const rot = kf.lookAt ? computeLookAtRot(kf.pos, kf.lookAt, kf.rot[2]) : [...kf.rot]
    return { t, pos: [...kf.pos], rot, fov: kf.fov, segmentIndex: lastIdx, inDwell: true }
  }

  // Locate active segment [i, i+1]
  let idx = 0
  for (let i = 0; i < lastIdx; i++) {
    if (t >= kfs[i].t && t <= kfs[i + 1].t) {
      idx = i
      break
    }
  }

  const k1 = kfs[idx]
  const k2 = kfs[idx + 1]
  const dwellEnd = Math.min(k1.t + k1.dwell, k2.t)

  if (t <= dwellEnd) {
    const rot = k1.lookAt ? computeLookAtRot(k1.pos, k1.lookAt, k1.rot[2]) : [...k1.rot]
    return { t, pos: [...k1.pos], rot, fov: k1.fov, segmentIndex: idx, inDwell: true }
  }

  const moveSpan = Math.max(k2.t - dwellEnd, 1e-6)
  const rawU = clamp((t - dwellEnd) / moveSpan, 0, 1)
  let u = applyEasing(rawU, k1.easing || 'smoothstep')

  const p1 = k1.pos
  const p2 = k2.pos
  const p0 = idx > 0 ? kfs[idx - 1].pos : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1], 2 * p1[2] - p2[2]]
  const p3 = idx + 2 <= lastIdx ? kfs[idx + 2].pos : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1], 2 * p2[2] - p1[2]]

  if (shot?.constantSpeed) {
    u = remapArcLengthParam(mode, p0, p1, p2, p3, u)
  }

  let pos
  if (mode === 'linear') {
    pos = vecLerp(p1, p2, u)
  } else if (mode === 'hermite') {
    pos = cubicHermite3(p0, p1, p2, p3, u)
  } else {
    pos = catmullRomCentripetal3(p0, p1, p2, p3, u, 0.5)
  }

  const interpScalar = (s0, s1, s2, s3) => {
    if (mode === 'linear') return lerp(s1, s2, u)
    const t2 = u * u
    const t3 = t2 * u
    const h00 = 2 * t3 - 3 * t2 + 1
    const h10 = t3 - 2 * t2 + u
    const h01 = -2 * t3 + 3 * t2
    const h11 = t3 - t2
    const m1 = 0.5 * (s2 - s0)
    const m2 = 0.5 * (s3 - s1)
    return h00 * s1 + h10 * m1 + h01 * s2 + h11 * m2
  }

  const f0 = idx > 0 ? kfs[idx - 1].fov : 2 * k1.fov - k2.fov
  const f3 = idx + 2 <= lastIdx ? kfs[idx + 2].fov : 2 * k2.fov - k1.fov
  const fov = clamp(interpScalar(f0, k1.fov, k2.fov, f3), 30, 110)

  const r0 = idx > 0 ? kfs[idx - 1].rot[2] : 2 * k1.rot[2] - k2.rot[2]
  const r3 = idx + 2 <= lastIdx ? kfs[idx + 2].rot[2] : 2 * k2.rot[2] - k1.rot[2]
  const roll = interpScalar(r0, k1.rot[2], k2.rot[2], r3)

  let rot
  if (k1.lookAt && k2.lookAt) {
    const la1 = k1.lookAt
    const la2 = k2.lookAt
    const la0 =
      idx > 0 && kfs[idx - 1].lookAt
        ? kfs[idx - 1].lookAt
        : [2 * la1[0] - la2[0], 2 * la1[1] - la2[1], 2 * la1[2] - la2[2]]
    const la3 =
      idx + 2 <= lastIdx && kfs[idx + 2].lookAt
        ? kfs[idx + 2].lookAt
        : [2 * la2[0] - la1[0], 2 * la2[1] - la1[1], 2 * la2[2] - la1[2]]
    const target =
      mode === 'linear'
        ? vecLerp(la1, la2, u)
        : mode === 'hermite'
          ? cubicHermite3(la0, la1, la2, la3, u)
          : catmullRomCentripetal3(la0, la1, la2, la3, u, 0.5)
    rot = computeLookAtRot(pos, target, roll)
  } else if (k1.lookAt) {
    const targetRot = computeLookAtRot(pos, k1.lookAt, roll)
    rot = [
      clamp(lerp(targetRot[0], k2.rot[0], u), -90, 90),
      lerpAngleDeg(targetRot[1], k2.rot[1], u),
      roll
    ]
  } else if (k2.lookAt) {
    const targetRot = computeLookAtRot(pos, k2.lookAt, roll)
    rot = [
      clamp(lerp(k1.rot[0], targetRot[0], u), -90, 90),
      lerpAngleDeg(k1.rot[1], targetRot[1], u),
      roll
    ]
  } else {
    const pit0 = idx > 0 ? kfs[idx - 1].rot[0] : 2 * k1.rot[0] - k2.rot[0]
    const pit3 = idx + 2 <= lastIdx ? kfs[idx + 2].rot[0] : 2 * k2.rot[0] - k1.rot[0]
    const pitch = clamp(interpScalar(pit0, k1.rot[0], k2.rot[0], pit3), -90, 90)
    // Unwrap yaw across shortest arcs around k1.rot[1] for smooth multi-keyframe rotation
    const y1 = k1.rot[1]
    const y2 = y1 + shortestAngleDeltaDeg(y1, k2.rot[1])
    const y0 = idx > 0 ? y1 + shortestAngleDeltaDeg(y1, kfs[idx - 1].rot[1]) : 2 * y1 - y2
    const y3 = idx + 2 <= lastIdx ? y2 + shortestAngleDeltaDeg(y2, kfs[idx + 2].rot[1]) : 2 * y2 - y1
    const yaw = normalizeAngleDeg(interpScalar(y0, y1, y2, y3))
    rot = [pitch, yaw, roll]
  }

  return { t, pos, rot, fov, segmentIndex: idx, inDwell: false }
}

export function sampleTrajectory(shot, steps = 120) {
  const duration = getShotDuration(shot)
  const count = Math.max(2, Math.min(2000, Math.round(steps)))
  const samples = []
  for (let i = 0; i <= count; i++) {
    const t = duration > 0 ? (duration * i) / count : 0
    samples.push(evaluateShot(shot, t))
  }
  return samples
}

export function sampleTrajectoryWithVelocity(shot, steps = 120) {
  const samples = sampleTrajectory(shot, steps)
  for (let i = 0; i < samples.length; i++) {
    const prev = samples[Math.max(0, i - 1)]
    const next = samples[Math.min(samples.length - 1, i + 1)]
    const dt = Math.max(1e-4, next.t - prev.t)
    const speedBlocksPerSec = vecDist(prev.pos, next.pos) / dt
    const dPitch = next.rot[0] - prev.rot[0]
    const dYaw = shortestAngleDeltaDeg(prev.rot[1], next.rot[1])
    const angSpeedDegPerSec = Math.hypot(dPitch, dYaw) / dt
    samples[i].speedBlocksPerSec = speedBlocksPerSec
    samples[i].angSpeedDegPerSec = angSpeedDegPerSec
  }
  return samples
}

export function scaleShotDuration(shot, targetDuration) {
  const kfs = sortKeyframes(shot?.keyframes)
  const curDur = getShotDuration(shot)
  const target = Math.max(0.5, Number(targetDuration) || curDur || 1)
  if (kfs.length === 0 || curDur <= 1e-6) return { keyframes: kfs, cues: shot?.cues || [] }
  const ratio = target / curDur
  const r2 = (n) => Math.round(n * 100) / 100
  const keyframes = kfs.map((kf) => ({
    ...kf,
    t: r2(kf.t * ratio),
    dwell: r2((kf.dwell || 0) * ratio)
  }))
  const cues = (Array.isArray(shot?.cues) ? shot.cues : []).map((c) => ({
    ...c,
    t: r2((Number(c.t) || 0) * ratio)
  }))
  return { keyframes, cues }
}

export function equalizeShotTiming(shot) {
  const kfs = sortKeyframes(shot?.keyframes)
  if (kfs.length < 3) return { keyframes: kfs }
  const firstT = kfs[0].t
  const lastT = kfs[kfs.length - 1].t
  const totalDwell = kfs.slice(0, -1).reduce((acc, k) => acc + (k.dwell || 0), 0)
  const moveBudget = Math.max(0.2, lastT - firstT - totalDwell)
  const segDists = []
  let sumDist = 0
  for (let i = 0; i < kfs.length - 1; i++) {
    const d = Math.max(0.1, vecDist(kfs[i].pos, kfs[i + 1].pos))
    segDists.push(d)
    sumDist += d
  }
  const r2 = (n) => Math.round(n * 100) / 100
  let curT = firstT
  const out = kfs.map((kf, i) => {
    if (i === 0) return { ...kf, t: r2(firstT) }
    curT += (kfs[i - 1].dwell || 0) + (segDists[i - 1] / sumDist) * moveBudget
    return { ...kf, t: r2(curT) }
  })
  return { keyframes: out }
}

export function reverseShotKeyframes(shot) {
  const kfs = sortKeyframes(shot?.keyframes)
  if (kfs.length < 2) return { keyframes: kfs, cues: shot?.cues || [] }
  const total = kfs[kfs.length - 1].t
  const r2 = (n) => Math.round(n * 100) / 100
  const n = kfs.length
  const reversed = [...kfs].reverse().map((kf, i) => ({
    ...kf,
    t: r2(Math.max(0, total - kf.t)),
    easing: i < n - 1 ? kfs[n - 2 - i].easing : kf.easing,
    id: kf.id || `kf_rev_${i}`
  }))
  const cues = (Array.isArray(shot?.cues) ? shot.cues : []).map((c) => ({
    ...c,
    t: r2(Math.max(0, total - (Number(c.t) || 0)))
  }))
  return { keyframes: reversed, cues }
}
