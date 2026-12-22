# -*- coding: utf-8 -*-
"""Comprehensive unit & Python 2.7 compliance test suite for NEMC Cinema Director packs.

Run with:
    python -B packs/tests/test_cinema_director.py
"""
from __future__ import division

import ast
import json
import math
import os
import re
import sys
import unittest

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
PACKS_DIR = os.path.dirname(TESTS_DIR)
BP_DIR = os.path.join(PACKS_DIR, "cinema_director_bp")
RP_DIR = os.path.join(PACKS_DIR, "cinema_director_rp")
SCRIPTS_DIR = os.path.join(BP_DIR, "cinema_director_scripts")

if BP_DIR not in sys.path:
    sys.path.insert(0, BP_DIR)

from cinema_director_scripts import bridge_api
from cinema_director_scripts.client import director_client
from cinema_director_scripts.client.director_client import CinemaDirectorEngine, _ModSdkCameraAdapter
from cinema_director_scripts.common import protocol, spline
from cinema_director_scripts.server import director_server
from cinema_director_scripts.server.director_server import CinemaServerCueExecutor

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

PY3_ONLY_STDLIB = set([
    "enum",
    "typing",
    "pathlib",
    "dataclasses",
    "statistics",
    "secrets",
    "asyncio",
    "concurrent",
    "urllib.request",
    "urllib.parse",
    "http.client",
])


class FakeCameraAdapter(object):
    """In-memory mock camera adapter for deterministic engine testing."""

    def __init__(self):
        self._camera_locked = False
        self.locked_poses = []
        self.fov_history = []
        self.current_fov = 70.0
        self._speed_fov_locked = False
        self.hud_hidden = False
        self.player_hidden = False
        self.vignette = {"enabled": False}
        self.dof = {"enabled": False}
        self.color_adj = {"enabled": False}
        self.restore_count = 0
        self.capture_data = {
            "pos": [12.5, 68.0, -34.25],
            "rot": [15.0, -135.0, 0.0],
            "fov": 65.0,
            "dimension": 0,
            "pos_source": "camera",
        }

    def lock_camera(self, pos, rot):
        self._camera_locked = True
        self.locked_poses.append((list(pos), list(rot)))
        return True

    def unlock_camera(self):
        self._camera_locked = False
        return True

    def set_speed_fov_lock(self, locked):
        self._speed_fov_locked = bool(locked)
        return True

    def get_fov(self):
        return self.current_fov

    def set_fov(self, fov):
        clamped = protocol.clamp(float(fov), protocol.FOV_MIN, protocol.FOV_MAX)
        self._speed_fov_locked = True
        self.current_fov = clamped
        self.fov_history.append(self.current_fov)
        return True

    def restore_fov(self):
        self._speed_fov_locked = False
        self.current_fov = 70.0
        return True

    def set_hide_hud(self, hidden):
        self.hud_hidden = bool(hidden)
        return True

    def set_hide_player(self, hidden):
        self.player_hidden = bool(hidden)
        return True

    def apply_vignette(self, vignette_cfg):
        self.vignette = protocol.validate_vignette(vignette_cfg)
        return True

    def apply_dof(self, dof_cfg):
        self.dof = dict(dof_cfg) if isinstance(dof_cfg, dict) else {"enabled": bool(dof_cfg)}
        return True

    def apply_color_adjustment(self, color_cfg):
        self.color_adj = dict(color_cfg) if isinstance(color_cfg, dict) else {"enabled": bool(color_cfg)}
        return True

    def restore_all(self):
        self.restore_count += 1
        self._camera_locked = False
        self._speed_fov_locked = False
        self.current_fov = 70.0
        self.hud_hidden = False
        self.player_hidden = False
        self.vignette = {"enabled": False}
        self.dof = {"enabled": False}
        self.color_adj = {"enabled": False}

    def capture_pose(self):
        return dict(self.capture_data)


class FakeServerAdapter(object):
    """In-memory mock server adapter for server cue testing."""

    def __init__(self):
        self.world_time = 2500
        self.raining = False
        self.thunder = False
        self.commands = []
        self.players = {
            "p1": {"pos": [1.0, 64.0, 2.0], "rot": [0.0, 90.0]},
        }
        self.player_dims = {"p1": 1}
        self.area_ops = []
        self.active_areas = {}
        self.async_chunk_calls = []

    def get_player_list(self):
        return list(self.players.keys())

    def get_player_dimension(self, player_id):
        return self.player_dims.get(player_id, 0)

    def set_player_pos(self, player_id, pos):
        if player_id in self.players:
            self.players[player_id]["pos"] = list(pos)
            return True
        return False

    def set_add_area(self, key, dimension_id, min_pos, max_pos):
        self.area_ops.append(("delete", key))
        self.active_areas.pop(key, None)
        self.area_ops.append(("add", key, dimension_id, tuple(min_pos), tuple(max_pos)))
        self.active_areas[key] = (dimension_id, tuple(min_pos), tuple(max_pos))
        return True

    def delete_area(self, key):
        self.area_ops.append(("delete", key))
        existed = key in self.active_areas
        self.active_areas.pop(key, None)
        return existed

    def do_task_on_chunk_async(self, dimension_id, min_pos, max_pos, callback):
        self.async_chunk_calls.append((dimension_id, tuple(min_pos), tuple(max_pos)))
        if callback is not None:
            callback({"code": 1})
        return True

    def get_time(self):
        return self.world_time

    def set_time(self, ticks, time_of_day=False):
        self.world_time = int(ticks)
        return True

    def get_weather(self):
        return {"raining": self.raining, "thunder": self.thunder}

    def set_weather(self, state, level=1.0, duration=6000):
        norm = str(state).lower()
        if norm in ("clear", "sun", "sunny"):
            self.raining = False
            self.thunder = False
        elif norm in ("rain", "raining"):
            self.raining = True
            self.thunder = False
        elif norm in ("thunder", "storm"):
            self.raining = True
            self.thunder = True
        else:
            return False
        return True

    def run_command(self, cmd, player_id=None, show_output=False):
        self.commands.append((str(cmd), player_id, bool(show_output)))
        return True

    def snapshot_players(self):
        out = {}
        for pid, info in self.players.items():
            out[pid] = {
                "pos": list(info["pos"]),
                "rot": list(info["rot"]),
            }
        return out

    def restore_players(self, snapshot_map):
        for pid, info in snapshot_map.items():
            self.players[pid] = {
                "pos": list(info["pos"]),
                "rot": list(info["rot"]),
            }
        return True


class TestPackManifestsAndPy27Compliance(unittest.TestCase):

    def test_manifests_and_ui_defs(self):
        bp_manifest_path = os.path.join(BP_DIR, "manifest.json")
        rp_manifest_path = os.path.join(RP_DIR, "manifest.json")
        with open(bp_manifest_path, "r") as f:
            bp = json.load(f)
        with open(rp_manifest_path, "r") as f:
            rp = json.load(f)

        uuids = set()
        for name, m, expected_mod_type in (("BP", bp, "data"), ("RP", rp, "resources")):
            self.assertEqual(m["format_version"], 2, name)
            self.assertRegex(m["header"]["uuid"], UUID_RE)
            uuids.add(m["header"]["uuid"])
            self.assertEqual(len(m["modules"]), 1)
            self.assertEqual(m["modules"][0]["type"], expected_mod_type)
            self.assertRegex(m["modules"][0]["uuid"], UUID_RE)
            uuids.add(m["modules"][0]["uuid"])
        self.assertEqual(len(uuids), 4, "All pack header & module UUIDs must be unique")

        ui_defs_path = os.path.join(RP_DIR, "ui", "_ui_defs.json")
        with open(ui_defs_path, "r") as f:
            ui_defs = json.load(f)
        self.assertIn("ui/cinema_driver_screen.json", ui_defs["ui_defs"])
        self.assertIn("ui/cinema_blank_hud.json", ui_defs["ui_defs"])

        screen_path = os.path.join(RP_DIR, "ui", "cinema_driver_screen.json")
        with open(screen_path, "r") as f:
            screen = json.load(f)
        self.assertEqual(screen["namespace"], "cinema_driver")
        main = screen["main"]
        self.assertEqual(main["type"], "screen")
        self.assertEqual(main["controls"], [])
        self.assertFalse(main["absorbs_input"])
        self.assertFalse(main["should_steal_mouse"])
        self.assertFalse(main["is_showing_menu"])
        self.assertTrue(main["render_game_behind"])

        blank_path = os.path.join(RP_DIR, "ui", "cinema_blank_hud.json")
        with open(blank_path, "r") as f:
            blank = json.load(f)
        self.assertEqual(blank["namespace"], "cinema_blank_hud")
        bmain = blank["main"]
        self.assertEqual(bmain["type"], "screen")
        self.assertEqual(bmain["controls"], [])
        # Keep is_showing_menu=False so Bedrock FMOD never mutes world audio during hideHud recording
        self.assertFalse(bmain["is_showing_menu"])
        self.assertTrue(bmain["render_game_behind"])
        self.assertFalse(bmain["absorbs_input"])
        self.assertFalse(bmain["should_steal_mouse"])
        self.assertFalse(bmain["is_modal"])

        self.assertTrue(os.path.isfile(os.path.join(RP_DIR, "texts", "zh_CN.lang")))
        self.assertTrue(os.path.isfile(os.path.join(BP_DIR, "texts", "zh_CN.lang")))

    def test_strict_python27_compliance_all_pack_scripts(self):
        py_files = []
        for root, _, files in os.walk(SCRIPTS_DIR):
            for fn in files:
                if fn.endswith(".py"):
                    py_files.append(os.path.join(root, fn))
        self.assertGreaterEqual(len(py_files), 8)

        for path in py_files:
            with open(path, "r", encoding="utf-8") as f:
                source = f.read()

            lines = source.splitlines()
            self.assertTrue(
                lines and "coding: utf-8" in lines[0],
                "Missing UTF-8 coding header in %s" % path,
            )
            self.assertIn(
                "from __future__ import division",
                source,
                "Missing future division import in %s" % path,
            )
            tree = ast.parse(source, filename=path)
            for node in ast.walk(tree):
                if isinstance(node, ast.Call):
                    if isinstance(node.func, ast.Attribute) and node.func.attr == "ListenForEvent":
                        for arg in node.args:
                            if isinstance(arg, ast.Constant) and arg.value == "OnScriptTickClient":
                                self.fail("Forbidden 30Hz OnScriptTickClient listener in %s" % path)
                self.assertNotIsInstance(node, ast.JoinedStr, "f-string forbidden in %s" % path)
                self.assertNotIsInstance(node, ast.FormattedValue, "f-string forbidden in %s" % path)
                self.assertNotIsInstance(node, ast.AnnAssign, "var annotation forbidden in %s" % path)
                self.assertNotIsInstance(node, ast.AsyncFunctionDef, "async def forbidden in %s" % path)
                self.assertNotIsInstance(node, ast.AsyncFor, "async for forbidden in %s" % path)
                self.assertNotIsInstance(node, ast.AsyncWith, "async with forbidden in %s" % path)
                self.assertNotIsInstance(node, ast.Await, "await forbidden in %s" % path)
                self.assertNotIsInstance(node, ast.Nonlocal, "nonlocal forbidden in %s" % path)
                self.assertNotIsInstance(node, ast.YieldFrom, "yield from forbidden in %s" % path)
                if hasattr(ast, "NamedExpr"):
                    self.assertNotIsInstance(node, ast.NamedExpr, "walrus := forbidden in %s" % path)
                if hasattr(ast, "Match"):
                    self.assertNotIsInstance(node, ast.Match, "match stmt forbidden in %s" % path)

                if isinstance(node, ast.FunctionDef):
                    self.assertIsNone(node.returns, "return annotation forbidden in %s:%s" % (path, node.name))
                    self.assertEqual(len(node.args.kwonlyargs), 0, "kwonlyargs forbidden in %s:%s" % (path, node.name))
                    if hasattr(node.args, "posonlyargs"):
                        self.assertEqual(len(node.args.posonlyargs), 0, "posonlyargs forbidden in %s:%s" % (path, node.name))
                    for arg in node.args.args:
                        self.assertIsNone(arg.annotation, "arg annotation forbidden in %s:%s" % (path, node.name))

                if isinstance(node, ast.Raise):
                    self.assertIsNone(node.cause, "raise ... from ... forbidden in %s" % path)

                if isinstance(node, ast.ClassDef):
                    self.assertGreater(len(node.bases), 0, "Old-style class in %s:%s" % (path, node.name))

                if isinstance(node, ast.Call):
                    if isinstance(node.func, ast.Name) and node.func.id == "super":
                        self.assertGreaterEqual(len(node.args), 2, "Zero-arg super() forbidden in %s" % path)

                if isinstance(node, ast.Import):
                    for alias in node.names:
                        self.assertNotIn(alias.name, PY3_ONLY_STDLIB, "Py3-only import %s in %s" % (alias.name, path))
                if isinstance(node, ast.ImportFrom) and node.module:
                    self.assertNotIn(node.module, PY3_ONLY_STDLIB, "Py3-only import %s in %s" % (node.module, path))


class TestSplineMathPrecision(unittest.TestCase):

    def test_easing_curves_and_cubic_bezier(self):
        curves = [
            "linear",
            "smoothstep",
            "easeInQuad",
            "easeOutQuad",
            "easeInOutCubic",
            "cubicBezier(0.25, 0.1, 0.25, 1.0)",
            "cubicBezier(0.42, 0.0, 0.58, 1.0)",
            {"type": "cubicBezier", "points": [0.0, 0.0, 1.0, 1.0]},
        ]
        for curve in curves:
            self.assertAlmostEqual(spline.evaluate_easing(curve, 0.0), 0.0, places=6)
            self.assertAlmostEqual(spline.evaluate_easing(curve, 1.0), 1.0, places=6)
            prev = -1.0
            for i in range(21):
                val = spline.evaluate_easing(curve, i / 20.0)
                self.assertGreaterEqual(val, prev - 1e-6, "Non-monotonic easing %r" % (curve,))
                prev = val

        # Overshoot bezier should exceed 1.0 before settling at 1.0
        overshoot = "cubicBezier(0.34, 1.56, 0.64, 1.0)"
        self.assertGreater(spline.evaluate_easing(overshoot, 0.6), 1.0)
        self.assertAlmostEqual(spline.evaluate_easing(overshoot, 1.0), 1.0, places=6)

    def test_catmull_rom_continuity_and_no_overshoot(self):
        # Sharply non-uniform spacing (0 -> 0.5 -> 50 -> 50.5) where uniform CR loops/overshoots
        shot = {
            "id": "cr_test",
            "interpolation": "catmull_rom",
            "keyframes": [
                {"t": 0.0, "pos": [0.0, 70.0, 0.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "easing": "linear"},
                {"t": 1.0, "pos": [0.5, 70.0, 0.0], "rot": [0.0, 10.0, 0.0], "fov": 72.0, "easing": "linear"},
                {"t": 4.0, "pos": [50.0, 70.0, 0.0], "rot": [0.0, 40.0, 0.0], "fov": 80.0, "easing": "linear"},
                {"t": 5.0, "pos": [50.5, 70.0, 0.0], "rot": [0.0, 50.0, 0.0], "fov": 82.0, "easing": "linear"},
            ],
        }
        ev = spline.CameraSplineEvaluator(shot)
        # Exact endpoint pass-through
        for kf in shot["keyframes"]:
            p = ev.evaluate(kf["t"])
            for axis in range(3):
                self.assertAlmostEqual(p["pos"][axis], kf["pos"][axis], places=5)
            self.assertAlmostEqual(p["fov"], kf["fov"], places=5)

        # Centripetal alpha=0.5 prevents X overshoot outside [0.0, 50.5] and Z wobble
        for i in range(101):
            t = 5.0 * i / 100.0
            p = ev.evaluate(t)
            self.assertGreaterEqual(p["pos"][0], -0.2)
            self.assertLessEqual(p["pos"][0], 50.7)
            self.assertAlmostEqual(p["pos"][2], 0.0, places=6)

        # Check C0 continuity around interior keyframe t=1.0
        p_left = ev.evaluate(0.9999)
        p_mid = ev.evaluate(1.0)
        p_right = ev.evaluate(1.0001)
        self.assertLess(spline.dist3(p_left["pos"], p_mid["pos"]), 0.02)
        self.assertLess(spline.dist3(p_mid["pos"], p_right["pos"]), 0.02)

    def test_yaw_shortest_arc_wrap_across_180(self):
        for interp in ("linear", "catmull_rom", "hermite"):
            shot = {
                "id": "yaw_wrap_" + interp,
                "interpolation": interp,
                "keyframes": [
                    {"t": 0.0, "pos": [0.0, 70.0, 0.0], "rot": [0.0, 170.0, 0.0], "fov": 70.0, "easing": "linear"},
                    {"t": 2.0, "pos": [10.0, 70.0, 0.0], "rot": [0.0, -170.0, 0.0], "fov": 70.0, "easing": "linear"},
                ],
            }
            ev = spline.CameraSplineEvaluator(shot)
            mid = ev.evaluate(1.0)
            # Midpoint between 170 and -170 shortest-arc MUST be +/-180, NOT 0!
            self.assertAlmostEqual(abs(mid["rot"][1]), 180.0, places=3)

            # Every intermediate sample must stay in [170, 180] or [-180, -170]
            for i in range(21):
                yaw = ev.evaluate(2.0 * i / 20.0)["rot"][1]
                self.assertGreaterEqual(abs(yaw), 169.9, "Yaw jumped wrong way (%s): %s" % (interp, yaw))

    def test_look_at_solver_cardinal_and_moving_target(self):
        # +Z South -> yaw 0, pitch 0
        pitch, yaw = spline.compute_look_at_angles([0, 0, 0], [0, 0, 10])
        self.assertAlmostEqual(pitch, 0.0, places=5)
        self.assertAlmostEqual(yaw, 0.0, places=5)

        # -X West -> yaw +90
        pitch, yaw = spline.compute_look_at_angles([0, 0, 0], [-10, 0, 0])
        self.assertAlmostEqual(pitch, 0.0, places=5)
        self.assertAlmostEqual(yaw, 90.0, places=5)

        # +X East -> yaw -90
        pitch, yaw = spline.compute_look_at_angles([0, 0, 0], [10, 0, 0])
        self.assertAlmostEqual(pitch, 0.0, places=5)
        self.assertAlmostEqual(yaw, -90.0, places=5)

        # -Z North -> yaw +/-180
        pitch, yaw = spline.compute_look_at_angles([0, 0, 0], [0, 0, -10])
        self.assertAlmostEqual(pitch, 0.0, places=5)
        self.assertAlmostEqual(abs(yaw), 180.0, places=5)

        # 45 deg downward toward +Z -> pitch +45, yaw 0
        pitch, yaw = spline.compute_look_at_angles([0, 10, 0], [0, 0, 10])
        self.assertAlmostEqual(pitch, 45.0, places=5)
        self.assertAlmostEqual(yaw, 0.0, places=5)

        # 45 deg upward toward +Z -> pitch -45, yaw 0
        pitch, yaw = spline.compute_look_at_angles([0, 0, 0], [0, 10, 10])
        self.assertAlmostEqual(pitch, -45.0, places=5)
        self.assertAlmostEqual(yaw, 0.0, places=5)

        # Orbit around [0, 70, 0] with lookAt keeps aiming directly at origin
        shot = {
            "id": "orbit",
            "interpolation": "catmull_rom",
            "keyframes": [
                {"t": 0.0, "pos": [0.0, 70.0, -10.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "lookAt": [0.0, 70.0, 0.0], "easing": "linear"},
                {"t": 2.0, "pos": [10.0, 70.0, 0.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "lookAt": [0.0, 70.0, 0.0], "easing": "linear"},
                {"t": 4.0, "pos": [0.0, 70.0, 10.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "lookAt": [0.0, 70.0, 0.0], "easing": "linear"},
            ],
        }
        ev = spline.CameraSplineEvaluator(shot)
        p_mid = ev.evaluate(2.0)
        # At [10, 70, 0] looking at [0, 70, 0] -> looking -X (West) -> yaw = +90
        self.assertAlmostEqual(p_mid["rot"][1], 90.0, places=4)
        self.assertAlmostEqual(p_mid["rot"][0], 0.0, places=4)

    def test_dwell_hold_and_stationary_pan_zoom(self):
        shot = {
            "id": "dwell_test",
            "interpolation": "catmull_rom",
            "keyframes": [
                {"t": 0.0, "pos": [0.0, 70.0, 0.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "dwell": 1.0, "easing": "linear"},
                {"t": 3.0, "pos": [20.0, 70.0, 0.0], "rot": [0.0, 90.0, 0.0], "fov": 50.0, "dwell": 0.5, "easing": "linear"},
            ],
        }
        ev = spline.CameraSplineEvaluator(shot)
        self.assertAlmostEqual(ev.duration, 3.5, places=6)

        # During dwell [0.0, 1.0], camera stays locked at kf0
        for t in (0.0, 0.25, 0.5, 0.99, 1.0):
            p = ev.evaluate(t)
            self.assertAlmostEqual(p["pos"][0], 0.0, places=6)
            self.assertTrue(p["in_dwell"])

        # Midpoint of movement [1.0, 3.0] is t=2.0 -> x=10.0, fov=60.0
        mid = ev.evaluate(2.0)
        self.assertAlmostEqual(mid["pos"][0], 10.0, places=4)
        self.assertAlmostEqual(mid["fov"], 60.0, places=4)

        # Stationary camera pure pan + zoom (P1 == P2) must not NaN
        pan_shot = {
            "id": "stationary_pan",
            "interpolation": "catmull_rom",
            "keyframes": [
                {"t": 0.0, "pos": [5.0, 70.0, 5.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "easing": "linear"},
                {"t": 2.0, "pos": [5.0, 70.0, 5.0], "rot": [20.0, 60.0, 5.0], "fov": 40.0, "easing": "linear"},
            ],
        }
        pan_ev = spline.CameraSplineEvaluator(pan_shot)
        mid_pan = pan_ev.evaluate(1.0)
        self.assertAlmostEqual(mid_pan["pos"][0], 5.0, places=6)
        self.assertAlmostEqual(mid_pan["rot"][0], 10.0, places=4)
        self.assertAlmostEqual(mid_pan["rot"][1], 30.0, places=4)
        self.assertAlmostEqual(mid_pan["fov"], 55.0, places=4)


class TestDirectorEngineAndVirtualClock(unittest.TestCase):

    def _sample_shot(self, mode="realtime"):
        return {
            "id": "take_01",
            "name": "Hero Reveal",
            "interpolation": "catmull_rom",
            "keyframes": [
                {"t": 0.0, "pos": [0.0, 70.0, 0.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "easing": "linear"},
                {"t": 2.0, "pos": [20.0, 75.0, 0.0], "rot": [10.0, 45.0, 0.0], "fov": 55.0, "easing": "linear"},
            ],
            "cues": [
                # Deliberately unsorted to verify deterministic ordering
                {"id": "cue_late", "t": 1.5, "type": "weather", "payload": {"weather": "rain"}},
                {"id": "cue_start", "t": 0.0, "type": "time", "payload": {"time": "sunrise"}},
                {"id": "cue_fx", "t": 0.5, "type": "camera_fx", "payload": {"vignette": {"enabled": True, "radius": 0.6}}},
            ],
            "session": {
                "mode": mode,
                "targetFps": 60,
                "timeScale": 0.25 if mode == "slowmo" else 1.0,
                "hideHud": True,
                "hidePlayer": True,
                "vignette": False,
                "autoRestore": True,
            },
        }

    def test_realtime_and_slowmo_virtual_clock_lockstep(self):
        clock_val = [100.0]
        relayed_cues = []
        adapter = FakeCameraAdapter()
        engine = CinemaDirectorEngine(
            adapter=adapter,
            clock_fn=lambda: clock_val[0],
            server_cue_sender=lambda c: relayed_cues.append(c),
        )

        # In slowmo mode, Win32 hook slows QPC by 0.25x -> 120 frames at 1/60s wall-clock
        # only advance virtual QPC by 0.5s (120 * 1/60 * 0.25 = 0.5s)!
        engine.load_shot(self._sample_shot(mode="slowmo"))
        engine.play()
        self.assertTrue(adapter._camera_locked)
        self.assertTrue(adapter.hud_hidden)
        self.assertTrue(adapter.player_hidden)
        self.assertEqual(len(relayed_cues), 1)
        self.assertEqual(relayed_cues[0]["id"], "cue_start")

        # Advance 120 render frames where Win32 virtual clock steps 0.25/60 s per frame
        for _ in range(120):
            clock_val[0] += (1.0 / 60.0) * 0.25
            engine.on_render_frame("screen_update")
            # Simulate duplicate GameRenderTickEvent at same timestamp -> must deduplicate!
            engine.on_render_frame("render_tick")

        self.assertAlmostEqual(engine.current_t, 0.5, places=4)
        self.assertTrue(adapter.vignette["enabled"])
        self.assertEqual(len(relayed_cues), 1)

        # Advance remaining 1.5 virtual seconds to finish shot
        for _ in range(360):
            clock_val[0] += (1.0 / 60.0) * 0.25
            engine.on_render_frame("render_tick")

        self.assertEqual(engine.state, "completed")
        self.assertAlmostEqual(engine.current_t, 2.0, places=5)
        self.assertEqual([c["id"] for c in relayed_cues], ["cue_start", "cue_late"])
        # Auto-restore must have unlocked camera and restored HUD/player/FOV/vignette
        self.assertFalse(adapter._camera_locked)
        self.assertFalse(adapter.hud_hidden)
        self.assertFalse(adapter.player_hidden)
        self.assertFalse(adapter.vignette["enabled"])
        self.assertEqual(adapter.current_fov, 70.0)

    def test_framestep_lockstep_clock_and_manual_step(self):
        # 1) Lockstep fixed-timestep mode (play(mode="framestep")):
        # Native hook advances virtual QPC by exact 1/fps per rendered frame (never frozen).
        clock_val = [10.0]
        relayed_cues = []
        adapter = FakeCameraAdapter()
        engine = CinemaDirectorEngine(
            adapter=adapter,
            clock_fn=lambda: clock_val[0],
            server_cue_sender=lambda c: relayed_cues.append(c),
        )
        engine.load_shot(self._sample_shot(mode="framestep"))
        engine.play({"mode": "framestep", "targetFps": 60})
        self.assertEqual(engine.state, "playing")
        self.assertAlmostEqual(engine.current_t, 0.0, places=7)

        for fidx in range(1, 121):
            clock_val[0] = 10.0 + (fidx / 60.0)
            engine.on_render_frame("render_tick")
            expected_t = min(2.0, fidx / 60.0)
            self.assertAlmostEqual(engine.current_t, expected_t, places=7)

        self.assertEqual(engine.state, "completed")
        self.assertEqual([c["id"] for c in relayed_cues], ["cue_start", "cue_late"])
        self.assertFalse(adapter._camera_locked)

        # 2) Manual step_frame() scrubbing pins t deterministically regardless of wall-clock jitter
        clock_val2 = [50.0]
        relayed_cues2 = []
        adapter2 = FakeCameraAdapter()
        engine2 = CinemaDirectorEngine(
            adapter=adapter2,
            clock_fn=lambda: clock_val2[0],
            server_cue_sender=lambda c: relayed_cues2.append(c),
        )
        engine2.load_shot(self._sample_shot(mode="framestep"))
        for fidx in range(121):
            clock_val2[0] += 3.7  # wall clock jitter must have ZERO effect during manual step_frame!
            res = engine2.step_frame(fidx, target_fps=60)
            engine2.on_render_frame("screen_update")
            expected_t = min(2.0, fidx / 60.0)
            self.assertAlmostEqual(res["t"], expected_t, places=7)
            if fidx < 120:
                self.assertFalse(res["completed"])
            else:
                self.assertTrue(res["completed"])

        self.assertEqual(engine2.state, "completed")
        self.assertEqual([c["id"] for c in relayed_cues2], ["cue_start", "cue_late"])
        self.assertFalse(adapter2._camera_locked)

    def test_adapter_negates_pitch_caches_camera_comp_and_2tuple_fallback(self):
        adapter = FakeCameraAdapter()
        engine = CinemaDirectorEngine(adapter=adapter, clock_fn=lambda: 1.0)
        engine.load_shot(self._sample_shot(mode="realtime"))

        engine.set_preview_mode(True)
        self.assertEqual(engine.state, "preview")
        self.assertTrue(adapter._camera_locked)

        seek_res = engine.seek(1.0)
        self.assertAlmostEqual(seek_res["pose"]["pos"][0], 10.0, places=4)

        engine.set_preview_mode(False)
        self.assertEqual(engine.state, "idle")
        self.assertFalse(adapter._camera_locked)

        # Verify _ModSdkCameraAdapter pitch negation, component caching, 2-tuple fallback,
        # speed-FOV lock, [30,110] FOV clamp/dedup, and GetCameraRotation double negation.
        calls = []
        fov_calls = []
        speed_fov_locks = []
        create_camera_count = [0]
        level_id_box = ["level_0"]

        class MockCamComp(object):
            def __init__(self):
                self.fov = 70.0

            def LockCamera(self, pos, rot):
                calls.append(rot)
                if len(rot) == 3:
                    raise TypeError("2-tuple only")
                return True

            def UnLockCamera(self):
                return True

            def GetFov(self):
                return self.fov

            def SetFov(self, fov):
                self.fov = fov
                fov_calls.append(fov)
                return True

            def SetSpeedFovLock(self, flag):
                speed_fov_locks.append(bool(flag))
                return True

            def GetPosition(self):
                return (10.0, -58.38, 20.0)

            def GetCameraRotation(self):
                # ModSDK GetCameraRotation negates both pitch & yaw relative to entity rot
                return (-35.0, -90.0, 0.0)

        class MockCF(object):
            def CreateCamera(self, lid):
                create_camera_count[0] += 1
                return MockCamComp()

        class MockClientApi(object):
            def GetEngineCompFactory(self):
                return MockCF()

            def GetLevelId(self):
                return level_id_box[0]

            def GetLocalPlayerId(self):
                return None

        sdk_adapter = _ModSdkCameraAdapter(api=MockClientApi())
        # +37.8 (looking down in entity convention) -> -37.8 passed to LockCamera!
        self.assertTrue(sdk_adapter.lock_camera([1, 2, 3], [37.8, 20.0, 5.0]))
        self.assertTrue(sdk_adapter.set_fov(60.0))
        # Redundant identical FOV call must be skipped!
        self.assertTrue(sdk_adapter.set_fov(60.0001))
        self.assertEqual(len(fov_calls), 1)
        # FOV clamped strictly to [30.0, 110.0]
        self.assertTrue(sdk_adapter.set_fov(15.0))
        self.assertEqual(fov_calls[-1], 30.0)
        self.assertTrue(sdk_adapter.set_fov(140.0))
        self.assertEqual(fov_calls[-1], 110.0)
        self.assertEqual(speed_fov_locks, [True])

        # Capture pose round-trip: GetPosition keeps -58.38 (no double +1.62),
        # GetCameraRotation (-35, -90) -> entity (+35, +90)
        cap_pose = sdk_adapter.capture_pose()
        self.assertAlmostEqual(cap_pose["pos"][1], -58.38, places=4)
        self.assertEqual(cap_pose["pos_source"], "camera")
        self.assertAlmostEqual(cap_pose["rot"][0], 35.0, places=4)
        self.assertAlmostEqual(cap_pose["rot"][1], 90.0, places=4)

        # -45.0 (looking up) -> +45.0 passed to LockCamera!
        self.assertTrue(sdk_adapter.lock_camera([1, 2, 3], [-45.0, -90.0, 0.0]))
        # Clamped to 89.9 before negation -> -89.9 passed to LockCamera!
        self.assertTrue(sdk_adapter.lock_camera([1, 2, 3], [120.0, 0.0, 0.0]))

        # First call attempted 3-tuple then fell back to 2-tuple; subsequent calls used 2-tuple directly
        self.assertEqual(len(calls), 4)
        self.assertEqual(len(calls[0]), 3)
        self.assertAlmostEqual(calls[0][0], -37.8, places=5)
        self.assertEqual(len(calls[1]), 2)
        self.assertAlmostEqual(calls[1][0], -37.8, places=5)
        self.assertAlmostEqual(calls[1][1], 20.0, places=5)
        self.assertAlmostEqual(calls[2][0], 45.0, places=5)
        self.assertAlmostEqual(calls[2][1], -90.0, places=5)
        self.assertAlmostEqual(calls[3][0], -89.9, places=5)

        # Camera component was created ONLY ONCE across all operations on level_0!
        self.assertEqual(create_camera_count[0], 1)

        # restore_all unlocks speed FOV lock & restores original FOV
        sdk_adapter.restore_all()
        self.assertEqual(speed_fov_locks[-1], False)

        # Changing level_id refreshes the cached component
        level_id_box[0] = "level_1"
        self.assertTrue(sdk_adapter.set_fov(65.0))
        self.assertEqual(create_camera_count[0], 2)

    def test_recenter_dolly_zoom_ortho_fov_cue_shake_and_follow(self):
        # 1) recenter_shot on preset Orbit Showcase shifts lookAt=[0,68,0] -> player=[120,-58.38,45]
        orbit_preset = {
            "id": "preset_orbit_showcase",
            "name": "Orbit",
            "isPreset": True,
            "description": "Preserve me",
            "keyframes": [
                {"id": "k1", "t": 0.0, "pos": [0, 74, 18], "rot": [12, 180, 0], "fov": 65, "lookAt": [0, 68, 0]},
                {"id": "k2", "t": 2.5, "pos": [18, 76, 0], "rot": [15, 90, 0], "fov": 62, "lookAt": [0, 68, 0]},
            ],
            "cues": [],
        }
        rec = protocol.recenter_shot_data(orbit_preset, [120.0, -58.38, 45.0])
        self.assertEqual(rec["anchor"], "lookAt")
        self.assertTrue(rec["shot"]["isPreset"])
        self.assertEqual(rec["shot"]["description"], "Preserve me")
        self.assertAlmostEqual(rec["shot"]["keyframes"][0]["lookAt"][0], 120.0, places=3)
        self.assertAlmostEqual(rec["shot"]["keyframes"][0]["lookAt"][1], -58.38, places=3)
        self.assertAlmostEqual(rec["shot"]["keyframes"][0]["pos"][1], -52.38, places=3)
        self.assertAlmostEqual(rec["shot"]["keyframes"][0]["pos"][2], 63.0, places=3)

        # 2) Dolly Zoom optical invariance: dist(t) * tan(fov(t)/2) == const across entire shot
        dz_shot = spline.build_dolly_zoom_shot(
            target_pos=[0.0, -58.0, 0.0],
            start_fov=95.0,
            end_fov=35.0,
            start_dist=10.0,
            duration=4.0,
            yaw=0.0,
            pitch=10.0,
            samples=17,
        )
        dz_ev = spline.CameraSplineEvaluator(dz_shot)
        expected_h = 10.0 * math.tan(math.radians(95.0) * 0.5)
        for i in range(25):
            pose = dz_ev.evaluate(4.0 * i / 24.0)
            self.assertGreaterEqual(pose["fov"], 30.0)
            self.assertLessEqual(pose["fov"], 110.0)
            d = spline.dist3(pose["pos"], [0.0, -58.0, 0.0])
            h = d * math.tan(math.radians(pose["fov"]) * 0.5)
            self.assertAlmostEqual(h / expected_h, 1.0, delta=0.015)

        # 3) Telephoto Pseudo-Orthographic mode
        clock_val = [0.0]
        follow_events = []
        adapter = FakeCameraAdapter()
        engine = CinemaDirectorEngine(
            adapter=adapter,
            clock_fn=lambda: clock_val[0],
            follow_player_sender=lambda phase, pos: follow_events.append((phase, pos)),
        )
        ortho = engine.set_orthographic(
            enabled=True,
            distance=55.0,
            fov=20.0,  # clamped to ModSDK min 30.0
            yaw=45.0,
            pitch=35.264,
            target_pos=[0.0, -58.0, 0.0],
        )
        self.assertTrue(ortho["enabled"])
        self.assertEqual(ortho["fov"], 30.0)
        self.assertEqual(ortho["distance"], 55.0)
        calc_pitch, calc_yaw = spline.compute_look_at_angles(ortho["camera_pos"], [0.0, -58.0, 0.0])
        self.assertAlmostEqual(calc_pitch, 35.264, places=2)
        self.assertAlmostEqual(calc_yaw, 45.0, places=2)
        engine.set_orthographic(enabled=False)
        self.assertFalse(adapter._camera_locked)

        # 4) Animated set_fov() & fov Cue + deterministic cameraShake + throttled followPlayer
        engine.set_fov(40.0, duration=1.0, easing="linear")
        clock_val[0] = 0.5
        engine.on_render_frame("render_tick")
        self.assertAlmostEqual(adapter.current_fov, 55.0, places=2)
        clock_val[0] = 1.0
        engine.on_render_frame("render_tick")
        self.assertAlmostEqual(adapter.current_fov, 40.0, places=2)
        engine.reset_fov()
        self.assertAlmostEqual(adapter.current_fov, 70.0, places=2)

        # Shot with fov cue, cameraShake, and followPlayer at 360Hz
        fx_shot = {
            "id": "fx_shot",
            "keyframes": [
                {"t": 0.0, "pos": [0.0, -55.0, 0.0], "rot": [10.0, 0.0, 0.0], "fov": 70.0, "easing": "linear"},
                {"t": 1.0, "pos": [40.0, -55.0, 0.0], "rot": [10.0, 0.0, 0.0], "fov": 70.0, "easing": "linear"},
            ],
            "cues": [
                {"id": "c_fov", "t": 0.2, "type": "fov", "payload": {"fov": 35.0, "duration": 0.6, "easing": "linear"}},
                {"id": "c_dof", "t": 0.1, "type": "camera_fx", "payload": {"dof": {"enabled": True, "focusDistance": 12.0}}},
            ],
            "session": {
                "mode": "realtime",
                "targetFps": 60,
                "followPlayer": True,
                "cameraShake": {"enabled": True, "amplitude": 0.5, "frequency": 1.5},
                "autoRestore": True,
            },
        }
        engine.load_shot(fx_shot)
        clock_val[0] = 10.0
        engine.play()
        # Simulate 360 frames in 1 second (360 Hz render loop)
        for i in range(1, 361):
            clock_val[0] = 10.0 + (i / 360.0)
            engine.on_render_frame("render_tick")
        self.assertEqual(engine.state, "completed")
        # followPlayer fired start, throttled pos (far fewer than 360!), and restore
        phases = [e[0] for e in follow_events]
        self.assertEqual(phases[0], "start")
        self.assertEqual(phases[-1], "restore")
        pos_syncs = [e for e in follow_events if e[0] == "pos"]
        self.assertGreaterEqual(len(pos_syncs), 1)
        self.assertLessEqual(len(pos_syncs), 10)
        # DOF restored automatically on completion
        self.assertFalse(adapter.dof["enabled"])

        # Deterministic camera shake check
        s1 = spline.evaluate_camera_shake(1.234, {"enabled": True, "amplitude": 0.5, "frequency": 1.5})
        s2 = spline.evaluate_camera_shake(1.234, {"enabled": True, "amplitude": 0.5, "frequency": 1.5})
        self.assertEqual(s1, s2)
        self.assertNotEqual(s1, (0.0, 0.0, 0.0, 0.0, 0.0, 0.0))

    def test_warmup_bbox_server_chunks_and_client_frustum_handoff(self):
        # 1) Bbox calculation clamps huge shots to <= max_span around centroid
        huge_shot = {
            "id": "huge",
            "keyframes": [
                {"t": 0.0, "pos": [-300.0, -70.0, -300.0], "rot": [0.0, 0.0, 0.0], "fov": 65.0},
                {"t": 5.0, "pos": [300.0, 350.0, 300.0], "rot": [0.0, 90.0, 0.0], "fov": 55.0},
            ],
        }
        bbox = protocol.compute_shot_bbox(huge_shot, margin=16, max_span=128)
        self.assertLessEqual(bbox["max"][0] - bbox["min"][0], 128)
        self.assertLessEqual(bbox["max"][2] - bbox["min"][2], 128)
        self.assertGreaterEqual(bbox["min"][1], -64)
        self.assertLessEqual(bbox["max"][1], 319)
        for ax in range(3):
            self.assertLessEqual(bbox["min"][ax], bbox["max"][ax])

        # 2) Server _ModSdkServerAdapter DeleteArea-before-SetAddArea + DoTaskOnChunkAsync padding
        sdk_calls = []

        class MockChunkComp(object):
            def DeleteArea(self, key):
                sdk_calls.append(("DeleteArea", key))
                return True

            def SetAddArea(self, key, dim, pmin, pmax):
                sdk_calls.append(("SetAddArea", key, dim, pmin, pmax))
                return True

            def DoTaskOnChunkAsync(self, dim, pmin, pmax, cb):
                sdk_calls.append(("DoTaskOnChunkAsync", dim, pmin, pmax))
                cb({"code": 1})
                return True

        class MockDimComp(object):
            def GetEntityDimensionId(self):
                return 2

        class MockServerCF(object):
            def CreateChunkSource(self, lid):
                return MockChunkComp()

            def CreateDimension(self, pid):
                return MockDimComp()

        class MockServerApi(object):
            def GetEngineCompFactory(self):
                return MockServerCF()

            def GetLevelId(self):
                return "0"

            def GetPlayerList(self):
                return ["p1"]

        srv_sdk_adapter = director_server._ModSdkServerAdapter(api=MockServerApi())
        self.assertEqual(srv_sdk_adapter.get_player_dimension("p1"), 2)
        self.assertTrue(srv_sdk_adapter.set_add_area("nemc_cinema_warmup", 2, [0, 60, 0], [32, 80, 32]))
        self.assertEqual(sdk_calls[0], ("DeleteArea", "nemc_cinema_warmup"))
        self.assertEqual(sdk_calls[1], ("SetAddArea", "nemc_cinema_warmup", 2, (0, 60, 0), (32, 80, 32)))
        cb_flag = [False]
        self.assertTrue(srv_sdk_adapter.do_task_on_chunk_async(
            2, [0, 60, 0], [32, 80, 32], lambda d: cb_flag.__setitem__(0, d.get("code") == 1)
        ))
        self.assertTrue(cb_flag[0])
        self.assertEqual(sdk_calls[2], ("DoTaskOnChunkAsync", 2, (-16, 60, -16), (48, 144, 48)))

        # 3) Server executor prepare_warmup_area + player hop + cleanup restore
        s_adapter = FakeServerAdapter()
        executor = CinemaServerCueExecutor(adapter=s_adapter)
        prep = executor.prepare_warmup_area(self._sample_shot(), player_id="p1", hop_player=True)
        self.assertTrue(prep["area_added"])
        self.assertTrue(prep["chunks_ready"])
        self.assertTrue(prep["player_hopped"])
        self.assertEqual(prep["dimension"], 1)
        self.assertIn(protocol.WARMUP_AREA_KEY, s_adapter.active_areas)
        self.assertNotEqual(s_adapter.players["p1"]["pos"], [1.0, 64.0, 2.0])

        clr = executor.clear_warmup_areas(restore_players=True)
        self.assertTrue(clr["deleted"])
        self.assertTrue(clr["players_restored"])
        self.assertEqual(s_adapter.players["p1"]["pos"], [1.0, 64.0, 2.0])
        self.assertNotIn(protocol.WARMUP_AREA_KEY, s_adapter.active_areas)

        # 4) Client warmup_shot: standalone (keepLocked=False) sweeps wide FOV, settles, restores & clears
        clock_val = [100.0]
        warmup_msgs = []
        done_events = []
        c_adapter = FakeCameraAdapter()
        engine = CinemaDirectorEngine(
            adapter=c_adapter,
            clock_fn=lambda: clock_val[0],
            custom_event_sender=lambda p: done_events.append(p),
            warmup_server_sender=lambda phase, payload: warmup_msgs.append((phase, payload)),
        )
        res = engine.warmup_shot(self._sample_shot(), {
            "durationSec": 2.0,
            "settleSec": 0.4,
            "samples": 4,
            "sweepFov": 110.0,
            "cardinalSweep": True,
            "keepLocked": False,
        })
        self.assertEqual(res["state"], "warming")
        self.assertEqual(res["warmup_total"], 9)  # 4 samples + 4 cardinal + 1 settle
        self.assertEqual(warmup_msgs[0][0], "prepare")
        self.assertAlmostEqual(c_adapter.current_fov, 110.0, places=3)

        # Mid-sweep progress
        clock_val[0] = 101.0
        engine.on_render_frame("render_tick")
        st_mid = engine.get_status()
        self.assertEqual(st_mid["state"], "warming")
        self.assertGreater(st_mid["warmup_progress"], 0.3)
        self.assertLess(st_mid["warmup_progress"], 0.6)
        self.assertTrue(st_mid["warmup_area_active"])

        # Settle phase applies exact t=0 FOV (70.0)
        clock_val[0] = 102.1
        engine.on_render_frame("render_tick")
        self.assertAlmostEqual(c_adapter.current_fov, 70.0, places=3)

        # Completion with keepLocked=False restores camera & clears warmup area
        clock_val[0] = 102.45
        engine.on_render_frame("render_tick")
        st_done = engine.get_status()
        self.assertEqual(st_done["state"], "warmup_done")
        self.assertAlmostEqual(st_done["warmup_progress"], 1.0, places=4)
        self.assertFalse(st_done["warmup_area_active"])
        self.assertFalse(c_adapter._camera_locked)
        self.assertEqual(warmup_msgs[-1][0], "clear")
        self.assertEqual(done_events[-1]["name"], protocol.EVENT_WARMUP_DONE)

        # 5) Seamless recording handoff (keepLocked=True -> HUD/player hidden at settle -> play -> auto-clear)
        warmup_msgs[:] = []
        clock_val[0] = 200.0
        engine.warmup_shot(None, {"durationSec": 1.0, "settleSec": 0.2, "samples": 4, "keepLocked": True})
        self.assertFalse(c_adapter.hud_hidden)
        # Entering settle phase hides HUD & player BEFORE warmup_done / startNativeCapture!
        clock_val[0] = 201.05
        engine.on_render_frame("render_tick")
        self.assertTrue(c_adapter.hud_hidden)
        self.assertTrue(c_adapter.player_hidden)
        clock_val[0] = 201.25
        engine.on_render_frame("render_tick")
        st_hold = engine.get_status()
        self.assertEqual(st_hold["state"], "warmup_done")
        self.assertTrue(st_hold["camera_locked"])
        self.assertTrue(st_hold["warmup_area_active"])
        self.assertTrue(c_adapter.hud_hidden)
        self.assertTrue(c_adapter.player_hidden)
        self.assertEqual(len(warmup_msgs), 1)  # only "prepare", NOT cleared yet!

        # Seamless handoff into play() -> finishes -> auto-clears warmup area & restores HUD!
        engine.play()
        clock_val[0] = 203.3
        engine.on_render_frame("render_tick")
        self.assertEqual(engine.state, "completed")
        self.assertFalse(engine.get_status()["warmup_area_active"])
        self.assertFalse(c_adapter.hud_hidden)
        self.assertFalse(c_adapter.player_hidden)
        self.assertEqual(warmup_msgs[-1][0], "clear")

        # 6) seek(0, True, apply_visuals=False) keeps HUD visible; apply_visuals=True hides HUD/player
        engine.seek(0.0, apply_camera=True, apply_visuals=False)
        self.assertFalse(c_adapter.hud_hidden)
        self.assertFalse(c_adapter.player_hidden)
        res_vis = engine.seek(0.0, apply_camera=True, apply_visuals=True)
        self.assertTrue(res_vis["visuals_applied"])
        self.assertTrue(c_adapter.hud_hidden)
        self.assertTrue(c_adapter.player_hidden)
        engine.stop(True)
        self.assertFalse(c_adapter.hud_hidden)
        self.assertFalse(c_adapter.player_hidden)

    def test_framestep_120fps_clock_immunity_tick_dedup_and_hold_on_complete(self):
        one_sec_shot = {
            "id": "fs_120",
            "interpolation": "linear",
            "keyframes": [
                {"t": 0.0, "pos": [0.0, 70.0, 0.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "easing": "linear"},
                {"t": 1.0, "pos": [120.0, 70.0, 0.0], "rot": [0.0, 90.0, 0.0], "fov": 50.0, "easing": "linear"},
            ],
            "cues": [
                {"id": "c0", "t": 0.0, "type": "time", "payload": {"time": 1000}},
                {"id": "c_mid", "t": 0.5, "type": "weather", "payload": {"value": "clear"}},
                {"id": "c_end", "t": 1.0, "type": "time", "payload": {"time": 6000}},
            ],
            "session": {
                "mode": "framestep",
                "targetFps": 120,
                "hideHud": True,
                "hidePlayer": True,
                "autoRestore": True,
            },
        }

        # 1) framestep @ 120fps with +5.0s/+100.0s time.clock() jumps + simultaneous
        # ScreenNode.Update() & GameRenderTickEvent calls + holdOnComplete=True
        clock_val = [10.0]
        relayed_cues = []
        warmup_msgs = []
        adapter = FakeCameraAdapter()
        engine = CinemaDirectorEngine(
            adapter=adapter,
            clock_fn=lambda: clock_val[0],
            server_cue_sender=lambda c: relayed_cues.append(c),
            warmup_server_sender=lambda phase, payload: warmup_msgs.append((phase, payload)),
        )
        engine.load_shot(one_sec_shot)
        engine._warmup_area_active = True

        st0 = engine.play({"mode": "framestep", "targetFps": 120, "holdOnComplete": True})
        # Frame 0 applied immediately in play(), t==0 cue fired immediately
        self.assertEqual(st0["state"], "playing")
        self.assertEqual(st0["frame_index"], 0)
        self.assertAlmostEqual(st0["t"], 0.0, places=7)
        self.assertTrue(st0["hold_on_complete"])
        self.assertEqual([c["id"] for c in relayed_cues], ["c0"])

        for fidx in range(1, 121):
            # Inject huge erratic clock jumps (+5.0s mid-take, +100.0s later)
            if fidx == 30:
                clock_val[0] += 5.0
            elif fidx == 75:
                clock_val[0] += 100.0
            else:
                clock_val[0] += 0.135  # heavy ~7 FPS D3D12 shader frame time!

            # Fire BOTH ScreenNode.Update and GameRenderTickEvent on every single frame!
            engine.on_render_frame("screen_update")
            engine.on_render_frame("render_tick")

            expected_t = float(fidx) / 120.0
            self.assertEqual(engine.frame_index, fidx)
            self.assertAlmostEqual(engine.current_t, expected_t, places=7)
            self.assertAlmostEqual(engine.last_pose["pos"][0], float(fidx), places=4)
            if fidx < 120:
                self.assertEqual(engine.state, "playing")
            else:
                self.assertEqual(engine.state, "completed")

        # Verify all 3 cues fired cleanly in order
        self.assertEqual([c["id"] for c in relayed_cues], ["c0", "c_mid", "c_end"])

        # holdOnComplete=True MUST keep camera locked, HUD/player hidden, warmup active!
        self.assertTrue(adapter._camera_locked)
        self.assertTrue(adapter.hud_hidden)
        self.assertTrue(adapter.player_hidden)
        self.assertTrue(engine.get_status()["warmup_area_active"])
        self.assertEqual(adapter.restore_count, 0)

        # Calling stop(True) afterwards cleanly restores everything & clears warmup area
        engine.stop(True)
        self.assertFalse(adapter._camera_locked)
        self.assertFalse(adapter.hud_hidden)
        self.assertFalse(adapter.player_hidden)
        self.assertFalse(engine.get_status()["warmup_area_active"])
        self.assertEqual(warmup_msgs[-1][0], "clear")
        self.assertEqual(adapter.restore_count, 1)

        # 2) ScreenNode.Update()-only fallback when GameRenderTickEvent has never fired
        clock_su = [1.0]
        adapter2 = FakeCameraAdapter()
        engine2 = CinemaDirectorEngine(adapter=adapter2, clock_fn=lambda: clock_su[0])
        engine2.load_shot(one_sec_shot)
        engine2.play({"mode": "framestep", "targetFps": 120, "holdOnComplete": False})
        for fidx in range(1, 121):
            clock_su[0] = 1.0 + (float(fidx) / 120.0)
            engine2.on_render_frame("screen_update")
            self.assertEqual(engine2.frame_index, fidx)
        self.assertEqual(engine2.state, "completed")
        self.assertFalse(adapter2._camera_locked)
        self.assertFalse(adapter2.hud_hidden)

        # 3) Multi-tick-per-Present 1:1 lockstep accuracy (2x GameRenderTickEvent per Present!)
        # 240 GameRenderTickEvents across 120 Presents @ 120fps MUST advance EXACTLY 120 frames!
        clock_2x = [20.0]
        adapter_2x = FakeCameraAdapter()
        engine_2x = CinemaDirectorEngine(adapter=adapter_2x, clock_fn=lambda: clock_2x[0])
        engine_2x.load_shot(one_sec_shot)
        engine_2x.play({"mode": "framestep", "targetFps": 120, "holdOnComplete": True})
        step_dt = 1.0 / 120.0
        for p_idx in range(1, 121):
            # Sub-frame extra GameRenderTickEvent inside previous Present (0.4 * step_dt < step_dt):
            # MUST NOT advance frame_index!
            clock_2x[0] = 20.0 + ((p_idx - 1) + 0.4) * step_dt
            engine_2x.on_render_frame("render_tick")
            self.assertEqual(engine_2x.frame_index, p_idx - 1)
            self.assertEqual(engine_2x.state, "playing")

            # Now DXGI Present() calls VirtualClock::advanceStep(1) -> exact p_idx * step_dt:
            clock_2x[0] = 20.0 + p_idx * step_dt
            engine_2x.on_render_frame("render_tick")
            self.assertEqual(engine_2x.frame_index, p_idx)
            self.assertAlmostEqual(engine_2x.current_t, float(p_idx) / 120.0, places=7)
            if p_idx < 120:
                self.assertEqual(engine_2x.state, "playing")
            else:
                self.assertEqual(engine_2x.state, "completed")
        engine_2x.stop(True)

        # 4) holdOnComplete=True also works in realtime mode
        clock_rt = [50.0]
        adapter3 = FakeCameraAdapter()
        engine3 = CinemaDirectorEngine(adapter=adapter3, clock_fn=lambda: clock_rt[0])
        engine3.load_shot(one_sec_shot)
        engine3.play({"mode": "realtime", "holdOnComplete": True})
        clock_rt[0] = 51.2
        engine3.on_render_frame("render_tick")
        self.assertEqual(engine3.state, "completed")
        self.assertTrue(adapter3._camera_locked)
        self.assertTrue(adapter3.hud_hidden)
        engine3.stop(True)
        self.assertFalse(adapter3._camera_locked)
        self.assertFalse(adapter3.hud_hidden)

    def test_push_pop_blank_hud_screen_balance_and_safety(self):
        ops = []
        screen_stack = []

        class MockScreenNode(object):
            def __init__(self, screen_name):
                self._name = screen_name

            def GetScreenName(self):
                return self._name

        class MockClientApi(object):
            def GetEngineCompFactory(self):
                return None

            def GetLevelId(self):
                return "0"

            def GetLocalPlayerId(self):
                return "p1"

            def RegisterUI(self, ns, key, cls_path, screen_def):
                ops.append(("RegisterUI", ns, key, screen_def))
                return True

            def HideHudGUI(self, flag):
                ops.append(("HideHudGUI", bool(flag)))

            def PushScreen(self, ns, key):
                ops.append(("PushScreen", ns, key))
                node = MockScreenNode("%s.main" % key)
                screen_stack.append(node)
                return node

            def GetTopScreen(self):
                return screen_stack[-1] if screen_stack else None

            def PopScreen(self):
                ops.append(("PopScreen",))
                if screen_stack:
                    screen_stack.pop()
                return True

        adapter = _ModSdkCameraAdapter(api=MockClientApi())
        # First hide -> registers, HideHudGUI(True), PushScreen once
        self.assertTrue(adapter.set_hide_hud(True))
        self.assertTrue(adapter._blank_hud_pushed)
        self.assertEqual(len(screen_stack), 1)
        # Second hide -> double-push guarded (still only 1 screen on stack!)
        self.assertTrue(adapter.set_hide_hud(True))
        self.assertEqual(len(screen_stack), 1)
        push_count = len([op for op in ops if op[0] == "PushScreen"])
        self.assertEqual(push_count, 1)

        # If an unrelated screen sits on top, restore MUST NOT pop the unrelated screen!
        screen_stack.append(MockScreenNode("inventory.main"))
        adapter.set_hide_hud(False)
        self.assertEqual(len(screen_stack), 2)
        self.assertEqual(screen_stack[-1].GetScreenName(), "inventory.main")
        self.assertEqual(len([op for op in ops if op[0] == "PopScreen"]), 0)

        # Pop unrelated screen, then restore_all() detects cinema_blank_hud on top & pops it cleanly!
        screen_stack.pop()
        adapter.restore_all()
        self.assertEqual(len(screen_stack), 0)
        self.assertFalse(adapter._blank_hud_pushed)
        self.assertEqual(len([op for op in ops if op[0] == "PopScreen"]), 1)

        # Repeated restore_all() never double-pops!
        adapter.restore_all()
        self.assertEqual(len([op for op in ops if op[0] == "PopScreen"]), 1)

        # on_ui_reinit() resets blank HUD state cleanly after dimension change / HUD reload
        self.assertTrue(adapter.set_hide_hud(True))
        self.assertTrue(adapter._blank_hud_pushed)
        screen_stack[:] = []  # simulate uiManager.init() clearing stack
        adapter.on_ui_reinit()
        self.assertFalse(adapter._blank_hud_pushed)
        self.assertIsNone(adapter._blank_hud_node)
        self.assertTrue(adapter.set_hide_hud(True))
        self.assertEqual(len(screen_stack), 1)


class TestServerCuesAndBridgeApi(unittest.TestCase):

    def test_server_cues_and_scene_snapshot_restore(self):
        s_adapter = FakeServerAdapter()
        events = []
        executor = CinemaServerCueExecutor(adapter=s_adapter, event_broadcaster=lambda p: events.append(p))

        snap = executor.snapshot_scene()
        self.assertEqual(snap["time"], 2500)
        self.assertFalse(snap["weather"]["raining"])

        r_time = executor.execute_cue({"type": "time", "payload": {"time": "sunset"}})
        self.assertTrue(r_time["ok"])
        self.assertEqual(s_adapter.world_time, 12000)

        r_weather = executor.execute_cue({"type": "weather", "payload": {"weather": "thunder"}})
        self.assertTrue(r_weather["ok"])
        self.assertTrue(s_adapter.raining)
        self.assertTrue(s_adapter.thunder)

        # Verify store.mjs preset payload key {"value": "clear"} also works!
        r_weather2 = executor.execute_cue({"type": "weather", "payload": {"value": "clear"}})
        self.assertTrue(r_weather2["ok"])
        self.assertFalse(s_adapter.raining)
        self.assertFalse(s_adapter.thunder)

        r_cmd = executor.execute_cue({"type": "command", "payload": {"command": "/effect @a clear"}})
        self.assertTrue(r_cmd["ok"])
        self.assertEqual(s_adapter.commands[0][0], "/effect @a clear")

        r_evt = executor.execute_cue({"type": "event", "payload": {"name": "MyCutscene", "step": 2}})
        self.assertTrue(r_evt["ok"])
        self.assertEqual(events[0]["name"], "MyCutscene")

        # Move player and restore snapshot
        s_adapter.players["p1"]["pos"] = [99.0, 80.0, 99.0]
        restored = executor.restore_scene(restore_players=True)
        self.assertTrue(restored["restored"])
        self.assertEqual(s_adapter.world_time, 2500)
        self.assertFalse(s_adapter.raining)
        self.assertFalse(s_adapter.thunder)
        self.assertEqual(s_adapter.players["p1"]["pos"], [1.0, 64.0, 2.0])

    def test_bridge_api_all_endpoints_json_envelope(self):
        orig_client = director_client._INSTANCE
        orig_server = director_server._INSTANCE
        try:
            c_adapter = FakeCameraAdapter()
            s_adapter = FakeServerAdapter()

            class DummyClient(object):
                def __init__(self):
                    self.engine = CinemaDirectorEngine(adapter=c_adapter, clock_fn=lambda: 0.0)

                def request_scene_snapshot(self):
                    return True

                def request_scene_restore(self, restore_players=False):
                    return True

            class DummyServer(object):
                def __init__(self):
                    self.executor = CinemaServerCueExecutor(adapter=s_adapter)

                def relay_control_to_client(self, action, payload=None):
                    return True

                def get_server_status(self):
                    return {"server_ready": True}

            director_client._INSTANCE = DummyClient()
            director_server._INSTANCE = DummyServer()

            st = json.loads(bridge_api.get_status())
            self.assertTrue(st["ok"])
            self.assertTrue(st["data"]["client_ready"])
            self.assertTrue(st["data"]["server_ready"])

            cap = json.loads(bridge_api.capture_keyframe())
            self.assertTrue(cap["ok"])
            self.assertEqual(cap["data"]["pos"], [12.5, 68.0, -34.25])

            shot_json = json.dumps({
                "id": "bridge_shot",
                "keyframes": [
                    {"t": 0.0, "pos": [0, 70, 0], "rot": [0, 0, 0], "fov": 70},
                    {"t": 1.0, "pos": [10, 70, 0], "rot": [0, 90, 0], "fov": 60},
                ],
            })
            self.assertTrue(json.loads(bridge_api.load_shot(shot_json))["ok"])
            self.assertTrue(json.loads(bridge_api.play())["ok"])
            self.assertTrue(json.loads(bridge_api.pause())["ok"])
            self.assertTrue(json.loads(bridge_api.seek(0.5))["ok"])
            seek_vis = json.loads(bridge_api.seek(0.0, True, True))
            self.assertTrue(seek_vis["ok"])
            self.assertTrue(seek_vis["data"]["visuals_applied"])
            self.assertTrue(c_adapter.hud_hidden)
            self.assertTrue(c_adapter.player_hidden)
            self.assertTrue(json.loads(bridge_api.step_frame(30, 60))["ok"])
            self.assertTrue(json.loads(bridge_api.set_preview_mode(True))["ok"])
            self.assertTrue(json.loads(bridge_api.stop(True))["ok"])
            self.assertTrue(json.loads(bridge_api.snapshot_scene())["ok"])
            self.assertTrue(json.loads(bridge_api.run_cue(json.dumps({"type": "time", "payload": {"time": "noon"}})))["ok"])
            self.assertEqual(s_adapter.world_time, 6000)
            self.assertTrue(json.loads(bridge_api.restore_scene())["ok"])
            self.assertEqual(s_adapter.world_time, 2500)

            # Lens, orthographic, Dolly Zoom, recenter, and warmup bridge_api endpoints
            self.assertTrue(json.loads(bridge_api.recenter_shot(shot_json))["ok"])
            self.assertTrue(json.loads(bridge_api.get_fov())["ok"])
            set_fov_res = json.loads(bridge_api.set_fov(45.0))
            self.assertTrue(set_fov_res["ok"])
            self.assertEqual(set_fov_res["data"]["fov"], 45.0)
            self.assertTrue(json.loads(bridge_api.reset_fov())["ok"])
            ortho_res = json.loads(bridge_api.set_orthographic(True, 50.0, 30.0, 45.0, 35.264))
            self.assertTrue(ortho_res["ok"])
            self.assertEqual(ortho_res["data"]["projection"], "ortho_telephoto")
            self.assertTrue(json.loads(bridge_api.set_orthographic(False))["ok"])
            dz_res = json.loads(bridge_api.create_dolly_zoom_shot(None, 95.0, 35.0, 10.0, 4.0))
            self.assertTrue(dz_res["ok"])
            self.assertEqual(len(dz_res["data"]["shot"]["keyframes"]), 17)
            fov_cue_res = json.loads(bridge_api.run_cue(json.dumps({"type": "fov", "payload": {"fov": 50.0}})))
            self.assertTrue(fov_cue_res["ok"])
            wu_res = json.loads(bridge_api.warmup_shot(shot_json, json.dumps({"durationSec": 1.0, "settleSec": 0.2})))
            self.assertTrue(wu_res["ok"])
            self.assertEqual(wu_res["data"]["state"], "warming")
            clr_res = json.loads(bridge_api.clear_warmup_areas())
            self.assertTrue(clr_res["ok"])

            # Error path returns clean JSON envelope without raising
            bad = json.loads(bridge_api.load_shot('{"keyframes": []}'))
            self.assertFalse(bad["ok"])
            self.assertIsNotNone(bad["error"])
        finally:
            director_client._INSTANCE = orig_client
            director_server._INSTANCE = orig_server


class TestV030Features(unittest.TestCase):

    def test_28_penner_easings_aliases_and_fallback(self):
        self.assertEqual(len(protocol.SIMPLE_EASINGS), 28)
        for name in protocol.SIMPLE_EASINGS:
            self.assertEqual(protocol.parse_easing(name), name)
            self.assertAlmostEqual(spline.evaluate_easing(name, 0.0), 0.0, places=6)
            self.assertAlmostEqual(spline.evaluate_easing(name, 1.0), 1.0, places=6)
            mid = spline.evaluate_easing(name, 0.5)
            self.assertFalse(math.isnan(mid))
        # Aliases & graceful unknown fallback (must NOT raise on unknown curve!)
        self.assertEqual(protocol.parse_easing("easeOutCubic"), "easeOutCubic")
        self.assertEqual(protocol.parse_easing("ease-out"), "easeOutCubic")
        self.assertEqual(protocol.parse_easing("hold"), "step")
        self.assertEqual(protocol.parse_easing("unknownCurve_xyz_123"), "smoothstep")
        with self.assertRaises(ValueError):
            protocol.parse_easing("unknownCurve_xyz_123", strict=True)

    def test_constant_speed_arc_length_uniformity(self):
        shot = {
            "id": "const_spd",
            "interpolation": "catmull_rom",
            "constantSpeed": True,
            "keyframes": [
                {"t": 0.0, "pos": [0.0, 70.0, 0.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "easing": "linear"},
                {"t": 2.0, "pos": [1.0, 70.0, 0.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "easing": "linear"},
                {"t": 4.0, "pos": [21.0, 70.0, 18.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "easing": "linear"},
                {"t": 6.0, "pos": [22.0, 70.0, 18.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "easing": "linear"},
            ],
        }
        ev = spline.CameraSplineEvaluator(shot)
        speeds = []
        dt = 0.1
        t = 2.2
        while t <= 3.7:
            p0 = ev.evaluate(t)["pos"]
            p1 = ev.evaluate(t + dt)["pos"]
            speeds.append(spline.dist3(p0, p1) / dt)
            t += dt
        self.assertLess(max(speeds) / max(min(speeds), 1e-6), 1.15)

    def test_deferred_anchor_lead_in_and_atomic_preview_shot(self):
        clock = [100.0]
        adapter = FakeCameraAdapter()
        eng = CinemaDirectorEngine(adapter=adapter, clock_fn=lambda: clock[0])
        shot = {
            "id": "prev_atomic",
            "keyframes": [
                {"t": 0.0, "pos": [0.0, 70.0, 0.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "easing": "linear"},
                {"t": 2.0, "pos": [20.0, 70.0, 0.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "easing": "linear"},
            ],
        }
        res = eng.preview_shot(shot, {"startT": 0.0, "leadInSec": 0.25, "deferAnchor": True})
        self.assertEqual(res["state"], "playing")
        # Even if wall clock stalls 2.0s before first 2 render ticks (focus/window switch), playhead MUST stay at t=0!
        clock[0] = 102.0
        eng.on_render_frame("render_tick")
        self.assertAlmostEqual(eng.current_t, 0.0, places=5)
        clock[0] = 102.02
        eng.on_render_frame("render_tick")  # 2nd pending frame finishes -> starts 0.25s lead-in at 102.02
        self.assertAlmostEqual(eng.current_t, 0.0, places=5)
        # During leadInSec (0.20s after pending frames), playhead still holds at t=0
        clock[0] = 102.22
        eng.on_render_frame("render_tick")
        self.assertAlmostEqual(eng.current_t, 0.0, places=5)
        # First tick past leadInSec (102.28 >= 102.02 + 0.25) anchors clock at 102.28; +0.50s -> t=0.50s (x=5.0)
        clock[0] = 102.28
        eng.on_render_frame("render_tick")
        clock[0] = 102.78
        eng.on_render_frame("render_tick")
        self.assertAlmostEqual(eng.current_t, 0.5, places=4)
        self.assertAlmostEqual(adapter.locked_poses[-1][0][0], 5.0, places=3)

    def test_3d_gizmo_zero_leak_during_playback_and_alignment_apis(self):
        class FakeShape(object):
            def __init__(self, kind, store):
                self.kind = kind
                self.removed = False
                self._store = store

            def Remove(self):
                self.removed = True
                if self in self._store:
                    self._store.remove(self)

        class FakeDrawingComp(object):
            def __init__(self):
                self.shapes = []

            def AddLineShape(self, a, b, color):
                s = FakeShape("line", self.shapes)
                self.shapes.append(s)
                return s

            def AddSphereShape(self, pos, radius, color, seg):
                s = FakeShape("sphere", self.shapes)
                self.shapes.append(s)
                return s

            def AddArrowShape(self, a, b, color, seg=8, head=0.25, radius=0.12):
                s = FakeShape("arrow", self.shapes)
                s.args = (a, b, color, seg, head, radius)
                self.shapes.append(s)
                return s

            def AddTextShape(self, pos, text, color):
                s = FakeShape("text", self.shapes)
                self.shapes.append(s)
                return s

        fake_draw = FakeDrawingComp()
        adapter = FakeCameraAdapter()
        adapter.guides_enabled = False
        adapter.get_drawing_comp = lambda: fake_draw
        adapter.set_guides_overlay = lambda en: setattr(adapter, "guides_enabled", bool(en)) or True
        adapter.pick_look_at_target = lambda max_dist=128.0: {"target": [10.5, 65.5, -4.5], "source": "raycast"}

        eng = CinemaDirectorEngine(adapter=adapter, clock_fn=lambda: 0.0)
        shot = {
            "id": "gizmo_shot",
            "keyframes": [
                {"t": 0.0, "pos": [0.0, 70.0, 0.0], "rot": [0.0, 0.0, 0.0], "fov": 70.0, "lookAt": [0, 68, 10]},
                {"t": 2.0, "pos": [10.0, 72.0, 5.0], "rot": [5.0, 45.0, 0.0], "fov": 60.0},
            ],
        }
        eng.load_shot(shot)
        show_res = eng.show_3d_path(None, 0)
        self.assertTrue(show_res["ok"])
        self.assertGreater(show_res["shape_count"], 10)
        self.assertGreater(len(fake_draw.shapes), 10)

        # Starting playback MUST auto-clear all 3D shapes so zero lines leak into capture
        eng.play({"startT": 0.0})
        self.assertEqual(len(fake_draw.shapes), 0)

        # Stopping playback MUST restore the 3D gizmos automatically
        eng.stop(restore=True)
        self.assertGreater(len(fake_draw.shapes), 10)

        # Guides overlay, teleport_to_pose, pick_look_at_target
        eng.set_guides_overlay(True)
        self.assertTrue(adapter.guides_enabled)
        tp = eng.teleport_to_pose([3, 75, -2], [12, -90, 0], 55)
        self.assertEqual(tp["pos"], [3.0, 75.0, -2.0])
        self.assertEqual(adapter.current_fov, 55.0)
        picked = eng.pick_look_at_target()
        self.assertEqual(picked["target"], [10.5, 65.5, -4.5])

        # Verify cinema_guides_overlay.json registered in _ui_defs.json
        with open(os.path.join(RP_DIR, "ui", "_ui_defs.json"), "r") as f:
            ui_defs = json.load(f)
        self.assertIn("ui/cinema_guides_overlay.json", ui_defs["ui_defs"])

    def test_v040_stage_vfx_sound_cues_and_injection_safety(self):
        class FakeShape(object):
            def __init__(self, kind, store, extra=None):
                self.kind = kind
                self.extra = extra
                self._store = store

            def Remove(self):
                if self in self._store:
                    self._store.remove(self)

        class FakeDrawingComp(object):
            def __init__(self):
                self.shapes = []
                self.remove_all_calls = 0

            def AddLineShape(self, a, b, color):
                s = FakeShape("line", self.shapes, (a, b, color))
                self.shapes.append(s)
                return s

            def AddArrowShape(self, a, b, color, head_segs, head_len, radius):
                # Enforce real ModSDK signature: head_segs is int >= 3, head_len/radius are float
                assert isinstance(head_segs, int) and head_segs >= 3
                assert isinstance(head_len, float) and head_len < 2.0
                assert isinstance(radius, float) and radius > 0.0
                s = FakeShape("arrow", self.shapes, (a, b, head_segs, head_len, radius))
                self.shapes.append(s)
                return s

            def AddTextShape(self, pos, text, color):
                s = FakeShape("text", self.shapes, text)
                self.shapes.append(s)
                return s

            def RemoveAll(self):
                self.remove_all_calls += 1
                self.shapes = []

        fake_draw = FakeDrawingComp()
        adapter = FakeCameraAdapter()
        adapter.get_drawing_comp = lambda: fake_draw
        relayed = []
        clock_val = [0.0]
        eng = CinemaDirectorEngine(
            adapter=adapter,
            clock_fn=lambda: clock_val[0],
            server_cue_sender=lambda c: relayed.append(c),
        )

        # Two VFX cues at identical t=0.0 must BOTH render (no 30Hz drop) + arrows use valid ModSDK signature
        shot = {
            "id": "vfx_sound_shot",
            "name": u"中文镜头名称",
            "keyframes": [
                {"t": 0.0, "pos": [0, 70, 0], "rot": [0, 0, 0], "fov": 70},
                {"t": 2.0, "pos": [10, 70, 0], "rot": [0, 0, 0], "fov": 70},
            ],
            "cues": [
                {"id": "c_snd", "t": 0.0, "type": "sound", "payload": {"sound": "random.levelup", "volume": 0.8, "pitch": 1.2}},
                {"id": "c_box", "t": 0.0, "type": "vfx_box", "payload": {"minPos": [0, 68, 0], "maxPos": [4, 72, 4], "style": "scan_volume", "label": u"能量核心", "duration": 2.0}},
                {"id": "c_beam", "t": 0.0, "type": "vfx_beam", "payload": {"points": [[0, 70, 0], [8, 70, 0]], "speed": 4.0, "pulseCount": 2, "duration": 2.0}},
                {"id": "c_blk", "t": 0.5, "type": "block_anim", "payload": {"style": "drop_bounce", "blocks": [{"pos": [2, 68, 2], "name": "minecraft:iron_block"}], "sound": "dig.stone"}},
            ],
        }
        eng.load_shot(shot)
        eng.play({"startT": 0.0})
        # Stage VFX must stay active during playback (both box + beam + arrow rendered)
        kinds = [s.kind for s in fake_draw.shapes]
        self.assertIn("line", kinds)
        self.assertIn("arrow", kinds)
        self.assertIn("text", kinds)
        self.assertEqual(len(relayed), 1)
        self.assertEqual(relayed[0]["type"], "sound")

        # Clearing gizmos while Stage VFX are active must NOT call RemoveAll and wipe Stage VFX!
        eng._gizmo_renderer._active = True
        eng._gizmo_renderer.clear()
        self.assertEqual(fake_draw.remove_all_calls, 0)
        self.assertGreater(len(fake_draw.shapes), 0)

        # Advance to t=0.6 (triggers block_anim + animates beam) and then finish -> auto-clears Stage VFX
        clock_val[0] = 0.6
        eng.on_render_frame("render_tick")
        self.assertEqual(len(relayed), 2)
        self.assertEqual(relayed[1]["type"], "block_anim")
        clock_val[0] = 2.1
        eng.on_render_frame("render_tick")
        self.assertEqual(eng.state, "completed")
        self.assertEqual(len(fake_draw.shapes), 0)

        # Framestep mode updates Stage VFX cleanly on step_frame()
        eng.load_shot(shot)
        eng.step_frame(0, 20)
        self.assertGreater(len(fake_draw.shapes), 0)
        eng.step_frame(40, 20)
        self.assertEqual(len(fake_draw.shapes), 0)

        # Server cue executor: valid sound + block_anim & command-injection rejection
        fake_srv = FakeServerAdapter()
        srv_exec = CinemaServerCueExecutor(adapter=fake_srv)
        r_snd = srv_exec.execute_cue({"id": "s1", "t": 0.0, "type": "sound", "payload": {"sound": "random.levelup", "pos": [1, 70, 2], "volume": 1.0, "pitch": 1.0}})
        self.assertTrue(r_snd["ok"])
        self.assertIn("playsound random.levelup @a 1.00 70.00 2.00 1.00 1.00 0.00", fake_srv.commands[-1][0])

        r_snd_global = srv_exec.execute_cue({"id": "s1b", "t": 0.0, "type": "sound", "payload": {"sound": "note.pling", "volume": 0.9, "pitch": 1.2}})
        self.assertTrue(r_snd_global["ok"])
        self.assertIn("execute as @a at @s run playsound note.pling @s ~ ~ ~ 0.90 1.20 0.90", fake_srv.commands[-1][0])

        r_bad = srv_exec.execute_cue({"id": "s2", "t": 0.0, "type": "sound", "payload": {"sound": "random.levelup @a ~ ~ ~; op evil"}})
        self.assertFalse(r_bad["ok"])

        r_blk = srv_exec.execute_cue({"id": "b1", "t": 0.5, "type": "block_anim", "payload": {"blocks": [{"pos": [2, 68, 2], "name": "minecraft:iron_block"}], "particle": "minecraft:villager_happy", "sound": "dig.stone"}})
        self.assertTrue(r_blk["ok"])
        self.assertEqual(r_blk["placed"], 1)
        self.assertTrue(r_blk["sound_played"])

        # Reject invalid boolean / NaN coordinates in protocol.validate_cue
        with self.assertRaises(ValueError):
            protocol.validate_cue({"type": "sound", "payload": {"sound": "dig.stone", "pos": [True, 0, 0]}})

        # Regression: show_3d_path() must defer drawing & not mutate active shot during playback
        eng.load_shot(shot)
        eng.play()
        res_defer = eng.show_3d_path(shot, {"selectedKfIndex": 0})
        self.assertTrue(res_defer.get("deferred"))
        self.assertEqual(res_defer.get("shape_count"), 0)
        eng.stop(restore=True)

        # Regression: closed=True 360-deg loop must not reverse yaw at segment 0
        orbit_shot = protocol.validate_shot({
            "id": "closed_orbit",
            "name": "Closed Orbit",
            "closed": True,
            "interpolation": "catmull_rom",
            "keyframes": [
                {"t": 0.0, "pos": [10, 70, 0], "rot": [0, 0, 0], "fov": 70, "easing": "linear"},
                {"t": 1.0, "pos": [0, 70, 10], "rot": [0, 90, 0], "fov": 70, "easing": "linear"},
                {"t": 2.0, "pos": [-10, 70, 0], "rot": [0, 180, 0], "fov": 70, "easing": "linear"},
                {"t": 3.0, "pos": [0, 70, -10], "rot": [0, 270, 0], "fov": 70, "easing": "linear"},
                {"t": 4.0, "pos": [10, 70, 0], "rot": [0, 0, 0], "fov": 70, "easing": "linear"},
            ],
        })
        ev_orb = spline.CameraSplineEvaluator(orbit_shot)
        mid0 = ev_orb.evaluate(0.5)
        self.assertGreater(mid0["rot"][1], 20.0)
        self.assertLess(mid0["rot"][1], 70.0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
