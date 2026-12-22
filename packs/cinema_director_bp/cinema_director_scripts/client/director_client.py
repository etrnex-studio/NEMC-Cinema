# -*- coding: utf-8 -*-
"""Client-side Cinema Director System (ModSDK ClientSystem).

Drives 60/120Hz camera interpolation via ScreenNode.Update() AND GameRenderTickEvent
(never 30Hz OnScriptTickClient), supports Realtime / Slow-Mo virtual clock lockstep
with nemc_cinema_hook.dll as well as deterministic Frame-Step mode, keyframe pose
capture, live scrubbing preview, camera FX / vignette, and clean auto-restore.

Strictly Python 2.7 compatible (NetEase Bedrock ModSDK runtime).
"""
from __future__ import division

import math

from ..common.protocol import (
    BLANK_HUD_SCREEN_DEF,
    BLANK_HUD_UI_KEY,
    CLIENT_SYSTEM_NAME,
    EVENT_CLIENT_STATUS,
    EVENT_CONTROL_CLIENT,
    EVENT_FOLLOW_PLAYER_POS,
    EVENT_FOLLOW_PLAYER_RESTORE,
    EVENT_FOLLOW_PLAYER_START,
    EVENT_RUN_CUE,
    EVENT_SCENE_RESTORE,
    EVENT_SCENE_SNAPSHOT,
    EVENT_WARMUP_CLEAR,
    EVENT_WARMUP_DONE,
    EVENT_WARMUP_PREPARE,
    FOV_MAX,
    FOV_MIN,
    GUIDES_HUD_SCREEN_DEF,
    GUIDES_HUD_UI_KEY,
    MOD_NAME,
    ORTHO_DEFAULT_DISTANCE,
    ORTHO_DEFAULT_FOV,
    ORTHO_MAX_DISTANCE,
    ORTHO_MIN_DISTANCE,
    SERVER_SYSTEM_NAME,
    UI_KEY,
    UI_SCREEN_DEF,
    WARMUP_DEFAULT_MARGIN,
    WARMUP_DEFAULT_MAX_SPAN,
    clamp,
    compute_shot_bbox,
    monotonic_now,
    parse_easing,
    parse_json_arg,
    parse_rot,
    parse_vec3,
    recenter_shot_data,
    safe_text,
    safe_utf8_bytes,
    to_float,
    validate_cue,
    validate_session,
    validate_shot,
    validate_vignette,
)
from ..common.spline import (
    CameraSplineEvaluator,
    build_dolly_zoom_shot,
    dist3,
    evaluate_camera_shake,
    evaluate_easing,
    forward_from_rot,
    normalize_angle_deg,
)
from .driver_screen import (
    CinemaBlankHudScreen,
    CinemaGuidesOverlayScreen,
    get_active_blank_hud_screen,
    set_driver_callback,
    set_pending_blank_hud_pop,
)

try:
    import mod.client.extraClientApi as clientApi
    _ClientSystemBase = clientApi.GetClientSystemCls()
except Exception:
    clientApi = None
    _ClientSystemBase = object

_INSTANCE = None


def get_client_instance():
    """Return active CinemaDirectorClient instance if initialized."""
    global _INSTANCE
    if _INSTANCE is not None:
        return _INSTANCE
    if clientApi is not None:
        try:
            sys_obj = clientApi.GetSystem(MOD_NAME, CLIENT_SYSTEM_NAME)
            if sys_obj is not None:
                _INSTANCE = sys_obj
                return sys_obj
        except Exception:
            pass
    return None


class _ModSdkCameraAdapter(object):
    """Defensive wrapper around NetEase ModSDK client camera/HUD/render APIs.

    Injecting a mock adapter makes the entire client state machine unit-testable
    outside Minecraft without altering production behavior.
    """

    def __init__(self, api=None):
        self._api = api if api is not None else clientApi
        self._supports_3tuple_rot = None
        self._cached_level_id = None
        self._cached_camera_comp = None
        self._saved_fov = None
        self._last_applied_fov = None
        self._speed_fov_locked = False
        self._last_locked_rot = None
        self._hud_hidden = False
        self._blank_hud_registered = False
        self._blank_hud_pushed = False
        self._blank_hud_node = None
        self._guides_registered = False
        self._guides_node = None
        self._guides_visible = False
        self._player_hidden = False
        self._vignette_enabled = False
        self._dof_enabled = False
        self._color_adj_enabled = False
        self._camera_locked = False

    def _comp_factory(self):
        if self._api is None:
            return None
        return self._api.GetEngineCompFactory()

    def _level_id(self):
        if self._api is None:
            return None
        return self._api.GetLevelId()

    def _player_id(self):
        if self._api is None:
            return None
        return self._api.GetLocalPlayerId()

    def _camera_comp(self):
        cf = self._comp_factory()
        if cf is None:
            return None
        level_id = self._level_id()
        if self._cached_camera_comp is not None and self._cached_level_id == level_id:
            return self._cached_camera_comp
        comp = cf.CreateCamera(level_id)
        self._cached_level_id = level_id
        self._cached_camera_comp = comp
        return comp

    def _invalidate_camera_cache(self):
        self._cached_level_id = None
        self._cached_camera_comp = None

    def lock_camera(self, pos, rot):
        """Lock camera to world pos (x,y,z) and entity-convention rot (pitch,yaw,roll).

        Note on NetEase Bedrock ModSDK conventions (verified live):
        - Keyframe/protocol and entity GetRot() use +pitch = look DOWN, -pitch = look UP.
        - CameraComponent.LockCamera uses the opposite pitch sign (+pitch = look UP,
          -pitch = look DOWN), while yaw matches entity convention (0 = +Z South).
        - LockCamera accepts a 3-tuple (pitch, yaw, roll) without error on current
          Bedrock builds, but roll is currently ignored by the Bedrock engine.
        """
        comp = self._camera_comp()
        if comp is None:
            return False
        pos_tuple = (float(pos[0]), float(pos[1]), float(pos[2]))
        clamped_pitch = clamp(float(rot[0]), -89.9, 89.9)
        lock_pitch = -clamped_pitch
        yaw = normalize_angle_deg(float(rot[1]))
        roll = normalize_angle_deg(float(rot[2])) if len(rot) > 2 else 0.0

        ok = False
        if self._supports_3tuple_rot is not False:
            try:
                res = comp.LockCamera(pos_tuple, (lock_pitch, yaw, roll))
                if res is not False:
                    self._supports_3tuple_rot = True
                    ok = True
            except TypeError:
                self._supports_3tuple_rot = False
            except Exception:
                self._supports_3tuple_rot = False

        if not ok:
            try:
                res = comp.LockCamera(pos_tuple, (lock_pitch, yaw))
                ok = (res is not False)
            except Exception:
                self._invalidate_camera_cache()
                ok = False

        if ok:
            self._camera_locked = True
            self._last_locked_rot = (clamped_pitch, yaw, roll)
        return ok

    def unlock_camera(self):
        """Release camera lock back to normal player control."""
        comp = self._camera_comp()
        self._camera_locked = False
        self._last_locked_rot = None
        if comp is None:
            return False
        try:
            comp.UnLockCamera()
            return True
        except Exception:
            return False

    def set_speed_fov_lock(self, locked):
        """Lock/unlock dynamic sprint/speed FOV so shots are never warped."""
        flag = bool(locked)
        if self._speed_fov_locked == flag:
            return True
        comp = self._camera_comp()
        if comp is None:
            self._speed_fov_locked = flag
            return False
        try:
            if hasattr(comp, "SetSpeedFovLock"):
                comp.SetSpeedFovLock(flag)
            self._speed_fov_locked = flag
            return True
        except Exception:
            return False

    def get_fov(self):
        """Return live camera FOV in degrees (clamped to [30.0, 110.0])."""
        comp = self._camera_comp()
        if comp is not None:
            try:
                if hasattr(comp, "GetFov"):
                    val = comp.GetFov()
                    if val is not None and val > 0.0:
                        return clamp(float(val), FOV_MIN, FOV_MAX)
            except Exception:
                pass
        if self._last_applied_fov is not None:
            return self._last_applied_fov
        return 70.0

    def set_fov(self, fov):
        """Set camera FOV in [30.0, 110.0], locking speed FOV and skipping no-op calls."""
        target_fov = clamp(float(fov), FOV_MIN, FOV_MAX)
        self.set_speed_fov_lock(True)
        if self._last_applied_fov is not None and abs(target_fov - self._last_applied_fov) < 1e-3:
            return True
        comp = self._camera_comp()
        if comp is None:
            return False
        if self._saved_fov is None:
            try:
                orig = comp.GetFov()
                if orig is not None and orig > 0.0:
                    self._saved_fov = float(orig)
            except Exception:
                self._saved_fov = 70.0
        try:
            comp.SetFov(target_fov)
            self._last_applied_fov = target_fov
            return True
        except Exception:
            return False

    def restore_fov(self):
        """Restore original FOV and release dynamic speed FOV lock."""
        self._last_applied_fov = None
        self.set_speed_fov_lock(False)
        if self._saved_fov is None:
            return True
        comp = self._camera_comp()
        saved = self._saved_fov
        self._saved_fov = None
        if comp is None:
            return False
        try:
            comp.SetFov(saved)
            return True
        except Exception:
            return False

    def mark_blank_hud_registered(self, registered=True):
        self._blank_hud_registered = bool(registered)

    def mark_guides_registered(self, registered=True):
        self._guides_registered = bool(registered)

    def destroy_guides_overlay(self):
        """Remove and release the composition guides ScreenNode cleanly."""
        node = self._guides_node
        self._guides_node = None
        self._guides_visible = False
        if node is not None:
            try:
                if hasattr(node, "SetRemove"):
                    node.SetRemove()
                elif hasattr(node, "set_visible"):
                    node.set_visible(False)
                elif hasattr(node, "SetScreenVisible"):
                    node.SetScreenVisible(False)
            except Exception:
                pass

    def on_ui_reinit(self):
        """Reset transient UI stack & camera comp cache after UiInitFinished / dimension change."""
        self._blank_hud_pushed = False
        self._blank_hud_node = None
        self.destroy_guides_overlay()
        self._guides_registered = False
        self._invalidate_camera_cache()

    def set_guides_overlay(self, visible):
        """Show or hide the non-blocking composition guides overlay (rule-of-thirds / scope)."""
        flag = bool(visible)
        self._guides_visible = flag
        if self._api is None:
            return False
        try:
            if flag and self._guides_node is None:
                if not self._guides_registered and hasattr(self._api, "RegisterUI"):
                    pkg = __package__ or "cinema_director_scripts.client"
                    cls_path = "%s.driver_screen.CinemaGuidesOverlayScreen" % pkg
                    self._api.RegisterUI(MOD_NAME, GUIDES_HUD_UI_KEY, cls_path, GUIDES_HUD_SCREEN_DEF)
                    self._guides_registered = True
                if hasattr(self._api, "CreateUI"):
                    self._guides_node = self._api.CreateUI(MOD_NAME, GUIDES_HUD_UI_KEY, {"isHud": 1})
            if self._guides_node is not None:
                if hasattr(self._guides_node, "set_visible"):
                    self._guides_node.set_visible(flag)
                elif hasattr(self._guides_node, "SetScreenVisible"):
                    self._guides_node.SetScreenVisible(flag)
                return True
        except Exception:
            pass
        return False

    def get_drawing_comp(self):
        """Return ModSDK DrawingCompClient if available in this client build."""
        cf = self._comp_factory()
        if cf is None or not hasattr(cf, "CreateDrawing"):
            return None
        try:
            return cf.CreateDrawing(self._level_id())
        except Exception:
            return None

    def pick_look_at_target(self, fallback_dist=12.0):
        """Pick world [x, y, z] target under crosshair via PickFacing or forward ray fallback."""
        cam = self._camera_comp()
        if cam is not None and hasattr(cam, "PickFacing"):
            try:
                hit = cam.PickFacing()
                if isinstance(hit, dict):
                    htype = str(hit.get("type", "")).lower()
                    if htype == "block":
                        bx = hit.get("x")
                        by = hit.get("y")
                        bz = hit.get("z")
                        if bx is not None and by is not None and bz is not None:
                            return {
                                "pos": [float(bx) + 0.5, float(by) + 0.5, float(bz) + 0.5],
                                "source": "block_pick",
                            }
                    elif htype == "entity" and hit.get("entityId"):
                        cf = self._comp_factory()
                        if cf is not None:
                            epos = cf.CreatePos(hit["entityId"]).GetPos()
                            if epos is not None and len(epos) == 3:
                                return {
                                    "pos": [float(epos[0]), float(epos[1]), float(epos[2])],
                                    "source": "entity_pick",
                                    "entityId": hit["entityId"],
                                }
            except Exception:
                pass

        pose = self.capture_pose()
        p = pose["pos"]
        r = pose["rot"]
        fx, fy, fz = forward_from_rot(r[0], r[1])
        d = max(1.0, float(fallback_dist))
        return {
            "pos": [round(p[0] + fx * d, 3), round(p[1] + fy * d, 3), round(p[2] + fz * d, 3)],
            "source": "forward_ray",
        }

    def _ensure_blank_hud_registered(self):
        if self._blank_hud_registered or self._api is None:
            return self._blank_hud_registered
        if not hasattr(self._api, "RegisterUI"):
            return False
        try:
            pkg = __package__ or "cinema_director_scripts.client"
            cls_path = "%s.driver_screen.CinemaBlankHudScreen" % pkg
            self._api.RegisterUI(MOD_NAME, BLANK_HUD_UI_KEY, cls_path, BLANK_HUD_SCREEN_DEF)
            self._blank_hud_registered = True
            return True
        except Exception:
            return False

    def _is_blank_hud_top(self):
        if self._api is None or not hasattr(self._api, "GetTopScreen"):
            return False
        try:
            top = self._api.GetTopScreen()
        except Exception:
            return False
        if top is None:
            return False
        if self._blank_hud_node is not None and top is self._blank_hud_node:
            return True
        active_node = get_active_blank_hud_screen()
        if active_node is not None and top is active_node:
            return True
        if isinstance(top, CinemaBlankHudScreen):
            return True
        try:
            if hasattr(top, "GetScreenName"):
                sname = str(top.GetScreenName() or "")
                if sname in (BLANK_HUD_SCREEN_DEF, BLANK_HUD_UI_KEY) or sname.endswith(BLANK_HUD_SCREEN_DEF):
                    return True
        except Exception:
            pass
        return False

    def _push_blank_hud(self):
        """Push empty non-pausing blank menu screen to hide all HUD overlays cleanly."""
        if self._api is None or not hasattr(self._api, "PushScreen"):
            return False
        set_pending_blank_hud_pop(False)
        if self._blank_hud_pushed or self._is_blank_hud_top():
            self._blank_hud_pushed = True
            return True
        self._ensure_blank_hud_registered()
        try:
            node = self._api.PushScreen(MOD_NAME, BLANK_HUD_UI_KEY)
            if node is not None:
                self._blank_hud_node = node
                self._blank_hud_pushed = True
                return True
        except Exception:
            pass
        return False

    def _pop_blank_hud(self):
        """Safely pop the blank HUD screen; defer pop if another menu is currently on top."""
        was_pushed = self._blank_hud_pushed
        self._blank_hud_pushed = False
        if self._api is None or not hasattr(self._api, "PopScreen"):
            self._blank_hud_node = None
            set_pending_blank_hud_pop(False)
            return False
        is_top = self._is_blank_hud_top()
        self._blank_hud_node = None
        if not is_top:
            if was_pushed or get_active_blank_hud_screen() is not None:
                set_pending_blank_hud_pop(True)
            return False
        set_pending_blank_hud_pop(False)
        try:
            self._api.PopScreen()
            return True
        except Exception:
            return False

    def set_hide_hud(self, hidden):
        """Hide or restore HUD GUI (combining HideHudGUI with empty PushScreen)."""
        flag = bool(hidden)
        if self._api is None:
            self._hud_hidden = flag
            return False
        ok = False
        if flag:
            try:
                self._api.HideHudGUI(True)
                ok = True
            except Exception:
                pass
            if self._push_blank_hud():
                ok = True
            if ok:
                self._hud_hidden = True
        else:
            self._pop_blank_hud()
            try:
                self._api.HideHudGUI(False)
                ok = True
            except Exception:
                pass
            self._hud_hidden = False
        return ok

    def set_hide_player(self, hidden):
        """Hide or restore local player model rendering."""
        flag = bool(hidden)
        cf = self._comp_factory()
        if cf is None:
            self._player_hidden = flag
            return False
        ok = False
        try:
            game_comp = cf.CreateGame(self._level_id())
            if hasattr(game_comp, "SetRenderLocalPlayer"):
                game_comp.SetRenderLocalPlayer(not flag)
                ok = True
        except Exception:
            pass
        if not ok:
            try:
                pid = self._player_id()
                if pid:
                    render_comp = cf.CreateActorRender(pid)
                    if hasattr(render_comp, "SetNotRenderAtAll"):
                        render_comp.SetNotRenderAtAll(flag)
                        ok = True
            except Exception:
                pass
        if ok:
            self._player_hidden = flag
        return ok

    def apply_vignette(self, vignette_cfg):
        """Apply or disable optional post-process vignette."""
        cfg = validate_vignette(vignette_cfg)
        cf = self._comp_factory()
        if cf is None or not hasattr(cf, "CreatePostProcess"):
            self._vignette_enabled = cfg["enabled"]
            return False
        try:
            pp = cf.CreatePostProcess(self._level_id())
            if pp is None:
                return False
            if cfg["enabled"]:
                if hasattr(pp, "SetEnableVignette"):
                    pp.SetEnableVignette(True)
                if hasattr(pp, "SetVignetteCenter"):
                    pp.SetVignetteCenter((0.5, 0.5))
                if hasattr(pp, "SetVignetteRadius"):
                    pp.SetVignetteRadius(float(cfg["radius"]))
                if hasattr(pp, "SetVignetteSmoothness"):
                    pp.SetVignetteSmoothness(float(cfg["smoothness"]))
                if hasattr(pp, "SetVignetteRGB"):
                    rgb = cfg["rgb"]
                    # ModSDK SetVignetteRGB expects [0, 255] channel values
                    pp.SetVignetteRGB((float(rgb[0]) * 255.0, float(rgb[1]) * 255.0, float(rgb[2]) * 255.0))
                self._vignette_enabled = True
            else:
                if hasattr(pp, "SetEnableVignette"):
                    pp.SetEnableVignette(False)
                self._vignette_enabled = False
            return True
        except Exception:
            return False

    def apply_dof(self, dof_cfg):
        """Apply or disable optional ModSDK PostProcess Depth of Field."""
        if isinstance(dof_cfg, bool):
            cfg = {"enabled": dof_cfg}
        elif isinstance(dof_cfg, dict):
            cfg = dof_cfg
        else:
            return False
        enabled = bool(cfg.get("enabled", True))
        cf = self._comp_factory()
        if cf is None or not hasattr(cf, "CreatePostProcess"):
            self._dof_enabled = enabled
            return False
        try:
            pp = cf.CreatePostProcess(self._level_id())
            if pp is None:
                return False
            if hasattr(pp, "SetEnableDepthOfField"):
                pp.SetEnableDepthOfField(enabled)
            if enabled:
                if "focusDistance" in cfg and hasattr(pp, "SetDepthOfFieldFocusDistance"):
                    pp.SetDepthOfFieldFocusDistance(float(cfg["focusDistance"]))
                if "blurRadius" in cfg and hasattr(pp, "SetDepthOfFieldBlurRadius"):
                    pp.SetDepthOfFieldBlurRadius(float(cfg["blurRadius"]))
                if "useCenterFocus" in cfg and hasattr(pp, "SetDepthOfFieldUseCenterFocus"):
                    pp.SetDepthOfFieldUseCenterFocus(bool(cfg["useCenterFocus"]))
            self._dof_enabled = enabled
            return True
        except Exception:
            return False

    def apply_color_adjustment(self, color_cfg):
        """Apply or disable optional ModSDK PostProcess Color Adjustment."""
        if isinstance(color_cfg, bool):
            cfg = {"enabled": color_cfg}
        elif isinstance(color_cfg, dict):
            cfg = color_cfg
        else:
            return False
        enabled = bool(cfg.get("enabled", True))
        cf = self._comp_factory()
        if cf is None or not hasattr(cf, "CreatePostProcess"):
            self._color_adj_enabled = enabled
            return False
        try:
            pp = cf.CreatePostProcess(self._level_id())
            if pp is None:
                return False
            if hasattr(pp, "SetEnableColorAdjustment"):
                pp.SetEnableColorAdjustment(enabled)
            if enabled:
                if "brightness" in cfg and hasattr(pp, "SetColorAdjustmentBrightness"):
                    pp.SetColorAdjustmentBrightness(float(cfg["brightness"]))
                if "saturation" in cfg and hasattr(pp, "SetColorAdjustmentSaturation"):
                    pp.SetColorAdjustmentSaturation(float(cfg["saturation"]))
                if "contrast" in cfg and hasattr(pp, "SetColorAdjustmentContrast"):
                    pp.SetColorAdjustmentContrast(float(cfg["contrast"]))
                if "tint" in cfg and hasattr(pp, "SetColorAdjustmentTint"):
                    t = cfg["tint"]
                    if isinstance(t, (list, tuple)) and len(t) >= 3:
                        r0, g0, b0 = float(t[0]), float(t[1]), float(t[2])
                        scale = 255.0 if (max(r0, g0, b0) <= 1.0 and min(r0, g0, b0) >= 0.0) else 1.0
                        pp.SetColorAdjustmentTint(
                            float(t[3]) if len(t) >= 4 else 1.0,
                            (r0 * scale, g0 * scale, b0 * scale),
                        )
            self._color_adj_enabled = enabled
            return True
        except Exception:
            return False

    def restore_all(self):
        """Cleanly restore camera lock, FOV, speed-FOV lock, HUD/blank screen, player render, and post-FX."""
        self.unlock_camera()
        self.restore_fov()
        if self._hud_hidden or self._blank_hud_pushed or self._is_blank_hud_top():
            self.set_hide_hud(False)
        if self._player_hidden:
            self.set_hide_player(False)
        if self._vignette_enabled:
            self.apply_vignette({"enabled": False})
        if self._dof_enabled:
            self.apply_dof({"enabled": False})
        if self._color_adj_enabled:
            self.apply_color_adjustment({"enabled": False})
        if self._guides_visible:
            self.set_guides_overlay(False)
        self._invalidate_camera_cache()

    def capture_pose(self):
        """Read current camera (or local player eye fallback) pose and FOV.

        Bedrock coordinates (verified live):
        - Camera.GetPosition() and Player Pos.GetPos() already return eye position
          (feet + 1.62); never add +1.62 to either. Only GetFootPos() adds +1.62.
        - Returns entity-convention rot [pitch, yaw, roll] where +pitch looks DOWN
          and -pitch looks UP (exact round-trip inverse of LockCamera(-pitch, yaw)).
        - Note: GetFov() reflects live game FOV (including dynamic FOV).
        """
        pos = None
        pos_source = "fallback"
        pitch = 0.0
        yaw = 0.0
        roll = 0.0
        fov = 70.0
        dimension = 0

        cf = self._comp_factory()
        level_id = self._level_id()
        player_id = self._player_id()

        if cf is not None:
            # 1. Position and FOV from cached camera component
            try:
                cam = self._camera_comp()
                if cam is not None:
                    if hasattr(cam, "GetPosition"):
                        cpos = cam.GetPosition()
                        if cpos is not None and len(cpos) == 3:
                            pos = [float(cpos[0]), float(cpos[1]), float(cpos[2])]
                            pos_source = "camera"
                    if hasattr(cam, "GetFov"):
                        cfov = cam.GetFov()
                        if cfov is not None and cfov > 0.0:
                            fov = float(cfov)
                    # Prefer GetForward() (unambiguous world direction -> +pitch = down)
                    got_rot = False
                    if hasattr(cam, "GetForward"):
                        fwd = cam.GetForward()
                        if fwd is not None and len(fwd) == 3:
                            fx, fy, fz = float(fwd[0]), float(fwd[1]), float(fwd[2])
                            horiz = math.sqrt(fx * fx + fz * fz)
                            if horiz > 1e-6 or abs(fy) > 1e-6:
                                pitch = math.degrees(math.atan2(-fy, horiz))
                                yaw = math.degrees(math.atan2(-fx, fz))
                                got_rot = True
                    if not got_rot and hasattr(cam, "GetCameraRotation"):
                        crot = cam.GetCameraRotation()
                        if crot is not None and len(crot) >= 2:
                            # ModSDK GetCameraRotation negates both pitch and yaw
                            # relative to entity GetRot() / F3 convention (+pitch=down).
                            pitch = -float(crot[0])
                            yaw = -float(crot[1])
                            roll = float(crot[2]) if len(crot) >= 3 else 0.0
                            got_rot = True
                    if not got_rot and self._camera_locked and self._last_locked_rot is not None:
                        pitch, yaw, roll = self._last_locked_rot
            except Exception:
                pass

            if pos is None and player_id is not None:
                try:
                    pos_comp = cf.CreatePos(player_id)
                    ppos = pos_comp.GetPos() if hasattr(pos_comp, "GetPos") else None
                    if ppos is not None and len(ppos) == 3:
                        pos = [float(ppos[0]), float(ppos[1]), float(ppos[2])]
                        pos_source = "player_eye"
                    elif hasattr(pos_comp, "GetFootPos"):
                        fpos = pos_comp.GetFootPos()
                        if fpos is not None and len(fpos) == 3:
                            pos = [float(fpos[0]), float(fpos[1]) + 1.62, float(fpos[2])]
                            pos_source = "player_foot_plus_eye"
                except Exception:
                    pass

            if player_id is not None:
                try:
                    prot = cf.CreateRot(player_id).GetRot()
                    if prot is not None and len(prot) >= 2:
                        # Prefer player rot when camera isn't locked
                        if not self._camera_locked:
                            pitch = float(prot[0])
                            yaw = float(prot[1])
                except Exception:
                    pass
                try:
                    dim = cf.CreateGame(level_id).GetCurrentDimension()
                    if dim is not None:
                        dimension = int(dim)
                except Exception:
                    pass

        if pos is None:
            pos = [0.0, 70.0, 0.0]

        return {
            "pos": pos,
            "rot": [
                clamp(pitch, -89.9, 89.9),
                normalize_angle_deg(yaw),
                normalize_angle_deg(roll),
            ],
            "fov": clamp(fov, FOV_MIN, FOV_MAX),
            "dimension": dimension,
            "pos_source": pos_source,
        }


class CinemaGizmoRenderer(object):
    """In-world 3D trajectory, keyframe, look-at, and camera frustum visualizer via DrawingCompClient."""

    def __init__(self, adapter, can_remove_all=None, on_remove_all=None):
        self._adapter = adapter
        self._shapes = []
        self._active = False
        self._can_remove_all = can_remove_all
        self._on_remove_all = on_remove_all

    @property
    def active(self):
        return self._active

    def clear(self):
        """Remove all currently rendered 3D path/frustum shapes cleanly."""
        if not self._shapes and not self._active:
            return True
        comp = self._adapter.get_drawing_comp() if hasattr(self._adapter, "get_drawing_comp") else None
        all_removed = True
        remaining = []
        for sh in self._shapes:
            removed_one = False
            try:
                if hasattr(sh, "Remove"):
                    removed_one = (sh.Remove() is not False)
                elif comp is not None and hasattr(comp, "RemoveShape"):
                    removed_one = (comp.RemoveShape(sh) is not False)
            except Exception:
                removed_one = False
            if not removed_one:
                all_removed = False
                remaining.append(sh)
        allow_remove_all = (self._can_remove_all is None) or bool(self._can_remove_all())
        if (not all_removed or not self._shapes) and comp is not None and hasattr(comp, "RemoveAll") and allow_remove_all:
            try:
                comp.RemoveAll()
                remaining = []
                all_removed = True
                if self._on_remove_all is not None:
                    self._on_remove_all()
            except Exception:
                pass
        if remaining:
            self._shapes = remaining
            self._active = True
            return False
        self._shapes = []
        self._active = False
        return all_removed

    def _add_line(self, comp, p0, p1, col):
        if not hasattr(comp, "AddLineShape"):
            return
        try:
            sh = comp.AddLineShape(
                (float(p0[0]), float(p0[1]), float(p0[2])),
                (float(p1[0]), float(p1[1]), float(p1[2])),
                (float(col[0]), float(col[1]), float(col[2])),
            )
            if sh is not None:
                self._shapes.append(sh)
        except Exception:
            pass

    def _add_sphere(self, comp, pos, radius, col, segs=12):
        if not hasattr(comp, "AddSphereShape"):
            return
        try:
            sh = comp.AddSphereShape(
                (float(pos[0]), float(pos[1]), float(pos[2])),
                float(radius),
                (float(col[0]), float(col[1]), float(col[2])),
                int(segs),
            )
            if sh is not None:
                self._shapes.append(sh)
        except Exception:
            pass

    def _add_arrow(self, comp, p0, p1, col, head_len=0.35, radius=0.14):
        if not hasattr(comp, "AddArrowShape"):
            self._add_line(comp, p0, p1, col)
            return
        try:
            sh = comp.AddArrowShape(
                (float(p0[0]), float(p0[1]), float(p0[2])),
                (float(p1[0]), float(p1[1]), float(p1[2])),
                (float(col[0]), float(col[1]), float(col[2])),
                12,
                float(head_len),
                float(radius),
            )
            if sh is not None:
                self._shapes.append(sh)
        except Exception:
            pass

    def _add_text(self, comp, pos, text, col):
        if not hasattr(comp, "AddTextShape"):
            return
        try:
            sh = comp.AddTextShape(
                (float(pos[0]), float(pos[1]), float(pos[2])),
                safe_utf8_bytes(text),
                (float(col[0]), float(col[1]), float(col[2])),
            )
            if sh is not None:
                self._shapes.append(sh)
        except Exception:
            pass

    def _draw_frustum(self, comp, pos, rot, fov_deg, depth=2.6, aspect=16.0 / 9.0, col=(0.35, 0.78, 1.0)):
        """Draw a 3D camera frustum pyramid from pose (pos, [pitch, yaw, roll], fov)."""
        fx, fy, fz = forward_from_rot(rot[0], rot[1])
        rx = -fz
        ry = 0.0
        rz = fx
        rlen = math.sqrt(rx * rx + rz * rz)
        if rlen < 1e-5:
            rx, ry, rz = 1.0, 0.0, 0.0
        else:
            rx /= rlen
            rz /= rlen
        ux = ry * fz - rz * fy
        uy = rz * fx - rx * fz
        uz = rx * fy - ry * fx

        half_h = float(depth) * math.tan(math.radians(clamp(float(fov_deg), FOV_MIN, FOV_MAX)) * 0.5)
        half_w = half_h * float(aspect)
        cx = pos[0] + fx * depth
        cy = pos[1] + fy * depth
        cz = pos[2] + fz * depth

        corners = []
        for sx, sy in ((-1.0, 1.0), (1.0, 1.0), (1.0, -1.0), (-1.0, -1.0)):
            corners.append((
                cx + rx * (sx * half_w) + ux * (sy * half_h),
                cy + ry * (sx * half_w) + uy * (sy * half_h),
                cz + rz * (sx * half_w) + uz * (sy * half_h),
            ))
        for corner in corners:
            self._add_line(comp, pos, corner, col)
        for i in range(4):
            self._add_line(comp, corners[i], corners[(i + 1) % 4], col)

    def render_shot(self, evaluator, selected_kf_idx=None, show_frustum=True, show_labels=True):
        """Render 3D spline trajectory, keyframe nodes, look-at rays, and frustum in world."""
        self.clear()
        if evaluator is None:
            return {"ok": False, "shape_count": 0, "reason": "No shot loaded"}
        comp = self._adapter.get_drawing_comp() if hasattr(self._adapter, "get_drawing_comp") else None
        if comp is None:
            return {"ok": False, "shape_count": 0, "reason": "DrawingCompClient unavailable"}

        kfs = evaluator.keyframes
        n = len(kfs)
        if n == 0:
            return {"ok": True, "shape_count": 0}

        if n >= 2 and evaluator.duration > 1e-4:
            samples = max(24, min(140, n * 18))
            pts = evaluator.sample_path(samples)
            dt = evaluator.duration / float(max(1, len(pts) - 1))
            for i in range(len(pts) - 1):
                p0 = pts[i]["pos"]
                p1 = pts[i + 1]["pos"]
                seg_len = dist3(p0, p1)
                if seg_len <= 1e-4:
                    continue
                spd = seg_len / max(1e-4, dt)
                if spd > 14.0:
                    col = (0.95, 0.65, 0.22)
                elif spd < 1.5:
                    col = (0.36, 0.72, 1.0)
                else:
                    col = (0.32, 0.85, 0.42)
                self._add_line(comp, p0, p1, col)
                if i > 0 and i % max(4, len(pts) // 8) == 0 and seg_len > 0.15:
                    head_len = min(0.32, seg_len * 0.45)
                    self._add_arrow(comp, p0, p1, (0.55, 0.95, 0.65), head_len=head_len, radius=min(0.12, head_len * 0.4))

        sel_idx = 0 if selected_kf_idx is None else max(0, min(n - 1, int(selected_kf_idx)))
        for idx, kf in enumerate(kfs):
            pose = evaluator._pose_at_keyframe(idx)
            pos = pose["pos"]
            rot = pose["rot"]
            is_sel = (idx == sel_idx)
            node_col = (0.36, 0.68, 1.0) if is_sel else (0.92, 0.95, 1.0)
            self._add_sphere(comp, pos, 0.28 if is_sel else 0.18, node_col, segs=12)

            if show_labels:
                lbl = "K%d (%.1fs | %ddeg)" % (idx + 1, kf["t"], int(round(kf["fov"])))
                self._add_text(comp, (pos[0], pos[1] + 0.55, pos[2]), lbl, node_col)

            if kf.get("lookAt") is not None:
                la = kf["lookAt"]
                self._add_line(comp, pos, la, (0.95, 0.72, 0.25))
                self._add_sphere(comp, la, 0.20, (0.95, 0.72, 0.25), segs=10)

            if show_frustum and is_sel:
                self._draw_frustum(comp, pos, rot, kf["fov"], depth=2.8, col=(0.36, 0.78, 1.0))

        self._active = True
        return {"ok": True, "shape_count": len(self._shapes)}


class CinemaStageVfxRenderer(object):
    """Recording-visible M3 Stage VFX engine (custom 3D highlight boxes, energy beams, block animations).

    Unlike CinemaGizmoRenderer (editor-only preview path), Stage VFX stay visible during
    playback and capture, animate smoothly at 60/120fps in on_render_frame(), and clean up
    automatically on vfx_clear or stop(restore=True).
    """

    def __init__(self, adapter):
        self._adapter = adapter
        self._effects = []
        self._active_shapes = []
        self._last_render_t = None
        self._dirty = False
        self._next_id = 1

    def has_active_shapes(self):
        return bool(self._active_shapes) or bool(self._effects)

    def invalidate(self):
        self._dirty = True
        self._last_render_t = None

    def _clear_shapes(self):
        if not self._active_shapes:
            return True
        comp = self._adapter.get_drawing_comp() if hasattr(self._adapter, "get_drawing_comp") else None
        remaining = []
        for sh in self._active_shapes:
            removed_one = False
            try:
                if hasattr(sh, "Remove"):
                    removed_one = (sh.Remove() is not False)
                elif comp is not None and hasattr(comp, "RemoveShape"):
                    removed_one = (comp.RemoveShape(sh) is not False)
            except Exception:
                removed_one = False
            if not removed_one:
                remaining.append(sh)
        self._active_shapes = remaining
        return len(remaining) == 0

    def clear_all(self):
        self._clear_shapes()
        self._effects = []
        self._last_render_t = None
        self._dirty = False

    def _alloc_id(self, prefix):
        eid = "%s_%d" % (prefix, self._next_id)
        self._next_id += 1
        return eid

    def _parse_color(self, col, default=(0.35, 0.85, 1.0)):
        if isinstance(col, (list, tuple)) and len(col) >= 3:
            try:
                r = to_float(col[0], default[0], "color.r")
                g = to_float(col[1], default[1], "color.g")
                b = to_float(col[2], default[2], "color.b")
                if r > 1.0 or g > 1.0 or b > 1.0:
                    r, g, b = r / 255.0, g / 255.0, b / 255.0
                return (clamp(r, 0.0, 1.0), clamp(g, 0.0, 1.0), clamp(b, 0.0, 1.0))
            except Exception:
                return default
        return default

    def _add_line(self, comp, p0, p1, col):
        if not hasattr(comp, "AddLineShape"):
            return
        try:
            sh = comp.AddLineShape(
                (float(p0[0]), float(p0[1]), float(p0[2])),
                (float(p1[0]), float(p1[1]), float(p1[2])),
                (float(col[0]), float(col[1]), float(col[2])),
            )
            if sh is not None:
                self._active_shapes.append(sh)
        except Exception:
            pass

    def _add_arrow(self, comp, p0, p1, col, head_len=0.35, radius=0.12):
        if not hasattr(comp, "AddArrowShape"):
            return self._add_line(comp, p0, p1, col)
        try:
            sh = comp.AddArrowShape(
                (float(p0[0]), float(p0[1]), float(p0[2])),
                (float(p1[0]), float(p1[1]), float(p1[2])),
                (float(col[0]), float(col[1]), float(col[2])),
                8,
                float(head_len),
                float(radius),
            )
            if sh is not None:
                self._active_shapes.append(sh)
        except Exception:
            self._add_line(comp, p0, p1, col)

    def _add_text(self, comp, pos, text, col):
        if not hasattr(comp, "AddTextShape"):
            return
        try:
            sh = comp.AddTextShape(
                (float(pos[0]), float(pos[1]), float(pos[2])),
                safe_utf8_bytes(text),
                (float(col[0]), float(col[1]), float(col[2])),
            )
            if sh is not None:
                self._active_shapes.append(sh)
        except Exception:
            pass

    def _draw_wire_box(self, comp, mn, mx, col, corner_frac=1.0):
        x0, y0, z0 = float(mn[0]), float(mn[1]), float(mn[2])
        x1, y1, z1 = float(mx[0]), float(mx[1]), float(mx[2])
        corners = [
            (x0, y0, z0), (x1, y0, z0), (x1, y0, z1), (x0, y0, z1),
            (x0, y1, z0), (x1, y1, z0), (x1, y1, z1), (x0, y1, z1),
        ]
        edges = [
            (0, 1), (1, 2), (2, 3), (3, 0),
            (4, 5), (5, 6), (6, 7), (7, 4),
            (0, 4), (1, 5), (2, 6), (3, 7),
        ]
        f = clamp(float(corner_frac), 0.12, 1.0)
        for a, b in edges:
            pa, pb = corners[a], corners[b]
            if f >= 0.99:
                self._add_line(comp, pa, pb, col)
            else:
                ma = (pa[0] + (pb[0] - pa[0]) * f, pa[1] + (pb[1] - pa[1]) * f, pa[2] + (pb[2] - pa[2]) * f)
                mb = (pb[0] + (pa[0] - pb[0]) * f, pb[1] + (pa[1] - pb[1]) * f, pb[2] + (pa[2] - pb[2]) * f)
                self._add_line(comp, pa, ma, col)
                self._add_line(comp, pb, mb, col)

    def add_box(self, payload, start_t):
        try:
            mn_raw = payload.get("minPos", payload.get("min", [0, 64, 0]))
            mn = parse_vec3(mn_raw, field_name="vfx_box.minPos")
            mx_raw = payload.get("maxPos", payload.get("max"))
            if mx_raw is None:
                mx = [mn[0] + 1.0, mn[1] + 1.0, mn[2] + 1.0]
            else:
                mx = parse_vec3(mx_raw, field_name="vfx_box.maxPos")
            dur = max(0.1, to_float(payload.get("duration", 4.0), 4.0, "vfx_box.duration"))
            pf = max(0.0, to_float(payload.get("pulseFreq", 1.5), 1.5, "vfx_box.pulseFreq"))
        except Exception:
            return None
        eid = safe_text(payload.get("id"), "").strip() or self._alloc_id("box")
        eff = {
            "kind": "box",
            "id": eid,
            "start_t": float(start_t),
            "end_t": float(start_t) + dur,
            "min": [min(mn[0], mx[0]), min(mn[1], mx[1]), min(mn[2], mx[2])],
            "max": [max(mn[0], mx[0]), max(mn[1], mx[1]), max(mn[2], mx[2])],
            "color": self._parse_color(payload.get("color"), (0.36, 0.85, 1.0)),
            "style": safe_text(payload.get("style", "corner_brackets"), "corner_brackets").strip().lower(),
            "pulse_freq": pf,
            "label": safe_text(payload.get("label"), "") if payload.get("label") is not None else None,
        }
        self._effects = [e for e in self._effects if e["id"] != eff["id"]]
        self._effects.append(eff)
        self._dirty = True
        return eff

    def add_beam(self, payload, start_t):
        raw_pts = payload.get("points", [])
        pts = []
        if isinstance(raw_pts, (list, tuple)):
            for idx, pt in enumerate(raw_pts):
                try:
                    v = parse_vec3(pt, field_name="vfx_beam.points[%d]" % idx)
                    pts.append((v[0], v[1], v[2]))
                except Exception:
                    continue
        if len(pts) < 2:
            return None
        try:
            dur = max(0.1, to_float(payload.get("duration", 4.0), 4.0, "vfx_beam.duration"))
            spd = max(0.1, to_float(payload.get("speed", 6.0), 6.0, "vfx_beam.speed"))
            pcnt = max(1, min(12, int(to_float(payload.get("pulseCount", 3), 3.0, "vfx_beam.pulseCount"))))
        except Exception:
            return None
        eid = safe_text(payload.get("id"), "").strip() or self._alloc_id("beam")
        eff = {
            "kind": "beam",
            "id": eid,
            "start_t": float(start_t),
            "end_t": float(start_t) + dur,
            "points": pts,
            "color": self._parse_color(payload.get("color"), (0.30, 0.72, 1.0)),
            "pulse_color": self._parse_color(payload.get("pulseColor"), (0.85, 0.98, 1.0)),
            "speed": spd,
            "pulse_count": pcnt,
        }
        self._effects = [e for e in self._effects if e["id"] != eff["id"]]
        self._effects.append(eff)
        self._dirty = True
        return eff

    def add_block_anim(self, payload, start_t):
        blocks = payload.get("blocks", [])
        if not isinstance(blocks, (list, tuple)) or not blocks:
            return None
        try:
            dur = max(0.15, to_float(payload.get("duration", 0.65), 0.65, "block_anim.duration"))
            stagger = max(0.0, to_float(payload.get("staggerSec", 0.06), 0.06, "block_anim.staggerSec"))
        except Exception:
            return None
        style = safe_text(payload.get("style", "drop_bounce"), "drop_bounce").strip().lower()
        color = self._parse_color(payload.get("color"), (0.42, 0.92, 0.55))
        entries = []
        for idx, blk in enumerate(blocks[:64]):
            if not isinstance(blk, dict):
                continue
            try:
                v = parse_vec3(blk.get("pos"), field_name="block_anim.blocks[%d].pos" % idx)
            except Exception:
                continue
            entries.append((v[0], v[1], v[2], float(start_t) + idx * stagger))
        if not entries:
            return None
        total_end = entries[-1][3] + dur
        eid = safe_text(payload.get("id"), "").strip() or self._alloc_id("blkanim")
        eff = {
            "kind": "block_anim",
            "id": eid,
            "start_t": float(start_t),
            "end_t": total_end,
            "dur": dur,
            "style": style,
            "color": color,
            "entries": entries,
        }
        self._effects = [e for e in self._effects if e["id"] != eff["id"]]
        self._effects.append(eff)
        self._dirty = True
        return eff

    def update(self, cur_t, force=False, prune=True):
        """Redraw active stage VFX for timestamp cur_t (throttled ~30Hz unless dirty/forced)."""
        if not self._effects:
            if self._active_shapes:
                self._clear_shapes()
            self._last_render_t = None
            self._dirty = False
            return
        t = float(cur_t)
        if not force and not self._dirty and self._last_render_t is not None and abs(t - self._last_render_t) < 0.03:
            return
        self._last_render_t = t
        self._dirty = False

        self._clear_shapes()
        live = [e for e in self._effects if e["start_t"] - 1e-4 <= t <= e["end_t"] + 1e-4]
        if prune:
            self._effects = [e for e in self._effects if t <= e["end_t"] + 1e-4]
        if not self._effects:
            self._last_render_t = None
        if not live:
            return
        comp = self._adapter.get_drawing_comp() if hasattr(self._adapter, "get_drawing_comp") else None
        if comp is None:
            return

        for eff in live:
            local_t = max(0.0, t - eff["start_t"])
            if eff["kind"] == "box":
                mn, mx = eff["min"], eff["max"]
                base = eff["color"]
                pf = eff["pulse_freq"]
                boost = 0.78 + 0.22 * math.sin(local_t * pf * 2.0 * math.pi) if pf > 0.0 else 1.0
                col = (clamp(base[0] * boost, 0.0, 1.0), clamp(base[1] * boost, 0.0, 1.0), clamp(base[2] * boost, 0.0, 1.0))
                style = eff["style"]
                if style == "corner_brackets":
                    self._draw_wire_box(comp, mn, mx, col, corner_frac=0.28)
                elif style == "glow_double":
                    self._draw_wire_box(comp, mn, mx, col, corner_frac=1.0)
                    pad = 0.08
                    self._draw_wire_box(comp, [mn[0] - pad, mn[1] - pad, mn[2] - pad], [mx[0] + pad, mx[1] + pad, mx[2] + pad], (1.0, 1.0, 1.0), corner_frac=0.22)
                elif style == "scan_volume":
                    self._draw_wire_box(comp, mn, mx, col, corner_frac=0.35)
                    scan_phase = ((local_t * pf) % 1.0) if pf > 0.0 else 0.5
                    sy = mn[1] + (mx[1] - mn[1]) * scan_phase
                    scol = (1.0, 0.95, 0.72)
                    self._add_line(comp, (mn[0], sy, mn[2]), (mx[0], sy, mn[2]), scol)
                    self._add_line(comp, (mx[0], sy, mn[2]), (mx[0], sy, mx[2]), scol)
                    self._add_line(comp, (mx[0], sy, mx[2]), (mn[0], sy, mx[2]), scol)
                    self._add_line(comp, (mn[0], sy, mx[2]), (mn[0], sy, mn[2]), scol)
                else:
                    self._draw_wire_box(comp, mn, mx, col, corner_frac=1.0)
                if eff.get("label"):
                    cx = 0.5 * (mn[0] + mx[0])
                    cz = 0.5 * (mn[2] + mx[2])
                    self._add_text(comp, (cx, mx[1] + 0.45, cz), eff["label"], col)

            elif eff["kind"] == "beam":
                pts = eff["points"]
                cum = [0.0]
                for i in range(len(pts) - 1):
                    seg_len = dist3(pts[i], pts[i + 1])
                    if seg_len >= 1e-5:
                        self._add_line(comp, pts[i], pts[i + 1], eff["color"])
                    cum.append(cum[-1] + seg_len)
                total_len = cum[-1]
                if total_len > 0.1:
                    def _sample_at(d_pos):
                        d_cl = clamp(d_pos, 0.0, total_len)
                        for idx in range(len(cum) - 1):
                            if cum[idx] <= d_cl <= cum[idx + 1]:
                                seg_d = max(1e-5, cum[idx + 1] - cum[idx])
                                f = (d_cl - cum[idx]) / seg_d
                                a, b = pts[idx], pts[idx + 1]
                                return (a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f)
                        return pts[-1]

                    spacing = total_len / float(eff["pulse_count"])
                    pulse_len = min(1.2, max(0.35, spacing * 0.3))
                    for k in range(eff["pulse_count"]):
                        head = (local_t * eff["speed"] + k * spacing) % total_len
                        tail = max(0.0, head - pulse_len)
                        p_tail = _sample_at(tail)
                        p_head = _sample_at(head)
                        if dist3(p_tail, p_head) > 0.08:
                            self._add_arrow(comp, p_tail, p_head, eff["pulse_color"], head_len=0.25, radius=0.11)

            elif eff["kind"] == "block_anim":
                for bx, by, bz, bstart in eff["entries"]:
                    if t < bstart or t > bstart + eff["dur"]:
                        continue
                    u = clamp((t - bstart) / eff["dur"], 0.0, 1.0)
                    if eff["style"] == "pop_scale":
                        sc = 0.2 + 0.92 * math.sin(u * math.pi * 0.5)
                        half = 0.5 * sc
                        cx, cy, cz = bx + 0.5, by + 0.5, bz + 0.5
                        self._draw_wire_box(comp, (cx - half, cy - half, cz - half), (cx + half, cy + half, cz + half), eff["color"], corner_frac=0.45)
                    elif eff["style"] == "rise_fade":
                        dy = -(1.0 - u) * 1.4
                        self._draw_wire_box(comp, (bx, by + dy, bz), (bx + 1.0, by + 1.0 + dy, bz + 1.0), eff["color"], corner_frac=0.5)
                    else:
                        # drop_bounce
                        dy = (1.0 - u) * (1.0 - u) * 2.2
                        self._draw_wire_box(comp, (bx, by + dy, bz), (bx + 1.0, by + 1.0 + dy, bz + 1.0), eff["color"], corner_frac=0.6)


class CinemaDirectorEngine(object):
    """Pure playback, virtual-clock, frame-step, and cue scheduling engine.

    Decoupled from ClientSystem inheritance so unit tests can exercise all
    playback/clock/cue/restore invariants directly without a Minecraft engine.
    """

    def __init__(
        self,
        adapter=None,
        clock_fn=None,
        server_cue_sender=None,
        custom_event_sender=None,
        follow_player_sender=None,
        warmup_server_sender=None,
    ):
        self.adapter = adapter if adapter is not None else _ModSdkCameraAdapter()
        self._clock_fn = clock_fn if clock_fn is not None else monotonic_now
        self._server_cue_sender = server_cue_sender
        self._custom_event_sender = custom_event_sender
        self._follow_player_sender = follow_player_sender
        self._warmup_server_sender = warmup_server_sender

        self.shot = None
        self.evaluator = None
        self.session = validate_session({})

        # State: "idle" | "warming" | "warmup_done" | "playing" | "paused" | "completed" | "preview"
        self.state = "idle"
        self.current_t = 0.0
        self.frame_index = 0
        self._last_pose_tuple = None
        self.preview_mode = False

        # Chunk-keepalive followPlayer state
        self._follow_active = False
        self._last_follow_mono = None
        self._last_follow_pos = None

        # Chunk & frustum pre-roll warmup state
        self._warmup_plan = None
        self._warmup_start_mono = None
        self._warmup_duration = 0.0
        self._warmup_settle = 0.0
        self._warmup_keep_locked = False
        self._warmup_step = 0
        self._warmup_total = 0
        self._warmup_progress = 0.0
        self._warmup_area_active = False
        self._warmup_last_applied_step = -1

        # Dedicated FOV transition / override & Telephoto Pseudo-Orthographic state
        self._fov_anim = None
        self._fov_override = None
        self._ortho_active = False
        self._ortho_config = None

        # Virtual-clock tracking (monotonic anchor eliminates cumulative float drift)
        self._last_mono = None
        self._play_anchor_mono = None
        self._play_anchor_t = 0.0
        self._pending_start_frames = 0
        self._lead_in_sec = 0.0
        self._lead_in_start_mono = None
        self._software_time_scale = False

        # In-world 3D path visualization, M3 stage VFX, & composition guides
        self._stage_vfx = CinemaStageVfxRenderer(self.adapter)
        self._gizmo_renderer = CinemaGizmoRenderer(
            self.adapter,
            can_remove_all=lambda: not self._stage_vfx.has_active_shapes(),
            on_remove_all=lambda: self._stage_vfx.invalidate(),
        )
        self._gizmos_enabled = False
        self._gizmos_opts = {}
        self._guides_enabled = False
        # Lockstep 1:1 Present-aligned stepping: multiple ticks within 1/fps are skipped;
        # crossing 1/fps advances strictly +1 frame (even on watchdog release).
        self._framestep_start_t = 0.0
        self._framestep_frame_offset = 0
        self._framestep_last_step_mono = None
        # True only when user explicitly invokes manual step_frame() scrubbing;
        # play(mode="framestep") advances strictly 1:1 with Present() steps.
        self._manual_framestep = False

        # Cue tracking
        self._next_cue_idx = 0
        self.executed_cues = []
        self._stage_vfx.clear_all()

        # Single-source tick dedup: once GameRenderTickEvent fires, ScreenNode.Update()
        # is ignored so frame_index and driver_fps are never double-counted.
        self._has_render_tick = False
        self._last_step_source = None
        self._last_step_mono = None
        self._last_applied_t = None
        self._last_applied_frame_idx = None
        self._driver_active = False
        self._driver_source = None
        self._fps_window_start = None
        self._fps_frame_count = 0
        self._measured_fps = 0.0

    def _now(self):
        now = float(self._clock_fn())
        if self._last_mono is not None and now < self._last_mono:
            return self._last_mono
        return now

    def _update_fps_telemetry(self, now, source):
        self._driver_active = True
        self._driver_source = source
        if self._fps_window_start is None:
            self._fps_window_start = now
            self._fps_frame_count = 1
            return
        self._fps_frame_count += 1
        elapsed = now - self._fps_window_start
        if elapsed >= 0.5:
            self._measured_fps = self._fps_frame_count / elapsed
            self._fps_window_start = now
            self._fps_frame_count = 0

    def _apply_session_visuals(self):
        self.adapter.set_hide_hud(self.session["hideHud"])
        self.adapter.set_hide_player(self.session["hidePlayer"])
        self.adapter.apply_vignette(self.session["vignette"])

    @property
    def last_pose(self):
        t = self._last_pose_tuple
        if t is None:
            return None
        return {
            "pos": [t[0], t[1], t[2]],
            "rot": [t[3], t[4], t[5]],
            "fov": t[6],
        }

    def _resolve_fov_override(self, clock_val):
        """Evaluate active animated FOV cue / transition or persistent FOV override."""
        anim = self._fov_anim
        if anim is not None:
            start_v = anim["start_val"]
            dur = anim["duration"]
            if dur <= 1e-6:
                val = anim["end_fov"]
                self._fov_anim = None
                self._fov_override = val
                return val
            u = clamp((clock_val - start_v) / dur, 0.0, 1.0)
            eased = evaluate_easing(anim["easing"], u)
            val = clamp(anim["start_fov"] + (anim["end_fov"] - anim["start_fov"]) * eased, FOV_MIN, FOV_MAX)
            if u >= 1.0 - 1e-9:
                self._fov_anim = None
                self._fov_override = anim["end_fov"]
            return val
        return self._fov_override

    def _apply_pose(self, pose, now=None, apply_shake=False):
        pos = pose["pos"]
        rot = pose["rot"]
        fov = float(pose["fov"])

        px = float(pos[0])
        py = float(pos[1])
        pz = float(pos[2])
        pitch = float(rot[0])
        yaw = float(rot[1])
        roll = float(rot[2])

        # Projection transform: Telephoto Pseudo-Orthographic pulls camera back along
        # -forward with narrow FOV (30 deg) to flatten perspective cleanly.
        if self.session.get("projection") == "ortho_telephoto":
            ortho_dist = float(self.session.get("orthoDistance", ORTHO_DEFAULT_DISTANCE))
            ortho_fov = float(self.session.get("orthoFov", ORTHO_DEFAULT_FOV))
            fx, fy, fz = forward_from_rot(pitch, yaw)
            look_at_pos = pose.get("look_at_pos")
            if look_at_pos is not None:
                px = float(look_at_pos[0]) - fx * ortho_dist
                py = float(look_at_pos[1]) - fy * ortho_dist
                pz = float(look_at_pos[2]) - fz * ortho_dist
            else:
                pull = max(0.0, ortho_dist - 12.0)
                px = px - fx * pull
                py = py - fy * pull
                pz = pz - fz * pull
            fov = ortho_fov

        # Subtle deterministic handheld shake (seeded purely by current_t)
        if apply_shake:
            shake_cfg = self.session.get("cameraShake")
            if shake_cfg and shake_cfg.get("enabled", False):
                dx, dy, dz, dp, dyw, dr = evaluate_camera_shake(self.current_t, shake_cfg)
                px += dx
                py += dy
                pz += dz
                pitch = clamp(pitch + dp, -89.9, 89.9)
                yaw = normalize_angle_deg(yaw + dyw)
                roll = normalize_angle_deg(roll + dr)

        # Active FOV cue animation / override takes precedence over keyframe FOV
        if self._fov_anim is not None or self._fov_override is not None:
            clock_val = self.current_t if (self._fov_anim is not None and self._fov_anim["use_shot_t"]) else (self._now() if now is None else now)
            ov = self._resolve_fov_override(clock_val)
            if ov is not None:
                fov = ov

        self.adapter.lock_camera((px, py, pz), (pitch, yaw, roll))
        self.adapter.set_fov(fov)
        self._last_pose_tuple = (px, py, pz, pitch, yaw, roll, fov)
        if self._follow_active:
            self._maybe_sync_follow_player((px, py, pz), now)

    def _start_follow_player(self, initial_pos, now):
        if not self.session.get("followPlayer", False) or self._follow_player_sender is None:
            return
        if not self._follow_active:
            self._follow_active = True
            self._last_follow_mono = now
            self._last_follow_pos = (float(initial_pos[0]), float(initial_pos[1]), float(initial_pos[2]))
            try:
                self._follow_player_sender("start", list(self._last_follow_pos))
            except Exception:
                pass

    def _maybe_sync_follow_player(self, pos, now):
        if not self._follow_active or self._follow_player_sender is None:
            return
        ts = self._now() if now is None else now
        if self._last_follow_mono is not None and (ts - self._last_follow_mono) < 0.2:
            return
        px = float(pos[0])
        py = float(pos[1])
        pz = float(pos[2])
        if self._last_follow_pos is not None:
            dx = px - self._last_follow_pos[0]
            dy = py - self._last_follow_pos[1]
            dz = pz - self._last_follow_pos[2]
            dist_sq = dx * dx + dy * dy + dz * dz
            # Keep invisible player within <= 3 blocks (9.0 sq) at 5Hz so at-@s 3D audio never hits 16-block falloff
            min_dist_sq = 9.0 if (ts - self._last_follow_mono) < 0.5 else 1.0
            if dist_sq < min_dist_sq:
                return
        self._last_follow_mono = ts
        self._last_follow_pos = (px, py, pz)
        try:
            self._follow_player_sender("pos", [px, py, pz])
        except Exception:
            pass

    def _end_follow_player(self, restore=True):
        if not self._follow_active:
            return
        self._follow_active = False
        self._last_follow_mono = None
        self._last_follow_pos = None
        if restore and self._follow_player_sender is not None:
            try:
                self._follow_player_sender("restore", None)
            except Exception:
                pass

    def _reset_cue_cursor_for_t(self, t_val):
        if self.shot is None:
            self._next_cue_idx = 0
            return
        cues = self.shot["cues"]
        idx = 0
        while idx < len(cues) and cues[idx]["t"] < t_val - 1e-9:
            idx += 1
        self._next_cue_idx = idx

    def _dispatch_due_cues(self, t_val):
        if self.shot is None:
            return []
        cues = self.shot["cues"]
        fired = []
        while self._next_cue_idx < len(cues):
            cue = cues[self._next_cue_idx]
            if cue["t"] <= t_val + 1e-9:
                self._next_cue_idx += 1
                res = self.run_cue(cue)
                fired.append(res)
            else:
                break
        return fired

    def load_shot(self, shot_input, preserve_lock=False):
        """Validate and load a Shot into the engine."""
        shot = validate_shot(shot_input)
        was_active = self.state in ("playing", "paused", "warming", "warmup_done", "completed")
        if was_active:
            self._end_follow_player(restore=True)
            if not preserve_lock and self.session.get("autoRestore", True):
                self.clear_warmup_areas(restore_players=True)
                self.adapter.restore_all()

        self.shot = shot
        self.evaluator = CameraSplineEvaluator(shot)
        self.session = validate_session(shot["session"])
        self.state = "preview" if self.preview_mode else "idle"
        self.current_t = 0.0
        self.frame_index = 0
        self._last_mono = None
        self._play_anchor_mono = None
        self._play_anchor_t = 0.0
        self._pending_start_frames = 0
        self._lead_in_sec = 0.0
        self._lead_in_start_mono = None
        self._framestep_start_t = 0.0
        self._framestep_frame_offset = 0
        self._framestep_last_step_mono = None
        self._manual_framestep = False
        self._warmup_plan = None
        self._warmup_start_mono = None
        self._warmup_step = 0
        self._warmup_total = 0
        self._warmup_progress = 0.0
        self._warmup_last_applied_step = -1
        self._last_applied_t = None
        self._last_applied_frame_idx = None
        self._next_cue_idx = 0
        self.executed_cues = []
        self._stage_vfx.clear_all()

        if self.preview_mode and not preserve_lock:
            pose = self.evaluator.evaluate(0.0)
            self._apply_pose(pose)
        if self._gizmos_enabled:
            self._refresh_gizmos()

        return {
            "shot_id": shot["id"],
            "shot_name": shot["name"],
            "duration": shot["duration"],
            "keyframe_count": len(shot["keyframes"]),
            "cue_count": len(shot["cues"]),
            "mode": self.session["mode"],
        }

    def _refresh_gizmos(self):
        if not self._gizmos_enabled or self.evaluator is None:
            return
        if self.state in ("playing", "warming"):
            return
        opts = self._gizmos_opts or {}
        self._gizmo_renderer.render_shot(
            self.evaluator,
            selected_kf_idx=opts.get("selectedKfIndex"),
            show_frustum=bool(opts.get("showFrustum", True)),
            show_labels=bool(opts.get("showLabels", True)),
        )

    def show_3d_path(self, shot_input=None, opts_input=None):
        """Render in-world 3D spline trajectory, keyframe nodes, and frustum."""
        opts = parse_json_arg(opts_input) or {}
        if not isinstance(opts, dict):
            opts = {}
        self._gizmos_enabled = True
        self._gizmos_opts = dict(opts)
        # Never mutate active shot or draw editor gizmos into a live playback/recording/warmup!
        if self.state in ("playing", "warming"):
            return {"ok": True, "shape_count": 0, "deferred": True}
        if shot_input is not None:
            shot = validate_shot(shot_input)
            if self.preview_mode or getattr(self.adapter, "_camera_locked", False):
                # Update spline/gizmo data without resetting current_t or snapping camera back to K1.
                self.shot = shot
                self.evaluator = CameraSplineEvaluator(shot)
                self.session = validate_session(shot["session"])
            else:
                prev_gizmos = self._gizmos_enabled
                self._gizmos_enabled = False
                try:
                    self.load_shot(shot, preserve_lock=True)
                finally:
                    self._gizmos_enabled = prev_gizmos
        if self.evaluator is None:
            return {"ok": False, "shape_count": 0, "error": "No shot loaded"}
        res = self._gizmo_renderer.render_shot(
            self.evaluator,
            selected_kf_idx=opts.get("selectedKfIndex"),
            show_frustum=bool(opts.get("showFrustum", True)),
            show_labels=bool(opts.get("showLabels", True)),
        )
        return res

    def hide_3d_path(self):
        """Hide and disable in-world 3D trajectory gizmos."""
        self._gizmos_enabled = False
        self._gizmo_renderer.clear()
        return {"ok": True, "gizmos_enabled": False}

    def _set_guides_safe(self, visible):
        if hasattr(self.adapter, "set_guides_overlay"):
            return bool(self.adapter.set_guides_overlay(bool(visible)))
        return False

    def set_guides_overlay(self, enabled=True):
        """Toggle in-game composition guides overlay (hidden automatically during play/recording)."""
        flag = bool(enabled)
        self._guides_enabled = flag
        if self.state in ("playing", "warming"):
            applied = self._set_guides_safe(False)
            return {"ok": True, "guides_enabled": self._guides_enabled, "visible_now": False, "applied": applied}
        applied = self._set_guides_safe(flag)
        if flag and not applied:
            return {"ok": False, "guides_enabled": False, "error": "Guides overlay UI unavailable"}
        return {"ok": True, "guides_enabled": self._guides_enabled, "visible_now": flag}

    def teleport_to_pose(self, pos, rot, fov=None):
        """Lock camera immediately onto an arbitrary world pose for WYSIWYG keyframe alignment."""
        p = parse_vec3(parse_json_arg(pos), field_name="pos")
        r = parse_rot(parse_json_arg(rot), field_name="rot")
        f = clamp(to_float(fov, self.adapter.get_fov(), "fov"), FOV_MIN, FOV_MAX) if fov is not None else self.adapter.get_fov()
        self.preview_mode = True
        if self.state == "idle":
            self.state = "preview"
        self.adapter.lock_camera(p, r)
        self.adapter.set_fov(f)
        self._last_pose_tuple = (p[0], p[1], p[2], r[0], r[1], r[2], f)
        if self._guides_enabled:
            self._set_guides_safe(True)
        return {"ok": True, "pos": p, "rot": r, "fov": f}

    def pick_look_at_target(self):
        """Raycast current crosshair target for 1-click keyframe Look-At assignment."""
        if hasattr(self.adapter, "pick_look_at_target"):
            return self.adapter.pick_look_at_target()
        pose = self.capture_keyframe()
        p = pose["pos"]
        r = pose["rot"]
        fx, fy, fz = forward_from_rot(r[0], r[1])
        return {
            "pos": [round(p[0] + fx * 12.0, 3), round(p[1] + fy * 12.0, 3), round(p[2] + fz * 12.0, 3)],
            "source": "forward_ray",
        }

    def preview_shot(self, shot_input=None, opts_input=None):
        """Atomic single-RPC preview: load shot without HUD churn + deferred first-frame anchor + lead-in."""
        if shot_input is not None:
            self.load_shot(shot_input, preserve_lock=True)
        if self.shot is None or self.evaluator is None:
            raise ValueError("No shot loaded")
        opts = parse_json_arg(opts_input) or {}
        if not isinstance(opts, dict):
            opts = {}
        start_t = to_float(opts.get("startT", opts.get("start_t", 0.0)), 0.0, "startT")
        lead_in = clamp(to_float(opts.get("leadInSec", opts.get("lead_in_sec", 0.35)), 0.35, "leadInSec"), 0.0, 5.0)
        pending_frames = max(1, min(10, int(to_float(opts.get("pendingFrames", 2), 2.0, "pendingFrames"))))
        play_opts = {
            "mode": "realtime",
            "timeScale": 1.0,
            "startT": start_t,
            "leadInSec": lead_in,
            "deferAnchor": True,
            "pendingFrames": pending_frames,
            "autoRestore": True,
            "holdOnComplete": False,
        }
        if "hideHud" in opts:
            play_opts["hideHud"] = bool(opts["hideHud"])
        if "hidePlayer" in opts:
            play_opts["hidePlayer"] = bool(opts["hidePlayer"])
        if "loop" in opts:
            play_opts["loop"] = bool(opts["loop"])
        self.preview_mode = False
        return self.play(play_opts)

    def play(self, opts_input=None):
        """Start or resume shot playback with optional session overrides."""
        if self.shot is None or self.evaluator is None:
            raise ValueError("No shot loaded; call load_shot() first")

        opts = parse_json_arg(opts_input) or {}
        if not isinstance(opts, dict):
            raise ValueError("play options must be a JSON object")

        merged_session = dict(self.session)
        for key in (
            "mode",
            "targetFps",
            "target_fps",
            "timeScale",
            "time_scale",
            "hideHud",
            "hide_hud",
            "hidePlayer",
            "hide_player",
            "vignette",
            "autoRestore",
            "auto_restore",
            "holdOnComplete",
            "hold_on_complete",
            "followPlayer",
            "follow_player",
            "projection",
            "orthoDistance",
            "ortho_distance",
            "orthoFov",
            "ortho_fov",
            "cameraShake",
            "camera_shake",
            "leadInSec",
            "lead_in_sec",
        ):
            if key in opts:
                merged_session[key] = opts[key]
        self.session = validate_session(merged_session)

        if "loop" in opts:
            self.shot["loop"] = bool(opts["loop"])
        self._software_time_scale = bool(opts.get("softwareTimeScale", False))

        resuming = (self.state == "paused") and ("startT" not in opts) and ("start_t" not in opts)
        if not resuming:
            start_t = to_float(opts.get("startT", opts.get("start_t", 0.0)), 0.0, "startT")
            self.current_t = clamp(start_t, 0.0, max(0.0, self.shot["duration"]))
            self._framestep_start_t = self.current_t
            self._framestep_frame_offset = 0
            if self.session["mode"] == "framestep":
                self.frame_index = 0
            else:
                self.frame_index = int(round(self.current_t * self.session["targetFps"]))
            self._reset_cue_cursor_for_t(self.current_t)
            self._stage_vfx.clear_all()

        # Always hide 3D path gizmos & composition guides during active playback/recording!
        self._gizmo_renderer.clear()
        self._set_guides_safe(False)

        self.state = "playing"
        self._manual_framestep = False
        self._warmup_plan = None
        self._warmup_start_mono = None
        self._warmup_last_applied_step = -1
        self._fov_anim = None
        self._fov_override = None
        self._ortho_active = (self.session.get("projection") == "ortho_telephoto")

        lead_in = clamp(to_float(opts.get("leadInSec", self.session.get("leadInSec", 0.0)), 0.0, "leadInSec"), 0.0, 5.0)
        defer_anchor = bool(opts.get("deferAnchor", lead_in > 0.0)) and (self.session["mode"] != "framestep")
        pending_frames = int(to_float(opts.get("pendingFrames", 2 if defer_anchor else 0), 0.0, "pendingFrames"))
        now = self._now()
        if defer_anchor:
            self._pending_start_frames = max(1, min(10, pending_frames))
            self._lead_in_sec = lead_in
            self._lead_in_start_mono = None
            self._last_mono = None
            self._play_anchor_mono = None
        else:
            self._pending_start_frames = 0
            self._lead_in_sec = 0.0
            self._lead_in_start_mono = None
            self._last_mono = now
            self._play_anchor_mono = now
        self._play_anchor_t = self.current_t
        self._framestep_last_step_mono = now
        self._last_applied_t = None
        self._last_applied_frame_idx = None
        self._apply_session_visuals()

        # Apply frame 0 (t = start_t) and fire t == start_t cues immediately so the
        # very first captured frame is already at exact start_t with all initial FX.
        self._dispatch_due_cues(self.current_t)
        pose = self.evaluator.evaluate(self.current_t)
        self._start_follow_player(pose["pos"], now)
        self._apply_pose(pose, now, apply_shake=True)
        self._last_applied_t = self.current_t
        self._last_applied_frame_idx = self.frame_index

        return self.get_status()

    def pause(self):
        """Pause playback while keeping camera locked at current pose."""
        if self.state == "playing":
            self.state = "paused"
            self._last_mono = None
            self._play_anchor_mono = None
        return self.get_status()

    def stop(self, restore=True):
        """Stop playback/warmup, reset state to idle, and optionally restore camera/HUD/player."""
        self.state = "idle"
        self.preview_mode = False
        self._manual_framestep = False
        self._fov_anim = None
        self._fov_override = None
        self._ortho_active = False
        self._ortho_config = None
        self._warmup_plan = None
        self._warmup_start_mono = None
        self._warmup_last_applied_step = -1
        self._last_mono = None
        self._play_anchor_mono = None
        self._pending_start_frames = 0
        self._lead_in_sec = 0.0
        self._lead_in_start_mono = None
        self._framestep_last_step_mono = None
        self._last_applied_t = None
        self._last_applied_frame_idx = None
        self._end_follow_player(restore=bool(restore))
        if restore or self._warmup_area_active:
            self.clear_warmup_areas(restore_players=bool(restore))
        if restore:
            self._stage_vfx.clear_all()
            self.adapter.restore_all()
        if self._gizmos_enabled:
            self._refresh_gizmos()
        if self._guides_enabled:
            self._set_guides_safe(True)
        return self.get_status()

    def seek(self, t, apply_camera=True, apply_visuals=False):
        """Seek timeline to timestamp t (seconds) and optionally lock/apply camera & visuals."""
        if self.shot is None or self.evaluator is None:
            raise ValueError("No shot loaded; call load_shot() first")

        t_val = clamp(to_float(t, 0.0, "t"), 0.0, max(0.0, self.shot["duration"]))
        self.current_t = t_val
        self.frame_index = int(round(t_val * self.session["targetFps"]))
        self._framestep_start_t = t_val
        self._framestep_frame_offset = 0
        self._reset_cue_cursor_for_t(t_val)
        # Rebuild active visual-only Stage VFX at scrubbed timestamp so backward/forward seek stays accurate
        self._stage_vfx.clear_all()
        for cue in self.shot.get("cues", []):
            ct = cue.get("t", 0.0)
            if ct > t_val + 1e-6:
                break
            ctype = cue.get("type")
            cp = cue.get("payload", {})
            if ctype == "vfx_box":
                self._stage_vfx.add_box(cp, ct)
            elif ctype == "vfx_beam":
                self._stage_vfx.add_beam(cp, ct)
            elif ctype == "block_anim":
                self._stage_vfx.add_block_anim(cp, ct)
            elif ctype == "vfx_clear":
                self._stage_vfx.clear_all()
        self._stage_vfx.update(t_val, force=True, prune=False)
        if self.state == "playing":
            now = self._now()
            self._last_mono = now
            self._play_anchor_mono = now
            self._play_anchor_t = t_val
            self._framestep_last_step_mono = now
        else:
            self._last_mono = None
            self._play_anchor_mono = None
            self._play_anchor_t = t_val
            self._framestep_last_step_mono = None

        if apply_visuals:
            self._apply_session_visuals()

        pose = self.evaluator.evaluate(t_val)
        if apply_camera:
            self._apply_pose(pose)
            self._last_applied_t = t_val
            self._last_applied_frame_idx = self.frame_index

        return {
            "t": self.current_t,
            "duration": self.shot["duration"],
            "frame_index": self.frame_index,
            "visuals_applied": bool(apply_visuals),
            "pose": {
                "pos": list(pose["pos"]),
                "rot": list(pose["rot"]),
                "fov": float(pose["fov"]),
            },
        }

    def step_frame(self, frame_idx, target_fps=None):
        """Deterministic manual frame-step: evaluate exact pose at frame_idx / target_fps.

        Ensures zero drift between camera spline and Win32 virtual-clock stepped frames.
        """
        if self.shot is None or self.evaluator is None:
            raise ValueError("No shot loaded; call load_shot() first")

        idx = int(frame_idx)
        if idx < 0:
            raise ValueError("frame_idx must be >= 0")

        fps = self.session["targetFps"]
        if target_fps is not None:
            fps = clamp(to_float(target_fps, fps, "target_fps"), 1.0, 240.0)
            self.session["targetFps"] = fps

        self.session["mode"] = "framestep"
        self._manual_framestep = True
        entering_playback = self.state not in ("playing", "completed")
        if entering_playback:
            self._gizmo_renderer.clear()
            self._set_guides_safe(False)
            self.state = "playing"
            self._apply_session_visuals()
            self._reset_cue_cursor_for_t(0.0)

        duration = self.shot["duration"]
        t_val = float(idx) / float(fps)
        completed = False

        if duration > 0.0 and t_val >= duration - 1e-9:
            if self.shot["loop"]:
                t_val = t_val % duration
                self._reset_cue_cursor_for_t(0.0)
            else:
                t_val = duration
                completed = True
        elif duration <= 0.0 and idx > 0:
            t_val = 0.0
            completed = True

        # If jumping backwards (e.g. re-stepping frame 0), rewind cue cursor
        if idx < self.frame_index:
            self._reset_cue_cursor_for_t(t_val)
            self._stage_vfx.clear_all()

        self.frame_index = idx
        self.current_t = t_val

        fired = self._dispatch_due_cues(t_val)
        pose = self.evaluator.evaluate(t_val)
        if entering_playback:
            self._start_follow_player(pose["pos"], self._now())
        self._apply_pose(pose, apply_shake=True)
        self._last_applied_t = t_val
        self._last_applied_frame_idx = idx
        self._stage_vfx.update(t_val, force=True)

        if completed:
            self.state = "completed"
            self._fov_anim = None
            self._fov_override = None
            if self.session.get("autoRestore", True) and not self.session.get("holdOnComplete", False):
                self._ortho_active = False
                self._stage_vfx.clear_all()
                self._end_follow_player(restore=True)
                self.clear_warmup_areas(restore_players=True)
                self.adapter.restore_all()

        return {
            "frame_index": self.frame_index,
            "target_fps": fps,
            "t": self.current_t,
            "duration": duration,
            "completed": completed,
            "fired_cues": len(fired),
            "pose": {
                "pos": list(pose["pos"]),
                "rot": list(pose["rot"]),
                "fov": float(pose["fov"]),
            },
        }

    def set_preview_mode(self, enabled=True):
        """Enable or disable live camera-lock preview for timeline scrubbing."""
        flag = bool(enabled)
        self.preview_mode = flag
        if flag:
            if self.state == "idle":
                self.state = "preview"
            if self.evaluator is not None:
                pose = self.evaluator.evaluate(self.current_t)
                self._apply_pose(pose)
        else:
            if self.state == "preview":
                self.state = "idle"
            if self.state != "playing":
                self.adapter.restore_all()
        return self.get_status()

    def run_cue(self, cue_input):
        """Execute a Cue immediately (client FX locally; world cues relayed to server)."""
        raw = parse_json_arg(cue_input)
        cue = validate_cue(raw, 0)
        ctype = cue["type"]
        payload = cue["payload"]

        result = {
            "id": cue["id"],
            "type": ctype,
            "t": cue["t"],
            "handled_by": "client",
            "ok": True,
        }

        if ctype == "camera_fx":
            if "vignette" in payload:
                self.adapter.apply_vignette(payload["vignette"])
            if "dof" in payload:
                self.adapter.apply_dof(payload["dof"])
            if "colorAdjustment" in payload or "color_adjustment" in payload:
                self.adapter.apply_color_adjustment(payload.get("colorAdjustment", payload.get("color_adjustment")))
            if "fov" in payload:
                dur = to_float(payload.get("duration", 0.0), 0.0, "camera_fx.duration")
                easing = payload.get("easing", "smoothstep")
                self.set_fov(payload["fov"], duration=dur, easing=easing)
            if "hideHud" in payload:
                self.adapter.set_hide_hud(bool(payload["hideHud"]))
            if "hidePlayer" in payload:
                self.adapter.set_hide_player(bool(payload["hidePlayer"]))
        elif ctype == "fov":
            target_fov = payload.get("fov", payload.get("value", 70.0))
            dur = to_float(payload.get("duration", 0.0), 0.0, "fov.duration")
            easing = payload.get("easing", "smoothstep")
            res_fov = self.set_fov(target_fov, duration=dur, easing=easing)
            result["fov"] = res_fov["fov"]
            result["animating"] = res_fov["animating"]
        elif ctype == "vfx_box":
            eff = self._stage_vfx.add_box(payload, self.current_t)
            self._stage_vfx.update(self.current_t)
            result["ok"] = eff is not None
            if eff is not None:
                result["vfx_id"] = eff["id"]
        elif ctype == "vfx_beam":
            eff = self._stage_vfx.add_beam(payload, self.current_t)
            self._stage_vfx.update(self.current_t)
            result["ok"] = eff is not None
            if eff is not None:
                result["vfx_id"] = eff["id"]
        elif ctype == "block_anim":
            eff = self._stage_vfx.add_block_anim(payload, self.current_t)
            self._stage_vfx.update(self.current_t)
            visual_only = bool(payload.get("visualOnly", False))
            relayed = False
            if not visual_only:
                if self._server_cue_sender is not None:
                    self._server_cue_sender(cue)
                    relayed = True
                    result["handled_by"] = "client+server"
                else:
                    result["error"] = "Server cue relay unavailable"
            if eff is not None:
                result["vfx_id"] = eff["id"]
            result["ok"] = (eff is not None) if visual_only else (relayed or eff is not None)
        elif ctype == "vfx_clear":
            self._stage_vfx.clear_all()
        elif ctype == "event":
            if self._custom_event_sender is not None:
                self._custom_event_sender(payload)
        else:
            # Server-authoritative cues: command, time, weather, sound, scene_snapshot, scene_restore
            result["handled_by"] = "server_relay"
            if self._server_cue_sender is not None:
                self._server_cue_sender(cue)
            else:
                result["ok"] = False
                result["error"] = "Server cue relay unavailable"

        self.executed_cues.append(result)
        return result

    def warmup_shot(self, shot_input=None, opts_input=None):
        """Pre-load server chunks & sweep client frustum before recording frame 0.

        Accepts optional shot_input (loads it first if provided) and opts_input:
        {
            durationSec (or duration): 2.5,
            settleSec (or settle): 0.35,
            samples: 8,
            sweepFov: 110.0,
            cardinalSweep: True,
            keepLocked: False,
            hopPlayer: True,
            margin: 16,
            maxSpan: 128,
            dimension: None
        }
        """
        if shot_input is not None:
            self.load_shot(shot_input)
        if self.shot is None or self.evaluator is None:
            raise ValueError("No shot loaded; pass shot_json or call load_shot() first")

        opts = parse_json_arg(opts_input) or {}
        if not isinstance(opts, dict):
            raise ValueError("warmup options must be a JSON object")

        duration_sec = clamp(
            to_float(opts.get("durationSec", opts.get("duration", 2.5)), 2.5, "durationSec"),
            0.1,
            30.0,
        )
        settle_sec = clamp(
            to_float(opts.get("settleSec", opts.get("settle", 0.35)), 0.35, "settleSec"),
            0.0,
            5.0,
        )
        samples = max(2, min(32, int(to_float(opts.get("samples", 8), 8.0, "samples"))))
        sweep_fov = clamp(to_float(opts.get("sweepFov", 110.0), 110.0, "sweepFov"), FOV_MIN, FOV_MAX)
        cardinal_sweep = bool(opts.get("cardinalSweep", True))
        keep_locked = bool(opts.get("keepLocked", False))
        hop_player = bool(opts.get("hopPlayer", True))
        margin = int(to_float(opts.get("margin", WARMUP_DEFAULT_MARGIN), WARMUP_DEFAULT_MARGIN, "margin"))
        max_span = int(to_float(opts.get("maxSpan", WARMUP_DEFAULT_MAX_SPAN), WARMUP_DEFAULT_MAX_SPAN, "maxSpan"))
        dimension = opts.get("dimension")

        bbox = compute_shot_bbox(self.shot, margin=margin, max_span=max_span)

        # Build deterministic sweep steps along shot trajectory + optional 4-way cardinal look
        steps = []
        shot_dur = self.shot["duration"]
        for i in range(samples):
            t_sample = (shot_dur * float(i)) / float(samples - 1) if shot_dur > 0.0 else 0.0
            pose = self.evaluator.evaluate(t_sample)
            steps.append({
                "pos": list(pose["pos"]),
                "rot": list(pose["rot"]),
                "fov": sweep_fov,
                "look_at_pos": pose.get("look_at_pos"),
                "is_settle": False,
            })

        if cardinal_sweep:
            mid_pose = self.evaluator.evaluate(shot_dur * 0.5 if shot_dur > 0.0 else 0.0)
            mid_pos = list(mid_pose["pos"])
            for cyaw in (0.0, 90.0, 180.0, -90.0):
                steps.append({
                    "pos": mid_pos,
                    "rot": [10.0, cyaw, 0.0],
                    "fov": sweep_fov,
                    "look_at_pos": None,
                    "is_settle": False,
                })

        # Final settle step holds exact t=0 pose and exact t=0 FOV for seamless handoff
        start_pose = self.evaluator.evaluate(0.0)
        settle_step = {
            "pos": list(start_pose["pos"]),
            "rot": list(start_pose["rot"]),
            "fov": float(start_pose["fov"]),
            "look_at_pos": start_pose.get("look_at_pos"),
            "is_settle": True,
        }
        steps.append(settle_step)

        # Ask server to register temporary ticking area & preload chunks + optional player hop
        if self._warmup_server_sender is not None:
            try:
                self._warmup_server_sender("prepare", {
                    "bbox": bbox,
                    "dimension": dimension,
                    "hopPlayer": hop_player,
                })
                self._warmup_area_active = True
            except Exception:
                self._warmup_area_active = False

        # Hide 3D gizmos & guides during warmup sweep
        self._gizmo_renderer.clear()
        self._set_guides_safe(False)

        now = self._now()
        self._warmup_plan = steps
        self._warmup_start_mono = now
        self._warmup_duration = duration_sec
        self._warmup_settle = settle_sec
        self._warmup_keep_locked = keep_locked
        self._warmup_step = 0
        self._warmup_total = len(steps)
        self._warmup_progress = 0.0
        self._warmup_last_applied_step = -1
        self._fov_anim = None
        self._fov_override = None
        self.state = "warming"

        # Immediately lock first sweep pose so frame 0 of warmup begins meshing right away
        self._apply_warmup_step(0, now)

        return {
            "state": self.state,
            "warmup_total": self._warmup_total,
            "duration_sec": duration_sec,
            "settle_sec": settle_sec,
            "keep_locked": keep_locked,
            "warmup_area_active": bool(self._warmup_area_active),
            "bbox": bbox,
        }

    def _apply_warmup_step(self, step_idx, now):
        if not self._warmup_plan:
            return
        idx = max(0, min(len(self._warmup_plan) - 1, int(step_idx)))
        if idx == self._warmup_last_applied_step:
            return
        step = self._warmup_plan[idx]
        self._warmup_last_applied_step = idx
        self._warmup_step = idx + 1
        # Sweep steps apply raw sweepFov; settle step applies exact t=0 pose/FOV
        # and (when keepLocked) hides HUD/player before capture begins.
        if step["is_settle"]:
            if self._warmup_keep_locked:
                self._apply_session_visuals()
            self._apply_pose(step, now, apply_shake=False)
        else:
            self.adapter.lock_camera(step["pos"], step["rot"])
            self.adapter.set_fov(step["fov"])
            self._last_pose_tuple = (
                float(step["pos"][0]),
                float(step["pos"][1]),
                float(step["pos"][2]),
                float(step["rot"][0]),
                float(step["rot"][1]),
                float(step["rot"][2]),
                float(step["fov"]),
            )

    def _tick_warmup(self, now):
        if self._warmup_plan is None or self._warmup_start_mono is None:
            self.state = "idle"
            return
        elapsed = now - self._warmup_start_mono
        if elapsed < 0.0:
            elapsed = 0.0
        total_time = self._warmup_duration + self._warmup_settle
        sweep_count = max(1, len(self._warmup_plan) - 1)

        if elapsed >= total_time - 1e-6:
            # Ensure final settle step is applied before marking done
            self._apply_warmup_step(len(self._warmup_plan) - 1, now)
            self._warmup_progress = 1.0
            self._warmup_step = self._warmup_total
            self.state = "warmup_done"
            self._warmup_plan = None
            self._warmup_start_mono = None
            self._warmup_last_applied_step = -1

            if self._custom_event_sender is not None:
                try:
                    self._custom_event_sender({
                        "name": EVENT_WARMUP_DONE,
                        "data": {
                            "shot_id": self.shot["id"] if self.shot is not None else None,
                            "keep_locked": self._warmup_keep_locked,
                        },
                    })
                except Exception:
                    pass

            if not self._warmup_keep_locked:
                self.adapter.restore_all()
                self.clear_warmup_areas(restore_players=True)
            return

        self._warmup_progress = clamp(elapsed / total_time, 0.0, 0.999) if total_time > 1e-6 else 1.0
        if elapsed < self._warmup_duration:
            step_idx = int((elapsed / self._warmup_duration) * sweep_count)
            if step_idx >= sweep_count:
                step_idx = sweep_count - 1
        else:
            step_idx = len(self._warmup_plan) - 1
        self._apply_warmup_step(step_idx, now)

    def clear_warmup_areas(self, restore_players=True):
        """Notify server to delete temporary warmup ticking area & restore hopped player."""
        sent = False
        if self._warmup_server_sender is not None:
            try:
                self._warmup_server_sender("clear", {"restorePlayers": bool(restore_players)})
                sent = True
            except Exception:
                pass
        self._warmup_area_active = False
        return {
            "cleared": sent,
            "warmup_area_active": False,
        }

    def _finish_playback(self, now):
        """Complete playback at exact final pose; respect holdOnComplete."""
        duration = self.shot["duration"]
        self.current_t = duration if duration > 0.0 else 0.0
        if self.session["mode"] != "framestep":
            self.frame_index = int(round(self.current_t * self.session["targetFps"]))
        self._dispatch_due_cues(self.current_t)
        pose = self.evaluator.evaluate(self.current_t)
        self._apply_pose(pose, now, apply_shake=True)
        self._stage_vfx.update(self.current_t)
        self._last_applied_t = self.current_t
        self._last_applied_frame_idx = self.frame_index
        self.state = "completed"
        self._last_mono = None
        self._play_anchor_mono = None
        self._pending_start_frames = 0
        self._lead_in_sec = 0.0
        self._lead_in_start_mono = None
        self._fov_anim = None
        self._fov_override = None
        if self.session.get("autoRestore", True) and not self.session.get("holdOnComplete", False):
            self._ortho_active = False
            self._stage_vfx.clear_all()
            self._end_follow_player(restore=True)
            self.clear_warmup_areas(restore_players=True)
            self.adapter.restore_all()
            if self._gizmos_enabled:
                self._refresh_gizmos()
            if self._guides_enabled:
                self._set_guides_safe(True)

    def on_render_frame(self, source="screen_update"):
        """High-FPS render-loop callback invoked by GameRenderTickEvent / ScreenNode.Update().

        Single-source tick deduplication: once GameRenderTickEvent ("render_tick") has
        fired, it becomes the sole frame driver so ScreenNode.Update() ("screen_update")
        can never double-step frame_index or double-count driver_fps.
        """
        was_has_render_tick = self._has_render_tick
        if source == "render_tick":
            self._has_render_tick = True
        elif source == "screen_update" and self._has_render_tick:
            return

        now = self._now()
        self._update_fps_telemetry(now, source)

        # Cold-start handoff guard: if screen_update already stepped at this exact
        # timestamp right before the very first render_tick arrived, don't double-step.
        if (
            source == "render_tick"
            and not was_has_render_tick
            and self._last_step_source == "screen_update"
            and self._last_step_mono is not None
            and abs(now - self._last_step_mono) < 1e-4
        ):
            self._last_step_source = source
            self._last_step_mono = now
            return

        self._last_step_source = source
        self._last_step_mono = now

        if self.state == "warming":
            self._tick_warmup(now)
            return

        if self.state != "playing" or self.shot is None or self.evaluator is None:
            # Drive standalone animated set_fov() transitions even when no shot is playing
            if self._fov_anim is not None and not self._fov_anim["use_shot_t"]:
                fov_val = self._resolve_fov_override(now)
                if fov_val is not None:
                    self.adapter.set_fov(fov_val)
            return

        mode = self.session["mode"]
        if mode == "framestep":
            if self._manual_framestep:
                # Manual step_frame() scrubbing pins t explicitly until play()/stop().
                if self._last_applied_frame_idx != self.frame_index:
                    pose = self.evaluator.evaluate(self.current_t)
                    self._apply_pose(pose, now, apply_shake=True)
                    self._last_applied_frame_idx = self.frame_index
                return

            # 1:1 Present-aligned lockstep: ignore sub-frame ticks (< 1/fps),
            # and advance strictly +1 frame per Present boundary (immune to watchdog jumps).
            fps = float(self.session["targetFps"])
            step_dt = 1.0 / fps
            if self._framestep_last_step_mono is None:
                self._framestep_last_step_mono = now
                return
            elapsed_step = now - self._framestep_last_step_mono
            if elapsed_step < step_dt - 1e-4:
                return
            if elapsed_step < 2.0 * step_dt:
                self._framestep_last_step_mono = self._framestep_last_step_mono + step_dt
            else:
                self._framestep_last_step_mono = now

            duration = self.shot["duration"]
            self._framestep_frame_offset += 1
            self.frame_index = self._framestep_frame_offset
            self.current_t = self._framestep_start_t + (float(self._framestep_frame_offset) / fps)

            if duration > 0.0 and self.current_t >= duration - 1e-9:
                if self.shot["loop"]:
                    self._dispatch_due_cues(duration)
                    self._framestep_start_t = 0.0
                    self._framestep_frame_offset = 0
                    self.frame_index = 0
                    self.current_t = 0.0
                    self._fov_anim = None
                    self._fov_override = None
                    self._stage_vfx.clear_all()
                    self._reset_cue_cursor_for_t(0.0)
                else:
                    self._finish_playback(now)
                    return
            elif duration <= 0.0:
                if not self.shot["loop"]:
                    self._finish_playback(now)
                else:
                    self.current_t = 0.0
                    self._dispatch_due_cues(0.0)
                    pose = self.evaluator.evaluate(0.0)
                    self._apply_pose(pose, now, apply_shake=True)
                    self._stage_vfx.update(self.current_t, force=True)
                return

            self._dispatch_due_cues(self.current_t)
            pose = self.evaluator.evaluate(self.current_t)
            self._apply_pose(pose, now, apply_shake=True)
            self._stage_vfx.update(self.current_t, force=True)
            self._last_applied_t = self.current_t
            self._last_applied_frame_idx = self.frame_index
            return

        # Realtime / Slow-Mo: deferred first-frame anchor & optional lead-in hold prevent
        # PushScreen / window-focus / chunk-mesh stalls from eating the opening frames of a preview.
        if self._pending_start_frames > 0:
            self._pending_start_frames -= 1
            pose = self.evaluator.evaluate(self.current_t)
            self._apply_pose(pose, now, apply_shake=True)
            if self._pending_start_frames == 0:
                if self._lead_in_sec > 1e-6:
                    self._lead_in_start_mono = now
                else:
                    self._last_mono = now
                    self._play_anchor_mono = now
                    self._play_anchor_t = self.current_t
            return

        if self._lead_in_sec > 1e-6 and self._play_anchor_mono is None:
            if self._lead_in_start_mono is None:
                self._lead_in_start_mono = now
            if (now - self._lead_in_start_mono) < self._lead_in_sec:
                pose = self.evaluator.evaluate(self.current_t)
                self._apply_pose(pose, now, apply_shake=True)
                return
            self._lead_in_sec = 0.0
            self._lead_in_start_mono = None
            self._last_mono = now
            self._play_anchor_mono = now
            self._play_anchor_t = self.current_t
            return

        if self._last_mono is None or self._play_anchor_mono is None:
            self._last_mono = now
            self._play_anchor_mono = now
            self._play_anchor_t = self.current_t
            return

        dt = now - self._last_mono
        if dt < 0.0:
            dt = 0.0
        if dt < 1e-4 and self._last_applied_t is not None:
            return

        self._last_mono = now
        elapsed = now - self._play_anchor_mono
        if elapsed < 0.0:
            elapsed = 0.0
        if self._software_time_scale and mode == "slowmo":
            elapsed = elapsed * self.session["timeScale"]

        self.current_t = self._play_anchor_t + elapsed
        duration = self.shot["duration"]

        if duration > 0.0 and self.current_t >= duration - 1e-9:
            if self.shot["loop"]:
                # Fire any remaining cues at end of cycle before wrapping
                self._dispatch_due_cues(duration)
                self.current_t = self.current_t % duration
                self._play_anchor_mono = now
                self._play_anchor_t = self.current_t
                self._fov_anim = None
                self._fov_override = None
                self._stage_vfx.clear_all()
                self._reset_cue_cursor_for_t(0.0)
            else:
                self._finish_playback(now)
                return
        elif duration <= 0.0:
            if not self.shot["loop"]:
                self._finish_playback(now)
            else:
                self.current_t = 0.0
                self._dispatch_due_cues(0.0)
                pose = self.evaluator.evaluate(0.0)
                self._apply_pose(pose, now, apply_shake=True)
            return

        self.frame_index = int(round(self.current_t * self.session["targetFps"]))
        self._dispatch_due_cues(self.current_t)
        pose = self.evaluator.evaluate(self.current_t)
        self._apply_pose(pose, now, apply_shake=True)
        self._stage_vfx.update(self.current_t)
        self._last_applied_t = self.current_t

    def get_fov(self):
        """Return current FOV and ModSDK safe range [30.0, 110.0]."""
        return {
            "fov": round(float(self.adapter.get_fov()), 4),
            "speed_fov_locked": bool(getattr(self.adapter, "_speed_fov_locked", False)),
            "min_fov": FOV_MIN,
            "max_fov": FOV_MAX,
        }

    def set_fov(self, fov, duration=0.0, easing="smoothstep"):
        """Set camera FOV immediately or smoothly over duration seconds (clamped [30, 110])."""
        target = clamp(to_float(fov, 70.0, "fov"), FOV_MIN, FOV_MAX)
        dur = max(0.0, to_float(duration, 0.0, "duration"))
        easing_norm = parse_easing(easing)

        if dur <= 1e-6:
            self._fov_anim = None
            if self.state == "playing":
                self._fov_override = target
            else:
                self._fov_override = None
            self.adapter.set_fov(target)
            return {
                "fov": target,
                "animating": False,
                "duration": 0.0,
                "easing": easing_norm,
            }

        cur_fov = float(self.adapter.get_fov())
        use_shot_t = (self.state == "playing")
        start_val = self.current_t if use_shot_t else self._now()
        self._fov_anim = {
            "start_fov": cur_fov,
            "end_fov": target,
            "start_val": start_val,
            "duration": dur,
            "easing": easing_norm,
            "use_shot_t": use_shot_t,
        }
        self.adapter.set_speed_fov_lock(True)
        return {
            "fov": target,
            "start_fov": cur_fov,
            "animating": True,
            "duration": dur,
            "easing": easing_norm,
        }

    def reset_fov(self):
        """Clear any FOV override/animation and restore original player FOV."""
        self._fov_anim = None
        self._fov_override = None
        self.adapter.restore_fov()
        return {
            "fov": round(float(self.adapter.get_fov()), 4),
            "restored": True,
        }

    def set_orthographic(
        self,
        enabled=True,
        distance=ORTHO_DEFAULT_DISTANCE,
        fov=ORTHO_DEFAULT_FOV,
        yaw=45.0,
        pitch=35.264,
        target_pos=None,
    ):
        """Toggle Telephoto Pseudo-Orthographic / Isometric view mode.

        NetEase ModSDK has no native orthographic projection API; this mode pulls
        the camera back along the view ray (clamped to [10, 96] blocks to stay
        within loaded chunk radius) at narrow FOV (default 30 deg, ModSDK min)
        to flatten perspective into clean isometric/blueprint visuals.
        """
        flag = bool(enabled)
        if not flag:
            self._ortho_active = False
            self._ortho_config = None
            self.session["projection"] = "perspective"
            if self.state != "playing":
                self.adapter.unlock_camera()
                self.adapter.restore_fov()
            return {
                "enabled": False,
                "projection": "perspective",
            }

        dist = clamp(to_float(distance, ORTHO_DEFAULT_DISTANCE, "distance"), ORTHO_MIN_DISTANCE, ORTHO_MAX_DISTANCE)
        fov_c = clamp(to_float(fov, ORTHO_DEFAULT_FOV, "fov"), FOV_MIN, FOV_MAX)
        yaw_c = normalize_angle_deg(to_float(yaw, 45.0, "yaw"))
        pitch_c = clamp(to_float(pitch, 35.264, "pitch"), -89.9, 89.9)

        if target_pos is not None:
            target = parse_vec3(parse_json_arg(target_pos), field_name="target_pos")
        else:
            target = self.capture_keyframe()["pos"]

        fx, fy, fz = forward_from_rot(pitch_c, yaw_c)
        cam_pos = [
            round(target[0] - fx * dist, 4),
            round(target[1] - fy * dist, 4),
            round(target[2] - fz * dist, 4),
        ]

        self.session["projection"] = "ortho_telephoto"
        self.session["orthoDistance"] = dist
        self.session["orthoFov"] = fov_c
        self._ortho_active = True
        self._ortho_config = {
            "distance": dist,
            "fov": fov_c,
            "yaw": yaw_c,
            "pitch": pitch_c,
            "target_pos": list(target),
            "camera_pos": list(cam_pos),
        }

        if self.state != "playing":
            self.adapter.lock_camera(cam_pos, (pitch_c, yaw_c, 0.0))
            self.adapter.set_fov(fov_c)
            self._last_pose_tuple = (cam_pos[0], cam_pos[1], cam_pos[2], pitch_c, yaw_c, 0.0, fov_c)

        return {
            "enabled": True,
            "projection": "ortho_telephoto",
            "distance": dist,
            "fov": fov_c,
            "yaw": yaw_c,
            "pitch": pitch_c,
            "target_pos": list(target),
            "camera_pos": list(cam_pos),
        }

    def create_dolly_zoom_shot(
        self,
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
        """Build an optically accurate Dolly Zoom (Vertigo) Shot around target_pos or current view."""
        cap = None
        if target_pos is None or yaw is None or pitch is None:
            cap = self.capture_keyframe()

        use_pitch = cap["rot"][0] if pitch is None else to_float(pitch, 10.0, "pitch")
        use_yaw = cap["rot"][1] if yaw is None else to_float(yaw, 0.0, "yaw")
        d0 = clamp(to_float(start_dist, 10.0, "start_dist"), 1.5, 96.0)

        if target_pos is not None:
            target = parse_vec3(parse_json_arg(target_pos), field_name="target_pos")
        else:
            fx, fy, fz = forward_from_rot(use_pitch, use_yaw)
            cpos = cap["pos"]
            target = [cpos[0] + fx * d0, cpos[1] + fy * d0, cpos[2] + fz * d0]

        shot = build_dolly_zoom_shot(
            target_pos=target,
            start_fov=start_fov,
            end_fov=end_fov,
            start_dist=d0,
            duration=duration,
            yaw=use_yaw,
            pitch=use_pitch,
            easing=easing,
            samples=samples,
        )
        return {"shot": shot}

    def capture_keyframe(self):
        """Capture current in-game camera pose as a Keyframe-ready dict."""
        return self.adapter.capture_pose()

    def recenter_shot(self, shot_input, center_pos=None, anchor="auto"):
        """Shift a shot's keyframes & lookAt to center on center_pos (or current eye pos)."""
        target = center_pos
        if target is None:
            target = self.capture_keyframe()["pos"]
        return recenter_shot_data(shot_input, target, anchor=anchor)

    def get_status(self):
        """Return full diagnostic & playback status dict."""
        shake_cfg = self.session.get("cameraShake") or {}
        return {
            "state": self.state,
            "t": round(self.current_t, 6),
            "duration": round(self.shot["duration"], 6) if self.shot is not None else 0.0,
            "frame_index": int(self.frame_index),
            "target_fps": float(self.session["targetFps"]),
            "mode": self.session["mode"],
            "time_scale": float(self.session["timeScale"]),
            "shot_id": self.shot["id"] if self.shot is not None else None,
            "shot_name": self.shot["name"] if self.shot is not None else None,
            "keyframe_count": len(self.shot["keyframes"]) if self.shot is not None else 0,
            "cue_count": len(self.shot["cues"]) if self.shot is not None else 0,
            "camera_locked": bool(self.adapter._camera_locked),
            "blank_hud_pushed": bool(getattr(self.adapter, "_blank_hud_pushed", False)),
            "preview_mode": bool(self.preview_mode),
            "fov": round(float(self.adapter.get_fov()), 4),
            "speed_fov_locked": bool(getattr(self.adapter, "_speed_fov_locked", False)),
            "projection": self.session.get("projection", "perspective"),
            "ortho_active": bool(self._ortho_active),
            "camera_shake_enabled": bool(shake_cfg.get("enabled", False)),
            "follow_player": bool(self.session.get("followPlayer", False)),
            "hold_on_complete": bool(self.session.get("holdOnComplete", False)),
            "warmup_progress": round(float(self._warmup_progress), 4),
            "warmup_step": int(self._warmup_step),
            "warmup_total": int(self._warmup_total),
            "warmup_area_active": bool(self._warmup_area_active),
            "driver_active": bool(self._driver_active),
            "driver_source": self._driver_source,
            "driver_fps": round(self._measured_fps, 2),
            "gizmos_enabled": bool(self._gizmos_enabled),
            "gizmos_active": bool(self._gizmo_renderer.active),
            "guides_enabled": bool(self._guides_enabled),
            "in_lead_in": bool(self._pending_start_frames > 0 or (self._lead_in_sec > 1e-6 and self._play_anchor_mono is None)),
            "roll_supported": False,
            "last_pose": self.last_pose,
        }

    def destroy(self):
        """Cleanly restore all camera/HUD/player state and clear 3D gizmos on world exit."""
        self._gizmos_enabled = False
        self._guides_enabled = False
        self._gizmo_renderer.clear()
        self._stage_vfx.clear_all()
        if hasattr(self.adapter, "destroy_guides_overlay"):
            self.adapter.destroy_guides_overlay()
        self.stop(restore=True)


class CinemaDirectorClient(_ClientSystemBase):
    """NetEase ModSDK ClientSystem binding CinemaDirectorEngine to render events & UI."""

    def __init__(self, namespace, systemName):
        global _INSTANCE
        if _ClientSystemBase is not object:
            _ClientSystemBase.__init__(self, namespace, systemName)
        _INSTANCE = self

        self._ui_created = False
        self._driver_screen = None
        self.engine = CinemaDirectorEngine(
            adapter=_ModSdkCameraAdapter(clientApi),
            server_cue_sender=self._send_cue_to_server,
            custom_event_sender=self._broadcast_custom_cue_event,
            follow_player_sender=self._send_follow_player,
            warmup_server_sender=self._send_warmup_to_server,
        )

        set_driver_callback(self.on_render_frame)
        self._register_events()

    def _register_events(self):
        if clientApi is None:
            return
        engine_ns = clientApi.GetEngineNamespace()
        engine_sys = clientApi.GetEngineSystemName()

        self.ListenForEvent(engine_ns, engine_sys, "UiInitFinished", self, self._on_ui_init_finished)
        # Redundant high-FPS render tick listener: ensures 60/120Hz camera updates
        # continue even if HideHudGUI(True) ever suppresses HUD ScreenNode.Update().
        self.ListenForEvent(engine_ns, engine_sys, "GameRenderTickEvent", self, self._on_game_render_tick)
        self.ListenForEvent(engine_ns, engine_sys, "UnLoadClientAddonScriptsBefore", self, self._on_unload)

        # Listen for server -> client relayed control commands
        self.ListenForEvent(MOD_NAME, SERVER_SYSTEM_NAME, EVENT_CONTROL_CLIENT, self, self._on_server_control)

    def _on_ui_init_finished(self, args):
        if clientApi is None:
            return
        # uiManager.init() clears _ui_screen_stack on dimension change / HUD reload;
        # reset blank HUD push flags and camera comp cache before re-registering.
        if hasattr(self.engine.adapter, "on_ui_reinit"):
            self.engine.adapter.on_ui_reinit()
        pkg = __package__ or "cinema_director_scripts.client"
        # Register non-pausing blank HUD PushScreen on every UiInitFinished (uiManager
        # resets screen_def on HUD init).
        try:
            blank_cls_path = "%s.driver_screen.CinemaBlankHudScreen" % pkg
            clientApi.RegisterUI(MOD_NAME, BLANK_HUD_UI_KEY, blank_cls_path, BLANK_HUD_SCREEN_DEF)
            if hasattr(self.engine.adapter, "mark_blank_hud_registered"):
                self.engine.adapter.mark_blank_hud_registered(True)
        except Exception:
            if hasattr(self.engine.adapter, "mark_blank_hud_registered"):
                self.engine.adapter.mark_blank_hud_registered(False)

        try:
            guides_cls_path = "%s.driver_screen.CinemaGuidesOverlayScreen" % pkg
            clientApi.RegisterUI(MOD_NAME, GUIDES_HUD_UI_KEY, guides_cls_path, GUIDES_HUD_SCREEN_DEF)
            if hasattr(self.engine.adapter, "mark_guides_registered"):
                self.engine.adapter.mark_guides_registered(True)
            if self.engine._guides_enabled and self.engine.state not in ("playing", "warming"):
                self.engine._set_guides_safe(True)
        except Exception:
            if hasattr(self.engine.adapter, "mark_guides_registered"):
                self.engine.adapter.mark_guides_registered(False)

        # Dimension changes destroy DrawingComp shapes & CinemaDriverScreen; reset proxies & recreate cleanly.
        try:
            self.engine._gizmo_renderer._shapes = []
            self.engine._gizmo_renderer._active = False
            self.engine._stage_vfx._active_shapes = []
            if self.engine._gizmos_enabled and self.engine.state not in ("playing", "warming"):
                self.engine._refresh_gizmos()
        except Exception:
            pass

        try:
            cls_path = "%s.driver_screen.CinemaDriverScreen" % pkg
            clientApi.RegisterUI(MOD_NAME, UI_KEY, cls_path, UI_SCREEN_DEF)
            self._driver_screen = clientApi.CreateUI(MOD_NAME, UI_KEY, {"isHud": 1})
            self._ui_created = (self._driver_screen is not None)
        except Exception:
            self._ui_created = False

    def _on_game_render_tick(self, args):
        self.on_render_frame("render_tick")

    def on_render_frame(self, source="screen_update"):
        self.engine.on_render_frame(source)

    def _send_cue_to_server(self, cue):
        try:
            self.NotifyToServer(EVENT_RUN_CUE, {"cue": cue})
        except Exception:
            pass

    def _broadcast_custom_cue_event(self, payload):
        try:
            event_name = str(payload.get("name", "CinemaCustomCue"))
            event_data = payload.get("data", payload)
            self.BroadcastEvent(event_name, event_data if isinstance(event_data, dict) else {"value": event_data})
        except Exception:
            pass

    def _send_follow_player(self, phase, pos=None):
        try:
            if phase == "start":
                self.NotifyToServer(EVENT_FOLLOW_PLAYER_START, {"pos": pos})
            elif phase == "pos" and pos is not None:
                self.NotifyToServer(EVENT_FOLLOW_PLAYER_POS, {"pos": pos})
            elif phase == "restore":
                self.NotifyToServer(EVENT_FOLLOW_PLAYER_RESTORE, {})
        except Exception:
            pass

    def _send_warmup_to_server(self, phase, payload=None):
        try:
            if phase == "prepare":
                self.NotifyToServer(EVENT_WARMUP_PREPARE, payload if isinstance(payload, dict) else {})
            elif phase == "clear":
                self.NotifyToServer(EVENT_WARMUP_CLEAR, payload if isinstance(payload, dict) else {"restorePlayers": True})
        except Exception:
            pass

    def request_scene_snapshot(self):
        try:
            self.NotifyToServer(EVENT_SCENE_SNAPSHOT, {})
            return True
        except Exception:
            return False

    def request_scene_restore(self, restore_players=False):
        try:
            self.NotifyToServer(EVENT_SCENE_RESTORE, {"restorePlayers": bool(restore_players)})
            return True
        except Exception:
            return False

    def _on_server_control(self, args):
        if not isinstance(args, dict):
            return
        action = args.get("action")
        payload = args.get("payload")
        try:
            if action == "load_shot":
                self.engine.load_shot(payload)
            elif action == "play":
                self.engine.play(payload)
            elif action == "pause":
                self.engine.pause()
            elif action == "stop":
                restore = True if not isinstance(payload, dict) else bool(payload.get("restore", True))
                self.engine.stop(restore=restore)
            elif action == "seek":
                t_val = payload.get("t", 0.0) if isinstance(payload, dict) else payload
                apply_cam = True if not isinstance(payload, dict) else bool(payload.get("apply_camera", True))
                apply_vis = False if not isinstance(payload, dict) else bool(payload.get("apply_visuals", False))
                self.engine.seek(t_val, apply_camera=apply_cam, apply_visuals=apply_vis)
            elif action == "step_frame":
                if isinstance(payload, dict):
                    self.engine.step_frame(payload.get("frame_idx", 0), payload.get("target_fps"))
            elif action == "set_preview_mode":
                enabled = bool(payload.get("enabled", True)) if isinstance(payload, dict) else bool(payload)
                self.engine.set_preview_mode(enabled)
            elif action == "run_cue":
                self.engine.run_cue(payload)
            elif action == "set_fov":
                if isinstance(payload, dict):
                    self.engine.set_fov(
                        payload.get("fov", 70.0),
                        duration=payload.get("duration", 0.0),
                        easing=payload.get("easing", "smoothstep"),
                    )
                else:
                    self.engine.set_fov(payload)
            elif action == "reset_fov":
                self.engine.reset_fov()
            elif action == "set_orthographic":
                if isinstance(payload, dict):
                    self.engine.set_orthographic(
                        enabled=payload.get("enabled", True),
                        distance=payload.get("distance", ORTHO_DEFAULT_DISTANCE),
                        fov=payload.get("fov", ORTHO_DEFAULT_FOV),
                        yaw=payload.get("yaw", 45.0),
                        pitch=payload.get("pitch", 35.264),
                        target_pos=payload.get("target_pos"),
                    )
                else:
                    self.engine.set_orthographic(bool(payload))
            elif action == "warmup_shot":
                if isinstance(payload, dict):
                    self.engine.warmup_shot(payload.get("shot"), payload.get("opts"))
                else:
                    self.engine.warmup_shot(None, None)
            elif action == "clear_warmup_areas":
                self.engine.clear_warmup_areas(restore_players=True)
        except Exception:
            pass
        try:
            self.NotifyToServer(EVENT_CLIENT_STATUS, {"status": self.engine.get_status()})
        except Exception:
            pass

    def _on_unload(self, args):
        self.engine.destroy()

    def Destroy(self):
        global _INSTANCE
        set_driver_callback(None)
        try:
            self.engine.destroy()
        except Exception:
            pass
        try:
            self.UnListenAllEvents()
        except Exception:
            pass
        if _INSTANCE is self:
            _INSTANCE = None
