# -*- coding: utf-8 -*-
"""High-precision camera spline, easing, look-at, and dwell evaluator.

Supports:
- Centripetal Catmull-Rom (alpha=0.5, Barry-Goldman formulation, no overshoot/loops)
- Cubic Hermite (configurable tension)
- Linear interpolation
- Shortest-arc yaw/roll unwrapping across +/-180 degrees
- Minecraft Bedrock look-at Euler angle solver
- Keyframe dwell holds and per-segment easing warps (incl. cubic-bezier)

Strictly Python 2.7 compatible (NetEase Bedrock ModSDK runtime).
"""
from __future__ import division

import math

from .protocol import (
    FOV_MAX,
    FOV_MIN,
    SIMPLE_EASINGS,
    clamp,
    parse_easing,
    validate_shot,
)

_EPS = 1e-6
_KNOT_EPS = 1e-4
_CANONICAL_EASINGS = set(SIMPLE_EASINGS)


def normalize_angle_deg(angle):
    """Wrap angle in degrees into [-180.0, 180.0)."""
    return ((float(angle) + 180.0) % 360.0) - 180.0


def shortest_delta_deg(a0, a1):
    """Return signed shortest angular delta from a0 to a1 in [-180.0, 180.0]."""
    delta = (float(a1) - float(a0) + 180.0) % 360.0 - 180.0
    if delta <= -180.0:
        return 180.0
    return delta


def lerp(a, b, u):
    """Linearly interpolate scalar a -> b at u."""
    return a + (b - a) * u


def lerp_vec3(p0, p1, u):
    """Linearly interpolate 3D vectors p0 -> p1 at u."""
    return [
        p0[0] + (p1[0] - p0[0]) * u,
        p0[1] + (p1[1] - p0[1]) * u,
        p0[2] + (p1[2] - p0[2]) * u,
    ]


def dist3(p0, p1):
    """Return 3D Euclidean distance between p0 and p1."""
    dx = p1[0] - p0[0]
    dy = p1[1] - p0[1]
    dz = p1[2] - p0[2]
    return math.sqrt(dx * dx + dy * dy + dz * dz)


def forward_from_rot(pitch_deg, yaw_deg):
    """Compute Bedrock unit forward vector (fx, fy, fz) from entity-convention (pitch, yaw).

    Inverse of compute_look_at_angles:
    - +pitch = look DOWN (-Y), -pitch = look UP (+Y)
    - yaw = 0 faces +Z (South), +90 faces -X (West), -90 faces +X (East)
    """
    pr = math.radians(clamp(float(pitch_deg), -89.9, 89.9))
    yr = math.radians(float(yaw_deg))
    cp = math.cos(pr)
    fx = -math.sin(yr) * cp
    fy = -math.sin(pr)
    fz = math.cos(yr) * cp
    return (fx, fy, fz)


def evaluate_camera_shake(t, shake_cfg):
    """Return deterministic low-frequency handheld camera breathing offsets at time t.

    Uses incommensurate sine harmonics seeded purely by t so realtime, slow-mo,
    and lockstep framestep produce identical organic motion with zero RNG state.
    Returns (dx, dy, dz, dpitch, dyaw, droll).
    """
    if not shake_cfg or not shake_cfg.get("enabled", False):
        return (0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
    amp = float(shake_cfg.get("amplitude", 0.35))
    if amp <= 0.0:
        return (0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
    freq = float(shake_cfg.get("frequency", 1.2))
    w = 2.0 * math.pi * freq * float(t)

    # Subtle translational drift (~0.06 blocks at amp=1.0)
    pos_scale = 0.06 * amp
    dx = pos_scale * (math.sin(w * 0.73 + 0.4) + 0.45 * math.sin(w * 1.61 + 1.9))
    dy = pos_scale * (math.sin(w * 1.00 + 1.1) + 0.40 * math.sin(w * 2.13 + 0.2))
    dz = pos_scale * (math.sin(w * 0.89 + 2.5) + 0.45 * math.sin(w * 1.47 + 3.7))

    # Gentle angular breathing (~0.6 deg at amp=1.0)
    rot_scale = 0.6 * amp
    dpitch = rot_scale * (math.sin(w * 0.95 + 0.8) + 0.35 * math.sin(w * 2.05 + 2.3))
    dyaw = rot_scale * (math.sin(w * 0.67 + 2.1) + 0.35 * math.sin(w * 1.79 + 0.5))
    droll = rot_scale * 0.5 * math.sin(w * 0.83 + 1.6)
    return (dx, dy, dz, dpitch, dyaw, droll)


def build_dolly_zoom_shot(
    target_pos,
    start_fov=95.0,
    end_fov=35.0,
    start_dist=10.0,
    duration=4.0,
    yaw=0.0,
    pitch=10.0,
    easing="easeInOutCubic",
    samples=17,
    shot_id="dolly_zoom_shot",
    shot_name="Dolly Zoom (Vertigo)",
):
    """Generate an optically accurate Dolly Zoom (Vertigo / FOV Stretch) Shot dict.

    Maintains constant apparent target height via:
        dist(t) = start_dist * tan(start_fov / 2) / tan(fov(t) / 2)
    FOVs are strictly clamped to ModSDK's verified [30.0, 110.0] engine range.
    """
    tx = float(target_pos[0])
    ty = float(target_pos[1])
    tz = float(target_pos[2])

    f0 = clamp(float(start_fov), FOV_MIN, FOV_MAX)
    f1 = clamp(float(end_fov), FOV_MIN, FOV_MAX)
    d0 = clamp(float(start_dist), 1.5, 96.0)
    dur = max(0.2, float(duration))
    n = max(2, int(samples))
    pitch_c = clamp(float(pitch), -89.9, 89.9)
    yaw_c = normalize_angle_deg(float(yaw))
    easing_norm = parse_easing(easing)

    fx, fy, fz = forward_from_rot(pitch_c, yaw_c)
    half_height = d0 * math.tan(math.radians(f0) * 0.5)

    keyframes = []
    for i in range(n):
        u = float(i) / float(n - 1)
        eased = evaluate_easing(easing_norm, u)
        fov_i = clamp(f0 + (f1 - f0) * eased, FOV_MIN, FOV_MAX)
        dist_i = clamp(half_height / math.tan(math.radians(fov_i) * 0.5), 1.5, 110.0)
        px = round(tx - fx * dist_i, 4)
        py = round(ty - fy * dist_i, 4)
        pz = round(tz - fz * dist_i, 4)
        keyframes.append({
            "id": "kf_dz_%d" % i,
            "t": round(dur * u, 4),
            "pos": [px, py, pz],
            "rot": [round(pitch_c, 4), round(yaw_c, 4), 0.0],
            "fov": round(fov_i, 4),
            "easing": "linear",
            "dwell": 0.0,
            "lookAt": [round(tx, 4), round(ty, 4), round(tz, 4)],
        })

    return {
        "id": str(shot_id),
        "name": str(shot_name),
        "interpolation": "catmull_rom",
        "tension": 0.5,
        "closed": False,
        "loop": False,
        "keyframes": keyframes,
        "cues": [],
        "session": {
            "mode": "realtime",
            "targetFps": 60,
            "timeScale": 1.0,
            "hideHud": True,
            "hidePlayer": True,
            "autoRestore": True,
        },
    }


def compute_look_at_angles(cam_pos, target_pos, fallback_rot=None):
    """Compute Minecraft Bedrock (pitch, yaw) in degrees looking from cam_pos to target_pos.

    Bedrock coordinate conventions:
    - +X = East, +Y = Up, +Z = South
    - yaw = 0 faces +Z (South), +90 faces -X (West), -90 faces +X (East), +/-180 faces -Z (North)
    - pitch = 0 horizontal, +90 straight down, -90 straight up
    """
    dx = target_pos[0] - cam_pos[0]
    dy = target_pos[1] - cam_pos[1]
    dz = target_pos[2] - cam_pos[2]
    horiz = math.sqrt(dx * dx + dz * dz)
    total = math.sqrt(horiz * horiz + dy * dy)
    if total < _EPS:
        if fallback_rot is not None:
            return (float(fallback_rot[0]), normalize_angle_deg(fallback_rot[1]))
        return (0.0, 0.0)

    pitch = clamp(math.degrees(math.atan2(-dy, horiz)), -89.9, 89.9)
    if horiz < _EPS:
        if fallback_rot is not None:
            yaw = normalize_angle_deg(fallback_rot[1])
        else:
            yaw = 0.0
    else:
        yaw = normalize_angle_deg(math.degrees(math.atan2(-dx, dz)))
    return (pitch, yaw)


def _cubic_bezier_sample(p1, p2, s):
    """Evaluate 1D cubic Bezier with endpoints 0 and 1 at parameter s."""
    inv = 1.0 - s
    return 3.0 * inv * inv * s * p1 + 3.0 * inv * s * s * p2 + s * s * s


def _cubic_bezier_deriv(p1, p2, s):
    """Evaluate derivative d/ds of 1D cubic Bezier with endpoints 0 and 1."""
    inv = 1.0 - s
    return 3.0 * inv * inv * p1 + 6.0 * inv * s * (p2 - p1) + 3.0 * s * s * (1.0 - p2)


def solve_cubic_bezier(x1, y1, x2, y2, u):
    """Evaluate CSS/NLE cubic-bezier(x1, y1, x2, y2) easing at u in [0, 1]."""
    if u <= 0.0:
        return 0.0
    if u >= 1.0:
        return 1.0
    if abs(x1 - y1) < 1e-9 and abs(x2 - y2) < 1e-9:
        return u

    # Newton-Raphson with bounded bisection fallback
    s = u
    lo = 0.0
    hi = 1.0
    for _ in range(8):
        x = _cubic_bezier_sample(x1, x2, s)
        err = x - u
        if abs(err) < 1e-7:
            break
        if err < 0.0:
            lo = s
        else:
            hi = s
        d = _cubic_bezier_deriv(x1, x2, s)
        if abs(d) < 1e-6:
            s = 0.5 * (lo + hi)
        else:
            cand = s - err / d
            if cand <= lo or cand >= hi:
                s = 0.5 * (lo + hi)
            else:
                s = cand
    else:
        # Refine with bisection if Newton did not reach 1e-7
        for _ in range(24):
            x = _cubic_bezier_sample(x1, x2, s)
            err = x - u
            if abs(err) < 1e-7:
                break
            if err < 0.0:
                lo = s
            else:
                hi = s
            s = 0.5 * (lo + hi)

    return _cubic_bezier_sample(y1, y2, s)


def evaluate_easing(easing_spec, u):
    """Evaluate a validated or raw easing curve at u in [0.0, 1.0]."""
    t = clamp(float(u), 0.0, 1.0)
    if isinstance(easing_spec, dict):
        pts = easing_spec["points"]
        return solve_cubic_bezier(pts[0], pts[1], pts[2], pts[3], t)

    if easing_spec in _CANONICAL_EASINGS:
        spec = easing_spec
    else:
        spec = parse_easing(easing_spec)
        if isinstance(spec, dict):
            pts = spec["points"]
            return solve_cubic_bezier(pts[0], pts[1], pts[2], pts[3], t)

    if spec == "linear":
        return t
    if spec == "step":
        return 1.0 if t >= 1.0 else 0.0
    if spec == "smoothstep":
        return t * t * (3.0 - 2.0 * t)
    if spec == "smootherstep":
        return t * t * t * (t * (t * 6.0 - 15.0) + 10.0)
    if spec == "easeInSine":
        return 1.0 - math.cos((t * math.pi) * 0.5)
    if spec == "easeOutSine":
        return math.sin((t * math.pi) * 0.5)
    if spec == "easeInOutSine":
        return -0.5 * (math.cos(math.pi * t) - 1.0)
    if spec == "easeInQuad":
        return t * t
    if spec == "easeOutQuad":
        inv = 1.0 - t
        return 1.0 - inv * inv
    if spec == "easeInOutQuad":
        if t < 0.5:
            return 2.0 * t * t
        inv = -2.0 * t + 2.0
        return 1.0 - (inv * inv) * 0.5
    if spec == "easeInCubic":
        return t * t * t
    if spec == "easeOutCubic":
        inv = 1.0 - t
        return 1.0 - inv * inv * inv
    if spec == "easeInOutCubic":
        if t < 0.5:
            return 4.0 * t * t * t
        inv = -2.0 * t + 2.0
        return 1.0 - (inv * inv * inv) * 0.5
    if spec == "easeInQuart":
        return t * t * t * t
    if spec == "easeOutQuart":
        inv = 1.0 - t
        return 1.0 - inv * inv * inv * inv
    if spec == "easeInOutQuart":
        if t < 0.5:
            return 8.0 * t * t * t * t
        inv = -2.0 * t + 2.0
        return 1.0 - (inv * inv * inv * inv) * 0.5
    if spec == "easeInQuint":
        return t * t * t * t * t
    if spec == "easeOutQuint":
        inv = 1.0 - t
        return 1.0 - inv * inv * inv * inv * inv
    if spec == "easeInOutQuint":
        if t < 0.5:
            return 16.0 * t * t * t * t * t
        inv = -2.0 * t + 2.0
        return 1.0 - (inv * inv * inv * inv * inv) * 0.5
    if spec == "easeInExpo":
        return 0.0 if t <= 0.0 else (2.0 ** (10.0 * t - 10.0))
    if spec == "easeOutExpo":
        return 1.0 if t >= 1.0 else (1.0 - (2.0 ** (-10.0 * t)))
    if spec == "easeInOutExpo":
        if t <= 0.0:
            return 0.0
        if t >= 1.0:
            return 1.0
        if t < 0.5:
            return (2.0 ** (20.0 * t - 10.0)) * 0.5
        return (2.0 - (2.0 ** (-20.0 * t + 10.0))) * 0.5
    if spec == "easeInCirc":
        return 1.0 - math.sqrt(max(0.0, 1.0 - t * t))
    if spec == "easeOutCirc":
        inv = t - 1.0
        return math.sqrt(max(0.0, 1.0 - inv * inv))
    if spec == "easeInOutCirc":
        if t < 0.5:
            return (1.0 - math.sqrt(max(0.0, 1.0 - (2.0 * t) * (2.0 * t)))) * 0.5
        inv = -2.0 * t + 2.0
        return (math.sqrt(max(0.0, 1.0 - inv * inv)) + 1.0) * 0.5
    if spec == "easeInBack":
        c1 = 1.70158
        c3 = c1 + 1.0
        return c3 * t * t * t - c1 * t * t
    if spec == "easeOutBack":
        c1 = 1.70158
        c3 = c1 + 1.0
        inv = t - 1.0
        return 1.0 + c3 * inv * inv * inv + c1 * inv * inv
    if spec == "easeInOutBack":
        c1 = 1.70158
        c2 = c1 * 1.525
        if t < 0.5:
            two_t = 2.0 * t
            return (two_t * two_t * ((c2 + 1.0) * two_t - c2)) * 0.5
        two_t = 2.0 * t - 2.0
        return (two_t * two_t * ((c2 + 1.0) * two_t + c2) + 2.0) * 0.5
    return t


def _barry_goldman_scalar(v0, v1, v2, v3, t0, t1, t2, t3, tau):
    """Evaluate 1D Catmull-Rom spline via Barry-Goldman pyramidal blend."""
    d10 = t1 - t0
    d21 = t2 - t1
    d32 = t3 - t2
    d20 = t2 - t0
    d31 = t3 - t1

    a1 = ((t1 - tau) / d10) * v0 + ((tau - t0) / d10) * v1
    a2 = ((t2 - tau) / d21) * v1 + ((tau - t1) / d21) * v2
    a3 = ((t3 - tau) / d32) * v2 + ((tau - t2) / d32) * v3

    b1 = ((t2 - tau) / d20) * a1 + ((tau - t0) / d20) * a2
    b2 = ((t3 - tau) / d31) * a2 + ((tau - t1) / d31) * a3

    return ((t2 - tau) / d21) * b1 + ((tau - t1) / d21) * b2


def _catmull_rom_knots_vec3(p0, p1, p2, p3, alpha=0.5):
    """Compute centripetal Catmull-Rom knot sequence (t0, t1, t2, t3) for 3D points."""
    d01 = dist3(p0, p1)
    d12 = dist3(p1, p2)
    d23 = dist3(p2, p3)
    t0 = 0.0
    t1 = t0 + (d01 ** alpha if d01 > _EPS else _KNOT_EPS)
    t2 = t1 + (d12 ** alpha if d12 > _EPS else _KNOT_EPS)
    t3 = t2 + (d23 ** alpha if d23 > _EPS else _KNOT_EPS)
    return (t0, t1, t2, t3)


def eval_catmull_rom_vec3(p0, p1, p2, p3, u, alpha=0.5, knots=None):
    """Evaluate centripetal Catmull-Rom (alpha=0.5) at u in [0, 1] for 3D points."""
    if knots is None:
        t0, t1, t2, t3 = _catmull_rom_knots_vec3(p0, p1, p2, p3, alpha)
    else:
        t0, t1, t2, t3 = knots
    tau = t1 + clamp(u, 0.0, 1.0) * (t2 - t1)
    return [
        _barry_goldman_scalar(p0[0], p1[0], p2[0], p3[0], t0, t1, t2, t3, tau),
        _barry_goldman_scalar(p0[1], p1[1], p2[1], p3[1], t0, t1, t2, t3, tau),
        _barry_goldman_scalar(p0[2], p1[2], p2[2], p3[2], t0, t1, t2, t3, tau),
    ]


def eval_catmull_rom_scalar(v0, v1, v2, v3, u, knots=None):
    """Evaluate 1D Catmull-Rom spline using provided knots or uniform knots."""
    if knots is None:
        t0, t1, t2, t3 = (0.0, 1.0, 2.0, 3.0)
    else:
        t0, t1, t2, t3 = knots
    tau = t1 + clamp(u, 0.0, 1.0) * (t2 - t1)
    return _barry_goldman_scalar(v0, v1, v2, v3, t0, t1, t2, t3, tau)


def eval_hermite_scalar(v0, v1, v2, v3, u, tension=0.0):
    """Evaluate cardinal cubic Hermite spline between v1 and v2 with tension in [-1, 1]."""
    t = clamp(u, 0.0, 1.0)
    t2 = t * t
    t3 = t2 * t
    scale = (1.0 - tension) * 0.5
    m1 = scale * (v2 - v0)
    m2 = scale * (v3 - v1)
    h00 = 2.0 * t3 - 3.0 * t2 + 1.0
    h10 = t3 - 2.0 * t2 + t
    h01 = -2.0 * t3 + 3.0 * t2
    h11 = t3 - t2
    return h00 * v1 + h10 * m1 + h01 * v2 + h11 * m2


def eval_hermite_vec3(p0, p1, p2, p3, u, tension=0.0):
    """Evaluate 3D cardinal cubic Hermite spline between p1 and p2."""
    return [
        eval_hermite_scalar(p0[0], p1[0], p2[0], p3[0], u, tension),
        eval_hermite_scalar(p0[1], p1[1], p2[1], p3[1], u, tension),
        eval_hermite_scalar(p0[2], p1[2], p2[2], p3[2], u, tension),
    ]


class CameraSplineEvaluator(object):
    """Compiled camera trajectory evaluator for a validated Shot."""

    def __init__(self, shot_data):
        self.shot = validate_shot(shot_data)
        self.keyframes = self.shot["keyframes"]
        self.interpolation = self.shot["interpolation"]
        self.tension = self.shot["tension"]
        self.closed = self.shot["closed"]
        self.constant_speed = bool(self.shot.get("constantSpeed", False))
        self.duration = self.shot["duration"]
        self._unwrapped_yaws = []
        self._unwrapped_rolls = []
        self._effective_pitches = []
        self._fovs = []
        self._segments = []
        self._precompute_angles()
        self._precompute_segments()

    def _build_arc_lut(self, p0, p1, p2, p3, pos_knots, interp, samples=32):
        """Precompute normalized cumulative arc-length LUT for constant-speed traversal."""
        if interp == "linear" or dist3(p1, p2) <= _EPS:
            return None
        cum = [0.0]
        prev = p1
        tens = self.tension
        for i in range(1, samples + 1):
            uu = float(i) / float(samples)
            if interp == "hermite":
                pt = eval_hermite_vec3(p0, p1, p2, p3, uu, tens)
            else:
                pt = eval_catmull_rom_vec3(p0, p1, p2, p3, uu, 0.5, knots=pos_knots)
            cum.append(cum[-1] + dist3(prev, pt))
            prev = pt
        total = cum[-1]
        if total <= _EPS:
            return None
        return [c / total for c in cum]

    def _remap_arc_u(self, lut, target_frac):
        """Invert normalized arc-length LUT via binary search to find curve param u."""
        if lut is None:
            return target_frac
        f = clamp(target_frac, 0.0, 1.0)
        n = len(lut) - 1
        if f <= 0.0:
            return 0.0
        if f >= 1.0:
            return 1.0
        lo = 0
        hi = n
        while lo < hi:
            mid = (lo + hi) // 2
            if lut[mid] < f:
                lo = mid + 1
            else:
                hi = mid
        idx = max(1, lo)
        d0 = lut[idx - 1]
        d1 = lut[idx]
        span = d1 - d0
        local = (f - d0) / span if span > 1e-9 else 0.0
        return (float(idx - 1) + local) / float(n)

    def _precompute_segments(self):
        """Precompute per-segment control points & knots for zero-overhead 350+ Hz eval."""
        kfs = self.keyframes
        n = len(kfs)
        self._fovs = [float(k["fov"]) for k in kfs]
        positions = [k["pos"] for k in kfs]
        self._segments = []
        interp = self.interpolation

        for seg_idx in range(n - 1):
            p0, p1, p2, p3 = self._get_vec3_neighbors(positions.__getitem__, seg_idx)
            r_p = self._get_scalar_neighbors(self._effective_pitches, seg_idx, is_angle=False)
            r_y = self._get_scalar_neighbors(self._unwrapped_yaws, seg_idx, is_angle=True)
            r_r = self._get_scalar_neighbors(self._unwrapped_rolls, seg_idx, is_angle=True)
            r_f = self._get_scalar_neighbors(self._fovs, seg_idx, is_angle=False)

            if interp == "catmull_rom":
                pos_knots = _catmull_rom_knots_vec3(p0, p1, p2, p3, 0.5)
                if dist3(p1, p2) <= _EPS:
                    scalar_knots = (0.0, 1.0, 2.0, 3.0)
                else:
                    scalar_knots = pos_knots
            else:
                pos_knots = None
                scalar_knots = None

            kf1 = kfs[seg_idx]
            kf2 = kfs[seg_idx + 1]
            lookat_info = None
            if kf1["lookAt"] is not None and kf2["lookAt"] is not None:
                t1_pt = kf1["lookAt"]
                t2_pt = kf2["lookAt"]
                if interp == "catmull_rom" and n > 2:
                    prev_ok = (seg_idx > 0 and kfs[seg_idx - 1]["lookAt"] is not None)
                    next_ok = (seg_idx + 2 < n and kfs[seg_idx + 2]["lookAt"] is not None)
                    t0_pt = kfs[seg_idx - 1]["lookAt"] if prev_ok else [
                        2.0 * t1_pt[0] - t2_pt[0],
                        2.0 * t1_pt[1] - t2_pt[1],
                        2.0 * t1_pt[2] - t2_pt[2],
                    ]
                    t3_pt = kfs[seg_idx + 2]["lookAt"] if next_ok else [
                        2.0 * t2_pt[0] - t1_pt[0],
                        2.0 * t2_pt[1] - t1_pt[1],
                        2.0 * t2_pt[2] - t1_pt[2],
                    ]
                    la_knots = _catmull_rom_knots_vec3(t0_pt, t1_pt, t2_pt, t3_pt, 0.5)
                    lookat_info = ("cr", t0_pt, t1_pt, t2_pt, t3_pt, la_knots)
                else:
                    lookat_info = ("lerp", t1_pt, t2_pt)

            arc_lut = self._build_arc_lut(p0, p1, p2, p3, pos_knots, interp) if self.constant_speed else None

            self._segments.append((
                (p0, p1, p2, p3),
                pos_knots,
                scalar_knots,
                r_p,
                r_y,
                r_r,
                r_f,
                lookat_info,
                arc_lut,
            ))

    def _precompute_angles(self):
        """Unwrap keyframe yaw/roll sequences for shortest-arc C1 continuity."""
        kfs = self.keyframes
        n = len(kfs)
        self._effective_pitches = []
        self._unwrapped_yaws = []
        self._unwrapped_rolls = []

        for i in range(n):
            kf = kfs[i]
            if kf["lookAt"] is not None:
                pitch, yaw = compute_look_at_angles(kf["pos"], kf["lookAt"], kf["rot"])
            else:
                pitch = clamp(kf["rot"][0], -89.9, 89.9)
                yaw = normalize_angle_deg(kf["rot"][1])
            roll = normalize_angle_deg(kf["rot"][2])

            self._effective_pitches.append(pitch)
            if i == 0:
                self._unwrapped_yaws.append(yaw)
                self._unwrapped_rolls.append(roll)
            else:
                prev_yaw = self._unwrapped_yaws[-1]
                prev_roll = self._unwrapped_rolls[-1]
                self._unwrapped_yaws.append(prev_yaw + shortest_delta_deg(prev_yaw, yaw))
                self._unwrapped_rolls.append(prev_roll + shortest_delta_deg(prev_roll, roll))

    def _is_coincident_loop(self):
        n = len(self.keyframes)
        return self.closed and n > 2 and dist3(self.keyframes[0]["pos"], self.keyframes[n - 1]["pos"]) <= 1e-4

    def _get_vec3_neighbors(self, getter, i):
        """Return 4 control points (P0, P1, P2, P3) for segment i -> i+1."""
        n = len(self.keyframes)
        p1 = getter(i)
        p2 = getter(i + 1)
        coinc = self._is_coincident_loop()
        if i > 0:
            p0 = getter(i - 1)
        elif self.closed and n > 2:
            p0 = getter(n - 2 if coinc else n - 1)
        else:
            p0 = [2.0 * p1[0] - p2[0], 2.0 * p1[1] - p2[1], 2.0 * p1[2] - p2[2]]

        if i + 2 < n:
            p3 = getter(i + 2)
        elif self.closed and n > 2:
            p3 = getter(1 if coinc else 0)
        else:
            p3 = [2.0 * p2[0] - p1[0], 2.0 * p2[1] - p1[1], 2.0 * p2[2] - p1[2]]

        return (p0, p1, p2, p3)

    def _get_scalar_neighbors(self, values, i, is_angle=False):
        """Return 4 scalar control values (v0, v1, v2, v3) for segment i -> i+1."""
        n = len(values)
        v1 = values[i]
        v2 = values[i + 1]
        coinc = self._is_coincident_loop()
        if i > 0:
            v0 = values[i - 1]
        elif self.closed and n > 2:
            prev_idx = (n - 2) if coinc else (n - 1)
            raw_prev = values[prev_idx]
            v0 = (v1 + shortest_delta_deg(v1, raw_prev)) if is_angle else raw_prev
        else:
            v0 = 2.0 * v1 - v2

        if i + 2 < n:
            v3 = values[i + 2]
        elif self.closed and n > 2:
            next_idx = 1 if coinc else 0
            raw_next = values[next_idx]
            v3 = (v2 + shortest_delta_deg(v2, raw_next)) if is_angle else raw_next
        else:
            v3 = 2.0 * v2 - v1

        return (v0, v1, v2, v3)

    def _pose_at_keyframe(self, idx):
        """Return exact pose dict at keyframe index."""
        kf = self.keyframes[idx]
        pos = list(kf["pos"])
        pitch = self._effective_pitches[idx]
        yaw = normalize_angle_deg(self._unwrapped_yaws[idx])
        roll = normalize_angle_deg(self._unwrapped_rolls[idx])
        return {
            "pos": pos,
            "rot": [pitch, yaw, roll],
            "fov": float(kf["fov"]),
            "look_at_pos": list(kf["lookAt"]) if kf["lookAt"] is not None else None,
            "segment": idx,
            "in_dwell": True,
        }

    def evaluate(self, t):
        """Evaluate camera pose {'pos': [x,y,z], 'rot': [pitch,yaw,roll], 'fov': float} at time t."""
        kfs = self.keyframes
        n = len(kfs)
        t_val = float(t)

        if n == 1:
            return self._pose_at_keyframe(0)

        if t_val <= kfs[0]["t"]:
            return self._pose_at_keyframe(0)

        if t_val >= kfs[-1]["t"]:
            return self._pose_at_keyframe(n - 1)

        # Find segment index i such that kfs[i].t <= t_val < kfs[i+1].t
        seg_idx = 0
        lo = 0
        hi = n - 2
        while lo <= hi:
            mid = (lo + hi) // 2
            if kfs[mid]["t"] <= t_val:
                seg_idx = mid
                lo = mid + 1
            else:
                hi = mid - 1

        kf1 = kfs[seg_idx]
        kf2 = kfs[seg_idx + 1]

        dwell_end = kf1["t"] + kf1["dwell"]
        if t_val <= dwell_end:
            return self._pose_at_keyframe(seg_idx)

        move_span = kf2["t"] - dwell_end
        if move_span <= _EPS:
            return self._pose_at_keyframe(seg_idx + 1)

        raw_u = clamp((t_val - dwell_end) / move_span, 0.0, 1.0)
        u = evaluate_easing(kf1["easing"], raw_u)

        seg = self._segments[seg_idx]
        p0, p1, p2, p3 = seg[0]
        pos_knots = seg[1]
        scalar_knots = seg[2]
        r_p = seg[3]
        r_y = seg[4]
        r_r = seg[5]
        r_f = seg[6]
        lookat_info = seg[7]
        arc_lut = seg[8]
        if arc_lut is not None:
            u = self._remap_arc_u(arc_lut, u)

        interp = self.interpolation
        if interp == "linear":
            pos = lerp_vec3(p1, p2, u)
            pitch = lerp(r_p[1], r_p[2], u)
            yaw = lerp(r_y[1], r_y[2], u)
            roll = lerp(r_r[1], r_r[2], u)
            fov = lerp(r_f[1], r_f[2], u)
        elif interp == "hermite":
            tens = self.tension
            pos = eval_hermite_vec3(p0, p1, p2, p3, u, tens)
            pitch = eval_hermite_scalar(r_p[0], r_p[1], r_p[2], r_p[3], u, tens)
            yaw = eval_hermite_scalar(r_y[0], r_y[1], r_y[2], r_y[3], u, tens)
            roll = eval_hermite_scalar(r_r[0], r_r[1], r_r[2], r_r[3], u, tens)
            fov = eval_hermite_scalar(r_f[0], r_f[1], r_f[2], r_f[3], u, tens)
        else:
            pos = eval_catmull_rom_vec3(p0, p1, p2, p3, u, 0.5, knots=pos_knots)
            pitch = eval_catmull_rom_scalar(r_p[0], r_p[1], r_p[2], r_p[3], u, scalar_knots)
            yaw = eval_catmull_rom_scalar(r_y[0], r_y[1], r_y[2], r_y[3], u, scalar_knots)
            roll = eval_catmull_rom_scalar(r_r[0], r_r[1], r_r[2], r_r[3], u, scalar_knots)
            fov = eval_catmull_rom_scalar(r_f[0], r_f[1], r_f[2], r_f[3], u, scalar_knots)

        # Look-At handling: if both segment endpoints have lookAt, interpolate target smoothly
        # and solve exact look-at angles from the evaluated camera position!
        look_at_pos = None
        if lookat_info is not None:
            if lookat_info[0] == "cr":
                target_pos = eval_catmull_rom_vec3(
                    lookat_info[1], lookat_info[2], lookat_info[3], lookat_info[4],
                    u, 0.5, knots=lookat_info[5]
                )
            else:
                target_pos = lerp_vec3(lookat_info[1], lookat_info[2], u)
            look_at_pos = target_pos
            pitch, yaw = compute_look_at_angles(pos, target_pos, (pitch, yaw))

        return {
            "pos": pos,
            "rot": [
                clamp(pitch, -89.9, 89.9),
                normalize_angle_deg(yaw),
                normalize_angle_deg(roll),
            ],
            "fov": clamp(fov, FOV_MIN, FOV_MAX),
            "look_at_pos": look_at_pos,
            "segment": seg_idx,
            "in_dwell": False,
        }

    def sample_path(self, num_samples=60):
        """Sample evenly spaced poses across [0, duration] for preview/verification."""
        count = max(2, int(num_samples))
        if self.duration <= _EPS:
            return [self.evaluate(0.0)]
        result = []
        for idx in range(count):
            t = (self.duration * idx) / float(count - 1)
            pose = self.evaluate(t)
            pose["t"] = t
            result.append(pose)
        return result
