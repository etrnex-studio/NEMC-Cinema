# -*- coding: utf-8 -*-
"""Top-level bridge API for one-liner invocations via mcdkBridge.executeCode.

Example one-liners (client or server):
    import cinema_director_scripts.bridge_api as b; _result = b.get_status()
    __import__('cinema_director_scripts.bridge_api', fromlist=['*']).capture_keyframe()

Every function accepts either Python dicts/values or JSON strings, catches errors
cleanly, and returns a compact JSON string:
    {"ok": true|false, "data": ..., "error": null|"..."}

Strictly Python 2.7 compatible (NetEase Bedrock ModSDK runtime).
"""
from __future__ import division

from .client.director_client import get_client_instance
from .common.protocol import (
    ORTHO_DEFAULT_DISTANCE,
    ORTHO_DEFAULT_FOV,
    make_response,
    parse_json_arg,
    parse_vec3,
    recenter_shot_data,
)
from .common.spline import build_dolly_zoom_shot
from .server.director_server import get_server_instance


def _resolve_client():
    return get_client_instance()


def _resolve_server():
    return get_server_instance()


def get_status():
    """Return director client and/or server status as JSON string."""
    try:
        client = _resolve_client()
        server = _resolve_server()
        if client is not None:
            data = client.engine.get_status()
            data["client_ready"] = True
            data["server_ready"] = (server is not None)
            return make_response(True, data)
        if server is not None:
            data = server.get_server_status()
            data["client_ready"] = False
            return make_response(True, data)
        return make_response(False, {
            "client_ready": False,
            "server_ready": False,
        }, "CinemaDirector system is not initialized in this runtime context")
    except Exception as exc:
        return make_response(False, None, str(exc))


def capture_keyframe():
    """Capture current in-game camera pose (pos, rot, fov, dimension) on client."""
    try:
        client = _resolve_client()
        if client is None:
            return make_response(False, None, "capture_keyframe must run on client side")
        pose = client.engine.capture_keyframe()
        return make_response(True, pose)
    except Exception as exc:
        return make_response(False, None, str(exc))


def load_shot(shot_json):
    """Validate and load a Shot definition (dict or JSON string)."""
    try:
        client = _resolve_client()
        if client is not None:
            res = client.engine.load_shot(shot_json)
            return make_response(True, res)
        server = _resolve_server()
        if server is not None:
            shot_obj = parse_json_arg(shot_json)
            relayed = server.relay_control_to_client("load_shot", shot_obj)
            return make_response(relayed, {"relayed": relayed, "action": "load_shot"})
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def play(opts_json=None):
    """Start or resume shot playback with optional session/mode overrides."""
    try:
        client = _resolve_client()
        if client is not None:
            res = client.engine.play(opts_json)
            return make_response(True, res)
        server = _resolve_server()
        if server is not None:
            opts_obj = parse_json_arg(opts_json)
            relayed = server.relay_control_to_client("play", opts_obj)
            return make_response(relayed, {"relayed": relayed, "action": "play"})
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def pause():
    """Pause active shot playback while keeping camera locked."""
    try:
        client = _resolve_client()
        if client is not None:
            return make_response(True, client.engine.pause())
        server = _resolve_server()
        if server is not None:
            relayed = server.relay_control_to_client("pause", None)
            return make_response(relayed, {"relayed": relayed, "action": "pause"})
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def stop(restore=True):
    """Stop playback and cleanly restore camera/HUD/player visibility/FOV."""
    try:
        client = _resolve_client()
        if client is not None:
            return make_response(True, client.engine.stop(restore=bool(restore)))
        server = _resolve_server()
        if server is not None:
            relayed = server.relay_control_to_client("stop", {"restore": bool(restore)})
            return make_response(relayed, {"relayed": relayed, "action": "stop"})
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def seek(t, apply_camera=True, apply_visuals=False):
    """Seek timeline to timestamp t (seconds) and optionally apply camera pose & session visuals."""
    try:
        client = _resolve_client()
        if client is not None:
            return make_response(
                True,
                client.engine.seek(t, apply_camera=bool(apply_camera), apply_visuals=bool(apply_visuals)),
            )
        server = _resolve_server()
        if server is not None:
            relayed = server.relay_control_to_client("seek", {
                "t": float(t),
                "apply_camera": bool(apply_camera),
                "apply_visuals": bool(apply_visuals),
            })
            return make_response(relayed, {"relayed": relayed, "action": "seek"})
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def step_frame(frame_idx, target_fps=None):
    """Deterministic manual frame-step: evaluate camera at frame_idx / target_fps."""
    try:
        client = _resolve_client()
        if client is not None:
            res = client.engine.step_frame(frame_idx, target_fps=target_fps)
            return make_response(True, res)
        server = _resolve_server()
        if server is not None:
            relayed = server.relay_control_to_client("step_frame", {
                "frame_idx": int(frame_idx),
                "target_fps": target_fps,
            })
            return make_response(relayed, {"relayed": relayed, "action": "step_frame"})
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def set_preview_mode(enabled=True):
    """Enable or disable live camera-lock preview mode for timeline scrubbing."""
    try:
        client = _resolve_client()
        if client is not None:
            return make_response(True, client.engine.set_preview_mode(bool(enabled)))
        server = _resolve_server()
        if server is not None:
            relayed = server.relay_control_to_client("set_preview_mode", {"enabled": bool(enabled)})
            return make_response(relayed, {"relayed": relayed, "action": "set_preview_mode"})
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def run_cue(cue_json):
    """Execute a Cue immediately (server executes world cues; client handles FX or relays)."""
    try:
        cue_obj = parse_json_arg(cue_json)
        server = _resolve_server()
        client = _resolve_client()

        cue_type = ""
        if isinstance(cue_obj, dict):
            cue_type = str(cue_obj.get("type", "")).strip().lower()

        if cue_type in ("camera_fx", "fov", "vfx_box", "vfx_beam", "vfx_clear", "block_anim"):
            if client is not None:
                res = client.engine.run_cue(cue_obj)
                if isinstance(res, dict):
                    return make_response(bool(res.get("ok", True)), res, res.get("error"))
                return make_response(True, res)
            if server is not None:
                relayed = server.relay_control_to_client("run_cue", cue_obj)
                return make_response(relayed, {"relayed": relayed, "type": cue_type})
            return make_response(False, None, "CinemaDirector system not initialized")

        if server is not None:
            res = server.executor.execute_cue(cue_obj)
            return make_response(bool(res.get("ok", False)), res, res.get("error"))
        if client is not None:
            res = client.engine.run_cue(cue_obj)
            return make_response(bool(res.get("ok", False)), res, res.get("error"))
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def snapshot_scene():
    """Capture server world time, weather, and player positions for later restore."""
    try:
        server = _resolve_server()
        if server is not None:
            snap = server.executor.snapshot_scene()
            return make_response(True, snap)
        client = _resolve_client()
        if client is not None:
            ok = client.request_scene_snapshot()
            return make_response(ok, {"relayed": ok, "action": "scene_snapshot"})
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def restore_scene(restore_players=False):
    """Restore previously captured scene snapshot (time, weather, optionally players)."""
    try:
        server = _resolve_server()
        if server is not None:
            res = server.executor.restore_scene(restore_players=bool(restore_players))
            return make_response(bool(res.get("restored", False)), res, res.get("reason"))
        client = _resolve_client()
        if client is not None:
            ok = client.request_scene_restore(restore_players=bool(restore_players))
            return make_response(ok, {"relayed": ok, "action": "scene_restore"})
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def recenter_shot(shot_json, center_pos=None, anchor="auto"):
    """Shift a shot's keyframes & lookAt to center on center_pos or current camera eye pos."""
    try:
        if center_pos is not None:
            res = recenter_shot_data(shot_json, center_pos, anchor=anchor)
            return make_response(True, res)
        client = _resolve_client()
        if client is None:
            return make_response(False, None, "recenter_shot without center_pos must run on client side")
        res = client.engine.recenter_shot(shot_json, center_pos=None, anchor=anchor)
        return make_response(True, res)
    except Exception as exc:
        return make_response(False, None, str(exc))


def get_fov():
    """Return current live camera FOV and ModSDK [30, 110] range."""
    try:
        client = _resolve_client()
        if client is None:
            return make_response(False, None, "get_fov must run on client side")
        return make_response(True, client.engine.get_fov())
    except Exception as exc:
        return make_response(False, None, str(exc))


def set_fov(fov, duration=0.0, easing="smoothstep"):
    """Set camera FOV immediately or smoothly over duration seconds (clamped [30, 110])."""
    try:
        client = _resolve_client()
        if client is not None:
            res = client.engine.set_fov(fov, duration=duration, easing=easing)
            return make_response(True, res)
        server = _resolve_server()
        if server is not None:
            relayed = server.relay_control_to_client("set_fov", {
                "fov": float(fov),
                "duration": float(duration),
                "easing": easing,
            })
            return make_response(relayed, {"relayed": relayed, "action": "set_fov"})
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def reset_fov():
    """Restore original FOV and release dynamic speed-FOV lock."""
    try:
        client = _resolve_client()
        if client is not None:
            return make_response(True, client.engine.reset_fov())
        server = _resolve_server()
        if server is not None:
            relayed = server.relay_control_to_client("reset_fov", None)
            return make_response(relayed, {"relayed": relayed, "action": "reset_fov"})
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def set_orthographic(
    enabled=True,
    distance=ORTHO_DEFAULT_DISTANCE,
    fov=ORTHO_DEFAULT_FOV,
    yaw=45.0,
    pitch=35.264,
    target_pos=None,
):
    """Toggle Telephoto Pseudo-Orthographic / Isometric view mode."""
    try:
        client = _resolve_client()
        if client is not None:
            res = client.engine.set_orthographic(
                enabled=enabled,
                distance=distance,
                fov=fov,
                yaw=yaw,
                pitch=pitch,
                target_pos=target_pos,
            )
            return make_response(True, res)
        server = _resolve_server()
        if server is not None:
            relayed = server.relay_control_to_client("set_orthographic", {
                "enabled": bool(enabled),
                "distance": float(distance),
                "fov": float(fov),
                "yaw": float(yaw),
                "pitch": float(pitch),
                "target_pos": parse_json_arg(target_pos) if target_pos is not None else None,
            })
            return make_response(relayed, {"relayed": relayed, "action": "set_orthographic"})
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def create_dolly_zoom_shot(
    target_pos=None,
    start_fov=95.0,
    end_fov=35.0,
    start_dist=10.0,
    duration=4.0,
    yaw=None,
    pitch=None,
    easing="easeInOutCubic",
    samples=17,
):
    """Generate an optically accurate Dolly Zoom (Vertigo / FOV Stretch) Shot."""
    try:
        client = _resolve_client()
        if client is not None:
            res = client.engine.create_dolly_zoom_shot(
                target_pos=target_pos,
                start_fov=start_fov,
                end_fov=end_fov,
                start_dist=start_dist,
                duration=duration,
                yaw=yaw,
                pitch=pitch,
                easing=easing,
                samples=samples,
            )
            return make_response(True, res)
        if target_pos is None:
            return make_response(False, None, "target_pos is required when client is not initialized")
        target = parse_vec3(parse_json_arg(target_pos), field_name="target_pos")
        shot = build_dolly_zoom_shot(
            target_pos=target,
            start_fov=start_fov,
            end_fov=end_fov,
            start_dist=start_dist,
            duration=duration,
            yaw=0.0 if yaw is None else float(yaw),
            pitch=10.0 if pitch is None else float(pitch),
            easing=easing,
            samples=samples,
        )
        return make_response(True, {"shot": shot})
    except Exception as exc:
        return make_response(False, None, str(exc))


def warmup_shot(shot_json=None, opts_json=None):
    """Pre-load server chunks & sweep client frustum along the shot before recording."""
    try:
        client = _resolve_client()
        if client is not None:
            res = client.engine.warmup_shot(shot_json, opts_json)
            return make_response(True, res)
        server = _resolve_server()
        if server is not None:
            shot_obj = parse_json_arg(shot_json) if shot_json is not None else None
            opts_obj = parse_json_arg(opts_json) if opts_json is not None else None
            if shot_obj is not None:
                server.executor.prepare_warmup_area(shot_obj)
            relayed = server.relay_control_to_client("warmup_shot", {
                "shot": shot_obj,
                "opts": opts_obj,
            })
            return make_response(relayed, {"relayed": relayed, "action": "warmup_shot"})
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def clear_warmup_areas(restore_players=True):
    """Delete temporary server warmup ticking area and restore hopped player position."""
    try:
        server = _resolve_server()
        client = _resolve_client()
        if server is not None:
            res = server.executor.clear_warmup_areas(restore_players=bool(restore_players))
            if client is not None:
                client.engine._warmup_area_active = False
            return make_response(True, res)
        if client is not None:
            res = client.engine.clear_warmup_areas(restore_players=bool(restore_players))
            return make_response(True, res)
        return make_response(False, None, "CinemaDirector system not initialized")
    except Exception as exc:
        return make_response(False, None, str(exc))


def preview_shot(shot_json=None, opts_json=None):
    """Atomic single-RPC preview with deferred first-frame anchor & lead-in hold."""
    try:
        client = _resolve_client()
        if client is not None:
            res = client.engine.preview_shot(shot_json, opts_json)
            return make_response(True, res)
        return make_response(False, None, "preview_shot must run on client side")
    except Exception as exc:
        return make_response(False, None, str(exc))


def show_3d_path(shot_json=None, opts_json=None):
    """Render in-world 3D spline trajectory, keyframe nodes, look-at rays, and frustum."""
    try:
        client = _resolve_client()
        if client is None:
            return make_response(False, None, "show_3d_path must run on client side")
        res = client.engine.show_3d_path(shot_json, opts_json)
        return make_response(bool(res.get("ok", True)), res, res.get("reason") or res.get("error"))
    except Exception as exc:
        return make_response(False, None, str(exc))


def hide_3d_path():
    """Clear in-world 3D trajectory gizmos."""
    try:
        client = _resolve_client()
        if client is None:
            return make_response(False, None, "hide_3d_path must run on client side")
        return make_response(True, client.engine.hide_3d_path())
    except Exception as exc:
        return make_response(False, None, str(exc))


def set_guides_overlay(enabled=True):
    """Toggle in-game composition guides overlay (rule-of-thirds / 2.39:1 safe lines)."""
    try:
        client = _resolve_client()
        if client is None:
            return make_response(False, None, "set_guides_overlay must run on client side")
        res = client.engine.set_guides_overlay(bool(enabled))
        return make_response(bool(res.get("ok", True)), res, res.get("error"))
    except Exception as exc:
        return make_response(False, None, str(exc))


def teleport_to_pose(pos, rot, fov=None):
    """Jump and lock camera directly onto a keyframe pose for WYSIWYG alignment."""
    try:
        client = _resolve_client()
        if client is None:
            return make_response(False, None, "teleport_to_pose must run on client side")
        return make_response(True, client.engine.teleport_to_pose(pos, rot, fov))
    except Exception as exc:
        return make_response(False, None, str(exc))


def pick_look_at_target():
    """Raycast current crosshair target for 1-click keyframe Look-At assignment."""
    try:
        client = _resolve_client()
        if client is None:
            return make_response(False, None, "pick_look_at_target must run on client side")
        return make_response(True, client.engine.pick_look_at_target())
    except Exception as exc:
        return make_response(False, None, str(exc))
