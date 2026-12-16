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


def set_driver_callback(callback):
    """Bind the render-frame callback invoked on every ScreenNode.Update()."""
    global _ACTIVE_DRIVER_CALLBACK
    _ACTIVE_DRIVER_CALLBACK = callback


def get_active_blank_hud_screen():
    """Return active CinemaBlankHudScreen instance if currently mounted."""
    return _ACTIVE_BLANK_HUD_SCREEN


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
        global _ACTIVE_BLANK_HUD_SCREEN
        self._active = False
        if _ACTIVE_BLANK_HUD_SCREEN is self:
            _ACTIVE_BLANK_HUD_SCREEN = None

    def Update(self):
        if not self._active:
            return
        cb = _ACTIVE_DRIVER_CALLBACK
        if cb is not None:
            try:
                cb("screen_update")
            except Exception:
                pass
