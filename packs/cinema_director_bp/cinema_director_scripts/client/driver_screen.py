# -*- coding: utf-8 -*-
"""Zero-draw ScreenNodes for NEMC Cinema Director.

1. CinemaDriverScreen ("cinema_driver.main"): transparent HUD overlay whose
   Update() runs at full render FPS as fallback when GameRenderTickEvent has
   not fired. Never relies on 30Hz OnScriptTickClient.
2. CinemaBlankHudScreen ("cinema_blank_hud.main"): non-pausing blank menu
   screen pushed via clientApi.PushScreen() during cinematic playback to hide
   vanilla, touch, and third-party HUD overlays thoroughly, and safely popped
   via clientApi.PopScreen() on restore.

Strictly Python 2.7 compatible (NetEase Bedrock ModSDK runtime).
"""
from __future__ import division

try:
    import mod.client.extraClientApi as _client_api
    _ScreenNodeBase = _client_api.GetScreenNodeCls()
except Exception:
    _client_api = None
    _ScreenNodeBase = object

_ACTIVE_DRIVER_CALLBACK = None
_ACTIVE_BLANK_HUD_SCREEN = None
_PENDING_BLANK_HUD_POP = False


def set_driver_callback(callback):
    """Bind the render-frame callback invoked on every ScreenNode.Update()."""
    global _ACTIVE_DRIVER_CALLBACK
    _ACTIVE_DRIVER_CALLBACK = callback


def get_active_blank_hud_screen():
    """Return active CinemaBlankHudScreen instance if currently mounted."""
    return _ACTIVE_BLANK_HUD_SCREEN


def set_pending_blank_hud_pop(flag):
    """Defer PopScreen until CinemaBlankHudScreen becomes top of the UI stack again."""
    global _PENDING_BLANK_HUD_POP
    _PENDING_BLANK_HUD_POP = bool(flag)


class CinemaDriverScreen(_ScreenNodeBase):
    """Transparent non-blocking ScreenNode whose Update() runs at full render FPS."""

    def __init__(self, namespace, name, param):
        if _ScreenNodeBase is not object:
            _ScreenNodeBase.__init__(self, namespace, name, param)
        self._active = False
        self._frame_ticks = 0

    def Create(self):
        self._active = True
        try:
            if hasattr(self, "SetScreenVisible"):
                self.SetScreenVisible(True)
        except Exception:
            pass

    def Destroy(self):
        self._active = False

    def Update(self):
        if not self._active:
            return
        self._frame_ticks += 1
        cb = _ACTIVE_DRIVER_CALLBACK
        if cb is not None:
            try:
                cb("screen_update")
            except Exception:
                pass


class CinemaBlankHudScreen(_ScreenNodeBase):
    """Non-pausing blank PushScreen overlay that cleanly hides all HUD elements."""

    def __init__(self, namespace, name, param):
        if _ScreenNodeBase is not object:
            _ScreenNodeBase.__init__(self, namespace, name, param)
        self._active = False

    def Create(self):
        global _ACTIVE_BLANK_HUD_SCREEN
        self._active = True
        _ACTIVE_BLANK_HUD_SCREEN = self

    def Destroy(self):
        global _ACTIVE_BLANK_HUD_SCREEN, _PENDING_BLANK_HUD_POP
        self._active = False
        if _ACTIVE_BLANK_HUD_SCREEN is self:
            _ACTIVE_BLANK_HUD_SCREEN = None
            _PENDING_BLANK_HUD_POP = False

    def Update(self):
        global _PENDING_BLANK_HUD_POP
        if not self._active:
            return
        if _PENDING_BLANK_HUD_POP and _client_api is not None:
            try:
                if hasattr(_client_api, "GetTopScreen") and _client_api.GetTopScreen() is self:
                    _PENDING_BLANK_HUD_POP = False
                    if hasattr(_client_api, "PopScreen"):
                        _client_api.PopScreen()
                    return
            except Exception:
                pass
        cb = _ACTIVE_DRIVER_CALLBACK
        if cb is not None:
            try:
                cb("screen_update")
            except Exception:
                pass


class CinemaGuidesOverlayScreen(_ScreenNodeBase):
    """Non-blocking composition guides overlay (rule-of-thirds, crosshair, 2.39:1 safe lines)."""

    def __init__(self, namespace, name, param):
        if _ScreenNodeBase is not object:
            _ScreenNodeBase.__init__(self, namespace, name, param)
        self._visible = False

    def Create(self):
        self.set_visible(self._visible)

    def set_visible(self, flag):
        self._visible = bool(flag)
        try:
            if hasattr(self, "SetScreenVisible"):
                self.SetScreenVisible(self._visible)
        except Exception:
            pass
