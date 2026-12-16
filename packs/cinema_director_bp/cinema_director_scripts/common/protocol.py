# -*- coding: utf-8 -*-
"""Protocol definitions, schema normalization, and validation for NEMC Cinema.

Strictly Python 2.7 compatible (NetEase Bedrock ModSDK runtime).
"""
from __future__ import division

import json
import math
import re
import time

MOD_NAME = "CinemaDirector"
MOD_VERSION = "0.2.0"

SERVER_SYSTEM_NAME = "CinemaDirectorServer"
CLIENT_SYSTEM_NAME = "CinemaDirectorClient"

UI_KEY = "cinema_driver_screen"
UI_SCREEN_DEF = "cinema_driver.main"
BLANK_HUD_UI_KEY = "cinema_blank_hud"
BLANK_HUD_SCREEN_DEF = "cinema_blank_hud.main"

# Custom ModSDK event names
EVENT_RUN_CUE = "CinemaRunCue"
EVENT_CONTROL_CLIENT = "CinemaControlClient"
EVENT_CLIENT_STATUS = "CinemaClientStatus"
EVENT_CUE_RESULT = "CinemaCueResult"
EVENT_SCENE_SNAPSHOT = "CinemaSceneSnapshot"
EVENT_SCENE_RESTORE = "CinemaSceneRestore"
EVENT_FOLLOW_PLAYER_START = "CinemaFollowPlayerStart"
EVENT_FOLLOW_PLAYER_POS = "CinemaFollowPlayerPos"
EVENT_FOLLOW_PLAYER_RESTORE = "CinemaFollowPlayerRestore"
EVENT_WARMUP_PREPARE = "CinemaWarmupPrepare"
EVENT_WARMUP_CLEAR = "CinemaWarmupClear"
EVENT_WARMUP_DONE = "CinemaWarmupDone"

WARMUP_AREA_KEY = "nemc_cinema_warmup"
WARMUP_DEFAULT_MARGIN = 16
WARMUP_DEFAULT_MAX_SPAN = 128
WARMUP_HARD_MAX_SPAN = 256

FOV_MIN = 30.0
FOV_MAX = 110.0
ORTHO_MIN_DISTANCE = 10.0
ORTHO_MAX_DISTANCE = 96.0
ORTHO_DEFAULT_DISTANCE = 55.0
ORTHO_DEFAULT_FOV = 30.0

# Allowed enum values
INTERPOLATIONS = ("catmull_rom", "linear", "hermite")
PROJECTION_MODES = ("perspective", "ortho_telephoto")
SIMPLE_EASINGS = (
    "linear",
    "smoothstep",
    "easeInQuad",
    "easeOutQuad",
    "easeInOutCubic",
)
CUE_TYPES = (
    "command",
    "time",
    "weather",
    "camera_fx",
    "fov",
    "event",
    "scene_snapshot",
    "scene_restore",
)
SESSION_MODES = ("realtime", "slowmo", "framestep")

_INTERP_ALIASES = {
    "catmull_rom": "catmull_rom",
    "catmull-rom": "catmull_rom",
    "catmullrom": "catmull_rom",
    "spline": "catmull_rom",
    "linear": "linear",
    "hermite": "hermite",
    "cubic_hermite": "hermite",
    "cubichermite": "hermite",
}

_EASING_ALIASES = {
    "linear": "linear",
    "smoothstep": "smoothstep",
    "smooth_step": "smoothstep",
    "easeinquad": "easeInQuad",
    "ease_in_quad": "easeInQuad",
    "easeoutquad": "easeOutQuad",
    "ease_out_quad": "easeOutQuad",
    "easeinoutcubic": "easeInOutCubic",
    "ease_in_out_cubic": "easeInOutCubic",
}

_CUBIC_BEZIER_RE = re.compile(
    r"^\s*cubic[-_]?bezier\s*\(\s*([^,]+)\s*,\s*([^,]+)\s*,\s*([^,]+)\s*,\s*([^)]+)\s*\)\s*$",
    re.IGNORECASE,
)

try:
    STRING_TYPES = (basestring,)  # noqa: F821
except NameError:
    STRING_TYPES = (str,)

try:
    INT_TYPES = (int, long)  # noqa: F821
except NameError:
    INT_TYPES = (int,)

NUM_TYPES = INT_TYPES + (float,)

# Windows Py2.7 time.clock() uses Win32 QPC (scales with virtual clock hook);
# Python 3.8+ unit tests fall back to time.perf_counter.
if hasattr(time, "clock"):
    _RAW_MONOTONIC = time.clock
elif hasattr(time, "perf_counter"):
    _RAW_MONOTONIC = time.perf_counter
else:
    _RAW_MONOTONIC = time.time


def monotonic_now():
    """Return high-resolution monotonic timestamp in seconds."""
    return float(_RAW_MONOTONIC())


def is_finite_number(val):
    """Return True if val is an int/float (excluding bool) and finite."""
    if isinstance(val, bool) or not isinstance(val, NUM_TYPES):
        return False
    fval = float(val)
    return not (math.isnan(fval) or math.isinf(fval))


def to_float(val, default=0.0, field_name="value"):
    """Convert numeric value to finite float, or raise ValueError."""
    if val is None:
        return float(default)
    if isinstance(val, bool):
        raise ValueError("Invalid numeric %s: boolean not allowed" % field_name)
    try:
        fval = float(val)
    except (TypeError, ValueError):
        raise ValueError("Invalid numeric %s: %r" % (field_name, val))
    if math.isnan(fval) or math.isinf(fval):
        raise ValueError("Non-finite numeric %s: %r" % (field_name, val))
    return fval


def clamp(val, lo, hi):
    """Clamp numeric val to [lo, hi]."""
    if val < lo:
        return lo
    if val > hi:
        return hi
    return val


def parse_json_arg(arg):
    """Decode JSON string argument or pass through already-decoded Python object."""
    if arg is None:
        return None
    if isinstance(arg, STRING_TYPES):
        stripped = arg.strip()
        if not stripped:
            return None
        return json.loads(stripped)
    return arg


def dumps_json(obj):
    """Encode Python object into compact ASCII-safe JSON string."""
    return json.dumps(obj, separators=(",", ":"), ensure_ascii=True)


def make_response(ok, data=None, error=None):
    """Create standard JSON response envelope string."""
    payload = {
        "ok": bool(ok),
        "data": data,
        "error": None if error is None else str(error),
    }
    return dumps_json(payload)


def parse_vec3(raw, field_name="vec3", allow_none=False):
    """Validate and normalize a 3-element numeric vector [x, y, z]."""
    if raw is None:
        if allow_none:
            return None
        raise ValueError("Missing %s" % field_name)
    if not isinstance(raw, (list, tuple)) or len(raw) != 3:
        raise ValueError("%s must be a 3-element list [x, y, z]" % field_name)
    return [
        to_float(raw[0], field_name="%s[0]" % field_name),
        to_float(raw[1], field_name="%s[1]" % field_name),
        to_float(raw[2], field_name="%s[2]" % field_name),
    ]


def parse_rot(raw, field_name="rot"):
    """Validate and normalize rotation [pitch, yaw, roll] (roll defaults to 0.0)."""
    if raw is None:
        return [0.0, 0.0, 0.0]
    if not isinstance(raw, (list, tuple)) or len(raw) not in (2, 3):
        raise ValueError("%s must be [pitch, yaw] or [pitch, yaw, roll]" % field_name)
    pitch = clamp(to_float(raw[0], field_name="%s[0]" % field_name), -89.9, 89.9)
    yaw = to_float(raw[1], field_name="%s[1]" % field_name)
    roll = to_float(raw[2], field_name="%s[2]" % field_name) if len(raw) == 3 else 0.0
    return [pitch, yaw, roll]


def parse_easing(spec):
    """Validate and normalize an easing curve specification.

    Returns either a canonical string (e.g. 'smoothstep') or a dict:
    {'type': 'cubicBezier', 'points': [x1, y1, x2, y2]}.
    """
    if spec is None:
        return "smoothstep"
    if isinstance(spec, dict):
        etype = spec.get("type", "")
        if isinstance(etype, STRING_TYPES) and etype.lower().replace("_", "").replace("-", "") == "cubicbezier":
            pts = spec.get("points")
            if pts is None and all(k in spec for k in ("x1", "y1", "x2", "y2")):
                pts = [spec["x1"], spec["y1"], spec["x2"], spec["y2"]]
            if not isinstance(pts, (list, tuple)) or len(pts) != 4:
                raise ValueError("cubicBezier points must have 4 numbers [x1, y1, x2, y2]")
            x1 = clamp(to_float(pts[0], field_name="cubicBezier.x1"), 0.0, 1.0)
            y1 = to_float(pts[1], field_name="cubicBezier.y1")
            x2 = clamp(to_float(pts[2], field_name="cubicBezier.x2"), 0.0, 1.0)
            y2 = to_float(pts[3], field_name="cubicBezier.y2")
            return {"type": "cubicBezier", "points": [x1, y1, x2, y2]}
        if isinstance(etype, STRING_TYPES):
            return parse_easing(etype)
        raise ValueError("Unsupported easing dict: %r" % (spec,))

    if not isinstance(spec, STRING_TYPES):
        raise ValueError("Easing must be a string or dict, got %r" % (type(spec),))

    text = spec.strip()
    if not text:
        return "smoothstep"

    match = _CUBIC_BEZIER_RE.match(text)
    if match:
        x1 = clamp(to_float(match.group(1), field_name="cubicBezier.x1"), 0.0, 1.0)
        y1 = to_float(match.group(2), field_name="cubicBezier.y1")
        x2 = clamp(to_float(match.group(3), field_name="cubicBezier.x2"), 0.0, 1.0)
        y2 = to_float(match.group(4), field_name="cubicBezier.y2")
        return {"type": "cubicBezier", "points": [x1, y1, x2, y2]}

    key = text.lower().replace("-", "_")
    canonical = _EASING_ALIASES.get(key)
    if canonical is None:
        canonical = _EASING_ALIASES.get(key.replace("_", ""))
    if canonical is None:
        raise ValueError("Unknown easing curve: %r" % (spec,))
    return canonical


def validate_vignette(raw):
    """Validate and normalize vignette configuration."""
    default = {
        "enabled": False,
        "radius": 0.75,
        "smoothness": 0.35,
        "rgb": [0.0, 0.0, 0.0],
    }
    if raw is None:
        return default
    if isinstance(raw, bool):
        default["enabled"] = raw
        return default
    if isinstance(raw, NUM_TYPES):
        default["enabled"] = float(raw) > 0.0
        default["radius"] = clamp(float(raw), 0.0, 1.0)
        return default
    if not isinstance(raw, dict):
        raise ValueError("vignette must be bool or object")

    rgb_raw = raw.get("rgb", [0.0, 0.0, 0.0])
    rgb = parse_vec3(rgb_raw, field_name="vignette.rgb")
    rgb = [clamp(rgb[0], 0.0, 1.0), clamp(rgb[1], 0.0, 1.0), clamp(rgb[2], 0.0, 1.0)]
    return {
        "enabled": bool(raw.get("enabled", True)),
        "radius": clamp(to_float(raw.get("radius", 0.75), 0.75, "vignette.radius"), 0.0, 1.0),
        "smoothness": clamp(to_float(raw.get("smoothness", 0.35), 0.35, "vignette.smoothness"), 0.0, 1.0),
        "rgb": rgb,
    }


def validate_camera_shake(raw):
    """Validate and normalize deterministic cinema handheld cameraShake config."""
    default = {
        "enabled": False,
        "amplitude": 0.35,
        "frequency": 1.2,
    }
    if raw is None:
        return default
    if isinstance(raw, bool):
        default["enabled"] = raw
        return default
    if isinstance(raw, NUM_TYPES):
        amp = clamp(float(raw), 0.0, 5.0)
        default["enabled"] = amp > 0.0
        default["amplitude"] = amp if amp > 0.0 else 0.35
        return default
    if not isinstance(raw, dict):
        raise ValueError("cameraShake must be bool, number, or object")
    return {
        "enabled": bool(raw.get("enabled", True)),
        "amplitude": clamp(to_float(raw.get("amplitude", 0.35), 0.35, "cameraShake.amplitude"), 0.0, 5.0),
        "frequency": clamp(to_float(raw.get("frequency", 1.2), 1.2, "cameraShake.frequency"), 0.1, 10.0),
    }


def validate_session(raw):
    """Validate and normalize Recording Session config."""
    if raw is None:
        raw = {}
    if not isinstance(raw, dict):
        raise ValueError("session must be a JSON object")

    mode = str(raw.get("mode", "realtime")).strip().lower()
    if mode not in SESSION_MODES:
        raise ValueError("Unsupported session mode: %r (expected one of %r)" % (mode, SESSION_MODES))

    target_fps = clamp(
        to_float(raw.get("targetFps", raw.get("target_fps", 60.0)), 60.0, "session.targetFps"),
        1.0,
        240.0,
    )
    time_scale = clamp(
        to_float(raw.get("timeScale", raw.get("time_scale", 1.0)), 1.0, "session.timeScale"),
        0.01,
        4.0,
    )
    hide_hud = bool(raw.get("hideHud", raw.get("hide_hud", True)))
    hide_player = bool(raw.get("hidePlayer", raw.get("hide_player", True)))
    auto_restore = bool(raw.get("autoRestore", raw.get("auto_restore", True)))
    hold_on_complete = bool(raw.get("holdOnComplete", raw.get("hold_on_complete", False)))
    follow_player = bool(raw.get("followPlayer", raw.get("follow_player", False)))
    vignette = validate_vignette(raw.get("vignette"))

    proj_raw = str(raw.get("projection", "perspective")).strip().lower()
    if proj_raw in ("ortho", "orthographic", "isometric", "ortho_telephoto"):
        projection = "ortho_telephoto"
    elif proj_raw in ("perspective", ""):
        projection = "perspective"
    else:
        raise ValueError("Unsupported projection: %r (expected one of %r)" % (proj_raw, PROJECTION_MODES))

    ortho_dist = clamp(
        to_float(raw.get("orthoDistance", raw.get("ortho_distance", ORTHO_DEFAULT_DISTANCE)), ORTHO_DEFAULT_DISTANCE, "session.orthoDistance"),
        ORTHO_MIN_DISTANCE,
        ORTHO_MAX_DISTANCE,
    )
    ortho_fov = clamp(
        to_float(raw.get("orthoFov", raw.get("ortho_fov", ORTHO_DEFAULT_FOV)), ORTHO_DEFAULT_FOV, "session.orthoFov"),
        FOV_MIN,
        FOV_MAX,
    )
    camera_shake = validate_camera_shake(raw.get("cameraShake", raw.get("camera_shake")))

    return {
        "mode": mode,
        "targetFps": target_fps,
        "timeScale": time_scale,
        "hideHud": hide_hud,
        "hidePlayer": hide_player,
        "vignette": vignette,
        "autoRestore": auto_restore,
        "holdOnComplete": hold_on_complete,
        "followPlayer": follow_player,
        "projection": projection,
        "orthoDistance": ortho_dist,
        "orthoFov": ortho_fov,
        "cameraShake": camera_shake,
    }


def validate_keyframe(raw, index=0):
    """Validate and normalize a single Keyframe dict."""
    if not isinstance(raw, dict):
        raise ValueError("Keyframe[%d] must be an object" % index)

    kf_id = raw.get("id")
    if kf_id is None or not str(kf_id).strip():
        kf_id = "kf_%d" % index
    else:
        kf_id = str(kf_id)

    t = to_float(raw.get("t", 0.0), 0.0, "keyframes[%d].t" % index)
    if t < 0.0:
        raise ValueError("keyframes[%d].t must be >= 0" % index)

    pos = parse_vec3(raw.get("pos"), field_name="keyframes[%d].pos" % index)
    rot = parse_rot(raw.get("rot"), field_name="keyframes[%d].rot" % index)
    fov = clamp(to_float(raw.get("fov", 70.0), 70.0, "keyframes[%d].fov" % index), FOV_MIN, FOV_MAX)
    easing = parse_easing(raw.get("easing", "smoothstep"))
    dwell = to_float(raw.get("dwell", 0.0), 0.0, "keyframes[%d].dwell" % index)
    if dwell < 0.0:
        raise ValueError("keyframes[%d].dwell must be >= 0" % index)

    look_at_raw = raw.get("lookAt", raw.get("look_at", None))
    look_at = parse_vec3(look_at_raw, field_name="keyframes[%d].lookAt" % index, allow_none=True)

    return {
        "id": kf_id,
        "t": t,
        "pos": pos,
        "rot": rot,
        "fov": fov,
        "easing": easing,
        "dwell": dwell,
        "lookAt": look_at,
    }


def validate_cue(raw, index=0):
    """Validate and normalize a single Cue dict."""
    if not isinstance(raw, dict):
        raise ValueError("Cue[%d] must be an object" % index)

    cue_id = raw.get("id")
    if cue_id is None or not str(cue_id).strip():
        cue_id = "cue_%d" % index
    else:
        cue_id = str(cue_id)

    t = to_float(raw.get("t", 0.0), 0.0, "cues[%d].t" % index)
    if t < 0.0:
        raise ValueError("cues[%d].t must be >= 0" % index)

    ctype = str(raw.get("type", "")).strip().lower()
    if ctype not in CUE_TYPES:
        raise ValueError("cues[%d].type invalid: %r (expected one of %r)" % (index, ctype, CUE_TYPES))

    payload = raw.get("payload", {})
    if payload is None:
        payload = {}
    if not isinstance(payload, dict):
        raise ValueError("cues[%d].payload must be an object" % index)

    return {
        "id": cue_id,
        "t": t,
        "type": ctype,
        "payload": dict(payload),
    }


def validate_shot(raw):
    """Validate and normalize a complete Shot object (or JSON string)."""
    data = parse_json_arg(raw)
    if not isinstance(data, dict):
        raise ValueError("Shot must be a JSON object")

    shot_id = str(data.get("id", "shot_default")).strip() or "shot_default"
    shot_name = str(data.get("name", shot_id))

    interp_raw = str(data.get("interpolation", "catmull_rom")).strip().lower()
    interpolation = _INTERP_ALIASES.get(interp_raw)
    if interpolation is None:
        raise ValueError("Unsupported interpolation: %r" % (interp_raw,))

    tension = clamp(to_float(data.get("tension", 0.5), 0.5, "shot.tension"), -1.0, 1.0)
    closed = bool(data.get("closed", False))
    loop = bool(data.get("loop", False))

    raw_kfs = data.get("keyframes")
    if not isinstance(raw_kfs, (list, tuple)) or len(raw_kfs) < 1:
        raise ValueError("Shot must contain at least 1 keyframe")

    indexed_kfs = []
    for idx, kf in enumerate(raw_kfs):
        indexed_kfs.append((idx, validate_keyframe(kf, idx)))
    indexed_kfs.sort(key=lambda pair: (pair[1]["t"], pair[0]))
    keyframes = [pair[1] for pair in indexed_kfs]

    raw_cues = data.get("cues", [])
    if raw_cues is None:
        raw_cues = []
    if not isinstance(raw_cues, (list, tuple)):
        raise ValueError("Shot cues must be a list")

    indexed_cues = []
    for idx, cue in enumerate(raw_cues):
        indexed_cues.append((idx, validate_cue(cue, idx)))
    indexed_cues.sort(key=lambda pair: (pair[1]["t"], pair[0]))
    cues = [pair[1] for pair in indexed_cues]

    session = validate_session(data.get("session"))

    last_kf = keyframes[-1]
    duration = last_kf["t"] + last_kf["dwell"]
    if cues:
        max_cue_t = cues[-1]["t"]
        if max_cue_t > duration:
            duration = max_cue_t

    return {
        "id": shot_id,
        "name": shot_name,
        "interpolation": interpolation,
        "tension": tension,
        "closed": closed,
        "loop": loop,
        "duration": float(duration),
        "keyframes": keyframes,
        "cues": cues,
        "session": session,
    }


def _round_vec3(vec, digits=4):
    return [
        round(float(vec[0]), digits),
        round(float(vec[1]), digits),
        round(float(vec[2]), digits),
    ]


def recenter_shot_data(raw_shot, center_pos, anchor="auto"):
    """Shift a shot's keyframes (pos and lookAt) to center around center_pos.

    Preserves all original shot and keyframe metadata fields (such as description,
    projectId, isPreset, cues, session) while translating world coordinates cleanly.

    anchor modes:
    - "auto" (default): uses mean of non-null lookAt targets if present, else keyframes[0].pos
    - "lookAt": mean of non-null lookAt targets (falls back to keyframes[0].pos)
    - "first": keyframes[0].pos
    - "centroid": mean of all keyframes[].pos
    """
    raw_obj = parse_json_arg(raw_shot)
    if not isinstance(raw_obj, dict):
        raise ValueError("Shot must be a JSON object")

    validated = validate_shot(raw_obj)
    target_raw = parse_json_arg(center_pos)
    target = parse_vec3(target_raw, field_name="center_pos")

    kfs_val = validated["keyframes"]
    look_ats = [kf["lookAt"] for kf in kfs_val if kf["lookAt"] is not None]

    anchor_norm = str(anchor or "auto").strip().lower()
    if anchor_norm in ("auto", "lookat", "look_at") and look_ats:
        cnt = float(len(look_ats))
        src_center = [
            sum(p[0] for p in look_ats) / cnt,
            sum(p[1] for p in look_ats) / cnt,
            sum(p[2] for p in look_ats) / cnt,
        ]
        used_anchor = "lookAt"
    elif anchor_norm == "first":
        src_center = list(kfs_val[0]["pos"])
        used_anchor = "first"
    else:
        cnt = float(len(kfs_val))
        src_center = [
            sum(kf["pos"][0] for kf in kfs_val) / cnt,
            sum(kf["pos"][1] for kf in kfs_val) / cnt,
            sum(kf["pos"][2] for kf in kfs_val) / cnt,
        ]
        used_anchor = "centroid"

    dx = target[0] - src_center[0]
    dy = target[1] - src_center[1]
    dz = target[2] - src_center[2]
    delta = [dx, dy, dz]

    shifted_shot = dict(raw_obj)
    raw_kfs = raw_obj.get("keyframes") or []
    shifted_kfs = []
    for idx, kf in enumerate(raw_kfs):
        kf_copy = dict(kf)
        pos = parse_vec3(kf.get("pos"), field_name="keyframes[%d].pos" % idx)
        kf_copy["pos"] = _round_vec3([pos[0] + dx, pos[1] + dy, pos[2] + dz])

        la_key = "lookAt" if "lookAt" in kf else ("look_at" if "look_at" in kf else "lookAt")
        la_raw = kf.get("lookAt", kf.get("look_at", None))
        if la_raw is not None:
            la = parse_vec3(la_raw, field_name="keyframes[%d].lookAt" % idx)
            kf_copy[la_key] = _round_vec3([la[0] + dx, la[1] + dy, la[2] + dz])
        shifted_kfs.append(kf_copy)

    shifted_shot["keyframes"] = shifted_kfs

    return {
        "shot": shifted_shot,
        "delta": _round_vec3(delta),
        "source_center": _round_vec3(src_center),
        "target_center": _round_vec3(target),
        "anchor": used_anchor,
    }


def compute_shot_bbox(shot_data, margin=WARMUP_DEFAULT_MARGIN, max_span=WARMUP_DEFAULT_MAX_SPAN):
    """Compute bounded integer world AABB across all shot keyframes and lookAt targets.

    Clamps X/Z span around centroid to <= max_span (hard capped at 256 blocks because
    ModSDK SetAddArea internally pads +/-40 blocks on X/Z). Guarantees min <= max on
    every axis and returns {'min': [x,y,z], 'max': [x,y,z], 'center': [cx,cy,cz]}.
    """
    shot = validate_shot(shot_data)
    pad = max(0, min(64, int(to_float(margin, WARMUP_DEFAULT_MARGIN, "margin"))))
    span_limit = max(32, min(WARMUP_HARD_MAX_SPAN, int(to_float(max_span, WARMUP_DEFAULT_MAX_SPAN, "max_span"))))
    half_limit = span_limit * 0.5

    pts = []
    for kf in shot["keyframes"]:
        pts.append(kf["pos"])
        if kf["lookAt"] is not None:
            pts.append(kf["lookAt"])

    min_x = min(p[0] for p in pts) - pad
    max_x = max(p[0] for p in pts) + pad
    min_y = min(p[1] for p in pts) - 8
    max_y = max(p[1] for p in pts) + 16
    min_z = min(p[2] for p in pts) - pad
    max_z = max(p[2] for p in pts) + pad

    cx = 0.5 * (min_x + max_x)
    cy = 0.5 * (min_y + max_y)
    cz = 0.5 * (min_z + max_z)

    if (max_x - min_x) > span_limit:
        min_x = cx - half_limit
        max_x = cx + half_limit
    if (max_z - min_z) > span_limit:
        min_z = cz - half_limit
        max_z = cz + half_limit

    imin_x = int(math.floor(min_x))
    imax_x = int(math.ceil(max_x))
    imin_y = int(clamp(math.floor(min_y), -64.0, 319.0))
    imax_y = int(clamp(math.ceil(max_y), -64.0, 319.0))
    imin_z = int(math.floor(min_z))
    imax_z = int(math.ceil(max_z))

    if imax_x < imin_x:
        imax_x = imin_x
    if imax_y < imin_y:
        imax_y = imin_y
    if imax_z < imin_z:
        imax_z = imin_z

    return {
        "min": [imin_x, imin_y, imin_z],
        "max": [imax_x, imax_y, imax_z],
        "center": _round_vec3([cx, clamp(cy, -60.0, 310.0), cz]),
    }
