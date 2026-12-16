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

function solveCubicBezier(u, x1, y1, x2, y2) {
  const cx1 = clamp(Number(x1) || 0, 0, 1)
  const cy1 = Number(y1) || 0
  const cx2 = clamp(Number(x2) || 1, 0, 1)
  const cy2 = Number(y2) || 1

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

export function parseEasingSpec(easing) {
  if (!easing) return { kind: 'smoothstep' }
  if (typeof easing === 'object' && easing.type === 'cubicBezier') {
    return {
      kind: 'cubicBezier',
      x1: Number(easing.x1 ?? 0.42),
      y1: Number(easing.y1 ?? 0),
      x2: Number(easing.x2 ?? 0.58),
      y2: Number(easing.y2 ?? 1)
    }
  }
  const str = String(easing).trim()
  const m = /^cubicBezier\(\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^)]+)\s*\)$/i.exec(str)
  if (m) {
    return {
      kind: 'cubicBezier',
      x1: Number(m[1]),
      y1: Number(m[2]),
      x2: Number(m[3]),
      y2: Number(m[4])
    }
  }
  return { kind: str }
}

export function applyEasing(u, easing = 'smoothstep') {
  const t = clamp(u, 0, 1)
  const spec = parseEasingSpec(easing)
  switch (spec.kind) {
    case 'linear':
      return t
    case 'smoothstep':
      return t * t * (3 - 2 * t)
    case 'easeInQuad':
      return t * t
    case 'easeOutQuad':
      return 1 - (1 - t) * (1 - t)
    case 'easeInOutQuad':
      return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2
    case 'easeInOutCubic':
      return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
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
      easing: kf.easing || 'smoothstep',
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
  if (Number.isFinite(shot?.duration) && shot.duration > maxT) {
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
  const u = applyEasing(rawU, k1.easing || 'smoothstep')

  const p1 = k1.pos
  const p2 = k2.pos
  const p0 = idx > 0 ? kfs[idx - 1].pos : [2 * p1[0] - p2[0], 2 * p1[1] - p2[1], 2 * p1[2] - p2[2]]
  const p3 = idx + 2 <= lastIdx ? kfs[idx + 2].pos : [2 * p2[0] - p1[0], 2 * p2[1] - p1[1], 2 * p2[2] - p1[2]]

  let pos
  if (mode === 'linear') {
    pos = vecLerp(p1, p2, u)
  } else if (mode === 'hermite') {
    pos = cubicHermite3(p0, p1, p2, p3, u)
  } else {
    pos = catmullRomCentripetal3(p0, p1, p2, p3, u, 0.5)
  }

  const fov = clamp(lerp(k1.fov, k2.fov, u), 30, 110)
  const roll = lerp(k1.rot[2], k2.rot[2], u)

  let rot
  if (k1.lookAt && k2.lookAt) {
    const target = vecLerp(k1.lookAt, k2.lookAt, u)
    rot = computeLookAtRot(pos, target, roll)
  } else if (k1.lookAt) {
    const targetRot = computeLookAtRot(pos, k1.lookAt, roll)
    rot = [
      lerp(targetRot[0], k2.rot[0], u),
      lerpAngleDeg(targetRot[1], k2.rot[1], u),
      roll
    ]
  } else if (k2.lookAt) {
    const targetRot = computeLookAtRot(pos, k2.lookAt, roll)
    rot = [
      lerp(k1.rot[0], targetRot[0], u),
      lerpAngleDeg(k1.rot[1], targetRot[1], u),
      roll
    ]
  } else {
    rot = [
      clamp(lerp(k1.rot[0], k2.rot[0], u), -90, 90),
      lerpAngleDeg(k1.rot[1], k2.rot[1], u),
      roll
    ]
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
